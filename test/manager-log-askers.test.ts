import * as Arr from "effect/Array";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { hostInstallation } from "../src/project";
import { proves } from "./support/world";

import { actAs, doorAs, logOf, managed, trailOf } from "./manager-log.test-utils";

test("a request a Manager of one Project used is refused to the Manager of another, so the second cannot undo the first's hold", () =>
  proves(
    "collie-manager-askers-project-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, task, start } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const run = (yield* start("m-1"))?.run ?? "";
        expect((yield* actAs(manager, { kind: "hold", run }, "held"))?.state).toBe("applied");
        const books =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        yield* actAs(
          human,
          { kind: "task_file", filings: [{ task, project: { installation, id: books } }] },
          "h-f1",
        );
        const other = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: books },
        });
        expect((yield* actAs(other, { kind: "hold", run }, "held"))?.state).not.toBe("applied");
        expect(
          Arr.some((yield* logOf(human, books)).entries, (one) => one.undo !== undefined),
        ).toBe(false);
        expect((yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? []).toContain(
          "hold",
        );
      }),
    ["attended.workflow.ts"],
  ));

test("a control asked under the request of a start being carried out is either refused or logged, never applied unlogged", () =>
  proves(
    "collie-manager-askers-step-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        let finished = false;
        let holds = 0;
        const hold = manager
          .control({ runId: run, control: "hold", set: true, request: "race:0" })
          .pipe(
            Effect.tap(() => Effect.sync(() => (holds += 1))),
            Effect.ignore,
            Effect.andThen(Effect.sleep("5 millis")),
          );
        const [started] = yield* Effect.all(
          [
            start("race").pipe(Effect.ensuring(Effect.sync(() => (finished = true)))),
            hold.pipe(Effect.repeat({ while: () => !finished })),
          ],
          { concurrency: "unbounded" },
        );
        const applied = (started?.state === "applied" ? 1 : 0) + holds;
        expect((yield* logOf(human, project)).count).toBe(1 + applied);
      }),
    ["attended.workflow.ts"],
  ));

test("an act asked again answers what it first answered, after the same request came through a door of its own", () =>
  proves(
    "collie-manager-askers-door-",
    (world, core) =>
      Effect.gen(function* () {
        const { manager, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        const first = yield* actAs(manager, { kind: "hold", run }, "h");
        expect(first?.state).toBe("applied");
        yield* Effect.result(
          manager.control({ runId: run, control: "hold", set: true, request: "h:0" }),
        );
        expect(yield* actAs(manager, { kind: "hold", run }, "h")).toEqual(first);
      }),
    ["attended.workflow.ts"],
  ));

test("an act whose entry could not be kept is not answered as done, and a retry carries it out and keeps its entry", () =>
  proves(
    "collie-manager-askers-durable-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        const db = new Database(`${world.state}/host.db`);
        db.run(
          "CREATE TRIGGER refuse_entry BEFORE INSERT ON collie_manager_log BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        yield* Effect.exit(actAs(manager, { kind: "project_star", project }, "m-s"));
        db.run("DROP TRIGGER refuse_entry");
        db.close();
        expect((yield* actAs(manager, { kind: "project_star", project }, "m-s"))?.state).toBe(
          "applied",
        );
        expect((yield* logOf(human, project)).count).toBe(1);
      }),
    ["attended.workflow.ts"],
  ));

test("a filing another asker already made under the request is answered as refused, not ended", () =>
  proves(
    "collie-manager-askers-filing-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const filing: Action = {
          kind: "task_file",
          filings: [{ task, project: { installation, id: project } }],
        };
        yield* actAs(human, filing, "repeat");
        const answered = yield* Effect.exit(actAs(manager, filing, "repeat"));
        expect(answered._tag).toBe("Success");
        expect(answered._tag === "Success" ? answered.value?.state : undefined).toBe("failed");
      }),
    ["attended.workflow.ts"],
  ));

test("acts carried out before one that is refused in a batch are logged and replayed when the batch is asked again", () =>
  proves(
    "collie-manager-askers-batch-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const filing: Action = {
          kind: "task_file",
          filings: [{ task, project: { installation, id: project } }],
        };
        yield* human.act({
          actions: [{ kind: "project_create", name: "Games" }, filing],
          request: "batch",
        });
        const asked = {
          actions: [{ kind: "project_star", project } as const, filing],
          request: "batch",
        };
        const first = yield* Effect.exit(manager.act(asked));
        expect(first._tag).toBe("Success");
        expect(
          Arr.some(
            (yield* logOf(human, project)).entries,
            (one) => one.act?.kind === "project_star",
          ),
        ).toBe(true);
        const again = yield* manager.act(asked);
        expect(again[0]).toEqual(first._tag === "Success" ? first.value[0] : undefined);
      }),
    ["attended.workflow.ts"],
  ));

test("each act in a batch is dated when it was carried out, not when the batch ended", () =>
  proves(
    "collie-manager-askers-dated-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const done = yield* manager.act({
          actions: [
            { kind: "project_star", project },
            {
              kind: "start",
              workflow: "attended",
              inputs: { work: "refunds" },
              task,
              workspace: world.project,
            },
          ],
          request: "dated",
        });
        const run = done[1]?.run ?? "";
        const startedAt = (yield* trailOf(world.state, run))[0]?.at ?? "";
        const starred = Arr.findFirst(
          (yield* logOf(human, project)).entries,
          (one) => one.act?.kind === "project_star",
        );
        expect(starred._tag === "Some" ? starred.value.at < startedAt : false).toBe(true);
      }),
    ["attended.workflow.ts"],
  ));
