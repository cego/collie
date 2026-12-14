import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { stopHost, until } from "./support/host";
import { runEffect } from "./support/effect";
import { twoMachines } from "./support/peers";
import type { Side } from "./support/peers";
import { connect, frontDoor, socketOf } from "../src/host";
import { act, sendsTo } from "./manager.test-utils";
import { readAudit } from "../src/audit";
import { runDir } from "../src/engine";
import { hostRecords } from "./support/records";
import type { Action } from "../src/actions";

const Started = Schema.Struct({ runId: Schema.String });

const installationOf = (side: Side) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${side.world.state}/installation`),
  ).pipe(Effect.map(Str.trim), Effect.orDie);

const logOf = (side: Side) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${side.world.state}/host.log`),
  ).pipe(Effect.orElseSucceed(() => ""));

const managed = (side: Side, name: string) =>
  Effect.gen(function* () {
    const project =
      (yield* act(side.world, { kind: "project_create", name }, `p-${name}`))?.project ?? "";
    const terminal = `collie-manager-${project}`;
    side.core.reportedOnly([terminal]);
    yield* act(side.world, { kind: "manager_open", project }, `open-${name}`);
    yield* side.core.report(terminal, "idle");
    return { project, terminal };
  });

const choiceOn = (side: Side, task: string) =>
  Effect.gen(function* () {
    const started = yield* side.cli([
      "run",
      "start",
      "asks",
      "--task",
      task,
      "--input",
      "goal=refunds",
    ]);
    expect(started.envelope.error).toBeUndefined();
    const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
      Effect.orDie,
    );
    return runId;
  });

const taskIn = (
  side: Side,
  project: { readonly installation: string; readonly id: string },
  n: string,
) =>
  Effect.gen(function* () {
    const task =
      (yield* act(side.world, { kind: "create_task", instruction: `Refunds ${n}` }, `t-${n}`))
        ?.task ?? "";
    const filed = yield* act(
      side.world,
      { kind: "task_file", filings: [{ task, project }] },
      `f-${n}`,
    );
    expect(filed?.state).toBe("applied");
    return task;
  });

const linked = (first: Side, second: Side) =>
  Effect.gen(function* () {
    yield* second.cli(["machine", "list"]);
    yield* first.lists([second]);
    expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
    return yield* installationOf(second);
  });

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

test("an act logged while its Project's Machine is away reaches that Machine's log once the link is back", () =>
  runEffect(
    twoMachines(
      "collie-fwd-log-down-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const here = yield* installationOf(first);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const task = yield* taskIn(first, { installation: there, id: project }, "1");
          yield* stopHost(second.world.state);
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          const decided = yield* manager.act({
            actions: [{ kind: "task_decision", task, text: "Refunds wait for the API." }],
            request: "m-1",
          });
          expect(decided[0]?.state).toBe("applied");
          yield* until(
            () => logOf(first),
            (log) => Str.includes("second did not take m-1:0")(log),
          );
          yield* second.cli(["machine", "list"]);
          const owner = yield* frontDoor(socketOf(second.world.state));
          const report = yield* until(
            () => owner.manager({ project }),
            (said) => (said.log?.count ?? 0) === 1,
          );
          expect(report.log?.entries[0]).toMatchObject({
            act: { kind: "task_decision", task },
            ran: here,
          });
        }),
      ["asks.workflow.ts"],
    ),
  ));
