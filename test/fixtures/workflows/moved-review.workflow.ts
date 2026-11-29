import { defineWorkflow, WorkflowError, Host, Run, step } from "collie";
import { Effect, Schema } from "effect";
import { reviewPass, REVIEWER } from "../../../workflows/reviewing.ts";

const build = step({ id: "build", title: "Build", kind: "agent", role: "implementer" });
const checks = step({ id: "checks", title: "Checks", kind: "check" });

export default defineWorkflow({
  id: "moved-review",
  input: Schema.Struct({
    goal: Schema.String,
    recovery: Schema.optionalKey(Schema.String),
  }),
  output: Schema.String,
  hints: { goal: "work-source" },
  checkout: "branch",
  agents: { roles: { reviewer: REVIEWER } },
  path: [build, checks],
  followUps: [
    {
      id: "recover",
      title: "Recover",
      workflow: "self",
      when: "always",
      inputs: { goal: "started-with", recovery: "run-dir" },
      entry: (facts) =>
        facts.recovery?.review != null
          ? "Checks"
          : facts.recovery?.implementation
            ? "Review"
            : "Build",
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      if (input.recovery === undefined) {
        return yield* new WorkflowError({ reason: "the implementation stopped" });
      }
      const host = yield* Host;
      const { id } = yield* Run;
      const facts = yield* host.recovery(id, input.recovery, input.goal);
      const entry = facts.review === null ? "Review" : "Checks";
      yield* host.record(id, `Follow-up enters at ${entry}: ${facts.reason}`);
      if (!facts.implementation) {
        yield* build(Effect.void);
        return "Built" as const;
      }
      if (facts.review === null) {
        yield* reviewPass({
          target: "",
          plan: input.goal,
          proves: "",
          previous: facts.previous,
          answered: "",
          risks: "",
          at: 1,
          of: 1,
          disputed: [],
          obstacle: `Recover the existing implementation. Previous head: ${facts.previous || "unrecorded"}. Commits since that head:\n${facts.commits || "(none or unavailable)"}`,
        });
        return "Reviewed the moved head";
      }
      yield* checks(
        Effect.gen(function* () {
          for (const spec of yield* host.approved(id)) {
            yield* host.verify({ runId: id, cwd: (yield* host.place(id)).cwd, name: spec.name });
          }
        }),
      );
      return "Checked existing head";
    }),
});
