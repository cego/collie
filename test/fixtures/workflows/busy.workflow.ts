import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

function spinForTheProfile() {
  let sum = 0;
  for (let at = 0; at < 2_000_000; at++) {
    sum += Math.sqrt(at + sum);
  }
  return sum;
}

export default defineWorkflow({
  id: "busy",
  title: "Keep the host busy",
  input: Schema.Struct({ note: Schema.String }),
  hints: { note: "goal" },
  output: Schema.String,
  run: () =>
    Effect.forever(Effect.andThen(Effect.sync(spinForTheProfile), Effect.sleep("50 millis"))),
});
