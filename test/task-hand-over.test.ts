import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { readAudit } from "../src/audit";
import { connect, frontDoor, socketOf } from "../src/host";
import type { HostClient } from "../src/host";
import { until } from "./support/host";
import { hostRecords } from "./support/records";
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

- [ ] A second refund of one order is refused

### 02 Show the refund

**Repo:** .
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
        ]);
        yield* edit(desk, task, READY, 1);
        const ready = yield* until(
          () => handOverOf(world, task),
          (read) => read?.revision === 2,
        );
        expect(ready).toEqual({ revision: 2, tickets: 2, criteria: 3, missing: [], started: null });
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
