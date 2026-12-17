import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Children,
  Host,
  Run,
  WorkflowError,
  agentWork,
  ask,
  contentOf,
  defineWorkflow,
  owedLocally,
  readMrRef,
  step,
} from "collie";
import type { ParkCause } from "collie";
import { Effect, FileSystem, Schema, Stream } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { IMPLEMENTER } from "./reviewing.ts";
import markdown from "./revert-merge.md" with { type: "text" };

const content = contentOf(markdown);

const finishRevert = content.template("revert", {
  mr: Schema.String,
  sha: Schema.String,
  branch: Schema.String,
  files: Schema.String,
  cwd: Schema.String,
  run: Schema.Struct({ dir: Schema.String, id: Schema.String }),
});

const Resolved = Schema.Struct({
  summary: Schema.String.annotate({ description: "how you resolved each conflicted file" }),
});

const reverting = step({
  id: "revert",
  title: "Revert",
  description: "The implementer finishes a revert that stopped on conflicts.",
  kind: "agent",
  role: "implementer",
});
const checks = step({
  id: "checks",
  title: "Checks",
  description: "Collie runs the Run's Checks on the revert before it is pushed.",
  kind: "check",
  produces: "evidence",
});
const next = step({
  id: "next",
  title: "What next",
  description: "Whether the revert merge request is merged, followed up or left as it is.",
  kind: "question",
});

const MERGE = "Merge";
const RELEASE = "Release";
const STAGE = "Stage";
const CHECK_STAGE = "Check Stage again";
const FINISH = "Finish";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", [...args], { cwd, extendEnv: true }),
    );
    const read = (stream: typeof handle.stdout) => Stream.mkString(Stream.decodeText(stream));
    const [out, said, code] = yield* Effect.all(
      [read(handle.stdout), read(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return { code, out: Str.trim(out), said: Str.trim(said) };
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ({ code: -1, out: "", said: "git could not be run" })),
  );

const parked = (runId: string, reason: string, cause: ParkCause | undefined) =>
  Effect.gen(function* () {
    const host = yield* Host;
    yield* host.record(runId, reason);
    yield* host.parked(runId, reason, cause);
    return yield* Workflow.suspend(yield* WorkflowInstance);
  });

const shortOf = (mr: string) => {
  const ref = readMrRef(mr);
  if (ref === null) {
    return mr;
  }
  const sign = Str.startsWith("github.com")(Str.toLowerCase(ref.project ?? "")) ? "#" : "!";
  return `${sign}${ref.iid}`;
};

const Reverted = Schema.Struct({
  title: Schema.String,
  target: Schema.String,
  sha: Schema.String,
  url: Schema.String,
  short: Schema.String,
  base: Schema.String,
  conflicted: Schema.Boolean,
  files: Schema.Array(Schema.String),
});

export default defineWorkflow({
  id: "revert-merge",
  connections: {
    uses: {
      gitlab: {
        with: "Pushes the revert branch and opens the revert merge request",
        without: "Stops at the push and says why",
      },
      github: {
        with: "Pushes the revert branch and opens the revert pull request",
        without: "Stops at the push and says why",
      },
    },
  },
  title: "revert-merge — open a merge request that reverts a merged merge request",
  description:
    "Reverts a merged merge request on its target branch through a merge request of its own: cuts a branch from the target, reverts the merge sha, hands a conflict to its builder, runs its Checks, and publishes the revert merge request. It never merges or force-pushes.",
  input: Schema.Struct({
    mr: Schema.String.annotate({ description: "The merged merge request to revert" }),
  }),
  hints: { mr: "diff-target" },
  output: Schema.String,
  agents: { roles: { implementer: IMPLEMENTER } },
  path: [reverting, checks, next],
  checkout: "branch",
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
        "Your Release gives the first Go for this head. Once the merge request is approved, green and proved, Collie merges, tags the release and deploys the tag to stage where it has one. Production waits for a second Go.",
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
        "Your Merge gives the Go for this head. Once the merge request is approved, green and proved, Collie merges and stops, so nothing is tagged or deployed.",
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
      workflow: "implement",
      when: "always",
      inputs: { recovery: "run-dir" },
      given: { plan: "followup: keep going on this" },
      eligible: (facts) => facts.branch !== null && facts.nothingToLand !== true,
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const place = yield* host.place(runId);
      const { cwd } = place;

      const reverted = yield* Activity.make({
        name: "revert",
        success: Reverted,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          const short = shortOf(input.mr);
          const read = yield* host.readMergeRequest({ cwd, mr: input.mr });
          if (read._tag === "Unreadable") {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: ${read.why}`,
            });
          }
          const state = Str.toLowerCase(read.state);
          if (state !== "merged") {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: the forge reads it ${state}, not merged. Only a merged merge request can be reverted.`,
            });
          }
          const sha = Str.trim(read.merged ?? "");
          if (sha === "") {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: the forge gives no single commit to revert (a rebase merge of several commits has no single commit to revert).`,
            });
          }
          const target = Str.trim(read.target);
          if (target === "") {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: the forge gives no target branch.`,
            });
          }
          const fetched = yield* git(cwd, ["fetch", "--quiet", "origin", `refs/heads/${target}`]);
          if (fetched.code !== 0) {
            return yield* parked(
              runId,
              `Cannot fetch ${target} from origin: ${fetched.said}. Resume ${runId} once it can be read.`,
              "remote-unavailable",
            );
          }
          const head = (yield* git(cwd, ["rev-parse", "FETCH_HEAD"])).out;
          const onTarget = yield* git(cwd, ["merge-base", "--is-ancestor", sha, head]);
          if (onTarget.code !== 0) {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: its merge commit ${sha} is not on ${target} (a rebase merge of several commits has no single commit to revert).`,
            });
          }
          const base = (yield* git(cwd, ["rev-parse", "HEAD"])).out;
          const parents = Arr.filter(
            Str.split((yield* git(cwd, ["rev-list", "--parents", "-n", "1", sha])).out, " "),
            (one) => one !== "",
          );
          const args = ["revert", "--no-edit", ...(parents.length > 2 ? ["-m", "1"] : []), sha];
          const done = yield* git(cwd, args);
          if (done.code === 0) {
            return {
              title: read.title,
              target,
              sha,
              url: read.url,
              short,
              base,
              conflicted: false,
              files: [],
            };
          }
          const inProgress = yield* git(cwd, ["rev-parse", "-q", "--verify", "REVERT_HEAD"]);
          if (inProgress.code !== 0) {
            return yield* new WorkflowError({
              reason: `Cannot revert ${short}: git revert ${sha} failed: ${done.said || done.out}`,
            });
          }
          const files = Arr.filter(
            Str.split((yield* git(cwd, ["diff", "--name-only", "--diff-filter=U"])).out, "\n"),
            (one) => one !== "",
          );
          yield* host.parked(runId, null);
          return {
            title: read.title,
            target,
            sha,
            url: read.url,
            short,
            base,
            conflicted: true,
            files,
          };
        }),
      });

      if (reverted.conflicted) {
        yield* reverting(
          agentWork({
            operation: "revert",
            agent: "builder",
            role: "implementer",
            instructions: finishRevert,
            input: {
              mr: reverted.short,
              sha: reverted.sha,
              branch: reverted.target,
              files: Arr.join(reverted.files, ", "),
              cwd,
              run: { dir: place.dir, id: runId },
            },
            output: Resolved,
          }),
        );
        yield* Activity.make({
          name: "revert-finished",
          success: Schema.Void,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const unfinished =
              (yield* git(cwd, ["rev-parse", "-q", "--verify", "REVERT_HEAD"])).code === 0;
            const dirty = (yield* git(cwd, ["status", "--porcelain"])).out !== "";
            const head = (yield* git(cwd, ["rev-parse", "HEAD"])).out;
            const carried =
              head !== reverted.base &&
              (yield* git(cwd, ["merge-base", "--is-ancestor", reverted.base, "HEAD"])).code === 0;
            if (unfinished || dirty || !carried) {
              return yield* new WorkflowError({
                reason: `The builder left the revert of ${reverted.short} unfinished, so nothing was pushed.`,
              });
            }
          }),
        });
      }

      const failed = yield* checks(
        Activity.make({
          name: "checks",
          success: Schema.Array(Schema.String),
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const approved = yield* host.approved(runId);
            if (approved.length === 0) {
              return ["no Check is named for this Run, so nothing proves the revert"];
            }
            const owed = owedLocally(approved);
            const failures: Array<string> = [];
            for (const spec of owed) {
              const ran = yield* host.verify({ runId, name: spec.name, cwd, pass: "gate" });
              if (ran.result !== "pass") {
                failures.push(`${spec.name} was ${ran.result} (exit ${ran.exit})`);
              }
            }
            return failures;
          }),
        }),
      );
      if (failed.length > 0) {
        return yield* new WorkflowError({
          reason: `Checks did not pass on the revert of ${reverted.short}: ${Arr.join(failed, "; ")}. Nothing was pushed to ${reverted.target}.`,
        });
      }

      const mr = yield* Activity.make({
        name: "merge-request",
        success: Schema.String,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          const ready = yield* host.mr({ cwd, onto: reverted.target });
          if (!ready.ok) {
            return yield* parked(
              runId,
              `Cannot open the revert merge request: ${ready.reason}. Repair it, then resume ${runId}.`,
              ready.cause ?? "forge-unavailable",
            );
          }
          if (ready.existing) {
            return ready.existing;
          }
          const fs = yield* FileSystem.FileSystem;
          const file = `${place.dir}/handoffs/revert-merge-request.md`;
          yield* fs.makeDirectory(`${place.dir}/handoffs`, { recursive: true }).pipe(Effect.orDie);
          const title = `Revert ${reverted.short}: ${reverted.title || reverted.short}`;
          yield* fs
            .writeFileString(
              file,
              `Reverts ${reverted.short}: ${reverted.title}\n\nReverts merge request ${reverted.short} (${reverted.url || input.mr}) merged into ${reverted.target} as ${reverted.sha}.\n`,
            )
            .pipe(Effect.orDie);
          const opened = yield* host
            .publish({ runId, title, file, onto: reverted.target })
            .pipe(Effect.result);
          if (opened._tag === "Failure") {
            return yield* parked(
              runId,
              `Cannot open the revert merge request: ${opened.failure.reason}. Repair it, then resume ${runId}.`,
              "step-failed",
            );
          }
          yield* host.parked(runId, null);
          return opened.success.url;
        }),
      });
      yield* host.mergeRequest(runId, mr);

      const merging = yield* Activity.make({
        name: "auto-merging",
        success: Schema.NullOr(Schema.String),
        execute: host
          .autoMerging(cwd)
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
        return mr;
      }

      const shared = yield* Activity.make({
        name: "shared-target",
        success: Schema.NullOr(Schema.String),
        execute: Effect.map(host.sharedTarget(mr, cwd), (one) => one?.branch ?? null),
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
      const children = yield* Children;
      const child = yield* children.start({
        invocation: "release",
        workflow: "release",
        input: { mr },
      });
      return `${mr}; ${String(yield* children.result(child))}`;
    }),
});
