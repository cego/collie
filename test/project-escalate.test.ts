import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { ProjectView, TaskView, sectionOf } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { escalationsFor } from "../src/proposals";
import type { ProposalLine } from "../src/proposals";
import { epochMs } from "../src/time";
import { stopHost, until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Board = Schema.Struct({ tasks: Schema.Array(TaskView), projects: Schema.Array(ProjectView) });
const Escalated = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});
const boardOf = (world: World) =>
  collie(world, ["board"]).pipe(
    Effect.flatMap(({ envelope }) =>
      Schema.decodeUnknownEffect(Board)(envelope.data).pipe(Effect.orDie),
    ),
  );
const needsOf = (world: World, project: string) =>
  Effect.map(
    boardOf(world),
    (board) =>
      Arr.findFirst(board.projects, (one) => one.id === project).pipe(Option.getOrThrow).needs,
  );
const sectionIn = (world: World, task: string) =>
  Effect.map(boardOf(world), (board) =>
    Option.getOrNull(
      Option.map(
        Arr.findFirst(board.tasks, (one) => one.id === task),
        (card) => ({ section: sectionOf(card), decision: card.decision }),
      ),
    ),
  );
const statusOf = (world: World, run: string) =>
  collie(world, ["run", "show", run]).pipe(
    Effect.flatMap(({ envelope }) =>
      Schema.decodeUnknownEffect(
        Schema.Struct({
          run: Schema.Struct({
            task: Schema.String,
            status: Schema.Struct({ status: Schema.String }),
          }),
        }),
      )(envelope.data),
    ),
    Effect.map(({ run }) => ({ task: run.task, status: run.status.status })),
    Effect.orDie,
  );

test("a destructive choice waits for the operator's yes, counts its Task once, and applies once for the target it named", () =>
  proves(
    "collie-escalate-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const manager = yield* connect(world.state);
        yield* manager.declare({ frontDoor: "chat" });
        // WARNING: undeclared, as an agent's shell or a script reaches the host.
        const agent = yield* connect(world.state);

        const [made] = yield* operator.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const started = yield* collie(world, [
          "run",
          "start",
          "asks",
          "--input",
          "goal=refund twice",
        ]).pipe(
          Effect.flatMap(({ envelope }) =>
            Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(envelope.data),
          ),
          Effect.orDie,
        );
        const run = started.runId;
        const refunds = (yield* statusOf(world, run)).task;
        yield* collie(world, ["task", "file", "--task", refunds, "--project", project]);
        const [queued] = yield* operator.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Retire the legacy refunds ledger",
              project,
            },
          ],
          request: "task-1",
        });
        const ledger = queued?.task ?? "";
        yield* until(
          () => sectionIn(world, refunds),
          (card) => card?.section === "needs-you",
        );

        const decided = yield* manager.act({
          actions: [
            {
              kind: "task_decision" as const,
              task: ledger,
              text: "Key refunds by request id; reversible, so decided here.",
            },
          ],
          request: "decide-1",
        });
        expect(decided[0]?.state).toBe("applied");
        expect((yield* sectionIn(world, ledger))?.section).toBe("queued");
        expect(yield* needsOf(world, project)).toBe(1);

        const [opened] = yield* manager.act({
          actions: [
            {
              kind: "commitment_open" as const,
              project,
              task: refunds,
              text: "Tell the operator once the refunds Run is stopped",
            },
          ],
          request: "open-1",
        });
        expect(opened?.state).toBe("applied");

        const escalate = (task: string, request: string, actions: ReadonlyArray<unknown>) =>
          manager.propose({
            herd: null,
            interpretation: "Destructive and without a backup, so it waits for the operator",
            actions,
            request,
            escalate: task,
          });
        // WARNING: it also stops the refunds Run, which must not make it the refunds Task's decision.
        const retiring = [{ kind: "cleanup" }, { kind: "stop", run }];
        const asked = yield* escalate(ledger, "esc-1", retiring);
        expect(asked.ok).toBe(true);
        expect(yield* escalate(ledger, "esc-1", retiring)).toEqual(asked);
        const retire = (yield* Schema.decodeUnknownEffect(Escalated)(asked.data)).proposal;
        const waiting = yield* sectionIn(world, ledger);
        expect(waiting?.section).toBe("needs-you");
        expect(waiting?.decision).toMatchObject({ kind: "proposal", id: retire.id });

        const tidy = yield* escalate(refunds, "esc-0", [{ kind: "cleanup" }]);
        const tidied = (yield* Schema.decodeUnknownEffect(Escalated)(tidy.data)).proposal;
        expect((yield* sectionIn(world, refunds))?.decision).toMatchObject({
          kind: "proposal",
          id: tidied.id,
        });
        yield* operator.decline({ proposal: tidied.id, hash: tidied.hash, request: "no-0" });
        expect((yield* sectionIn(world, refunds))?.decision).toMatchObject({ kind: "question" });

        const stopping = (request: string) =>
          escalate(refunds, request, [{ kind: "stop", run }]).pipe(
            Effect.flatMap((said) => Schema.decodeUnknownEffect(Escalated)(said.data)),
            Effect.map((said) => said.proposal),
          );
        const stale = yield* stopping("esc-2");
        expect(yield* needsOf(world, project)).toBe(2);
        expect((yield* statusOf(world, run)).status).not.toBe("stopped");

        const unasked = yield* agent
          .confirm({ proposal: stale.id, hash: stale.hash, request: "agent-yes" })
          .pipe(Effect.flip);
        expect(unasked).toMatchObject({ _tag: "ProposalRefused", refused: "operator_only" });

        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.project}/moved.txt`,
          "the tree moved after the escalation\n",
        );
        const moved = yield* operator.confirm({
          proposal: stale.id,
          hash: stale.hash,
          request: "yes-1",
        });
        expect(moved.results).toMatchObject([
          { kind: "stop", state: "skipped", note: "revision_moved" },
        ]);
        expect((yield* statusOf(world, run)).status).not.toBe("stopped");

        const live = yield* stopping("esc-3");
        const crossed = yield* operator
          .confirm({ proposal: live.id, hash: retire.hash, request: "yes-2" })
          .pipe(Effect.flip);
        expect(crossed).toMatchObject({ _tag: "ProposalRefused", refused: "hash_mismatch" });
        const yes = { proposal: live.id, hash: live.hash, request: "yes-3" };
        const applied = yield* operator.confirm(yes);
        expect(applied.results).toMatchObject([{ kind: "stop", state: "applied" }]);

        yield* stopHost(world.state);
        const reconnected = yield* connect(world.state);
        yield* reconnected.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        expect(yield* reconnected.confirm(yes)).toEqual(applied);

        const posts = (yield* reconnected.taskContext({ task: refunds }))?.activity.posts ?? [];
        const answered = Arr.filter(posts, (one) => one.kind === "decision");
        expect(Arr.map(answered, (one) => [one.actor.kind, one.about])).toEqual([
          ["human", [tidied.id]],
          ["human", [stale.id]],
          ["human", [live.id]],
        ]);
        expect(answered[0]?.text).toContain("Declined");
        expect(answered[1]?.text).toContain("not applied");
        expect(answered[2]?.text).toContain("Approved and applied");
        // WARNING: the Manager hears the answer through its open commitment's new posts, with nothing added for it.
        const handover = yield* (yield* frontDoor(socketOf(world.state))).read({
          tool: "collie_handover",
          input: { project },
        });
        expect(handover).toContain(`${answered[2]?.id} decision by`);
        expect(handover).toContain("Approved and applied");
        yield* until(
          () => needsOf(world, project),
          (needs) => needs === 1,
        );

        yield* reconnected.decline({ proposal: retire.id, hash: retire.hash, request: "no-1" });
        expect(yield* needsOf(world, project)).toBe(0);
        expect((yield* sectionIn(world, ledger))?.section).toBe("queued");
        const declined = (yield* reconnected.taskContext({ task: ledger }))?.activity.posts ?? [];
        expect(
          Arr.filter(declined, (one) => one.kind === "decision" && one.about.includes(retire.id)),
        ).toHaveLength(1);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["asks.workflow.ts"],
  ));

test("an escalation outlasts a proposal's expiry and lands on its Task alone", () => {
  const line: ProposalLine = {
    kind: "proposal",
    id: "p-1",
    content_hash: "h",
    interpretation: "drop the ledger",
    targets: [{ run: "run-a" }],
    actions: [{ kind: "stop", run: "run-a" }],
    allowed_now: [],
    created_at: "2026-12-01T09:00:00.000Z",
    expires_at: "2026-12-01T09:30:00.000Z",
    intent_versions: {},
    escalation: { task: "t-ledger", revisions: {} },
    by: "chat:esc-1",
    state: "pending",
  };
  const later = epochMs("2026-12-03T09:00:00.000Z");
  expect(Arr.map(escalationsFor([line], "t-ledger", later), (one) => one.id)).toEqual(["p-1"]);
  expect(escalationsFor([line], "t-other", later)).toEqual([]);
});
