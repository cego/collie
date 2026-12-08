import { agentWork, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

const Verdict = Schema.Struct({ note: Schema.String });

const work = (operation: string) =>
  agentWork({
    operation,
    role: operation === "build" ? "builder" : "reviewer",
    instructions: `Do the ${operation}.`,
    input: {},
    output: Verdict,
  });

export default defineWorkflow({
  id: "bench-pair",
  title: "Hold a Live Task with two agents",
  description: "Keeps two agents working, or finishes.",
  input: Schema.Struct({ on: Schema.Literals(["pair", "done"]) }),
  hints: { on: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    input.on === "done"
      ? Effect.succeed("finished the work")
      : Effect.map(
          Effect.all([work("build"), work("review")], { concurrency: 2 }),
          ([built, reviewed]) => `${built.note}; ${reviewed.note}`,
        ),
});
