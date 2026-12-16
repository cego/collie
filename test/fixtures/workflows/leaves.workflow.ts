import { Host, Run, defineWorkflow, leaveReview } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "leaves",
  title: "Leave a review",
  description: "Leaves a mix of legacy and stamped findings.",
  input: Schema.Struct({ note: Schema.String }),
  hints: { note: "goal" },
  output: Schema.String,
  actions: [
    {
      id: "choose",
      title: "Choose",
      workflow: "selected",
      selects: "many",
      arguments: { findings: Schema.Array(Schema.String) },
      inputs: { plan: "run-dir" },
      eligible: (facts) => facts.openFindings > 0,
    },
  ],
  run: () =>
    Effect.gen(function* () {
      const { dir } = yield* (yield* Host).place((yield* Run).id);
      yield* leaveReview(dir, {
        summary: "two open",
        verdict: "findings",
        disputed: [],
        dropped: [],
        fixed: [],
        findings: [
          {
            severity: "major",
            title: "Stale build",
            status: "disputed",
            note: "still disputed",
            head: "abcd",
          },
          { severity: "major", title: "Lost retry", id: "stamped" },
          { severity: "minor", title: "Corrected", status: "fixed", id: "done" },
        ],
      });
      return "left two findings";
    }),
});
