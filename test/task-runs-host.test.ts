import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a watch backend registers synchronously, inside watch's stat-to-bind gap.
import { renameSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  Cause,
  Clock,
  Context,
  ConfigProvider,
  Deferred,
  Fiber,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Scope,
  Stream,
} from "effect";
import * as Statement from "effect/sql/Statement";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { recordsLayer } from "../src/records";
import { storeLayer } from "../src/store";
import { TestClock } from "effect/testing";
import { Artefacts, ProviderReaders, WatchesCollections } from "../src/artefacts";
import { ownerOf } from "../src/artefact-model";
import { frontDoor, refusingWatch, socketOf } from "../src/host";
import { CardRows } from "../src/card-rows";
import { evidenceDir, Registry } from "../src/engine";
import { factsOfView } from "../src/runs";
import type { ProviderReader } from "../src/artefacts";
import { stringifyJson } from "../src/json";
import { Store } from "../src/store";
import { newTask, writeTask } from "../src/task";
import { readTaskRuns } from "../src/task-record";
import { recordDisposition } from "../src/disposition";
import { RunRecords } from "../src/run-records";
import type { TaskRunEvidence } from "../src/task-context-model";
import { runEffect } from "./support/effect";
import { madeRun, wholeReadsOf } from "./support/records";
import { until } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { collie, proves } from "./support/world";

let held: Scope.Closeable;
let rig: Rig;
let host: ReturnType<typeof watching>;
let forge: Effect.Success<ReturnType<ReturnType<typeof watching>["gitlab"]>>;

beforeAll(() =>
  runEffect(
    Effect.gen(function* () {
      held = yield* Scope.make();
      rig = yield* Rig.make();
      host = watching(rig);
      yield* rig.startCore();
      forge = yield* host
        .gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] })
        .pipe(Scope.provide(held));
    }),
  ),
);

afterAll(() =>
  runEffect(
    Effect.gen(function* () {
      yield* Scope.close(held, Exit.void);
      yield* rig.close();
    }),
  ),
);

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const dir of [rig.stateDir, rig.projectDir]) {
        yield* fs.remove(dir, { recursive: true, force: true });
        yield* fs.makeDirectory(dir, { recursive: true });
      }
    }),
  ),
);

const plant = (dir: string, name: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${dir}/${name}`, text);
  });

const admitted = (project: string, run: string, task: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    yield* store.admit({
      request: `admit-${run}`,
      run,
      workflow: "plain",
      project,
      input: {},
      provenance: {},
      options: {},
      generation: "plain-1",
      execution: run,
      task,
      parent: null,
    });
  });

const taskWithRun = (project: string, run: string) =>
  Effect.gen(function* () {
    const task = yield* newTask({ cwd: project, label: run, workspace: null, herd: null });
    yield* writeTask(task);
    yield* admitted(project, run, task.id);
    return task.id;
  });

const touching = (fs: FileSystem.FileSystem, roots: ReadonlyArray<string>) => {
  const touched: Array<string> = [];
  const count =
    <Args extends ReadonlyArray<unknown>, A, E, R>(
      name: string,
      method: (path: string, ...args: Args) => Effect.Effect<A, E, R>,
    ) =>
    (path: string, ...args: Args) =>
      Effect.suspend(() => {
        if (Arr.some(roots, (root) => Str.startsWith(root)(path))) {
          touched.push(`${name} ${path}`);
        }
        return method(path, ...args);
      });
  const counted: FileSystem.FileSystem = {
    ...fs,
    copy: count("copy", fs.copy),
    copyFile: count("copyFile", fs.copyFile),
    readDirectory: count("readDirectory", fs.readDirectory),
    readFile: count("readFile", fs.readFile),
    readFileString: count("readFileString", fs.readFileString),
    stat: count("stat", fs.stat),
    writeFile: count("writeFile", fs.writeFile),
    writeFileString: count("writeFileString", fs.writeFileString),
  };
  return { counted, touched };
};

const backgroundPass = (stateDir: string, task: string) =>
  Effect.gen(function* () {
    const views = yield* (yield* Registry).scoped({ _tag: "task", task });
    yield* (yield* Artefacts).pass(Arr.map(views, (view) => factsOfView(stateDir, view)));
  });

test("taskRuns touches no Run's files, and a Run never reconciled shows its evidence after the next pass", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-local");
        const evidence = evidenceDir(host.dir(), "run-local");
        yield* plant(evidence, "audit.md", "# Local audit\n");
        const { counted, touched } = touching(yield* FileSystem.FileSystem, [
          evidence,
          `${host.dir()}/runs/run-local`,
        ]);
        const door = yield* host.door.pipe(Effect.provideService(FileSystem.FileSystem, counted));
        const refs = () =>
          Effect.map(door.taskRuns({ task }), (read) =>
            Arr.map(read?.runs ?? [], ({ run, evidence }) => [
              run,
              Arr.map(evidence, ({ ref }) => ref),
            ]),
          );

        const before = yield* refs();
        expect(touched).toEqual([]);
        expect(before).toEqual([["run-local", []]]);
        yield* backgroundPass(host.dir(), task);
        expect(yield* refs()).toEqual([["run-local", ["evidence:audit.md"]]]);
      }).pipe(Effect.scoped),
    ),
  ));

test("one read of an archived Task discovers evidence across Run batches and file slices", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-archived");
        const rest = Arr.makeBy(8, (n) => `run-archived-${n}`);
        for (const run of rest) {
          yield* admitted(rig.projectDir, run, task);
          yield* plant(evidenceDir(host.dir(), run), "audit.md", `# ${run}\n`);
        }
        const other = yield* taskWithRun(rig.projectDir, "run-unopened");
        const evidence = evidenceDir(host.dir(), "run-archived");
        yield* plant(evidence, "audit.md", "# Archived audit\n");
        const extra = Arr.makeBy(8, (n) => `note-${n}.md`);
        for (const name of extra) {
          yield* plant(evidence, name, `# Archived ${name}\n`);
        }
        const archivedRefs = ["evidence:audit.md", ...Arr.map(extra, (name) => `evidence:${name}`)];
        yield* plant(evidenceDir(host.dir(), "run-unopened"), "other.md", "# Unopened audit\n");
        const now = yield* Clock.currentTimeMillis;
        yield* CardRows.use((rows) =>
          rows.write(
            [],
            [],
            [
              { task, at: now },
              { task: other, at: now },
            ],
          ),
        );
        expect(yield* (yield* Registry).scoped({ _tag: "live" })).toEqual([]);

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const fs = yield* FileSystem.FileSystem;
        const door = yield* host.door.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (path, options) =>
              path === evidence
                ? Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(fs.readDirectory(path, options)),
                  )
                : fs.readDirectory(path, options),
          }),
        );
        const first = yield* door.taskRuns({ task }).pipe(Effect.timeout("1 second"));
        expect(first?.runs).toHaveLength(9);
        expect(Arr.every(first?.runs ?? [], ({ evidence }) => evidence.length === 0)).toBe(true);
        yield* Deferred.await(entered).pipe(Effect.timeout("1 second"));
        const updates = yield* Stream.toPull(
          door.taskRunEvidence({ runs: ["run-archived", ...rest] }),
        );
        const [cached] = yield* updates.pipe(Effect.timeout("2 seconds"));
        expect(Arr.findFirst(cached, ({ run }) => run === "run-archived")).toEqual(
          Option.some({ run: "run-archived", evidence: [] }),
        );
        yield* Deferred.succeed(release, undefined);

        const updated = yield* until(
          () => updates,
          (frames) =>
            Arr.some(frames, (page) =>
              Arr.every(
                page,
                ({ run, evidence }) =>
                  evidence.length === (run === "run-archived" ? archivedRefs.length : 1),
              ),
            ),
        ).pipe(Effect.timeout("4 seconds"));
        const refsByRun = (runs: ReadonlyArray<TaskRunEvidence>) =>
          Rec.fromEntries(
            Arr.map(runs, ({ run, evidence }) => {
              const refs = Arr.map(evidence, ({ ref }) => ref);
              return [run, refs] as const;
            }),
          );
        const auditRef = ["evidence:audit.md"];
        const expected = Rec.fromEntries([
          ["run-archived", archivedRefs],
          ...Arr.map(rest, (run) => [run, auditRef] as const),
        ]);
        expect(refsByRun(updated.at(-1) ?? [])).toEqual(expected);
        const recorded = yield* door.artefactSearch({});
        expect(Arr.sort(Arr.dedupe(Arr.map(recorded.items, ownerOf)), Str.Order)).toEqual([
          "run-archived",
          ...rest,
        ]);
        const next = yield* door.taskRuns({ task });
        expect(refsByRun(next?.runs ?? [])).toEqual(expected);
      }).pipe(Effect.scoped),
    ),
  ));

test("taskRuns answers without reading a Run's provider", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        let reads = 0;
        const reader: ProviderReader = () =>
          Effect.gen(function* () {
            reads++;
            return yield* Effect.never;
          });
        const door = yield* host.door.pipe(
          Effect.provideService(ProviderReaders, new Map([["acme", reader]])),
        );
        const task = yield* taskWithRun(rig.projectDir, "run-held");
        yield* door.artefactRegister({
          runId: "run-held",
          request: "register-run-held",
          provider: { name: "acme", resource: "run-held", version: "recorded-v1" },
        });
        const read = yield* door.taskRuns({ task }).pipe(Effect.timeoutOption("95 millis"));
        expect(reads).toBe(0);
        expect(Option.getOrUndefined(read)?.runs).toEqual([
          expect.objectContaining({
            run: "run-held",
            evidence: [
              expect.objectContaining({
                provider: expect.objectContaining({ version: "recorded-v1" }),
              }),
            ],
          }),
        ]);
      }).pipe(Effect.scoped),
    ),
  ));

test("taskRuns returns a registered local file's recorded revision without reading or copying its changed source", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const runId = "run-tracked";
        const task = yield* taskWithRun(rig.projectDir, runId);
        const source = `${rig.projectDir}/export.md`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(source, "# First export\n");
        const { counted, touched } = touching(fs, [
          source,
          `${host.dir()}/runs/${runId}/.artefacts/`,
        ]);
        const door = yield* host.door.pipe(Effect.provideService(FileSystem.FileSystem, counted));
        const { item } = yield* door.artefactRegister({
          runId,
          request: "register-export",
          path: source,
        });
        expect(item.revision).toBe(1);
        yield* fs.writeFileString(source, "# Updated local export\n");
        touched.length = 0;

        const read = yield* door.taskRuns({ task });

        expect(touched).toEqual([]);
        expect(read?.runs[0]?.evidence).toEqual([
          expect.objectContaining({ id: item.id, revision: 1, digest: item.digest }),
        ]);
      }).pipe(Effect.scoped),
    ),
  ));

test("a Task with 20 recorded Runs is listed in under 200 ms", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-0");
        const runs = Arr.makeBy(20, (n) => `run-${n}`);
        for (const run of Arr.drop(runs, 1)) {
          yield* admitted(rig.projectDir, run, task);
        }
        for (const run of runs) {
          for (const name of ["audit.md", "notes.md", "trace.md"]) {
            yield* plant(evidenceDir(host.dir(), run), name, `# ${run} ${name}\n`);
          }
        }
        yield* backgroundPass(host.dir(), task);
        yield* backgroundPass(host.dir(), task);
        yield* backgroundPass(host.dir(), task);
        const door = yield* host.door;
        const started = yield* Clock.currentTimeNanos;
        const read = yield* door.taskRuns({ task });
        const ended = yield* Clock.currentTimeNanos;
        expect(Arr.map(read?.runs ?? [], ({ evidence }) => evidence.length)).toEqual(
          Arr.makeBy(20, () => 3),
        );
        expect(Number(ended - started) / 1e6).toBeLessThan(200);
      }).pipe(Effect.scoped),
    ),
  ));

test("a Task's Runs come newest first, paged, each on its installation with its own evidence, same names kept apart", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const plan = "run-plan";
        const review = "run-review";
        yield* clock.setTime(100);
        const task = yield* taskWithRun(rig.projectDir, plan).pipe(
          Effect.provideService(Clock.Clock, clock),
        );
        yield* clock.setTime(200);
        yield* admitted(rig.projectDir, review, task).pipe(
          Effect.provideService(Clock.Clock, clock),
        );
        const checkout = `${host.dir()}/worktrees/ledger`;
        yield* (yield* Store).place(review, {
          task,
          checkout: stringifyJson({
            cwd: checkout,
            branch: "ledger",
            workspace: null,
            worktree: {
              path: checkout,
              branch: "ledger",
              created_by_collie: true,
              managed_by: "git",
              workspace_id: null,
            },
          }),
        });
        yield* plant(evidenceDir(host.dir(), plan), "audit.md", "# Plan's audit\n");
        yield* plant(`${host.dir()}/runs/${plan}/plan`, "SPEC.md", "# Refund replay plan\n");
        yield* plant(evidenceDir(host.dir(), review), "audit.md", "# Ledger retention audit\n");
        const door = yield* host.door;
        yield* door.artefacts({ runId: plan, refresh: true });
        yield* door.artefacts({ runId: review, refresh: true });

        const read = yield* door.taskRuns({ task });
        expect(Arr.map(read?.runs ?? [], (one) => one.run)).toEqual([review, plan]);
        expect(Arr.map(read?.runs ?? [], (one) => one.checkout)).toEqual([checkout, undefined]);
        expect(read?.older).toBe(0);
        for (const one of read?.runs ?? []) {
          expect(one.installation).toBe("test-install");
          expect(one.workflow).toBe("plain");
          expect(one.unavailable).toBeNull();
        }
        const audits = Arr.flatMap(read?.runs ?? [], (one) =>
          Arr.filter(one.evidence, (item) => item.ref === "evidence:audit.md"),
        );
        expect(Arr.map(audits, (item) => item.run)).toEqual([review, plan]);
        expect(audits[0]?.digest).not.toBe(audits[1]?.digest);
        const planned = Option.getOrUndefined(
          Arr.findFirst(read?.runs[1]?.evidence ?? [], (item) => item.ref === "plan:SPEC.md"),
        );
        expect(planned?.role).toBe("plan");
        expect(planned?.revision).toBe(1);

        const first = yield* door.taskRuns({ task, limit: 1 });
        expect(Arr.map(first?.runs ?? [], (one) => one.run)).toEqual([review]);
        expect(first?.older).toBe(1);
        const next = yield* door.taskRuns({ task, limit: 1, before: review });
        expect(Arr.map(next?.runs ?? [], (one) => one.run)).toEqual([plan]);
        expect(next?.older).toBe(0);

        expect(yield* door.taskRuns({ task: "no-such-task" })).toBeNull();
      }).pipe(Effect.scoped),
    ),
  ));

const archive = (task: string) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* CardRows.use((rows) => rows.write([], [], [{ task, at }]));
  });

const followed = (
  run: string,
  options: {
    readonly clock?: TestClock.TestClock;
    readonly held?: (path: string) => Effect.Effect<void>;
    readonly arm?: (path: string) => Effect.Effect<void>;
    readonly backend?: FileSystem.WatchBackend["Service"];
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const ready: Array<string> = [];
    const events: Array<string> = [];
    const seen = { listings: 0, watching: 0, ready, events };
    const { door, artefacts } = yield* Effect.flatMap(host.doorHandlers, (handlers) =>
      Effect.map(host.doorOver(handlers), (door) => ({
        door,
        artefacts: Context.get(handlers, Artefacts),
      })),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (path, opts) =>
          fs.readDirectory(path, opts).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (path === evidenceDir(host.dir(), run)) {
                  seen.listings++;
                }
              }),
            ),
          ),
        readFile: (path) => Effect.andThen(options.held?.(path) ?? Effect.void, fs.readFile(path)),
        watch: (path, opts) =>
          Stream.unwrap(
            Effect.as(
              options.arm?.(path) ?? Effect.void,
              fs
                .watch(path, {
                  ...opts,
                  onReady: () => {
                    opts?.onReady?.();
                    seen.watching++;
                    seen.ready.push(path);
                  },
                })
                .pipe(
                  Stream.tap((event) => Effect.sync(() => events.push(`${path}/${event.path}`))),
                  Stream.ensuring(
                    Effect.sync(() => {
                      seen.watching--;
                    }),
                  ),
                  options.backend === undefined
                    ? (watch) => watch
                    : Stream.provideService(FileSystem.WatchBackend, options.backend),
                ),
            ),
          ),
      }),
      options.clock === undefined
        ? (door) => door
        : Effect.provideService(Clock.Clock, options.clock),
    );
    const updates = yield* Stream.toPull(door.taskRunEvidence({ runs: [run] }));
    yield* updates.pipe(Effect.timeout("2 seconds"));
    const sees = (wanted: (evidence: TaskRunEvidence["evidence"]) => boolean) =>
      until(
        () => updates,
        (frames) =>
          Arr.some(frames, (page) =>
            Arr.some(page, (one) => one.run === run && wanted(one.evidence)),
          ),
      ).pipe(Effect.timeout("4 seconds"));
    const shows = (refs: ReadonlyArray<string>) =>
      sees((evidence) => Arr.every(refs, (ref) => Arr.some(evidence, (item) => item.ref === ref)));
    const watching = (count: number) =>
      until(
        () => Effect.succeed(seen.watching),
        (now) => now >= count,
      ).pipe(Effect.timeout("2 seconds"));
    return { door, artefacts, sees, shows, seen, watching };
  });

const delivered = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ directory: host.dir() });
  const ready = yield* Deferred.make<void>();
  const heard = yield* Effect.forkScoped(
    Stream.runHead(fs.watch(dir, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) })),
  );
  yield* Deferred.await(ready);
  yield* fs.writeFileString(`${dir}/barrier`, "");
  yield* Fiber.join(heard);
}).pipe(Effect.scoped);

const virtual = Effect.gen(function* () {
  const clock = yield* TestClock.make();
  yield* clock.setTime(yield* Clock.currentTimeMillis);
  const first = new WeakMap<object, number>();
  const pending = () => {
    const { timestamp, sleeps } = clock.stateUnsafe();
    return Arr.map(sleeps, ([at, latch]) => {
      if (!first.has(latch)) {
        first.set(latch, at - timestamp);
      }
      return { wait: at - timestamp, set: first.get(latch) ?? 0 };
    });
  };
  const soonest = (within: number) => {
    const next = pending()[0]?.wait;
    return next !== undefined && next <= within ? next : undefined;
  };
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.suspend(() => {
        const wait = soonest(200);
        return wait === undefined ? Effect.sleep("1 millis") : clock.adjust(wait);
      }),
    ),
  );
  const advance = (millis: number) =>
    until(
      () => Effect.succeed(soonest(millis) !== undefined),
      (registered) => registered,
    ).pipe(Effect.andThen(clock.adjust(millis)));
  const settled = () =>
    Arr.every(pending(), ({ wait, set }) => wait > 200 && (set < 4000 || set > 5000));
  const quiet = Effect.gen(function* () {
    yield* delivered;
    yield* until(
      () => Effect.succeed(settled()),
      (done) => done,
    );
  });
  return { clock, advance, quiet };
});

test("a file written after an archived Run's discovery finished reaches the open Overview, and only that change walks again", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-kept");
        const plan = `${host.dir()}/runs/run-kept/plan`;
        yield* plant(evidenceDir(host.dir(), "run-kept"), "audit.md", "# Audit\n");
        yield* plant(plan, "SPEC.md", "# Spec\n");
        yield* archive(task);
        const { clock } = yield* virtual;
        const fs = yield* FileSystem.FileSystem;
        const seen = yield* Effect.scoped(
          Effect.gen(function* () {
            const { door, artefacts, shows, seen, watching } = yield* followed("run-kept", {
              clock,
            });
            const idle = until(
              () => Effect.succeed(artefacts.discovery("run-kept").idle),
              (done) => done,
            ).pipe(Effect.timeout("4 seconds"));
            yield* watching(4);
            yield* door.taskRuns({ task });
            yield* shows(["evidence:audit.md", "plan:SPEC.md"]);
            yield* idle;
            const before = seen.listings;
            const holding = seen.watching;

            yield* fs.writeFileString(`${host.dir()}/later.md`, "# Later\n");
            yield* fs.rename(`${host.dir()}/later.md`, `${plan}/later.md`);
            yield* until(
              () => Effect.succeed(seen.events),
              (events) => events.includes(`${plan}/later.md`),
            ).pipe(Effect.timeout("2 seconds"));
            yield* idle;
            yield* shows(["evidence:audit.md", "plan:SPEC.md", "plan:later.md"]);
            expect(seen.listings).toBe(before + 1);
            expect(seen.watching).toBe(holding);
            return seen;
          }),
        );
        expect(seen.watching).toBe(0);
      }).pipe(Effect.scoped),
    ),
  ));

test("a change seen while an archived Run's drain is held between slices is walked after that drain", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-sliced");
        const evidence = evidenceDir(host.dir(), "run-sliced");
        const notes = Arr.makeBy(9, (n) => `note-${n}.md`);
        for (const name of notes) {
          yield* plant(evidence, name, `# ${name}\n`);
        }
        yield* archive(task);
        const { clock } = yield* virtual;
        const fs = yield* FileSystem.FileSystem;
        const armed = yield* Deferred.make<void>();
        const probe = { seen: { watching: 0 }, held: false };
        const { door, shows, seen } = yield* followed("run-sliced", {
          clock,
          arm: () => Deferred.await(armed),
          held: (path) =>
            probe.held || !Str.endsWith("/note-8.md")(path)
              ? Effect.void
              : Effect.gen(function* () {
                  probe.held = true;
                  yield* fs.writeFileString(`${evidence}/zz-late.md`, "# Late\n");
                  yield* Deferred.succeed(armed, undefined);
                  yield* clock.withLive(
                    until(
                      () => Effect.succeed(probe.seen.watching),
                      (now) => now >= 4,
                    ),
                  );
                  yield* Effect.sleep("150 millis");
                }).pipe(Effect.orDie),
        });
        probe.seen = seen;
        yield* door.taskRuns({ task });

        yield* shows([...Arr.map(notes, (name) => `evidence:${name}`), "evidence:zz-late.md"]);
        expect(probe.held).toBe(true);
      }).pipe(Effect.scoped),
    ),
  ));

test("a file written before an archived Run's watch is ready still reaches the open Overview", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-early");
        const evidence = evidenceDir(host.dir(), "run-early");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const armed = yield* Deferred.make<void>();
        const { door, shows } = yield* followed("run-early", { arm: () => Deferred.await(armed) });
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);

        yield* plant(evidence, "early.md", "# Early\n");
        yield* Deferred.succeed(armed, undefined);
        yield* shows(["evidence:audit.md", "evidence:early.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's evidence directory created after Overview opened is watched once it exists", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-bare");
        yield* plant(`${host.dir()}/runs/run-bare/plan`, "SPEC.md", "# Spec\n");
        yield* archive(task);
        const { door, shows, watching } = yield* followed("run-bare");
        yield* watching(4);
        yield* door.taskRuns({ task });
        yield* shows(["plan:SPEC.md"]);

        yield* plant(evidenceDir(host.dir(), "run-bare"), "first.md", "# First\n");
        yield* shows(["plan:SPEC.md", "evidence:first.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's evidence directory replaced while Overview follows it is watched again", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-swapped");
        const evidence = evidenceDir(host.dir(), "run-swapped");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const { door, shows, watching } = yield* followed("run-swapped");
        yield* watching(4);
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);

        const fs = yield* FileSystem.FileSystem;
        yield* fs.rename(evidence, `${evidence}-old`);
        yield* plant(evidence, "fresh.md", "# Fresh\n");
        yield* shows(["evidence:fresh.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's evidence directory renamed between the watch's stat and its registration is watched again", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-raced");
        const evidence = evidenceDir(host.dir(), "run-raced");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const raced = { once: false };
        const { door, shows } = yield* followed("run-raced", {
          backend: {
            register: (at) => {
              if (!raced.once && at === evidence) {
                raced.once = true;
                renameSync(evidence, `${evidence}-old`);
              }
              return Option.none();
            },
          },
        });
        yield* door.taskRuns({ task });
        yield* until(
          () => Effect.succeed(raced.once),
          (done) => done,
        ).pipe(Effect.timeout("2 seconds"));

        yield* plant(evidence, "fresh.md", "# Fresh\n");
        yield* shows(["evidence:fresh.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("a watch that dies for any reason but a vanished path still ends the Overview's feed", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-broken");
        const evidence = evidenceDir(host.dir(), "run-broken");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const ended = yield* followed("run-broken", {
          backend: {
            register: (at) => {
              if (at === evidence) {
                throw new Error("watch backend broke");
              }
              return Option.none();
            },
          },
        }).pipe(
          Effect.flatMap(({ door, shows }) =>
            Effect.andThen(door.taskRuns({ task }), shows(["evidence:never.md"])),
          ),
          Effect.exit,
        );
        expect(Exit.isFailure(ended) && Cause.pretty(ended.cause)).toContain("watch backend broke");
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's drain lets go of its listings once it ends", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-drained");
        yield* plant(evidenceDir(host.dir(), "run-drained"), "audit.md", "# Audit\n");
        yield* archive(task);
        const { door, artefacts, shows } = yield* followed("run-drained");
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);
        yield* until(
          () => Effect.succeed(artefacts.discovery("run-drained")),
          (now) => now.idle,
        ).pipe(Effect.timeout("4 seconds"));
        expect(artefacts.discovery("run-drained").listing).toBe(false);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's drain cut off by its check's timeout lets go of its listings", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-cut");
        const evidence = evidenceDir(host.dir(), "run-cut");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const { clock, advance } = yield* virtual;
        const reads = { late: 0 };
        const retried = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const { door, artefacts, shows, watching } = yield* followed("run-cut", {
          clock,
          held: (path) =>
            !Str.endsWith("/late.md")(path)
              ? Effect.void
              : ++reads.late === 1
                ? Effect.never
                : Effect.andThen(Deferred.succeed(retried, undefined), Deferred.await(resume)),
        });
        yield* watching(4);
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);

        yield* plant(evidence, "late.md", "# Late\n");
        yield* until(
          () => Effect.succeed(reads.late),
          (count) => count >= 1,
        ).pipe(Effect.timeout("4 seconds"));
        yield* advance(5000);
        yield* Deferred.await(retried).pipe(Effect.timeout("4 seconds"));
        expect(artefacts.discovery("run-cut").listing).toBe(false);
        yield* Deferred.succeed(resume, undefined);
        yield* shows(["evidence:audit.md", "evidence:late.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's evidence directory replaced before its parent was watched is watched once the parent is", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-early-swap");
        const evidence = evidenceDir(host.dir(), "run-early-swap");
        const parent = evidenceDir(host.dir(), "");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const parentArmed = yield* Deferred.make<void>();
        const { door, shows, seen } = yield* followed("run-early-swap", {
          arm: (at) => (`${at}/` === parent ? Deferred.await(parentArmed) : Effect.void),
        });
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);

        const fs = yield* FileSystem.FileSystem;
        yield* fs.rename(evidence, `${evidence}-old`);
        yield* fs.makeDirectory(evidence);
        yield* Deferred.succeed(parentArmed, undefined);
        yield* until(
          () => Effect.succeed(seen.ready),
          (ready) => Arr.some(ready, (at) => `${at}/` === parent),
        ).pipe(Effect.timeout("2 seconds"));
        yield* plant(evidence, "fresh.md", "# Fresh\n");
        yield* shows(["evidence:fresh.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("an archived Run's evidence directory removed while Overview follows it is walked as missing", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-gone");
        const evidence = evidenceDir(host.dir(), "run-gone");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const { door, sees, shows, watching } = yield* followed("run-gone");
        yield* watching(4);
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);

        const fs = yield* FileSystem.FileSystem;
        yield* fs.rename(evidence, `${evidence}-gone`);
        yield* sees((items) =>
          Arr.some(
            items,
            (item) =>
              item.ref === "evidence:audit.md" &&
              (item.export?.availability ?? item.sourceAvailability) !== "available",
          ),
        );
      }).pipe(Effect.scoped),
    ),
  ));

test("a change whose walk times out is walked again while Overview stays open", () =>
  runEffect(
    host.session(
      forge,
      Effect.gen(function* () {
        const task = yield* taskWithRun(rig.projectDir, "run-slow");
        const evidence = evidenceDir(host.dir(), "run-slow");
        yield* plant(evidence, "audit.md", "# Audit\n");
        yield* archive(task);
        const { clock, advance, quiet } = yield* virtual;
        const stalled = { once: false };
        const { door, shows, watching } = yield* followed("run-slow", {
          clock,
          held: (path) =>
            stalled.once || !Str.endsWith("/later.md")(path)
              ? Effect.void
              : Effect.suspend(() => {
                  stalled.once = true;
                  return Effect.never;
                }),
        });
        yield* watching(4);
        yield* door.taskRuns({ task });
        yield* shows(["evidence:audit.md"]);
        yield* quiet;

        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${host.dir()}/later.md`, "# Later\n");
        yield* fs.rename(`${host.dir()}/later.md`, `${evidence}/later.md`);
        yield* until(
          () => Effect.succeed(stalled.once),
          (held) => held,
        ).pipe(Effect.timeout("2 seconds"));
        yield* advance(5000);
        yield* shows(["evidence:audit.md", "evidence:later.md"]);
      }).pipe(Effect.scoped),
    ),
  ));

test("a host under COLLIE_HOST_REFUSES holds only the archived collections' watch", () =>
  runEffect(
    Effect.gen(function* () {
      const watched = refusingWatch(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* fs
            .watch(rig.stateDir)
            .pipe(Stream.runHead, Effect.timeoutOption("20 millis"), Effect.exit);
        }),
      );
      expect(Exit.isFailure(yield* watched)).toBe(true);
      expect(
        Exit.isSuccess(yield* watched.pipe(Effect.provideService(WatchesCollections, true))),
      ).toBe(true);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_HOST_REFUSES: "true" })),
      ),
    ),
  ));

test("a superseded Run names its successor and the successor names it back, whichever page each is on, until a later line replaces it", () =>
  proves(
    "collie-task-runs-superseded-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Retry the refund import" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const start = (request: string) =>
          door.start({
            project: world.project,
            id: "plain",
            request,
            input: { note: request },
            task,
          });
        const earlier = yield* start("start-earlier");
        const later = yield* start("start-later");
        const pages = Effect.all([
          door.taskRuns({ task, limit: 1 }),
          door.taskRuns({ task, limit: 1, before: later.runId }),
        ]);

        const superseded = yield* door.dispose({
          runId: earlier.runId,
          kind: "superseded",
          ref: later.runId,
          note: "restarted clean",
          request: "dispose-1",
        });
        const [newest, older] = yield* pages;
        expect(
          Arr.map(newest?.runs ?? [], (one) => [one.run, one.takesOverFrom, one.disposition]),
        ).toEqual([[later.runId, [earlier.runId], undefined]]);
        expect(
          Arr.map(older?.runs ?? [], (one) => [one.run, one.takesOverFrom, one.disposition]),
        ).toEqual([
          [
            earlier.runId,
            undefined,
            {
              kind: "superseded",
              ref: later.runId,
              at: superseded.at,
              by: superseded.by,
              note: "restarted clean",
              successor: { run: later.runId },
            },
          ],
        ]);

        yield* door.dispose({
          runId: earlier.runId,
          kind: "merged",
          ref: "cego/collie!43",
          note: null,
          request: "dispose-2",
        });
        const [after, merged] = yield* pages;
        expect(after?.runs[0]?.takesOverFrom).toBeUndefined();
        expect(merged?.runs[0]?.disposition).toMatchObject({
          kind: "merged",
          ref: "cego/collie!43",
        });
        expect(merged?.runs[0]?.disposition?.successor).toBeUndefined();
      }),
    ["plain.workflow.ts"],
  ));

test("a superseded line names as successor only a Run this host has, whatever Run-like words come before it", () =>
  proves(
    "collie-task-runs-phantom-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Retry the refund import" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const start = (request: string) =>
          door.start({
            project: world.project,
            id: "plain",
            request,
            input: { note: request },
            task,
          });
        const earlier = yield* start("start-earlier");
        const stray = yield* start("start-stray");
        const later = yield* start("start-later");
        yield* door.dispose({
          runId: earlier.runId,
          kind: "superseded",
          ref: `run-gone handed it to ${later.runId}`,
          note: null,
          request: "dispose-1",
        });
        yield* door.dispose({
          runId: stray.runId,
          kind: "superseded",
          ref: "run-book updated",
          note: null,
          request: "dispose-2",
        });
        const read = yield* door.taskRuns({ task });
        expect(
          Arr.map(read?.runs ?? [], (one) => [
            one.run,
            one.disposition?.successor,
            one.takesOverFrom,
          ]),
        ).toEqual([
          [later.runId, undefined, [earlier.runId]],
          [stray.runId, undefined, undefined],
          [earlier.runId, { run: later.runId }, undefined],
        ]);
      }),
    ["plain.workflow.ts"],
  ));

test("a successor outside the Task is still named however many other words the Task's lines hold", () =>
  proves(
    "collie-task-runs-many-words-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Retry the refund import" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const start = (request: string, into?: string) =>
          door.start({
            project: world.project,
            id: "plain",
            request,
            input: { note: request },
            ...(into !== undefined && { task: into }),
          });
        const outside = yield* start("start-outside");
        const earlier = yield* start("start-earlier", task);
        const stray = yield* start("start-stray", task);
        yield* door.dispose({
          runId: stray.runId,
          kind: "superseded",
          ref: Arr.join(
            Arr.makeBy(600, (at) => `word-${at}`),
            " ",
          ),
          note: null,
          request: "dispose-1",
        });
        yield* door.dispose({
          runId: earlier.runId,
          kind: "superseded",
          ref: outside.runId,
          note: null,
          request: "dispose-2",
        });
        const read = yield* door.taskRuns({ task });
        expect(Arr.map(read?.runs ?? [], (one) => [one.run, one.disposition?.successor])).toEqual([
          [stray.runId, undefined],
          [earlier.runId, { run: outside.runId }],
        ]);
      }),
    ["plain.workflow.ts"],
  ));

// WARNING: a Task's Dispositions are read from host.db's projection, so the read needs SQL beside the records.
const recordsWithSql = recordsLayer.pipe(
  Layer.provideMerge(storeLayer()),
  Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provide(Reactivity.layer),
);

test("a Task's Runs read every Run's Disposition in one statement, however many Runs it has", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-runs-dispositions-" });
      yield* writeTask({
        id: "task-batch",
        workspace: "w1",
        label: "payments | Retry the refund import",
        cwd: "/payments",
        created_at: "2026-11-30T10:00:00Z",
      });
      const runs = yield* Effect.forEach(["r-a", "r-b", "r-c"], (id, at) =>
        madeRun(dir, { id, task: "task-batch", created: `2026-11-30T10:0${at}:00Z` }),
      );
      yield* Effect.forEach(runs, (run) =>
        recordDisposition(run.dir, {
          at: "2026-12-09T10:00:00Z",
          by: "mk",
          kind: "abandoned",
          ref: "none",
          note: null,
        }),
      );
      let reads = 0;
      let journalReads = 0;
      const read = yield* readTaskRuns({
        installation: "inst-pc",
        machine: "pc",
        runs: Effect.succeed(runs),
        known: () => Effect.succeed([]),
        evidence: () => Effect.succeed([]),
        task: "task-batch",
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            const [text, params] = statement.compile();
            if (
              Str.includes("collie_run_lines")(text) &&
              params.includes("steering/disposition.jsonl")
            ) {
              journalReads++;
            }
            if (Str.includes("collie_run_disposition_latest")(text)) {
              reads++;
            }
            return statement;
          }),
        ),
      );
      expect([journalReads, reads]).toEqual([0, 1]);
      expect(Arr.map(read?.record.runs ?? [], (one) => one.disposition?.kind)).toEqual([
        "abandoned",
        "abandoned",
        "abandoned",
      ]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));

test("a Run whose latest Disposition line does not decode keeps its earlier superseded mark", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-runs-torn-" });
      yield* writeTask({
        id: "task-torn",
        workspace: "w1",
        label: "payments | Retry the refund import",
        cwd: "/payments",
        created_at: "2026-11-30T10:00:00Z",
      });
      const [old, next] = yield* Effect.forEach(["r-old", "r-next"], (id, at) =>
        madeRun(dir, { id, task: "task-torn", created: `2026-11-30T10:0${at}:00Z` }),
      );
      yield* recordDisposition(old!.dir, {
        at: "2026-12-09T10:00:00Z",
        by: "mk",
        kind: "superseded",
        ref: "r-next",
        note: null,
      });
      yield* RunRecords.use((records) =>
        records.append("r-old", "steering/disposition.jsonl", ['{"kind":"withdrawn"}']),
      );
      const read = yield* readTaskRuns({
        installation: "inst-pc",
        machine: "pc",
        runs: Effect.succeed([old!, next!]),
        known: () => Effect.succeed([]),
        evidence: () => Effect.succeed([]),
        task: "task-torn",
      });
      expect(
        Arr.map(read?.record.runs ?? [], (one) => [one.run, one.disposition?.kind ?? null]),
      ).toEqual([
        ["r-next", null],
        ["r-old", "superseded"],
      ]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));

test("a Task's Runs read only each Run's latest Disposition, never its whole history", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-runs-latest-" });
      yield* writeTask({
        id: "task-latest",
        workspace: "w1",
        label: "payments | Retry the refund import",
        cwd: "/payments",
        created_at: "2026-11-30T10:00:00Z",
      });
      const runs = yield* Effect.forEach(["r-a", "r-b"], (id, at) =>
        madeRun(dir, { id, task: "task-latest", created: `2026-11-30T10:0${at}:00Z` }),
      );
      yield* Effect.forEach(runs, (run) =>
        Effect.forEach(["abandoned", "merged"] as const, (kind, at) =>
          recordDisposition(run.dir, {
            at: `2026-12-09T10:0${at}:00Z`,
            by: "mk",
            kind,
            ref: "none",
            note: null,
          }),
        ),
      );
      const { value, whole } = yield* wholeReadsOf(
        "steering/disposition.jsonl",
        readTaskRuns({
          installation: "inst-pc",
          machine: "pc",
          runs: Effect.succeed(runs),
          known: () => Effect.succeed([]),
          evidence: () => Effect.succeed([]),
          task: "task-latest",
        }),
      );
      expect(whole).toEqual([]);
      expect(Arr.map(value?.record.runs ?? [], (one) => one.disposition?.kind)).toEqual([
        "merged",
        "merged",
      ]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));
