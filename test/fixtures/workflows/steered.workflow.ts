// A builder and then a reviewer, both left alive once the Run succeeds: whom a steer that
// names nobody reaches after a review round. The builder is named, as implement's is, so it
// is kept for later work; the reviewer is the Run's last agent.

import { agentWork, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "steered",
  title: "Build it, then review it",
  description: "An implementer, then a reviewer.",
  input: Schema.Struct({ work: Schema.String }),
  output: Schema.String,
  hints: { work: "goal" },
  run: ({ input }) =>
    Effect.gen(function* () {
      const asked = {
        instructions: "Do {{work}}.",
        input: { work: input.work },
        output: Schema.Struct({ verdict: Schema.String }),
      };
      yield* agentWork({ ...asked, operation: "build", agent: "build", role: "implementer" });
      yield* agentWork({ ...asked, operation: "review", role: "reviewer" });
      return "steered";
    }),
});
