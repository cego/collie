import { agentWork, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "planning",
  title: "Plan, then wait",
  description: "One planner agent that stays live behind a question.",
  input: Schema.Struct({ work: Schema.String }),
  output: Schema.String,
  hints: { work: "goal" },
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* agentWork({
        operation: "plan",
        role: "planner",
        instructions: "Plan {{work}}.",
        input: { work: input.work },
        output: Schema.Struct({ verdict: Schema.String }),
      });
      yield* ask({ name: "go", prompt: "Build it?" });
      return "planned";
    }),
});
