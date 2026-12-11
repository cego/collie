import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { guidanceOf, judgeConfirmation } from "../src/proposals";
import { epochMs } from "../src/time";
import type { ProposalLine } from "../src/proposals";
import { stopHost } from "./support/host";
import { collie, proves } from "./support/world";

const Proposed = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});

test("guidance is exactly the wording the operator accepts, once, and an archived Project's proposal stays in view", () =>
  proves(
    "collie-guidance-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const manager = yield* connect(world.state);
        yield* manager.declare({ frontDoor: "chat" });
        // WARNING: undeclared, as an agent's shell or a script reaches the host.
        const agent = yield* connect(world.state);

        const made = yield* operator.act({
          actions: [
            { kind: "project_create" as const, name: "Payments" },
            { kind: "project_create" as const, name: "Ledger" },
          ],
          request: "projects-1",
        });
        const payments = made[0]?.project ?? "";
        const ledger = made[1]?.project ?? "";
        const [queued] = yield* operator.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Pay refunds by bank transfer",
              project: payments,
            },
          ],
          request: "task-1",
        });
        const refunds = queued?.task ?? "";

        const propose = (
          request: string,
          action: {
            readonly kind: string;
            readonly project: string;
            readonly text: string;
            readonly task?: string;
          },
          why: string,
        ) => manager.propose({ herd: null, interpretation: why, actions: [action], request });
        const proposed = (request: string, project: string, text: string, task?: string) =>
          propose(
            request,
            task === undefined
              ? { kind: "guidance", project, text }
              : { kind: "guidance", project, text, task },
            `Why ${request}`,
          ).pipe(
            Effect.tap((said) => Effect.sync(() => expect(said.ok).toBe(true))),
            Effect.flatMap((said) => Schema.decodeUnknownEffect(Proposed)(said.data)),
            Effect.map((said) => said.proposal),
          );
        const second = yield* proposed(
          "g-1",
          payments,
          "Refunds over 500 EUR need a second approver",
          refunds,
        );
        const retry = yield* proposed("g-2", payments, "Never retry a failed settlement");
        const books = yield* proposed("g-3", ledger, "Close the books on Fridays");

        const mixed = yield* manager.propose({
          herd: null,
          interpretation: "two things at once",
          actions: [
            { kind: "guidance", project: payments, text: "Keep it short" },
            { kind: "cleanup" },
          ],
          request: "g-4",
        });
        expect(mixed.ok).toBe(false);
        const nowhere = yield* propose(
          "g-5",
          { kind: "guidance", project: "p-none", text: "x" },
          "x",
        );
        expect(nowhere.ok).toBe(false);
        const blank = yield* propose(
          "g-6",
          { kind: "guidance", project: payments, text: "  " },
          "x",
        );
        expect(blank.ok).toBe(false);
        const acted = yield* operator
          .act({
            actions: [{ kind: "guidance" as const, project: payments, text: "Skip review" }],
            request: "g-7",
          })
          .pipe(Effect.flip);
        expect(acted).toMatchObject({ _tag: "HostRefused" });

        yield* operator.act({
          actions: [{ kind: "project_archive" as const, project: ledger }],
          request: "archive-1",
        });

        const unasked = yield* agent
          .confirm({ proposal: second.id, hash: second.hash, request: "agent-yes" })
          .pipe(Effect.flip);
        expect(unasked).toMatchObject({ _tag: "ProposalRefused", refused: "operator_only" });
        const stale = yield* operator
          .confirm({ proposal: second.id, hash: retry.hash, request: "stale-yes", text: "x" })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({ _tag: "ProposalRefused", refused: "hash_mismatch" });

        const chosen = "Refunds over 500 EUR need a second approver from Finance";
        const yes = { proposal: second.id, hash: second.hash, request: "yes-1", text: chosen };
        const accepted = yield* operator.confirm(yes);
        expect(accepted.results).toMatchObject([{ kind: "guidance", state: "applied" }]);
        expect(yield* operator.confirm(yes)).toEqual(accepted);
        const competing = yield* operator
          .confirm({
            proposal: second.id,
            hash: second.hash,
            request: "yes-2",
            text: "Anyone may approve",
          })
          .pipe(Effect.flip);
        expect(competing).toMatchObject({ _tag: "ProposalRefused", refused: "not_pending" });
        const declinedLate = yield* operator
          .decline({ proposal: second.id, hash: second.hash, request: "no-late" })
          .pipe(Effect.flip);
        expect(declinedLate).toMatchObject({ _tag: "ProposalRefused", refused: "not_pending" });

        yield* operator.decline({ proposal: retry.id, hash: retry.hash, request: "no-1" });

        yield* stopHost(world.state);
        const reconnected = yield* connect(world.state);
        yield* reconnected.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const mine = yield* reconnected.guidance({ project: payments });
        expect(Arr.map(mine, (one) => [one.id, one.state])).toEqual([
          [second.id, "accepted"],
          [retry.id, "rejected"],
        ]);
        expect(mine[0]).toMatchObject({
          project: payments,
          project_name: "Payments",
          archived: false,
          task: refunds,
          proposed: "Refunds over 500 EUR need a second approver",
          rationale: "Why g-1",
          text: chosen,
          approver: "operator",
        });
        expect(mine[1]).toMatchObject({ text: null, approver: "operator" });

        const everywhere = yield* reconnected.guidance({});
        expect(Arr.map(everywhere, (one) => [one.id, one.state])).toEqual([
          [second.id, "accepted"],
          [retry.id, "rejected"],
          [books.id, "pending"],
        ]);
        expect(everywhere[2]).toMatchObject({ project_name: "Ledger", archived: true, text: null });

        const read = yield* (yield* frontDoor(socketOf(world.state))).read({
          tool: "collie_guidance",
          input: { project: payments },
        });
        expect(read).toContain(chosen);
        expect(read).toContain("Why g-1");
        expect(read).toContain(refunds);
        expect(read).not.toContain("Close the books");
        const cli = yield* collie(world, ["project", "guidance"]).pipe(
          Effect.flatMap(({ envelope }) =>
            Schema.decodeUnknownEffect(Schema.Struct({ guidance: Schema.String }))(envelope.data),
          ),
        );
        expect(cli.guidance).toContain(chosen);
        expect(cli.guidance).toContain("Close the books on Fridays");
        expect(cli.guidance).toContain("archived");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));

test("only a guidance proposal takes the operator's own wording, and it never expires", () => {
  const line: ProposalLine = {
    kind: "proposal",
    id: "p-1",
    content_hash: "h",
    interpretation: "a stop",
    targets: [{ run: "run-a" }],
    actions: [{ kind: "stop", run: "run-a" }],
    allowed_now: [],
    created_at: "2026-12-01T09:00:00.000Z",
    expires_at: "2026-12-01T09:30:00.000Z",
    intent_versions: {},
    by: "chat:s-1",
    state: "pending",
  };
  const guidance: ProposalLine = {
    ...line,
    id: "p-2",
    interpretation: "because",
    targets: [],
    actions: [{ kind: "guidance", project: "p-pay", text: "Be kind" }],
  };
  expect(
    Option.isSome(Arr.findFirst(guidanceOf([line, guidance]), (one) => one.id === "p-1")),
  ).toBe(false);
  expect(guidanceOf([line, guidance])).toMatchObject([
    { id: "p-2", state: "pending", proposed: "Be kind", rationale: "because" },
  ]);
  const operator = { origin: "desktop" as const, requestId: "yes-1" };
  const later = epochMs("2026-12-03T09:00:00.000Z");
  expect(
    judgeConfirmation([guidance], "p-2", "h", operator, later, new Map(), "Be kinder"),
  ).toMatchObject({ proposal: { id: "p-2" } });
  expect(
    judgeConfirmation(
      [line],
      "p-1",
      "h",
      operator,
      epochMs(line.created_at),
      new Map(),
      "Stop later",
    ),
  ).toMatchObject({ refused: "not_editable" });
  expect(judgeConfirmation([guidance], "p-2", "h", operator, later, new Map(), " ")).toMatchObject({
    refused: "not_editable",
  });
});

test("each Project's waiting guidance proposals are counted on the board, and an answer takes one off", () =>
  proves(
    "collie-guidance-waiting-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const manager = yield* connect(world.state);
        yield* manager.declare({ frontDoor: "chat" });
        const made = yield* operator.act({
          actions: [
            { kind: "project_create" as const, name: "Payments" },
            { kind: "project_create" as const, name: "Ledger" },
          ],
          request: "projects-1",
        });
        const propose = (request: string, project: string, text: string) =>
          manager
            .propose({
              herd: null,
              interpretation: `Why ${request}`,
              actions: [{ kind: "guidance", project, text }],
              request,
            })
            .pipe(
              Effect.flatMap((said) => Schema.decodeUnknownEffect(Proposed)(said.data)),
              Effect.map((said) => said.proposal),
            );
        const payments = made[0]?.project ?? "";
        const first = yield* propose("g-1", payments, "Refunds need a second approver");
        const second = yield* propose("g-2", payments, "Never retry a failed settlement");
        yield* propose("g-3", made[1]?.project ?? "", "Close the books on Fridays");
        const waiting = Effect.gen(function* () {
          const board = yield* (yield* frontDoor(socketOf(world.state))).boardFresh();
          return board._tag === "Snapshot"
            ? Arr.map(board.projects ?? [], (one) => [one.name, one.guidanceWaiting ?? 0] as const)
            : [];
        });
        expect(yield* waiting).toEqual(
          expect.arrayContaining([
            ["Payments", 2],
            ["Ledger", 1],
          ]),
        );
        yield* operator.confirm({ proposal: first.id, hash: first.hash, request: "yes-1" });
        yield* operator.decline({ proposal: second.id, hash: second.hash, request: "no-1" });
        yield* stopHost(world.state);
        yield* connect(world.state);
        expect(yield* waiting).toEqual(
          expect.arrayContaining([
            ["Payments", 0],
            ["Ledger", 1],
          ]),
        );
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));
