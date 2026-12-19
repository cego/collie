import { agentWork, defineWorkflow, step } from "collie";
import { Effect, Schema } from "effect";

const waveRuns = step({ id: "wave-runs", title: "Wave runs", kind: "workflow" });

const unit = (operation: string) =>
  agentWork({
    operation,
    agent: operation,
    role: "implementer",
    instructions: "Do {{goal}}",
    input: { goal: operation },
    output: Schema.String,
  });

export default defineWorkflow({
  id: "wave-pause",
  title: "Wave pause",
  description: "Two waves under one workflow step.",
  input: Schema.Struct({ goal: Schema.String }),
  hints: { goal: "goal" },
  output: Schema.String,
  path: [waveRuns],
  run: () =>
    Effect.gen(function* () {
      yield* waveRuns(unit("wave1"), { item: "wave1", items: ["wave1", "wave2"] });
      yield* waveRuns(unit("wave2"), { item: "wave2", items: ["wave1", "wave2"] });
      return "done";
    }),
});
