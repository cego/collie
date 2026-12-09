import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Option } from "effect";
import { Artefacts, ProviderReaders } from "../src/artefacts";
import { evidenceDir, Registry } from "../src/engine";
import { factsOfView } from "../src/runs";
import type { ProviderReader } from "../src/artefacts";
import { frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { stringifyJson } from "../src/json";
import { Store } from "../src/store";
import { newTask, writeTask } from "../src/task";
import { Database } from "bun:sqlite";
import { runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { collie, proves } from "./support/world";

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
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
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
      );
    }),
  ));

test("taskRuns answers without reading a Run's provider", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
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
      );
    }),
  ));

test("a Task with 20 recorded Runs is listed in under 200 ms", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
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
      );
    }),
  ));

test("a Task's Runs come newest first, paged, each on its installation with its own evidence, same names kept apart", () =>
  proves(
    "collie-task-runs-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const installation = yield* hostInstallation(world.state);
        expect(installation).not.toBeNull();
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Handle duplicate refunds" }],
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
        const plan = yield* start("start-plan");
        const review = yield* start("start-review");
        yield* plant(evidenceDir(world.state, plan.runId), "audit.md", "# Plan's audit\n");
        yield* plant(`${world.state}/runs/${plan.runId}/plan`, "SPEC.md", "# Refund replay plan\n");
        yield* plant(
          evidenceDir(world.state, review.runId),
          "audit.md",
          "# Ledger retention audit\n",
        );
        yield* door.artefacts({ runId: plan.runId, refresh: true });
        yield* door.artefacts({ runId: review.runId, refresh: true });

        const checkout = `${world.state}/worktrees/ledger`;
        // WARNING: the host keeps its Runs in memory, so the checkout is written while it is down.
        yield* stopHost(world.state);
        const db = new Database(`${world.state}/host.db`);
        db.query("UPDATE collie_runs SET checkout = ? WHERE run = ?").run(
          stringifyJson({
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
          review.runId,
        );
        db.close();
        yield* collie(world, ["board"]);
        const again = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);

        const read = yield* again.taskRuns({ task });
        expect(Arr.map(read?.runs ?? [], (one) => one.run)).toEqual([review.runId, plan.runId]);
        expect(Arr.map(read?.runs ?? [], (one) => one.checkout)).toEqual([checkout, undefined]);
        expect(read?.older).toBe(0);
        for (const one of read?.runs ?? []) {
          expect(one.installation).toBe(installation ?? "");
          expect(one.workflow).toBe("plain");
          expect(one.unavailable).toBeNull();
        }
        const audits = Arr.flatMap(read?.runs ?? [], (one) =>
          Arr.filter(one.evidence, (item) => item.ref === "evidence:audit.md"),
        );
        expect(Arr.map(audits, (item) => item.run)).toEqual([review.runId, plan.runId]);
        expect(audits[0]?.digest).not.toBe(audits[1]?.digest);
        const planned = Option.getOrUndefined(
          Arr.findFirst(read?.runs[1]?.evidence ?? [], (item) => item.ref === "plan:SPEC.md"),
        );
        expect(planned?.role).toBe("plan");
        expect(planned?.revision).toBe(1);

        const first = yield* again.taskRuns({ task, limit: 1 });
        expect(Arr.map(first?.runs ?? [], (one) => one.run)).toEqual([review.runId]);
        expect(first?.older).toBe(1);
        const next = yield* again.taskRuns({ task, limit: 1, before: review.runId });
        expect(Arr.map(next?.runs ?? [], (one) => one.run)).toEqual([plan.runId]);
        expect(next?.older).toBe(0);

        expect(yield* again.taskRuns({ task: "no-such-task" })).toBeNull();
      }),
    ["plain.workflow.ts"],
  ));
