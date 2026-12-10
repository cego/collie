import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Option } from "effect";
import { ProviderReaders } from "../src/artefacts";
import type { ProviderReader } from "../src/artefacts";
import { evidenceDir } from "../src/engine";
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

const taskWithRun = (project: string, run: string) =>
  Effect.gen(function* () {
    const task = yield* newTask({ cwd: project, label: run, workspace: null, herd: null });
    yield* writeTask(task);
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
      task: task.id,
      parent: null,
    });
    return task.id;
  });

test("the Task Runs front door reads its own registry without a socket", () =>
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
          yield* plant(evidenceDir(host.dir(), "run-local"), "audit.md", "# Local audit\n");

          const door = yield* host.door;
          const read = yield* door.taskRuns({ task });
          expect(
            Arr.map(read?.runs ?? [], ({ run, evidence }) => [
              run,
              Arr.map(evidence, ({ ref }) => ref),
            ]),
          ).toEqual([["run-local", ["evidence:audit.md"]]]);
        }).pipe(Effect.scoped),
      );
    }),
  ));

const tasksAtProvider = (runs: ReadonlyArray<string>, together: boolean) =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const first = yield* Deferred.make<void>();
          const all = yield* Deferred.make<void>();
          const entered = new Set<string | null>();
          const reader: ProviderReader = ({ resource }) =>
            Effect.gen(function* () {
              entered.add(resource);
              yield* Deferred.succeed(first, undefined);
              if (entered.size === runs.length) {
                yield* Deferred.succeed(all, undefined);
              }
              if (together) {
                yield* Deferred.await(all);
              } else if (resource === runs[0]) {
                return yield* Effect.never;
              }
              return { version: `observed-${resource}`, url: null, created: null, updated: null };
            });
          const door = yield* host.door.pipe(
            Effect.provideService(ProviderReaders, new Map([["acme", reader]])),
          );
          const tasks = yield* Effect.forEach(runs, (run) =>
            Effect.gen(function* () {
              const task = yield* taskWithRun(rig.projectDir, run);
              yield* door.artefactRegister({
                runId: run,
                request: `register-${run}`,
                provider: { name: "acme", resource: run },
              });
              return task;
            }),
          );
          const held = together
            ? undefined
            : yield* door.taskRuns({ task: tasks[0]! }).pipe(Effect.forkScoped);
          if (held !== undefined) {
            const started = yield* Deferred.await(first).pipe(Effect.timeoutOption("95 millis"));
            expect(Option.isSome(started)).toBe(true);
          }
          const read = yield* Effect.forEach(
            together ? tasks : Arr.drop(tasks, 1),
            (task) => door.taskRuns({ task }),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkScoped);
          const ready = yield* Deferred.await(all).pipe(Effect.timeoutOption("95 millis"));
          expect({ entered, ready: Option.isSome(ready) }).toEqual({
            entered: new Set(runs),
            ready: true,
          });
          expect(Arr.flatMap(yield* Fiber.join(read), (page) => page?.runs ?? [])).toEqual(
            Arr.map(together ? runs : Arr.drop(runs, 1), (run) =>
              expect.objectContaining({
                run,
                evidence: [
                  expect.objectContaining({
                    provider: expect.objectContaining({ version: `observed-${run}` }),
                  }),
                ],
              }),
            ),
          );
          if (held !== undefined) {
            expect(held.pollUnsafe()).toBeUndefined();
            yield* Fiber.interrupt(held);
          }
        }).pipe(Effect.scoped),
      );
    }),
  );

test("taskRuns for another Task answers while one Run's provider is held", () =>
  tasksAtProvider(["run-held", "run-other"], false));

test("six taskRuns answer after one shared provider barrier", () =>
  tasksAtProvider(["run-a", "run-b", "run-c", "run-d", "run-e", "run-f"], true));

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
