// Publishes a merge request, asks a question, then keeps working once answered.

import { Host, Run, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "asks-on-mr",
  title: "Ask after publishing",
  input: Schema.Struct({ mr: Schema.String }),
  hints: { mr: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
      yield* ask({ name: "go", prompt: "Go on?" });
      return yield* Effect.forever(Effect.sleep("50 millis"));
    }),
});
