// Named plan, but declaring a feature, and kept working so its card is read while it builds.

import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "plan",
  title: "Build, though named plan",
  input: Schema.Struct({ note: Schema.String }),
  hints: { note: "goal" },
  output: Schema.String,
  outcome: { fixed: "feature" },
  run: () => Effect.forever(Effect.sleep("50 millis")),
});
