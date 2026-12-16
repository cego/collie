import { Database } from "bun:sqlite";
import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { connect } from "../src/host";
import { managerInbox } from "../src/manager-forward";
import { read as readNews } from "../src/news";
import { hostInstallation } from "../src/project";
import { stopHost } from "./support/host";
import { proves } from "./support/world";
import { projectsDrawn } from "./manager.test-utils";

import { actAs, doorAs, logOf, managed } from "./manager-log.test-utils";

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

test("a star whose claim rejects both writes stays reserved across cleanup and host restart", () =>
  proves(
    "collie-manager-claim-unsettled-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, hostEnv } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER no_update BEFORE UPDATE ON collie_manager_claims BEGIN SELECT RAISE(IGNORE); END",
        );
        db.run(
          "CREATE TRIGGER no_replacement BEFORE INSERT ON collie_manager_claims WHEN NEW.result IS NOT NULL BEGIN SELECT RAISE(IGNORE); END",
        );
        const star = { kind: "project_star", project } as const;
        expect((yield* Effect.exit(actAs(manager, star, "same", { why: "Refunds" })))._tag).toBe(
          "Failure",
        );
        yield* drawn((one) => one?.starred === true, project);
        yield* actAs(human, { kind: "project_unstar", project }, "human");
        yield* drawn((one) => one?.starred === false, project);
        db.run("DROP TRIGGER no_update");
        db.run("DROP TRIGGER no_replacement");
        expect((yield* actAs(manager, { kind: "project_unstar", project }, "same"))?.state).toBe(
          "skipped",
        );
        yield* stopHost(world.state);
        yield* connect(world.state, { hostEnv });
        const again = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation: (yield* hostInstallation(world.state)) ?? "", id: project },
        });
        expect((yield* actAs(again, star, "same"))?.state).toBe("applied");
        expect((yield* logOf(again, project)).entries).toMatchObject([
          { why: "Refunds", undo: { action: { kind: "project_unstar" } } },
        ]);
        const after = yield* projectsDrawn(world);
        expect((yield* after((one) => one !== undefined, project))?.starred).toBe(false);
      }),
    ["attended.workflow.ts"],
  ));

test("when even the pending receipt is lost, a restart cannot repeat an executed act", () =>
  proves(
    "collie-manager-claim-lost-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, hostEnv } = yield* managed(world, core);
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER no_result BEFORE UPDATE OF result ON collie_manager_claims BEGIN SELECT RAISE(IGNORE); END",
        );
        db.run(
          "CREATE TRIGGER no_pending BEFORE INSERT ON collie_manager_pending BEGIN SELECT RAISE(IGNORE); END",
        );
        const star = { kind: "project_star", project } as const;
        const unstar = { kind: "project_unstar", project } as const;
        expect((yield* Effect.exit(actAs(manager, star, "live", { why: "Refunds" })))._tag).toBe(
          "Failure",
        );
        expect((yield* Effect.exit(actAs(manager, unstar, "lost")))._tag).toBe("Failure");
        const drawn = yield* projectsDrawn(world);
        yield* drawn((one) => one?.starred === false, project);
        db.run("DROP TRIGGER no_result");
        db.run("DROP TRIGGER no_pending");
        expect((yield* actAs(manager, star, "live"))?.state).toBe("applied");
        expect((yield* logOf(human, project)).entries).toMatchObject([{ why: "Refunds" }]);
        const recovered = yield* drawn((one) => one?.manager?.log?.count === 1, project);
        expect(recovered?.starred).toBe(false);
        yield* actAs(human, star, "manual");
        yield* stopHost(world.state);
        yield* connect(world.state, { hostEnv });
        const again = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation: (yield* hostInstallation(world.state)) ?? "", id: project },
        });
        const reply = yield* actAs(again, unstar, "lost");
        expect(reply?.state).toBe("skipped");
        expect(reply?.note).toContain("unknown");
        const after = yield* projectsDrawn(world);
        expect((yield* after((one) => one !== undefined, project))?.starred).toBe(true);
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

test("the host cannot acknowledge an undo when SQLite ignores its marker", () =>
  proves(
    "collie-manager-undo-missed-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        yield* actAs(manager, { kind: "project_star", project }, "m-s");
        const starred = (yield* logOf(human, project)).entries[0]!;
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_undo BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
        );
        const undo = actAs(human, { kind: "manager_undo", project, entry: starred.id }, "h-u");
        expect((yield* Effect.exit(undo))._tag).toBe("Failure");
        expect((yield* logOf(human, project)).entries).toEqual([starred]);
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

test("an unused fresh reservation stays recoverable when SQLite ignores or rejects its cleanup delete", () =>
  proves(
    "collie-manager-release-unused-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, project, start } = yield* managed(world, core);
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "ask" } }, "ask");
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_delete BEFORE DELETE ON collie_manager_claims BEGIN SELECT RAISE(IGNORE); END",
        );
        expect((yield* Effect.exit(start("u-ignore")))._tag).toBe("Failure");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "own" } }, "own-1");
        expect((yield* Effect.exit(start("u-ignore")))._tag).toBe("Failure");
        expect((yield* logOf(human, project)).count).toBe(0);
        db.run("DROP TRIGGER ignore_delete");

        yield* actAs(human, { kind: "manager_set", project, grants: { start: "ask" } }, "ask-2");
        db.run(
          "CREATE TRIGGER abort_delete BEFORE DELETE ON collie_manager_claims BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect((yield* Effect.exit(start("u-abort")))._tag).toBe("Failure");
        db.run("DROP TRIGGER abort_delete");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "own" } }, "own-2");

        expect((yield* start("u-ignore"))?.state).toBe("applied");
        expect((yield* start("u-abort"))?.state).toBe("applied");
        expect((yield* logOf(human, project)).count).toBe(2);
      }),
    ["attended.workflow.ts"],
  ));

test("an unused retry reservation stays recoverable when SQLite ignores or rejects its cleanup update", () =>
  proves(
    "collie-manager-release-retry-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const askStart = (request: string) =>
          actAs(
            manager,
            { kind: "start", workflow: "missing", inputs: {}, task, workspace: world.project },
            request,
          );
        expect((yield* askStart("r-ignore"))?.state).toBe("failed");
        expect((yield* askStart("r-abort"))?.state).toBe("failed");

        yield* actAs(human, { kind: "manager_set", project, grants: { start: "ask" } }, "ask");
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_release BEFORE UPDATE ON collie_manager_claims WHEN NEW.holder = '' BEGIN SELECT RAISE(IGNORE); END",
        );
        expect((yield* Effect.exit(askStart("r-ignore")))._tag).toBe("Failure");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "own" } }, "own-1");
        expect((yield* Effect.exit(askStart("r-ignore")))._tag).toBe("Failure");
        db.run("DROP TRIGGER ignore_release");

        const reused = yield* actAs(manager, { kind: "project_star", project }, "r-ignore");
        expect(reused?.state).toBe("skipped");
        expect(reused?.note).toContain("r-ignore:0");
        expect(reused?.note).not.toContain("unknown");
        expect((yield* askStart("r-ignore"))?.state).toBe("failed");

        yield* actAs(human, { kind: "manager_set", project, grants: { start: "ask" } }, "ask-2");
        db.run(
          "CREATE TRIGGER abort_release BEFORE UPDATE ON collie_manager_claims WHEN NEW.holder = '' BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect((yield* Effect.exit(askStart("r-abort")))._tag).toBe("Failure");
        db.run("DROP TRIGGER abort_release");
        yield* actAs(human, { kind: "manager_set", project, grants: { start: "own" } }, "own-2");

        expect((yield* askStart("r-abort"))?.state).toBe("failed");
      }),
    ["attended.workflow.ts"],
  ));

test("a local undo whose marker update is ignored recovers across host restart without re-running the inverse", () =>
  proves(
    "collie-manager-undo-restart-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, hostEnv } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        yield* actAs(manager, { kind: "project_star", project }, "m-s");
        yield* drawn((one) => one?.starred === true, project);
        const starred = (yield* logOf(human, project)).entries[0]!;

        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_undo BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
        );
        expect(
          (yield* Effect.exit(
            actAs(human, { kind: "manager_undo", project, entry: starred.id }, "h-u1"),
          ))._tag,
        ).toBe("Failure");
        yield* drawn((one) => one?.starred === false, project);
        expect((yield* logOf(human, project)).entries).toEqual([starred]);

        yield* actAs(human, { kind: "project_star", project }, "h-re");
        yield* drawn((one) => one?.starred === true, project);
        db.run("DROP TRIGGER ignore_undo");

        yield* stopHost(world.state);
        yield* connect(world.state, { hostEnv });
        const again = yield* doorAs(world, { frontDoor: "desktop" });

        const recovered = yield* actAs(
          again,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u2",
        );
        expect(recovered?.state).toBe("applied");

        const after = yield* projectsDrawn(world);
        expect((yield* after((one) => one !== undefined, project))?.starred).toBe(true);
        expect((yield* logOf(again, project)).entries[0]?.undone).toMatchObject({
          by: "human:h-u1:0",
          receipt: { request: "h-u1:0", state: "applied" },
        });
        const inbox = yield* readNews(yield* managerInbox(world.state, project));
        expect(
          Arr.filter(inbox, (line) => line.kind === "item" && line.key === `undo-${starred.id}`),
        ).toHaveLength(1);

        const repeat = yield* actAs(
          again,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u3",
        );
        expect(repeat?.state).toBe("failed");
        expect(repeat?.note).toContain("already undone");
      }),
    ["attended.workflow.ts"],
  ));

test("a local undo recovers on the same host when all SQLite writes were blocked", () =>
  proves(
    "collie-manager-undo-blocked-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        yield* actAs(manager, { kind: "project_star", project }, "m-s");
        yield* drawn((one) => one?.starred === true, project);
        const starred = (yield* logOf(human, project)).entries[0]!;

        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER abort_undo BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        db.run(
          "CREATE TRIGGER abort_pending_undo BEFORE INSERT ON collie_manager_pending_undos BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect(
          (yield* Effect.exit(
            actAs(human, { kind: "manager_undo", project, entry: starred.id }, "h-u1"),
          ))._tag,
        ).toBe("Failure");
        yield* drawn((one) => one?.starred === false, project);
        expect((yield* logOf(human, project)).entries).toEqual([starred]);

        yield* actAs(human, { kind: "project_star", project }, "h-re");
        yield* drawn((one) => one?.starred === true, project);
        db.run("DROP TRIGGER abort_undo");
        db.run("DROP TRIGGER abort_pending_undo");

        const recovered = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u2",
        );
        expect(recovered?.state).toBe("applied");
        expect((yield* drawn((one) => one !== undefined, project))?.starred).toBe(true);
        expect((yield* logOf(human, project)).entries[0]?.undone).toMatchObject({
          by: "human:h-u1:0",
          receipt: { request: "h-u1:0", state: "applied" },
        });
        const inbox = yield* readNews(yield* managerInbox(world.state, project));
        expect(
          Arr.filter(inbox, (line) => line.kind === "item" && line.key === `undo-${starred.id}`),
        ).toHaveLength(1);

        const repeat = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u3",
        );
        expect(repeat?.state).toBe("failed");
        expect(repeat?.note).toContain("already undone");
      }),
    ["attended.workflow.ts"],
  ));

test("an undo that wrote its marker but failed to write the Manager notice recovers on retry", () =>
  proves(
    "collie-manager-undo-notice-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { human, manager, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        yield* actAs(manager, { kind: "project_star", project }, "m-s");
        yield* drawn((one) => one?.starred === true, project);
        const starred = (yield* logOf(human, project)).entries[0]!;

        const inboxPath = yield* managerInbox(world.state, project);
        yield* fs.remove(inboxPath, { force: true }).pipe(Effect.orDie);
        yield* fs.makeDirectory(inboxPath, { recursive: true }).pipe(Effect.orDie);

        expect(
          (yield* Effect.exit(
            actAs(human, { kind: "manager_undo", project, entry: starred.id }, "h-u1"),
          ))._tag,
        ).toBe("Failure");
        yield* drawn((one) => one?.starred === false, project);
        expect((yield* logOf(human, project)).entries[0]?.undone).toMatchObject({
          by: "human:h-u1:0",
          receipt: { request: "h-u1:0", state: "applied" },
        });

        yield* actAs(human, { kind: "project_star", project }, "h-re");
        yield* drawn((one) => one?.starred === true, project);
        yield* fs.remove(inboxPath, { recursive: true, force: true }).pipe(Effect.orDie);

        const recovered = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u2",
        );
        expect(recovered?.state).toBe("applied");
        expect((yield* drawn((one) => one !== undefined, project))?.starred).toBe(true);
        const inbox = yield* readNews(inboxPath);
        expect(
          Arr.filter(inbox, (line) => line.kind === "item" && line.key === `undo-${starred.id}`),
        ).toHaveLength(1);

        const repeat = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: starred.id },
          "h-u3",
        );
        expect(repeat?.state).toBe("failed");
        expect(repeat?.note).toContain("already undone");
      }),
    ["attended.workflow.ts"],
  ));
