import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import {
  Children,
  Host,
  Run,
  WorkflowError,
  ask,
  changeKey,
  classifyWorkSource,
  defineWorkflow,
  identityProblem,
  isSingleRepo,
  planReposOf,
  forecast,
  step,
} from "collie";
import { Deferred, Effect, Fiber, Predicate, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import { connection } from "./connections.ts";
import { IMPLEMENTER, REVIEWER } from "./reviewing.ts";
import { gate, mergeRequest } from "./delivering.ts";
import { building, slicePath } from "./slicing.ts";

const ChangeReading = Schema.Struct({
  key: Schema.String,
  repo: Schema.String,
  change: Schema.optional(Schema.String),
  stacked: Schema.optional(Schema.String),
});

const Reading = Schema.Struct({
  single: Schema.Boolean,
  waves: Schema.Array(Schema.Array(Schema.String)),
  changes: Schema.optionalKey(Schema.Array(ChangeReading)),
  refusal: Schema.NullOr(Schema.String),
});

const RELEASE = "Release";
const STAGE = "Stage";
const CHECK_STAGE = "Check Stage again";
const FINISH = "Finish";
const MERGE = "Merge";

const next = step({
  id: "next",
  title: "What next",
  description: "Whether the open merge request is released, staged or left as it is.",
  kind: "question",
});
const delivery = [building, gate, mergeRequest];
const repoRuns = step({
  id: "repo-runs",
  title: "Change runs",
  description: "One Run per Change the plan names, a Wave at a time.",
  kind: "workflow",
});

export default defineWorkflow({
  id: "implement",
  slices: true,
  connections: {
    uses: {
      linear: {
        with: "Moves the issue and links the merge request",
        without: "Leaves issues alone",
      },
      gitlab: {
        with: "Pushes its branch and opens the merge request",
        without: "Stops at the merge request step and says why",
      },
      github: {
        with: "Opens a pull request for a github.com repository",
        without: "Stops at the pull request step and says why",
      },
    },
  },
  title: "implement — build the plan, review it, fix until nothing blocks",
  description:
    "Builds a change on a branch of its own and ends in a merge request: from a plan dir, a Linear issue or a description, it gets one complete review and fixes what blocks until a review finds nothing blocking.",
  input: Schema.Struct({
    plan: Schema.String.annotate({
      description:
        "Where the work is written down: a plan, a review, an issue, a follow-up, or words",
    }),
    findings: Schema.optionalKey(Schema.Array(Schema.String)),
    recovery: Schema.optionalKey(
      Schema.String.annotate({
        description: "The finished Run whose existing work this explicit follow-up recovers",
      }),
    ),
    onto: Schema.optionalKey(
      Schema.String.annotate({
        description: "The branch its merge request merges into; empty is the default branch",
      }),
    ),
    // oxlint-disable-next-line unicorn/no-thenable -- The workflow input selects the next step using string values.
    then: Schema.optionalKey(
      Schema.Union([
        Schema.Literal("").annotate({ title: "Ask at the merge request" }),
        Schema.Literal("finish").annotate({ title: "End at the merge request" }),
        Schema.Literal("release").annotate({ title: "Release it" }),
      ]).annotate({
        description:
          "What follows the merge request: finish to end there, release to release it on a human's go, empty to be asked",
      }),
    ),
  }),
  output: Schema.String,
  agents: {
    roles: {
      implementer: IMPLEMENTER,
      reviewer: REVIEWER,
    },
  },
  // oxlint-disable-next-line unicorn/no-thenable -- the Input is named `then`
  hints: { plan: "work-source", then: "reach", onto: "target-branch", recovery: "recovers" },
  path: [...delivery, next],
  // WARNING: the branch is built on a worktree of its own, so two Runs never share an index.
  checkout: "branch",
  outcome: {
    selectable: ["feature", "bug", "refactor", "investigation", "docs", "migration"],
  },
  followUps: [
    {
      id: "release",
      connections: ["gitlab"],
      title: "Release",
      workflow: "release",
      when: "succeeded",
      inputs: { mr: "merge-request" },
      given: { ship: "release" },
      ships: "release",
      confirm:
        "Release waits until the merge request is approved, green and proved at its head, then asks for your go. On it, it merges, tags the release and deploys the tag to stage where it has one; production waits for a second go.",
      eligible: (facts) => facts.mrUrl !== null && facts.sharedTarget === undefined,
    },
    {
      id: "merge",
      connections: ["gitlab"],
      title: "Merge",
      workflow: "release",
      when: "succeeded",
      inputs: { mr: "merge-request" },
      given: { ship: "merge" },
      ships: "merge",
      confirm:
        "Merge waits until the merge request is approved, green and proved at its head, then asks for your go. On it, it merges and stops: nothing is tagged or deployed.",
      eligible: (facts) => facts.mrUrl !== null,
    },
    {
      id: "stage",
      connections: ["gitlab"],
      title: "Stage",
      workflow: "stage",
      when: "succeeded",
      inputs: { mr: "merge-request" },
      eligible: (facts) => facts.mrUrl !== null && facts.sharedTarget === undefined,
    },
    {
      id: "follow-up",
      title: "Keep going on this",
      workflow: "self",
      when: "always",
      inputs: { plan: "started-with", recovery: "run-dir", onto: "started-with" },
      eligible: (facts) => facts.branch !== null && facts.nothingToLand !== true,
    },
  ],
  run: ({ input: asked }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const place = yield* host.place(runId);
      const cwd = place.cwd;
      if ((asked.then ?? "") !== "") {
        yield* forecast(delivery);
      }
      const source = yield* Activity.make({
        name: "work-source",
        success: Schema.Struct({ kind: Schema.String, value: Schema.String }),
        execute: classifyWorkSource(asked.plan).pipe(
          Effect.orElseSucceed(() => ({ kind: "text", value: asked.plan })),
        ),
      });
      const share = place.options.repo ?? "";
      if (source.kind === "linear") {
        const linear = yield* connection("linear");
        if (linear.state !== "ok") {
          return yield* new WorkflowError({
            reason: `Cannot read the work source ${source.value}: ${linear.detail}. Fix: ${linear.fix}. Give the issue text as the work source to build without Linear.`,
          });
        }
      }
      if (source.kind === "plan-dir" && share === "") {
        const plan = yield* Activity.make({
          name: "repos",
          success: Reading,
          execute: planReposOf(source.value, cwd).pipe(
            Effect.map((read) => ({
              single: isSingleRepo(read),
              waves: Arr.map(read.waves, (wave) => [...wave]),
              changes: Arr.map(read.repos, ({ path, change, stacked }) => ({
                key: changeKey({ path, change }),
                repo: path,
                change,
                stacked,
              })),
              refusal: read.refusal?.message ?? null,
            })),
            // WARNING: a plan that cannot be read is refused by name, not a defect the Run dies of.
            Effect.catch((cause) =>
              Effect.succeed({
                single: false,
                waves: [],
                refusal: `the plan at ${source.value} could not be read: ${cause.message}`,
              }),
            ),
          ),
        });
        if (plan.refusal !== null) {
          return yield* new WorkflowError({ reason: plan.refusal });
        }
        if (!plan.single) {
          yield* forecast([repoRuns]);
          const carried = Rec.fromEntries(
            Arr.filter(
              Rec.toEntries(place.options),
              ([name]) => name !== "repo" && name !== "workspace",
            ),
          );
          return yield* buildEach({
            plan: source.value,
            onto: asked.onto,
            root: cwd,
            waves: plan.waves,
            changes: plan.changes ?? [],
            options:
              carried.branch !== undefined || carried.task !== undefined
                ? carried
                : { ...carried, task: runId },
          });
        }
      }
      if (place.features?.slices !== true) {
        // WARNING: only one that finished delivery, at What next or releasing unasked, replays; journaled, so a later MR of the Slice path cannot change this answer.
        const opened = yield* Activity.make({
          name: "classic-mr",
          success: Schema.NullOr(Schema.String),
          execute: Effect.gen(function* () {
            const mr = yield* host.recordedMergeRequest(runId);
            const atNext = Arr.some(yield* host.asked(runId), (row) => row.name === "next");
            const releasingUnasked =
              asked.then === "release" && (yield* host.startedChild(runId, "release")) !== null;
            return atNext || releasingUnasked ? mr : null;
          }),
        });
        if (opened !== null) {
          // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
          return yield* releasing({ mr: opened, cwd, then: asked.then ?? "" });
        }
        // WARNING: the removed path journaled the outcome kind just before its first build.
        const built = yield* Activity.make({
          name: "outcome.1",
          success: Schema.NullOr(Schema.String),
          execute: Effect.succeed(null),
        });
        if (built !== null) {
          return yield* new WorkflowError({
            reason: `${runId} was started on the implement path this release removed, so it cannot go on. Start "Keep going on this" from it to build on what it left.`,
          });
        }
      }
      const delivered = yield* slicePath({
        place,
        source,
        recovery: asked.recovery,
        findings: asked.findings,
      });
      if (!delivered.landed) {
        return delivered.why;
      }
      // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
      return yield* releasing({ mr: delivered.mr, cwd, then: asked.then ?? "" });
    }),
});

// WARNING: one set to merge itself is left to do that, so nobody is asked about it.
const releasing = (delivered: {
  readonly mr: string;
  readonly cwd: string;
  readonly then: string;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    const { mr } = delivered;
    if (delivered.then === "finish") {
      return mr;
    }
    if (delivered.then === "") {
      const merging = yield* Activity.make({
        name: "auto-merging",
        success: Schema.NullOr(Schema.String),
        execute: host
          .autoMerging(delivered.cwd)
          .pipe(
            Effect.catch((failure) =>
              Effect.as(
                host.record(runId, `whether ${mr} merges itself is unknown: ${failure.reason}`),
                null,
              ),
            ),
          ),
      });
      if (merging !== null) {
        yield* forecast(delivery);
        return mr;
      }
    }
    const shared = yield* Activity.make({
      name: "shared-target",
      success: Schema.NullOr(Schema.String),
      execute: Effect.map(host.sharedTarget(mr, delivered.cwd), (one) => one?.branch ?? null),
    });
    if (shared !== null) {
      const chosen = yield* next(
        ask({
          name: "next",
          prompt: `${mr} merges into ${shared}: Release and Stage happen on ${shared}'s final merge request. What next?`,
          options: [{ id: MERGE, recommended: true }, FINISH],
        }),
        { round: 1 },
      );
      if (chosen !== MERGE) {
        return mr;
      }
      const children = yield* Children;
      const child = yield* children.start({
        invocation: "release",
        workflow: "release",
        input: { mr, ship: "merge" },
      });
      return `${mr}; ${String(yield* children.result(child))}`;
    }
    if (delivered.then === "") {
      let stageFailed = "";
      let failedStage = "";
      const stageRefusal = (name: string) =>
        failedStage === ""
          ? Effect.succeed(null)
          : Activity.make({
              name,
              success: Schema.NullOr(Schema.String),
              execute: host.reviewedRefusal(runId, failedStage, mr),
            });
      for (let n = 1; ; n++) {
        const refused = yield* stageRefusal(`stage-refused-${n}`);
        const chosen = yield* next(
          ask({
            name: n === 1 ? "next" : `next-${n}`,
            prompt: `${mr} is open.${stageFailed}${
              refused === null ? "" : ` Stage is not offered: ${refused}.`
            } What next?`,
            options: [
              { id: RELEASE, recommended: true },
              refused === null ? STAGE : CHECK_STAGE,
              FINISH,
            ],
          }),
          { round: n },
        );
        if (chosen === CHECK_STAGE) {
          continue;
        }
        if (chosen === STAGE && (yield* stageRefusal(`stage-picked-${n}`)) !== null) {
          continue;
        }
        if (chosen === STAGE) {
          const children = yield* Children;
          const invocation = `stage-${n}`;
          const child = yield* children.start({ invocation, workflow: "stage", input: { mr } });
          const result = yield* children.result(child).pipe(
            Effect.match({
              onSuccess: (value) => ({ said: String(value), failed: "" }),
              onFailure: (failure) => ({
                said: failure.reason,
                failed: ` ${invocation} failed: ${failure.reason}.`,
              }),
            }),
          );
          stageFailed = result.failed;
          failedStage = result.failed === "" ? "" : child.runId;
          yield* host.record(runId, `${invocation}: ${result.said}`);
          continue;
        }
        if (chosen !== RELEASE) {
          return mr;
        }
        break;
      }
    }
    const children = yield* Children;
    const child = yield* children.start({
      invocation: "release",
      workflow: "release",
      input: { mr },
    });
    return `${mr}; ${String(yield* children.result(child))}`;
  });

type ShareInput = {
  readonly plan: string;
  readonly then: "finish";
  onto?: string;
};

const buildEach = (fan: {
  readonly plan: string;
  readonly onto: string | undefined;
  readonly root: string;
  readonly waves: ReadonlyArray<ReadonlyArray<string>>;
  readonly changes: ReadonlyArray<typeof ChangeReading.Type>;
  readonly options: Readonly<Record<string, string>>;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const children = yield* Children;
    const runId = (yield* Run).id;
    const invocation = (key: string) => `implement-${pipe_(key, Str.replaceAll("/", "-"))}`;
    const clash = identityProblem(Arr.map(fan.waves.flat(), invocation));
    if (clash !== null) {
      return yield* new WorkflowError({ reason: clash });
    }
    const changeOf = (key: string) =>
      Option.getOrElse(
        Arr.findFirst(fan.changes, (one) => one.key === key),
        () => {
          const returned: typeof ChangeReading.Type = { key, repo: key };
          return returned;
        },
      );
    const built: Array<string> = [];
    const keys = fan.waves.flat();
    for (const [at, wave] of fan.waves.entries()) {
      const running = [];
      for (const key of wave) {
        const { repo, change, stacked } = changeOf(key);
        const options = {
          ...fan.options,
          repo,
          workspace: repo === "." ? fan.root : `${fan.root}/${repo}`,
          ...Rec.filter({ change, stacked }, Predicate.isNotUndefined),
        };
        const begun = yield* Deferred.make<void>();
        const share = Effect.gen(function* () {
          const input: ShareInput = {
            plan: fan.plan,
            // oxlint-disable-next-line unicorn/no-thenable -- Nobody attends a Change's share, so it ends at its merge request. implement's Input is named `then`
            then: "finish",
          };
          if (fan.onto !== undefined) {
            input.onto = fan.onto;
          }
          const child = yield* children
            .start({
              invocation: invocation(key),
              workflow: "self",
              input,
              options,
            })
            .pipe(Effect.result, Effect.ensuring(Deferred.succeed(begun, undefined)));
          if (child._tag === "Failure") {
            return { key, built: null, why: `not started: ${child.failure.reason}` };
          }
          return yield* children.result(child.success).pipe(
            Effect.map((value) => ({ key, built: String(value), why: "" })),
            Effect.catch((failure) => Effect.succeed({ key, built: null, why: failure.reason })),
          );
        });
        const building = yield* Effect.forkChild(repoRuns(share, { item: key, items: keys }));
        running.push(building);
        yield* Effect.raceFirst(Deferred.await(begun), Fiber.join(building));
      }
      const ended = yield* Fiber.joinAll(running);
      for (const one of ended) {
        built.push(`${one.key}: ${one.built ?? one.why}`);
        yield* host.record(runId, `${one.key}: ${one.built ?? one.why}`);
      }
      const stopped = Option.getOrUndefined(Arr.findFirst(ended, (one) => one.built === null));
      if (stopped !== undefined) {
        const left = fan.waves.slice(at + 1).flat();
        const waiting =
          left.length === 0 ? "" : ` Not run: ${Arr.join(left, ", ")}, waiting on ${stopped.key}.`;
        return yield* new WorkflowError({
          reason: `${stopped.key} did not build.${waiting} ${Arr.join(built, "; ")}`,
        });
      }
    }
    const named = Arr.some(fan.changes, (one) => one.change !== undefined);
    return `${keys.length} ${named ? "Changes" : "repositories"} built in ${fan.waves.length} wave(s): ${Arr.join(built, "; ")}`;
  });
