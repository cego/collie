import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Host,
  IntegrationSchema,
  Run,
  WorkflowError,
  agentWork,
  contentOf,
  defineWorkflow,
  owedLocally,
  step,
} from "collie";
import type { ParkCause } from "collie";
import { Effect, FileSystem, Schema, Stream } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { IMPLEMENTER } from "./reviewing.ts";
import markdown from "./shared-branch.md" with { type: "text" };

const content = contentOf(markdown);

const finishMerge = content.template("merge", {
  branch: Schema.String,
  target: Schema.String,
  sha: Schema.String,
  files: Schema.String,
  run: Schema.Struct({ dir: Schema.String, id: Schema.String }),
});

const Resolved = Schema.Struct({
  summary: Schema.String.annotate({ description: "how you resolved each conflicted file" }),
});

const merging = step({
  id: "merge",
  title: "Merge",
  description: "The implementer finishes a merge of the default branch that stopped on conflicts.",
  kind: "agent",
  role: "implementer",
});
const checks = step({
  id: "checks",
  title: "Checks",
  description: "Collie runs the Run's Checks on the merged shared branch before it is pushed.",
  kind: "check",
  produces: "evidence",
});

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

export default defineWorkflow({
  id: "shared-branch",
  connections: {
    uses: {
      gitlab: {
        with: "Pushes the shared branch and opens its final merge request",
        without: "Stops at the push and says why",
      },
      github: {
        with: "Pushes the shared branch and opens its final pull request",
        without: "Stops at the push and says why",
      },
    },
  },
  title: "shared-branch — keep a shared branch current, and open its final merge request",
  description:
    "Works on a Project's shared branch itself: merges the default branch into it, has its builder finish any conflict, runs its Checks and pushes it without force. With final, it then opens the shared branch's final merge request onto the default branch, or finds the open one. It never merges.",
  input: Schema.Struct({
    shared: Schema.String.annotate({ description: "The Project's shared branch to keep current" }),
    final: Schema.optionalKey(
      Schema.Literals(["true", "false"]).annotate({
        description: "true also opens the final merge request onto the default branch",
      }),
    ),
  }),
  hints: { shared: "shared-branch", final: "flag" },
  output: Schema.String,
  agents: { roles: { implementer: IMPLEMENTER } },
  path: [merging, checks],
  // WARNING: placed on the shared branch itself; it never cuts a branch of its own.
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
        "Your Release gives the first Go for this head. Once the final merge request is approved, green and proved, Collie merges the shared branch, tags the release and deploys the tag to stage where it has one. Production waits for a second Go.",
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
        "Your Merge gives the Go for this head. Once the final merge request is approved, green and proved, Collie merges and stops, so nothing is tagged or deployed.",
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
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const place = yield* host.place(runId);
      const { cwd } = place;
      const branch = input.shared;

      const fetched = yield* Activity.make({
        name: "current",
        success: Schema.String,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          const on = yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
          if (on.out !== branch) {
            return yield* new WorkflowError({
              reason: `${cwd} is on ${on.out || "no branch"}, not the shared branch ${branch}`,
            });
          }
          const got = yield* git(cwd, ["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
          if (got.code !== 0) {
            return yield* parked(
              runId,
              `Cannot fetch ${branch} from origin: ${got.said}. Resume ${runId} once it can be read.`,
              "remote-unavailable",
            );
          }
          const head = (yield* git(cwd, ["rev-parse", "FETCH_HEAD"])).out;
          const forward = yield* git(cwd, ["merge", "--ff-only", "--quiet", head]);
          if (forward.code !== 0) {
            return yield* new WorkflowError({
              reason: `${branch} here has commits origin's does not, so it cannot be brought to origin's head: ${forward.said}`,
            });
          }
          yield* host.parked(runId, null);
          return head;
        }),
      });

      const done = yield* Activity.make({
        name: "integrate",
        success: IntegrationSchema,
        execute: Effect.gen(function* () {
          const merged = yield* host.integrate(runId, cwd);
          if (merged.status !== "unavailable") {
            return merged;
          }
          return yield* parked(
            runId,
            `not integrated: ${Str.replace(/\.+$/, "")(merged.reason)}. Resume ${runId} once it can be read.`,
            merged.cause,
          );
        }),
      });
      yield* host.parked(runId, null);
      const target = done.branch;

      if (done.status === "conflicted") {
        yield* merging(
          agentWork({
            operation: "merge",
            agent: "builder",
            role: "implementer",
            instructions: finishMerge,
            input: {
              branch,
              target,
              sha: done.sha,
              files: Arr.join(done.files, ", "),
              run: { dir: place.dir, id: runId },
            },
            output: Resolved,
          }),
        );
        yield* Activity.make({
          name: "merge-finished",
          success: Schema.Void,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const unfinished =
              (yield* git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
            const dirty = (yield* git(cwd, ["status", "--porcelain"])).out !== "";
            const carried =
              (yield* git(cwd, ["merge-base", "--is-ancestor", done.sha, "HEAD"])).code === 0;
            if (unfinished || dirty || !carried) {
              return yield* new WorkflowError({
                reason: `The builder left the merge of ${target} into ${branch} unfinished, so nothing was pushed.`,
              });
            }
          }),
        });
      }

      const head = (yield* git(cwd, ["rev-parse", "HEAD"])).out;
      if (head !== fetched) {
        const failed = yield* checks(
          Activity.make({
            name: "checks",
            success: Schema.Array(Schema.String),
            error: WorkflowError,
            execute: Effect.gen(function* () {
              const approved = yield* host.approved(runId);
              if (approved.length === 0) {
                return ["no Check is named for this Run, so nothing proves the merge"];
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
            reason: `Checks did not pass on the merge of ${target} into ${branch}: ${Arr.join(failed, "; ")}. Nothing was pushed to ${branch}.`,
          });
        }
        yield* Activity.make({
          name: "push",
          success: Schema.Void,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const pushed = yield* host
              .publish({ runId, title: "", file: "", pushOnly: true, branch, onto: target })
              .pipe(Effect.result);
            if (pushed._tag === "Failure") {
              const now = yield* git(cwd, ["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
              const outgrown =
                now.code === 0 &&
                (yield* git(cwd, ["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"])).code !== 0;
              const refused = `origin refused ${branch}: ${pushed.failure.reason}.`;
              return yield* parked(
                runId,
                outgrown
                  ? `${refused} origin's ${branch} moved while this Run merged ${target} into it, so this merge cannot be pushed: stop ${runId} and start shared-branch again to merge onto its new head.`
                  : `${refused} Repair it, then resume ${runId}.`,
                "step-failed",
              );
            }
            yield* host.parked(runId, null);
          }),
        });
      }

      const current =
        done.status === "unchanged"
          ? `${branch} already has ${target}`
          : `${branch} has ${target} merged in`;
      if (input.final !== "true") {
        return current;
      }
      const mr = yield* Activity.make({
        name: "final",
        success: Schema.String,
        execute: Effect.gen(function* () {
          const ready = yield* host.mr({ cwd });
          if (!ready.ok) {
            return yield* parked(
              runId,
              `Cannot open the final merge request: ${ready.reason}. Repair it, then resume ${runId}.`,
              ready.cause ?? "forge-unavailable",
            );
          }
          if (ready.existing) {
            return ready.existing;
          }
          const file = `${place.dir}/handoffs/final-merge-request.md`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${place.dir}/handoffs`, { recursive: true }).pipe(Effect.orDie);
          yield* fs
            .writeFileString(
              file,
              `The shared branch ${branch}, with the work its Tasks merged into it, merging into ${target}.\n`,
            )
            .pipe(Effect.orDie);
          const opened = yield* host
            .publish({ runId, title: `Merge ${branch} into ${target}`, file, onto: target })
            .pipe(Effect.result);
          if (opened._tag === "Failure") {
            return yield* parked(
              runId,
              `Cannot open the final merge request: ${opened.failure.reason}. Repair it, then resume ${runId}.`,
              "step-failed",
            );
          }
          yield* host.parked(runId, null);
          return opened.success.url;
        }),
      });
      yield* host.mergeRequest(runId, mr);
      return `${current}; its final merge request is ${mr}`;
    }),
});
