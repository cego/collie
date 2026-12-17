import { Database } from "bun:sqlite";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { stopHost, until } from "./support/host";
import { runEffect } from "./support/effect";
import { twoMachines } from "./support/peers";
import { connect, frontDoor, socketOf } from "../src/host";
import { readEnv } from "../src/env";
import { proposeActions } from "../src/lifecycle";
import { managerInbox } from "../src/manager-forward";
import { read as readNews } from "../src/news";
import { act, sendsTo } from "./manager.test-utils";
import { readAudit } from "../src/audit";
import { runDir } from "../src/engine";
import { hostRecords } from "./support/records";
import type { Action } from "../src/actions";
import {
  choiceOn,
  installationOf,
  linked,
  logOf,
  managed,
  taskIn,
} from "./manager-forward.test-utils";

test("an urgent item from a Run on one Machine wakes the Manager of its Project on the other once", () =>
  runEffect(
    twoMachines(
      "collie-fwd-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const { project, terminal } = yield* managed(second, "Payments");
          const run = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: there, id: project }, "1"),
          );
          const [woke] = yield* until(
            () => sendsTo(second.core, terminal),
            (sent) => sent.length === 1,
          );
          expect(woke).toContain(run);
          expect(woke).toContain("q1");
          const door = yield* frontDoor(socketOf(second.world.state));
          const report = yield* until(
            () => door.manager({ project }),
            (said) => said.wakes.length === 1 && said.held.length === 0,
          );
          expect(report.wakes[0]?.delivery).toBe("read");
          expect(yield* sendsTo(second.core, terminal)).toHaveLength(1);
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("an item offered while the link is down is delivered once after it reconnects", () =>
  runEffect(
    twoMachines(
      "collie-fwd-down-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const { project, terminal } = yield* managed(second, "Payments");
          const task = yield* taskIn(first, { installation: there, id: project }, "1");
          yield* stopHost(second.world.state);
          const run = yield* choiceOn(first, task);
          yield* until(
            () => logOf(first),
            (log) => Str.includes(`second did not take News of ${project}`)(log),
          );
          expect(yield* sendsTo(second.core, terminal)).toEqual([]);
          yield* second.cli(["machine", "list"]);
          const [woke] = yield* until(
            () => sendsTo(second.core, terminal),
            (sent) => sent.length === 1,
          );
          expect(woke).toContain(run);
          const door = yield* frontDoor(socketOf(second.world.state));
          yield* until(
            () => door.manager({ project }),
            (said) => said.wakes.length === 1 && said.held.length === 0,
          );
          const settled = (log: string) =>
            Arr.filter(
              Str.split(log, "\n"),
              Str.includes("second is linked: nothing is owed to it"),
            );
          yield* until(
            () => logOf(first),
            (log) => settled(log).length >= 2,
          );
          expect(yield* sendsTo(second.core, terminal)).toHaveLength(1);
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("an item whose Project is kept on its own Machine is not offered over the link", () =>
  runEffect(
    twoMachines(
      "collie-fwd-own-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const here = yield* installationOf(first);
          const away = yield* managed(second, "Payments");
          const home = yield* managed(first, "Ledger");
          const awayRun = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: there, id: away.project }, "away"),
          );
          const homeRun = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: here, id: home.project }, "home"),
          );
          const [awayWoke] = yield* until(
            () => sendsTo(second.core, away.terminal),
            (sent) => sent.length === 1,
          );
          const [homeWoke] = yield* until(
            () => sendsTo(first.core, home.terminal),
            (sent) => sent.length === 1,
          );
          expect(awayWoke).toContain(awayRun);
          expect(awayWoke).not.toContain(homeRun);
          expect(homeWoke).toContain(homeRun);
          expect(homeWoke).not.toContain(awayRun);
          const log = yield* logOf(first);
          expect(log).toContain(`of ${away.project} to second`);
          expect(log).not.toContain(`of ${home.project} to second`);
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("a Manager acting on a Run whose Task its Project keeps on another Machine is judged by that Machine's grants, and refused when it cannot be asked", () =>
  runEffect(
    twoMachines(
      "collie-fwd-grants-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const run = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: there, id: project }, "1"),
          );
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          const acted = (action: Action, request: string) =>
            manager.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));

          const held = yield* acted({ kind: "hold", run }, "m-1");
          expect({ state: held?.state, note: held?.note }).toMatchObject({ state: "applied" });
          yield* act(
            second.world,
            { kind: "manager_set", project, grants: { heal: "ask" } },
            "s-1",
          );
          const asked = yield* acted({ kind: "release", run }, "m-2");
          expect(asked?.state).toBe("skipped");
          expect(asked?.note).toContain("heal");

          yield* stopHost(second.world.state);
          const unreachable = yield* acted({ kind: "release", run }, "m-3");
          expect(unreachable?.state).not.toBe("applied");
          expect(unreachable?.note).toContain("second");
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("an act a Manager carries out on another Machine is logged on the Machine that keeps its Project, and undone back where it ran", () =>
  runEffect(
    twoMachines(
      "collie-fwd-log-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const here = yield* installationOf(first);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const run = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: there, id: project }, "1"),
          );
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          const held = yield* manager.act({
            actions: [{ kind: "hold", run }],
            request: "m-1",
            why: "Waiting on the refunds API.",
          });
          expect(held[0]?.state).toBe("applied");

          const owner = yield* frontDoor(socketOf(second.world.state));
          const [entry] =
            (yield* until(
              () => owner.manager({ project }),
              (report) => (report.log?.count ?? 0) === 1,
            )).log?.entries ?? [];
          expect(entry).toMatchObject({
            act: { kind: "hold", run },
            run,
            ran: here,
            why: "Waiting on the refunds API.",
            undo: { action: { kind: "release", run } },
          });

          const undone = yield* owner.act({
            actions: [{ kind: "manager_undo", project, entry: entry?.id ?? "" }],
            request: "u-1",
          });
          expect({ state: undone[0]?.state, note: undone[0]?.note }).toMatchObject({
            state: "applied",
          });
          const view = yield* (yield* connect(first.world.state)).run({ runId: run });
          expect(view?.controls ?? []).not.toContain("hold");
          const lifted = Arr.filter(
            yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
              hostRecords(
                first.world.state,
                readAudit(runDir(first.world.state, run)).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                ),
              ),
            ),
            (line) => line.operation === "unhold",
          );
          expect(Arr.map(lifted, (line) => [line.actor.origin, line.actor.requestId])).toEqual([
            ["cli", "u-1:0"],
          ]);
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("a remote undo whose owner marker write fails recovers on retry without invoking managerInverse on the remote Machine again", () =>
  runEffect(
    twoMachines(
      "collie-fwd-undo-recover-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const run = yield* choiceOn(
            first,
            yield* taskIn(first, { installation: there, id: project }, "1"),
          );
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          expect(
            (yield* manager.act({ actions: [{ kind: "hold", run }], request: "m-1" }))[0]?.state,
          ).toBe("applied");

          const owner = yield* frontDoor(socketOf(second.world.state));
          const [entry] =
            (yield* until(
              () => owner.manager({ project }),
              (report) => (report.log?.count ?? 0) === 1,
            )).log?.entries ?? [];
          const entryId = entry?.id ?? "";

          using db = new Database(`${second.world.state}/host.db`);
          db.exec("PRAGMA busy_timeout = 5000");
          db.run(
            "CREATE TRIGGER ignore_undo BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
          );

          expect(
            (yield* Effect.exit(
              owner.act({
                actions: [{ kind: "manager_undo", project, entry: entryId }],
                request: "u-1",
              }),
            ))._tag,
          ).toBe("Failure");

          const afterFirst = yield* (yield* connect(first.world.state)).run({ runId: run });
          expect(afterFirst?.controls ?? []).not.toContain("hold");
          expect((yield* act(first.world, { kind: "hold", run }, "re-hold"))?.state).toBe(
            "applied",
          );

          db.run("DROP TRIGGER ignore_undo");

          const recovered = yield* owner.act({
            actions: [{ kind: "manager_undo", project, entry: entryId }],
            request: "u-2",
          });
          expect(recovered[0]?.state).toBe("applied");
          expect((yield* owner.manager({ project })).log?.entries[0]?.undone).toMatchObject({
            by: "cli:u-1:0",
            receipt: { request: "u-1:0", state: "applied" },
          });
          const inbox = yield* readNews(yield* managerInbox(second.world.state, project));
          expect(
            Arr.filter(inbox, (line) => line.kind === "item" && line.key === `undo-${entryId}`),
          ).toHaveLength(1);

          const afterRetry = yield* (yield* connect(first.world.state)).run({ runId: run });
          expect(afterRetry?.controls ?? []).toContain("hold");
          const lifted = Arr.filter(
            yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
              hostRecords(
                first.world.state,
                readAudit(runDir(first.world.state, run)).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                ),
              ),
            ),
            (line) => line.operation === "unhold",
          );
          expect(Arr.map(lifted, (line) => [line.actor.origin, line.actor.requestId])).toEqual([
            ["cli", "u-1:0"],
          ]);

          const repeat = yield* owner.act({
            actions: [{ kind: "manager_undo", project, entry: entryId }],
            request: "u-3",
          });
          expect(repeat[0]?.state).toBe("failed");
          expect(repeat[0]?.note).toContain("already undone");
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("a Manager escalating a Task and Run on another Machine routes to that Machine and logs the escalation on the Project's Machine", () =>
  runEffect(
    twoMachines(
      "collie-fwd-escalate-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const task = yield* taskIn(first, { installation: there, id: project }, "1");
          const run = yield* choiceOn(first, task);
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          const escalated = yield* manager.propose({
            herd: null,
            interpretation: "Needs human approval to stop the remote Run",
            actions: [{ kind: "stop", run }],
            request: "esc-remote-1",
            escalate: task,
            why: "Operator must confirm stopping this Run",
          });
          expect(escalated.ok).toBe(true);
          const owner = yield* frontDoor(socketOf(second.world.state));
          const report = yield* until(
            () => owner.manager({ project }),
            (said) => Arr.some(said.log?.entries ?? [], (entry) => entry.kind === "escalated"),
          );
          expect(
            Arr.some(
              report.log?.entries ?? [],
              (entry) => entry.kind === "escalated" && entry.task === task,
            ),
          ).toBe(true);

          const taskOnSecond = yield* taskIn(second, { installation: there, id: project }, "2");
          const runOnSecond = yield* choiceOn(second, taskOnSecond);
          const routed = yield* proposeActions(
            readEnv(
              { ...first.env, HOME: first.world.home, COLLIE_STATE_DIR: first.world.state },
              first.world.project,
            ),
            {
              door: { origin: "cli" },
              herd: null,
              interpretation: "Route escalation to the Machine owning the Run",
              actions: [{ kind: "stop", run: runOnSecond }],
              request: "esc-routed-1",
              escalate: taskOnSecond,
            },
          );
          expect(routed.ok).toBe(true);
        }),
      ["asks.workflow.ts"],
    ),
  ));
