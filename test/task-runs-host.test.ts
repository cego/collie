import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option } from "effect";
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
          const task = yield* newTask({
            cwd: rig.projectDir,
            label: "Read a Run on its host",
            workspace: null,
            herd: null,
          });
          yield* writeTask(task);
          const store = yield* Store;
          yield* store.admit({
            request: "task-runs-1",
            run: "run-local",
            workflow: "plain",
            project: rig.projectDir,
            input: {},
            provenance: {},
            options: {},
            generation: "plain-1",
            execution: "run-local",
            task: task.id,
            parent: null,
          });
          yield* plant(evidenceDir(host.dir(), "run-local"), "audit.md", "# Local audit\n");

          const door = yield* host.door;
          const read = yield* door.taskRuns({ task: task.id });
          expect(
            Arr.map(read?.runs ?? [], ({ run, evidence }) => [
              run,
              Arr.map(evidence, ({ ref }) => ref),
            ]),
          ).toEqual([["run-local", ["evidence:audit.md"]]]);
        }),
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
