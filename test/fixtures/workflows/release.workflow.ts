import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Children, Host, Run, WorkflowError, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

const splitMrs = (raw: string) =>
  Arr.filter(Arr.map(Str.split(raw, /[\s,]+/), Str.trim), (one) => one !== "");

export default defineWorkflow({
  id: "release",
  title: "Test Release workflow for automatic release policy",
  shipsOnStart: "release",
  input: Schema.Struct({
    mr: Schema.String,
    mode: Schema.optionalKey(
      Schema.Literals([
        "merge",
        "stage",
        "deploy",
        "unclaimed",
        "fail",
        "stale-target",
        "flip-before-merge",
        "tag-check",
      ]),
    ),
  }),
  hints: { mr: "diff-target" },
  output: Schema.String,
  followUps: [
    {
      id: "release-again",
      title: "Release again",
      workflow: "self",
      when: "failed",
      inputs: { mr: "started-with" },
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const children = yield* Children;
      const runId = (yield* Run).id;
      const place = yield* host.place(runId);
      const cwd = place.cwd;
      const mrs = splitMrs(input.mr);
      if (mrs.length === 0) {
        return yield* new WorkflowError({ reason: "no merge request given" });
      }
      const mode = input.mode ?? "merge";
      if (mrs.length > 1) {
        const merged: Array<string> = [];
        for (const [index, mr] of mrs.entries()) {
          const child = yield* children.start({
            invocation: `member-${index + 1}`,
            workflow: "self",
            input: { mr, ...(input.mode !== undefined && { mode: input.mode }) },
          });
          const result = String(yield* children.result(child));
          merged.push(result);
          if (index + 1 < mrs.length) {
            const nextMr = mrs[index + 1]!;
            yield* host.retargetMergeRequest({ cwd, mr: nextMr, from: "feat/base", onto: "main" });
          }
        }
        yield* host.record(runId, `tagged v1.0.0 once for ${Arr.join(mrs, ", ")}`);
        return `released ${Arr.join(merged, ", ")}`;
      }
      const mr = mrs[0]!;
      yield* host.mergeRequest(runId, mr);
      const standing = yield* host.awaitReview({
        runId,
        cwd,
        proved: "",
        seen: [],
        untilBlocked: false,
      });
      if (standing._tag === "Closed" || standing._tag === "Merged") {
        return `${mr} already ${standing._tag}`;
      }
      const branches = yield* host.readMergeRequest({ cwd, mr });
      const source = branches._tag === "Unreadable" ? "" : branches.source;
      const effectiveMode =
        input.mode ??
        (source === "feat/stage"
          ? "stage"
          : source === "feat/deploy"
            ? "deploy"
            : source === "feat/unclaimed"
              ? "unclaimed"
              : source === "feat/fail"
                ? "fail"
                : source === "feat/stale-target"
                  ? "stale-target"
                  : source === "feat/flip-before-merge"
                    ? "flip-before-merge"
                    : source === "feat/tag-check"
                      ? "tag-check"
                      : "merge");
      if (effectiveMode === "fail") {
        return yield* new WorkflowError({ reason: `release failed for ${mr}` });
      }
      const head =
        standing._tag === "Ready" || standing._tag === "Moved" || standing._tag === "Conflicting"
          ? standing.head
          : "unknown";
      const target =
        effectiveMode === "stale-target"
          ? "earlier-target"
          : branches._tag === "Unreadable"
            ? "main"
            : branches.target;
      if (effectiveMode === "unclaimed") {
        const picked = yield* ask({
          name: "go-1.unclaimed",
          prompt: `${mr} cannot hold the Helle claims its release needs.`,
          options: [
            { id: "Claim again", recommended: true },
            { id: "Release without a Helle claim", humansSay: "release" },
            { id: "Finish" },
          ],
        });
        if (picked === "Finish") {
          return `${mr} left open`;
        }
      }
      const action = effectiveMode === "stage" ? "stage" : "merge";
      const answer = yield* ask({
        name: "go-1",
        prompt: `Release ${mr} at ${head} into ${target}?`,
        shipping: { action, head, target },
        options: [
          { id: effectiveMode === "stage" ? "Stage" : "Release", recommended: true },
          { id: "Finish" },
        ],
      });
      if (answer === "Finish") {
        return `${mr} left open`;
      }
      if (effectiveMode === "flip-before-merge") {
        yield* ask({
          name: "before-merge",
          prompt: "Hold before merge",
          options: [{ id: "Continue", recommended: true }],
        });
      }
      const outcome = yield* host.merge({ runId, cwd, head, target });
      if (outcome._tag === "TargetMoved") {
        return yield* new WorkflowError({
          reason: `target moved to ${outcome.target} before merge`,
        });
      }
      if (outcome._tag !== "Merged") {
        return yield* new WorkflowError({ reason: `merge did not land: ${outcome._tag}` });
      }
      if (effectiveMode === "tag-check") {
        yield* host.readTag({
          runId,
          cwd,
          tag: "v1.0.0",
          merged: outcome.sha,
          pipeline: null,
          proves: "finished",
        });
      }
      if (effectiveMode === "deploy") {
        const picked = yield* ask({
          name: "production",
          prompt: `Deploy tag v1.0.0 to production?`,
          shipping: { action: "deploy", tag: "v1.0.0" },
          options: [{ id: "Deploy", recommended: true }, { id: "Leave on stage" }],
        });
        if (picked !== "Deploy") {
          return "left on stage";
        }
      }
      return `merged ${mr} at ${outcome.sha}`;
    }),
});
