import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { proves } from "./support/world";
import { projectsDrawn } from "./manager.test-utils";

import { actAs, logOf, managed } from "./manager-log.test-utils";

const hostDb = (state: string) => {
  const db = new Database(`${state}/host.db`);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
};

test("a refused retry of a failed start keeps its request reserved for that start", () =>
  proves(
    "collie-manager-retry-refused-",
    (world, core) =>
      Effect.gen(function* () {
        const { manager, human, project, task } = yield* managed(world, core);
        const start = actAs(
          manager,
          { kind: "start", workflow: "missing", inputs: {}, task, workspace: world.project },
          "same",
        );
        const star = actAs(manager, { kind: "project_star", project }, "same");
        expect((yield* start)?.state).toBe("failed");
        expect((yield* star)?.state).toBe("skipped");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "ask" } }, "ask");
        expect((yield* start)?.note).toContain("grant");
        expect((yield* star)?.state).toBe("skipped");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "own" } }, "own");
        expect((yield* start)?.state).toBe("failed");
        expect((yield* logOf(human, project)).entries).toMatchObject([
          { act: { kind: "start" }, receipt: { request: "same:0", state: "failed" } },
        ]);
      }),
    ["attended.workflow.ts"],
  ));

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

test("a batch missing its second claim leaves both acts for a retry", () =>
  proves(
    "collie-manager-claim-missing-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER skip_last BEFORE INSERT ON collie_manager_claims WHEN NEW.request = 'batch:1' BEGIN SELECT RAISE(IGNORE); END",
        );
        const batch = manager.act({
          request: "batch",
          actions: [
            { kind: "project_star", project },
            { kind: "project_unstar", project },
          ],
        });
        expect((yield* Effect.exit(batch))._tag).toBe("Failure");
        expect((yield* logOf(human, project)).count).toBe(0);
        db.run("DROP TRIGGER skip_last");
        expect(yield* batch).toMatchObject([{ state: "applied" }, { state: "applied" }]);
        expect((yield* logOf(human, project)).entries).toMatchObject([
          { undo: { action: { kind: "project_star" } } },
          { undo: { action: { kind: "project_unstar" } } },
        ]);
      }),
    ["attended.workflow.ts"],
  ));

test("an ignored claim update cannot acknowledge a star or let a retry reverse a human's unstar", () =>
  proves(
    "collie-manager-claim-ignored-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_claim BEFORE UPDATE ON collie_manager_claims BEGIN SELECT RAISE(IGNORE); END",
        );
        const star = actAs(manager, { kind: "project_star", project }, "m-s");
        expect((yield* Effect.exit(star))._tag).toBe("Failure");
        yield* drawn((one) => one?.starred === true, project);
        expect((yield* logOf(human, project)).count).toBe(0);
        yield* actAs(human, { kind: "project_unstar", project }, "h-u");
        yield* drawn((one) => one?.starred === false, project);
        expect((yield* Effect.exit(star))._tag).toBe("Failure");
        db.run("DROP TRIGGER ignore_claim");
        expect((yield* star)?.state).toBe("applied");
        const after = yield* drawn((one) => one?.manager?.log?.count === 1, project);
        expect(after?.starred).toBe(false);
        expect((yield* logOf(human, project)).entries).toMatchObject([
          {
            receipt: { request: "m-s:0", state: "applied" },
            undo: { action: { kind: "project_unstar" } },
          },
        ]);
      }),
    ["attended.workflow.ts"],
  ));

test("a retry after a log write failure keeps the original start and star with both undos", () =>
  proves(
    "collie-manager-askers-durable-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        using db = hostDb(world.state);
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
