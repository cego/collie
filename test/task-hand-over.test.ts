import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Schema } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { readAudit } from "../src/audit";
import { connect, frontDoor, socketOf } from "../src/host";
import type { HostClient } from "../src/host";
import { until } from "./support/host";
import type { ProposalRecord } from "../src/proposals";
import { openDecisionsOn, readinessKeeper, withHandOvers } from "../src/task-hand-over";
import { epochMs } from "../src/time";
import { hostRecords, issued, registeredAt } from "./support/records";
import { runEffect } from "./support/effect";
import { storeLayer } from "../src/store";
import { TaskContext, taskContextLayer } from "../src/task-context";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const UNREADY = `# Refund a duplicate charge once

## Objective

A repeated refund request refunds once.

## Done when

A second refund of one order leaves it refunded once.

## Tickets

### 01 Refuse a replay

**Repo:** .
**Domain:** backend

### 02 Show the refund

- [ ] The order's history shows one refund
`;

const READY = `# Refund a duplicate charge once

## Objective

A repeated refund request refunds once.

## Done when

A second refund of one order leaves it refunded once.

## Tickets

### 01 Refuse a replay

**Repo:** .
**Domain:** backend

- [ ] A second refund of one order is refused

### 02 Show the refund

**Repo:** .
**Domain:** frontend
**Blocked by:** 1

- [ ] The order's history shows one refund
- [ ] The refund's amount is the order's
`;

const cardOf = (world: World, task: string) =>
  Effect.flatMap(frontDoor(socketOf(world.state)), (door) => door.boardFresh()).pipe(
    Effect.map((board) =>
      board._tag === "Snapshot"
        ? Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === task))
        : null,
    ),
    Effect.orDie,
  );
const handOverOf = (world: World, task: string) =>
  Effect.map(cardOf(world, task), (card) => card?.handOver ?? null);

const human = (world: World) =>
  Effect.gen(function* () {
    const desk = yield* connect(world.state);
    yield* desk.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
    return desk;
  });
const queued = (door: HostClient, instruction: string) =>
  Effect.map(
    door.act({ actions: [{ kind: "create_task" as const, instruction }], request: instruction }),
    ([made]) => made?.task ?? "",
  );
const edit = (door: HostClient, task: string, text: string, base: number) =>
  door.act({
    actions: [{ kind: "task_edit_spec" as const, task, text, base_revision: base }],
    request: `${task}-spec-${base}`,
  });
const handOver = (
  door: HostClient,
  request: string,
  asked: { task: string; revision: number; workflow?: string; workspace?: string },
) => door.act({ actions: [{ kind: "task_start" as const, ...asked }], request });

const proposal = (
  id: string,
  waiting: Pick<ProposalRecord, "targets" | "actions"> &
    Partial<Pick<ProposalRecord, "escalation">>,
) => {
  const returned: ProposalRecord = {
    kind: "proposal",
    id,
    content_hash: id,
    interpretation: id,
    allowed_now: [],
    created_at: "2026-12-11T00:00:00.000Z",
    expires_at: "2026-12-11T01:00:00.000Z",
    intent_versions: {},
    by: "chat",
    state: "pending",
    ...waiting,
  };
  return returned;
};

test("open decisions on a Task count its Runs' questions, each Proposal waiting on its Runs once and its other escalations, but not its own hand-over", () => {
  const now = epochMs("2026-12-11T00:30:00.000Z");
  const asked = { name: "build", prompt: "Build it?", options: [] };
  const runs = [
    { id: "run-a", asking: [asked, asked] },
    { id: "run-b", asking: [] },
  ];
  const note = { kind: "task_post" as const, task: "task-1", text: "Ship it" };
  const lines = [
    proposal("hand-over", {
      targets: [],
      actions: [{ kind: "task_start", task: "task-1", revision: 1 }],
      escalation: { task: "task-1", revisions: {} },
    }),
    proposal("escalated", {
      targets: [],
      actions: [note],
      escalation: { task: "task-1", revisions: {} },
    }),
    proposal("both-runs", { targets: [{ run: "run-a" }, { run: "run-b" }], actions: [note] }),
    proposal("elsewhere", { targets: [{ run: "run-z" }], actions: [note] }),
    proposal("other-task", {
      targets: [],
      actions: [note],
      escalation: { task: "task-2", revisions: {} },
    }),
  ];
  expect(openDecisionsOn(lines, "task-1", runs, now)).toBe(4);
  expect(openDecisionsOn(lines.slice(0, 1), "task-1", [], now)).toBe(0);
});

test("the board's readiness read asks no SQL for a Task whose context mark has not moved, and one batch for those that have", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-readiness-kept-" });
      const store = storeLayer(dir).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: `${dir}/host.db` })),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const context = yield* TaskContext;
        const kept = readinessKeeper();
        const board = (marks: ReadonlyArray<{ readonly task: string; readonly seq: number }>) =>
          issued(kept(marks, context.readinessOf));
        const cold = yield* board([
          { task: "task-a", seq: 0 },
          { task: "task-b", seq: 0 },
        ]);
        expect(cold.statements).toBe(2);
        expect(cold.value("task-a")).toEqual({ spec: null, challenges: 0 });
        const warm = yield* board([
          { task: "task-a", seq: 0 },
          { task: "task-b", seq: 0 },
        ]);
        expect(warm.statements).toBe(0);

        yield* context.append({
          task: "task-a",
          revision: 1,
          at: "2026-12-11T00:00:00.000Z",
          actor: "mk",
          rationale: null,
          text: READY,
          tickets: [],
          source: null,
          digest: "d-1",
        });
        const moved = yield* board([
          { task: "task-a", seq: 1 },
          { task: "task-b", seq: 0 },
        ]);
        expect(moved.statements).toBe(2);
        expect(moved.value("task-a")?.spec?.revision).toBe(1);
        expect(moved.value("task-b")).toEqual({ spec: null, challenges: 0 });
      }).pipe(Effect.provide(taskContextLayer.pipe(Layer.provideMerge(store))));
    }),
  ));

test("the board's hand-over step reads its proposals from the build, so a warm board asks no SQL for it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-hand-overs-" });
      const store = storeLayer(dir).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: `${dir}/host.db` })),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const context = yield* TaskContext;
        const kept = readinessKeeper();
        const escalated = proposal("escalated", {
          targets: [],
          actions: [{ kind: "task_post", task: "task-a", text: "Ship it" }],
          escalation: { task: "task-a", revisions: {} },
        });
        const board = () =>
          issued(
            withHandOvers({
              stateDir: dir,
              views: [
                { id: "task-a", runs: [], queued: true, contextSeq: 0 },
                { id: "task-b", runs: [], queued: false },
              ],
              run: () => undefined,
              proposals: [escalated],
              now: epochMs("2026-12-11T00:30:00.000Z"),
              kept,
              readinessOf: context.readinessOf,
            }),
          );
        const cold = yield* board();
        expect(cold.statements).toBe(2);
        expect(Arr.map(cold.value, (view) => view.handOver?.missing ?? null)).toEqual([
          ["no spec yet", "1 open decision on the Task"],
          null,
        ]);
        expect((yield* board()).statements).toBe(0);
      }).pipe(Effect.provide(taskContextLayer.pipe(Layer.provideMerge(store))));
    }),
  ));

test("a Task's hand-over names a ticket with no criteria and one naming no repository until a revision fixes both, and a Task with no spec has none yet", () =>
  proves(
    "collie-hand-over-ready-",
    (world) =>
      Effect.gen(function* () {
        const desk = yield* human(world);
        const task = yield* queued(desk, "Refund a duplicate charge once");
        const bare = yield* queued(desk, "Write the release notes");
        yield* edit(desk, task, UNREADY, 0);
        const unready = yield* until(
          () => handOverOf(world, task),
          (read) => read?.revision === 1,
        );
        expect(unready?.missing).toEqual([
          'ticket 1 "Refuse a replay" has no acceptance criteria',
          'ticket 2 "Show the refund" names no repository',
          'ticket 2 "Show the refund" names no domain',
        ]);
        const badDomainSpec = Str.replace("**Domain:** frontend", "**Domain:** mobile")(READY);
        yield* edit(desk, task, badDomainSpec, 1);
        const badDomain = yield* until(
          () => handOverOf(world, task),
          (read) => read?.revision === 2,
        );
        expect(badDomain?.missing).toEqual([
          'ticket 2 "Show the refund" names an unrecognized domain "mobile" (expected one of frontend, design, backend, devops, performance, general)',
        ]);
        yield* edit(desk, task, READY, 2);
        const ready = yield* until(
          () => handOverOf(world, task),
          (read) => read?.revision === 3,
        );
        expect(ready).toEqual({ revision: 3, tickets: 2, criteria: 3, missing: [], started: null });
        expect(yield* handOverOf(world, bare)).toEqual({
          revision: 0,
          tickets: 0,
          criteria: 0,
          missing: ["no spec yet"],
          started: null,
        });
      }),
    [],
  ));

test("a human's task_start writes the revision out in the Task's folder and starts implement into the Task from it; its open Decision holds the hand-over until answered", () =>
  proves(
    "collie-hand-over-start-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const desk = yield* human(world);
        const task = yield* queued(desk, "Refund a duplicate charge once");
        yield* edit(desk, task, READY, 0);
        const [done] = yield* handOver(desk, "hand-1", {
          task,
          revision: 1,
          workspace: world.project,
        });
        expect(done?.state).toBe("applied");
        const started = yield* until(
          () => handOverOf(world, task),
          (read) => read?.started !== null && read?.started !== undefined,
        );
        const runId = started?.started ?? "";
        const run = yield* desk.run({ runId });
        expect(run?.workflow).toBe("implement");
        expect(run?.task).toBe(task);
        const plan = String(run?.input.plan);
        expect(plan).toStartWith(`${world.state}/task-chats/${task}/`);
        expect(yield* fs.readFileString(`${plan}/SPEC.md`)).toContain("## Objective");
        expect((yield* fs.readDirectory(`${plan}/issues`)).sort()).toEqual([
          "01-refuse-a-replay.md",
          "02-show-the-refund.md",
        ]);
        const second = yield* fs.readFileString(`${plan}/issues/02-show-the-refund.md`);
        expect(second).toContain("**Repo:** .");
        expect(second).toContain("**Domain:** frontend");
        expect(second).toContain("**Blocked by:** 1");
        expect(second).toContain("- [ ] The refund's amount is the order's");

        const asking = yield* until(
          () => handOverOf(world, task),
          (read) => (read?.missing.length ?? 0) > 0,
        );
        expect(asking?.missing).toEqual(["1 open decision on the Task"]);
        const [answered] = yield* desk.act({
          actions: [{ kind: "answer" as const, run: runId, choiceId: "build", answer: "yes" }],
          request: "answer-1",
        });
        expect(answered?.state).toBe("applied");
        const clear = yield* until(
          () => handOverOf(world, task),
          (read) => read?.missing.length === 0,
        );
        expect(clear?.started).toBe(runId);
      }),
    ["hand-over.workflow.ts"],
  ));

test("collie task start refuses a superseded revision, a plan with anything missing and a Workflow with no work source, and starts nothing", () =>
  proves(
    "collie-hand-over-refused-",
    (world) =>
      Effect.gen(function* () {
        const desk = yield* human(world);
        const task = yield* queued(desk, "Refund a duplicate charge once");
        yield* edit(desk, task, UNREADY, 0);
        const start = (...args: ReadonlyArray<string>) =>
          collie(world, ["--workspace", world.project, "task", "start", task, ...args]);

        const unready = yield* start("--revision", "1");
        expect(unready.envelope.error?.code).toBe("invalid_input");
        expect(unready.envelope.error?.message).toContain(
          'ticket 1 "Refuse a replay" has no acceptance criteria',
        );

        yield* edit(desk, task, READY, 1);
        const stale = yield* start("--revision", "1");
        expect(stale.envelope.error?.code).toBe("invalid_input");
        expect(stale.envelope.error?.message).toContain("revision 2");

        const sourceless = yield* start("--revision", "2", "--workflow", "asks");
        expect(sourceless.envelope.error?.code).toBe("invalid_input");
        expect(sourceless.envelope.error?.message).toContain("work source");

        expect((yield* handOverOf(world, task))?.started).toBeNull();
        expect((yield* cardOf(world, task))?.runs ?? []).toEqual([]);
      }),
    ["hand-over.workflow.ts", "asks.workflow.ts"],
  ));

test("a chat's task_start without the human's words waits as a Proposal on the Task that only a human's yes for the current revision starts", () =>
  proves(
    "collie-hand-over-agent-",
    (world) =>
      Effect.gen(function* () {
        const desk = yield* human(world);
        const agent = yield* connect(world.state);
        yield* agent.declare({ frontDoor: "chat" });
        const task = yield* queued(desk, "Refund a duplicate charge once");
        yield* edit(desk, task, READY, 0);
        yield* handOver(agent, "agent-1", { task, revision: 1, workspace: world.project });
        const card = yield* until(
          () => cardOf(world, task),
          (read) => read?.decision?.kind === "proposal",
        );
        const proposal = {
          proposal: card?.decision?.id ?? "",
          hash: card?.decision?.kind === "proposal" ? card.decision.hash : "",
        };
        expect(card?.handOver).toMatchObject({ missing: [], started: null });

        const refused = yield* agent
          .confirm({ ...proposal, request: "agent-yes" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "ProposalRefused", refused: "operator_only" });
        expect((yield* handOverOf(world, task))?.started).toBeNull();

        const yes = yield* desk.confirm({ ...proposal, request: "yes-1" });
        expect(yes.results).toMatchObject([{ kind: "task_start", state: "applied" }]);
        const started = yield* until(
          () => handOverOf(world, task),
          (read) => (read?.started ?? null) !== null,
        );
        expect((yield* desk.run({ runId: started?.started ?? "" }))?.task).toBe(task);

        const later = yield* queued(desk, "Show refunds in the order history");
        yield* edit(desk, later, READY, 0);
        yield* handOver(agent, "agent-2", { task: later, revision: 1, workspace: world.project });
        const waiting = yield* until(
          () => cardOf(world, later),
          (read) => read?.decision?.kind === "proposal",
        );
        yield* edit(desk, later, Str.replace("once", "only once")(READY), 1);
        const moved = yield* desk.confirm({
          proposal: waiting?.decision?.id ?? "",
          hash: waiting?.decision?.kind === "proposal" ? waiting.decision.hash : "",
          request: "yes-2",
        });
        expect(moved.results).toMatchObject([{ kind: "task_start", state: "failed" }]);
        expect(moved.results[0]?.note).toContain("revision 2");
        expect((yield* handOverOf(world, later))?.started).toBeNull();
      }),
    ["hand-over.workflow.ts"],
  ));

test("an agent's task_start through the agent door waits as a Proposal on the Task and starts no Run", () =>
  proves(
    "collie-hand-over-agent-door-",
    (world) =>
      Effect.gen(function* () {
        const desk = yield* human(world);
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.home}/outputs.json`,
          '[{"verdict":"done"}]',
        );
        const asking = yield* desk.start({
          project: world.project,
          id: "attended",
          request: "attended-1",
          input: { work: "refunds" },
        });
        yield* until(
          () => desk.run({ runId: asking.runId }),
          (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
        );
        const builder = Option.getOrThrow(
          Arr.findFirst(yield* registeredAt(world.state), (entry) => entry.runId === asking.runId),
        ).agent;
        const agent = yield* connect(world.state);
        yield* agent.declare({ frontDoor: "agent", from: { run: asking.runId, agent: builder } });

        const task = yield* queued(desk, "Refund a duplicate charge once");
        yield* edit(desk, task, READY, 0);
        const [done] = yield* handOver(agent, "agent-door-1", {
          task,
          revision: 1,
          workspace: world.project,
        });
        expect(done?.note).toContain("waiting for a human's yes");
        const card = yield* until(
          () => cardOf(world, task),
          (read) => read?.decision?.kind === "proposal",
        );
        expect(card?.handOver).toMatchObject({ missing: [], started: null });
        expect(card?.runs ?? []).toEqual([]);
      }),
    ["hand-over.workflow.ts", "attended.workflow.ts"],
  ));

test("collie task start hands the current revision over and answers with the started Run, recorded as the CLI", () =>
  proves(
    "collie-hand-over-cli-",
    (world) =>
      Effect.gen(function* () {
        const desk = yield* human(world);
        const task = yield* queued(desk, "Refund a duplicate charge once");
        yield* edit(desk, task, READY, 0);
        const started = yield* collie(world, [
          "--workspace",
          world.project,
          "task",
          "start",
          task,
          "--request-id",
          "cli-hand",
        ]);
        expect(started.envelope.ok).toBe(true);
        const data = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ task: Schema.String, revision: Schema.Finite, run: Schema.String }),
        )(started.envelope.data).pipe(Effect.orDie);
        expect(data).toMatchObject({ task, revision: 1 });
        expect((yield* desk.run({ runId: data.run }))?.task).toBe(task);
        const line = Arr.findFirst(
          yield* hostRecords(
            world.state,
            readAudit(world.state).pipe(
              Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
            ),
          ),
          (one) => one.operation === "task_start" && one.request === "cli-hand:0",
        );
        expect(Option.getOrNull(line)?.actor.origin).toStartWith("cli");
      }),
    ["hand-over.workflow.ts"],
  ));
