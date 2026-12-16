import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import { act, capabilitiesOn, projectSourcesOn } from "../desktop/src/bun/machine";
import type { Door } from "../desktop/src/bun/machine";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import { ActionFailed } from "../desktop/src/shared/flock";
import type { DesktopAction } from "../desktop/src/shared/flock";
import { ActionSchema } from "../src/actions";
import { FrontDoorRpcs } from "../src/board-model";
import type { ActionResult, StepResult } from "../src/board-model";

const machine = { profile: "vm", name: "vm-mk" };

type Called = Extract<
  RpcGroup.Rpcs<typeof FrontDoorRpcs>,
  { readonly _tag: "act" | "invoke" | "confirm" }
>;
const Calls = RpcGroup.make(
  ...Arr.filter(
    [...FrontDoorRpcs.requests.values()],
    (rpc): rpc is Called => rpc._tag === "act" || rpc._tag === "invoke" || rpc._tag === "confirm",
  ),
);

const sent = (
  action: DesktopAction,
  result: ActionResult,
  request = "send-1",
  carried: ReadonlyArray<StepResult> = [],
) =>
  Effect.gen(function* () {
    const decoded: Array<unknown> = [];
    const invoked: Array<unknown> = [];
    const confirmed: Array<unknown> = [];
    const said = yield* Effect.gen(function* () {
      const desktop = yield* RpcTest.makeClient(Calls);
      // WARNING: Desktop's `act`, `invoke` and `confirm` are the only calls these actions make.
      return yield* act({ machine, desktop: desktop as never }, request, action);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Calls.toLayer({
          act: ({ actions }) =>
            Schema.decodeUnknownEffect(Schema.Array(ActionSchema))(actions).pipe(
              Effect.orDie,
              Effect.map((each) => {
                decoded.push(...each);
                return [result];
              }),
            ),
          invoke: (payload) =>
            Effect.sync(() => {
              invoked.push(payload);
              return { runId: "r-2", registration: "g", execution: "e", fresh: true };
            }),
          confirm: (payload) =>
            Effect.sync(() => {
              confirmed.push(payload);
              return { proposal: payload.proposal, results: carried };
            }),
        }),
      ),
    );
    return { said, decoded, invoked, confirmed };
  });

const applied = { kind: "deliver", state: "applied", note: "plan-2" };

test("review comments reach the chosen agent word for word as one delivery, at any length", () =>
  Effect.runPromise(
    Effect.forEach(
      [
        "1. the plan's `SPEC.md`\n> x\n\nWhy?",
        `${pipe_("é", Str.repeat(5000))}\n  kept as typed  `,
      ],
      (text) =>
        Effect.gen(function* () {
          const { said, decoded } = yield* sent(
            { _tag: "Deliver", runId: "r-1", agent: "plan-2", text },
            applied,
          );
          expect(said).toBe("plan-2");
          expect(decoded).toEqual([
            { kind: "deliver", run: "r-1", agent: "plan-2", text, mode: "now" },
          ]);
        }),
    ),
  ));

test("review comments to a role, or to the agent at work, name only who they are for", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const toRole = yield* sent(
        { _tag: "Deliver", runId: "r-1", to: "planner", text: "Why?" },
        applied,
      );
      expect(toRole.decoded).toEqual([
        { kind: "deliver", run: "r-1", to: "planner", text: "Why?", mode: "now" },
      ]);
      const atWork = yield* sent({ _tag: "Deliver", runId: "r-1", text: "Why?" }, applied);
      expect(atWork.decoded).toEqual([{ kind: "deliver", run: "r-1", text: "Why?", mode: "now" }]);
    }),
  ));

test("plan comments carry the plan mark to the host, so it records what was sent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { decoded } = yield* sent(
        { _tag: "Deliver", runId: "r-1", agent: "plan-2", text: "Why?", plan: true },
        applied,
      );
      expect(decoded).toEqual([
        { kind: "deliver", run: "r-1", agent: "plan-2", text: "Why?", mode: "now", plan: true },
      ]);
    }),
  ));

test("a note on a step still names its step", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { decoded } = yield* sent(
        { _tag: "Deliver", runId: "r-1", step: "build", text: "and the tests" },
        applied,
      );
      expect(decoded).toEqual([
        { kind: "deliver", run: "r-1", step: "build", text: "and the tests", mode: "now" },
      ]);
    }),
  ));

test("a delivery the host did not apply fails in the host's words, under its request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const failed = yield* sent(
        { _tag: "Deliver", runId: "r-1", agent: "plan-1", text: "x" },
        {
          kind: "deliver",
          state: "failed",
          note: "r-1 is finished; start a follow-up with `collie run followup r-1`",
        },
        "send-2",
      ).pipe(Effect.flip);
      expect(failed).toEqual(
        new ActionFailed({
          request: "send-2",
          reason: "r-1 is finished; start a follow-up with `collie run followup r-1`",
          refused: true,
        }),
      );
    }),
  ));

test("a request its host's call cannot carry is said with what failed where, under its request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const failed = yield* sent(
        {
          _tag: "Invoke",
          runId: "r-1",
          offer: "o-1",
          // WARNING: a value no JSON holds, as Deliver's absent step once was.
          input: { left: undefined as never },
        },
        applied,
        "send-3",
      ).pipe(Effect.flip);
      expect(failed).toEqual(
        new ActionFailed({
          request: "send-3",
          reason: `The call to vm-mk did not fit its schema: Expected JSON value at ["input"]["left"]`,
        }),
      );
    }),
  ));

test("a Release taken at a reviewed head reaches its host with that head, under its request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, invoked } = yield* sent(
        { _tag: "Invoke", runId: "r-1", offer: "release", input: {}, head: "abc123" },
        applied,
        "release-abc123",
      );
      expect(said).toBe("Started r-2");
      expect(invoked).toEqual([
        { runId: "r-1", offer: "release", input: {}, head: "abc123", request: "release-abc123" },
      ]);
    }),
  ));

test("a Task post from the Overview reaches its host as the operator's words on that Task", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const text = "Refund the duplicate,\nnot the original.";
      const { said, decoded } = yield* sent(
        { _tag: "TaskPost", task: "t-1", text },
        { kind: "task_post", state: "applied", note: "post-1" },
      );
      expect(said).toBe("Posted");
      expect(decoded).toEqual([{ kind: "task_post", task: "t-1", text }]);
    }),
  ));

test("an About save reaches its host as the edited description on the revision it opened on", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const text = "# Payments\n\nRefunds settle in 3 days.";
      const { decoded } = yield* sent(
        { _tag: "ProjectDescribe", project: "pay", text, base: 2 },
        { kind: "project_describe", state: "applied", note: "revision 3" },
      );
      expect(decoded).toEqual([{ kind: "project_describe", project: "pay", text, base: 2 }]);
    }),
  ));

test("About's Remove and its Undo reach the host as the Project artefact's removal and restore", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const removed = yield* sent(
        { _tag: "ProjectArtefactRemove", project: "pay", id: "a1" },
        { kind: "project_artefact_remove", state: "applied", note: "removed" },
      );
      expect(removed.decoded).toEqual([
        { kind: "project_artefact_remove", project: "pay", id: "a1" },
      ]);
      const restored = yield* sent(
        { _tag: "ProjectArtefactRestore", project: "pay", id: "a1" },
        { kind: "project_artefact_restore", state: "applied", note: "restored" },
      );
      expect(restored.decoded).toEqual([
        { kind: "project_artefact_restore", project: "pay", id: "a1" },
      ]);
    }),
  ));

test("Repository… and Link Linear reach the host as the Project's repository, cleared with null, and its Linear link", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const set = yield* sent(
        { _tag: "ProjectSetRepository", project: "pay", repository: "github.com/cego/payments" },
        { kind: "project_set_repository", state: "applied", note: "set" },
      );
      expect(set.decoded).toEqual([
        { kind: "project_set_repository", project: "pay", repository: "github.com/cego/payments" },
      ]);
      const cleared = yield* sent(
        { _tag: "ProjectSetRepository", project: "pay", repository: null },
        { kind: "project_set_repository", state: "applied", note: "cleared" },
      );
      expect(cleared.decoded).toEqual([
        { kind: "project_set_repository", project: "pay", repository: null },
      ]);
      const linked = yield* sent(
        {
          _tag: "ProjectLinkLinear",
          project: "pay",
          linear: "https://linear.app/cego/project/pay-1a2b",
        },
        { kind: "project_link_linear", state: "applied", note: "linked" },
      );
      expect(linked.decoded).toEqual([
        {
          kind: "project_link_linear",
          project: "pay",
          linear: "https://linear.app/cego/project/pay-1a2b",
        },
      ]);
    }),
  ));

test("New shared branch reaches the host as project_shared_branch with its name, and a branch only when one was given", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const named = yield* sent(
        { _tag: "ProjectSharedBranch", project: "pay", name: "Checkout v2" },
        { kind: "project_shared_branch", state: "applied", note: "named" },
      );
      expect(named.decoded).toEqual([
        { kind: "project_shared_branch", project: "pay", name: "Checkout v2" },
      ]);
      const branched = yield* sent(
        { _tag: "ProjectSharedBranch", project: "pay", name: "Checkout v2", branch: "team/co" },
        { kind: "project_shared_branch", state: "applied", note: "named" },
      );
      expect(branched.decoded).toEqual([
        { kind: "project_shared_branch", project: "pay", name: "Checkout v2", branch: "team/co" },
      ]);
    }),
  ));

test("Create and move and Not now reach the host as project_create with the suggestion's key and its dismissal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* sent(
        { _tag: "ProjectCreate", name: "Content", suggestion: "repo:gitlab.com/spilnu/content" },
        { kind: "project_create", state: "applied", note: 'project-c1 "Content"' },
      );
      expect(created.decoded).toEqual([
        { kind: "project_create", name: "Content", suggestion: "repo:gitlab.com/spilnu/content" },
      ]);
      const dismissed = yield* sent(
        { _tag: "ProjectSuggestionDismiss", key: "repo:gitlab.com/spilnu/content" },
        { kind: "project_suggestion_dismiss", state: "applied", note: "no longer suggested" },
      );
      expect(dismissed.decoded).toEqual([
        { kind: "project_suggestion_dismiss", key: "repo:gitlab.com/spilnu/content" },
      ]);
    }),
  ));

test("New Project's Create reaches the host as one project_create with its fields and the README source", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fields = {
        name: "Ledger",
        repository: "github.com/cego/ledger",
        linear: "https://linear.app/cego/project/ledger-1a2b",
        description: "# Ledger\n\nBooks every payment.",
        source: "readme:github.com/cego/ledger",
      };
      const created = yield* sent(
        { _tag: "ProjectCreate", ...fields },
        { kind: "project_create", state: "applied", note: 'project-l1 "Ledger"' },
      );
      expect(created.decoded).toEqual([{ kind: "project_create", ...fields }]);
      const suggested = yield* sent(
        {
          _tag: "ProjectCreate",
          name: "Content",
          suggestion: "repo:gitlab.com/spilnu/content",
          description: "Edited by hand",
        },
        { kind: "project_create", state: "applied", note: 'project-c1 "Content"' },
      );
      expect(suggested.decoded).toEqual([
        {
          kind: "project_create",
          name: "Content",
          suggestion: "repo:gitlab.com/spilnu/content",
          description: "Edited by hand",
        },
      ]);
    }),
  ));

test("New Project reads the README of the repository chosen, with no Project yet", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Parameters<Door["projectDescriptionSources"]>[0]> = [];
      const fake: Partial<Door> = {
        // WARNING: a README read never asks to discard the reply.
        projectDescriptionSources: ((payload: Parameters<Door["projectDescriptionSources"]>[0]) =>
          Effect.sync(() => {
            asked.push(payload);
            return { sources: [] };
          })) as Door["projectDescriptionSources"],
      };
      // WARNING: a README read calls only `projectDescriptionSources`.
      const desktop = fake as Door;
      yield* projectSourcesOn({ machine, desktop }, { repository: "github.com/cego/ledger" });
      yield* projectSourcesOn({ machine, desktop }, { project: "project-pay" });
      expect(asked).toEqual([{ repository: "github.com/cego/ledger" }, { project: "project-pay" }]);
    }),
  ));

test("New Task on a backlog row reaches the host as the intake of its issue into the Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const linear = yield* sent(
        { _tag: "LinearIntake", issue: "PAY-12", project: "project-pay" },
        { kind: "linear_intake", state: "applied", note: "PAY-12 is taken in as Task t-9" },
      );
      expect(linear.decoded).toEqual([
        { kind: "linear_intake", issue: "PAY-12", project: "project-pay" },
      ]);
      expect(linear.said).toBe("PAY-12 is taken in as Task t-9");
      const issue = yield* sent(
        { _tag: "IssueIntake", issue: "#12", project: "project-pay" },
        { kind: "issue_intake", state: "applied", note: "#12 is taken in as Task t-10" },
      );
      expect(issue.decoded).toEqual([
        { kind: "issue_intake", issue: "#12", project: "project-pay" },
      ]);
    }),
  ));

test("the Project Manager tab's Wake now, settings, Back to default and Rotate now reach the host as its manager actions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const told = yield* sent(
        { _tag: "ManagerTell", project: "pay" },
        { kind: "manager_tell", state: "applied", note: "woken" },
      );
      expect(told.decoded).toEqual([{ kind: "manager_tell", project: "pay" }]);
      const set = yield* sent(
        { _tag: "ManagerSet", project: "pay", agent: "codex/gpt-6.2-sol", default: false },
        { kind: "manager_set", state: "applied", note: "set" },
      );
      expect(set.decoded).toEqual([
        { kind: "manager_set", project: "pay", agent: "codex/gpt-6.2-sol" },
      ]);
      const back = yield* sent(
        { _tag: "ManagerSet", project: "pay", default: true },
        { kind: "manager_set", state: "applied", note: "back to the default" },
      );
      expect(back.decoded).toEqual([{ kind: "manager_set", project: "pay", default: true }]);
      const dropped = yield* sent(
        { _tag: "ManagerSet", project: "pay", effort: null },
        { kind: "manager_set", state: "applied", note: "set" },
      );
      expect(dropped.decoded).toEqual([{ kind: "manager_set", project: "pay", effort: null }]);
      const wake = yield* sent(
        { _tag: "ManagerSet", project: "pay", wake: { checkIn: "30m", quiet: null } },
        { kind: "manager_set", state: "applied", note: "set" },
      );
      expect(wake.decoded).toEqual([
        { kind: "manager_set", project: "pay", wake: { checkIn: "30m", quiet: null } },
      ]);
      const rotated = yield* sent(
        { _tag: "ManagerRotate", project: "pay" },
        { kind: "manager_rotate", state: "applied", note: "rotating" },
      );
      expect(rotated.decoded).toEqual([{ kind: "manager_rotate", project: "pay" }]);
    }),
  ));

test("Move on the Done row confirms with the unticked issues left out, and Undo moves an issue back", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const move = yield* sent(
        { _tag: "Confirm", proposal: "p-1", hash: "h-1", skip: [1] },
        { kind: "confirm", state: "applied", note: "" },
      );
      expect(move.confirmed).toEqual([
        { proposal: "p-1", hash: "h-1", request: "send-1", skip: [1] },
      ]);
      const back = yield* sent(
        { _tag: "LinearMoveBack", issue: "PAY-12" },
        { kind: "linear_move_back", state: "applied", note: "PAY-12 is back in In Review" },
      );
      expect(back.decoded).toEqual([{ kind: "linear_move_back", issue: "PAY-12" }]);
      expect(back.said).toBe("PAY-12 is back in In Review");
    }),
  ));

test("a Move Linear did not carry out fails naming each issue not moved, but not an issue left out on purpose", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const step: (index: number, state: string, note: string) => StepResult = (
        index,
        state,
        note,
      ) => ({
        index,
        kind: "linear_complete",
        state,
        note,
        run: null,
      });
      const failed = yield* sent(
        { _tag: "Confirm", proposal: "p-1", hash: "h-1", skip: [1] },
        applied,
        "send-1",
        [
          step(
            0,
            "failed",
            "PAY-1: Invalid scope. Fix: give this Machine's Linear key write access",
          ),
          step(1, "skipped", "left as it is"),
          step(2, "skipped", "PAY-3 is already Done in Linear"),
          step(3, "applied", "moved PAY-4 from Todo to Done in Linear"),
        ],
      ).pipe(Effect.flip);
      expect(failed).toMatchObject({
        reason:
          "PAY-1: Invalid scope. Fix: give this Machine's Linear key write access; PAY-3 is already Done in Linear",
      });
      const left = yield* sent(
        { _tag: "Confirm", proposal: "p-1", hash: "h-1", skip: [1] },
        applied,
        "send-2",
        [step(0, "applied", "moved PAY-1"), step(1, "skipped", "left as it is")],
      );
      expect(left.said).toBe("Confirmed");
    }),
  ));

const asking = (capabilities: Door["capabilities"]) => {
  // WARNING: a capabilities read calls only `capabilities`.
  const desktop = { capabilities } as Door;
  return { machine, desktop };
};

test("a host too old to say its capabilities has none, and a dropped connection says it dropped", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const old = yield* capabilitiesOn(
        asking(() => Effect.die("Unknown request tag: capabilities")),
      );
      expect(old).toEqual({ files: false, artefacts: false, faces: false });
      const dropped = yield* capabilitiesOn(
        asking(() =>
          Effect.fail(
            new RpcClientError({
              reason: new RpcClientDefect({ message: "socket closed", cause: null }),
            }),
          ),
        ),
      ).pipe(Effect.flip);
      expect(dropped).toBeInstanceOf(ActionFailed);
      expect(dropped.reason).toContain("socket closed");
    }),
  ));
