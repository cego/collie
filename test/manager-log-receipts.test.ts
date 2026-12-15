import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { proves } from "./support/world";

import { actAs, logOf, managed } from "./manager-log.test-utils";

test("direct and act retries return the first success even after the Manager loses the grant", () =>
  proves(
    "collie-manager-askers-door-",
    (world, core) =>
      Effect.gen(function* () {
        const { manager, human, project, task } = yield* managed(world, core);
        const start = manager.start({
          project: world.project,
          id: "attended",
          request: "m-1",
          input: { work: "refunds" },
          task,
        });
        const started = yield* start;
        const run = started.runId;
        const reason = "Wait for the API";
        const first = yield* actAs(manager, { kind: "hold", run, reason }, "h");
        expect(first?.state).toBe("applied");
        yield* actAs(human, { kind: "release", run }, "lift");
        yield* actAs(
          human,
          { kind: "manager_set", project, grants: { heal: "ask", start: "ask" } },
          "ask",
        );
        expect(yield* actAs(manager, { kind: "hold", run, reason }, "h")).toEqual(first);
        const hold = { runId: run, control: "hold", set: true, request: "h:0", reason } as const;
        expect(yield* manager.control(hold)).toMatchObject({ applied: true, changed: true });
        expect((yield* Effect.exit(manager.control({ ...hold, reason: "Changed" })))._tag).toBe(
          "Failure",
        );
        expect(yield* start).toEqual(started);
        expect((yield* Effect.exit(manager.control({ ...hold, request: "new" })))._tag).toBe(
          "Failure",
        );
        expect((yield* logOf(human, project)).count).toBe(2);
      }),
    ["attended.workflow.ts"],
  ));

test("a retry after a log write failure keeps the original start and star with both undos", () =>
  proves(
    "collie-manager-askers-durable-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        const db = new Database(`${world.state}/host.db`);
        db.run(
          "CREATE TRIGGER refuse_entry BEFORE INSERT ON collie_manager_log BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        const star = actAs(manager, { kind: "project_star", project }, "m-s");
        expect((yield* Effect.exit(star))._tag).toBe("Failure");
        expect((yield* Effect.exit(start("m-1", { why: "Refunds need attention" })))._tag).toBe(
          "Failure",
        );
        expect((yield* logOf(human, project)).count).toBe(0);
        db.run("DROP TRIGGER refuse_entry");
        db.run(
          "CREATE TRIGGER ignore_entry BEFORE INSERT ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
        );
        expect((yield* Effect.exit(star))._tag).toBe("Failure");
        db.run("DROP TRIGGER ignore_entry");
        db.close();
        const started = yield* start("m-1");
        expect(started?.state).toBe("applied");
        expect((yield* star)?.state).toBe("applied");
        const log = yield* logOf(human, project);
        expect(log.count).toBe(2);
        expect(log.entries).toMatchObject([
          { why: "Refunds need attention", undo: { action: { kind: "stop", run: started?.run } } },
          { undo: { action: { kind: "project_unstar", project } } },
        ]);
      }),
    ["attended.workflow.ts"],
  ));
