// A planner under an id of its own that keeps working, so its card is read while it plans.

import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "sketches",
  title: "Sketch a plan",
  input: Schema.Struct({ note: Schema.String }),
  hints: { note: "goal" },
  output: Schema.String,
  outcome: { fixed: "plan" },
  run: () => Effect.forever(Effect.sleep("50 millis")),
});
