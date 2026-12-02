// A Run whose one Step waits for its gate file, then sleeps on a durable timer, so falling asleep is the engine's write alone.

import { defineWorkflow, step } from "collie";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import * as DurableClock from "effect/workflow/DurableClock";

const nap = step({ id: "nap", title: "Wait an hour", kind: "check" });

export default defineWorkflow({
  id: "naps",
  title: "Nap once let",
  description: "Sleeps an hour once its gate file exists.",
  input: Schema.Struct({ gate: Schema.String }),
  hints: { gate: "goal" },
  output: Schema.String,
  path: [nap],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* nap(
        Effect.gen(function* () {
          yield* (yield* FileSystem.FileSystem).exists(input.gate).pipe(
            Effect.orElseSucceed(() => false),
            Effect.repeat({ until: (open) => open, schedule: Schedule.spaced("50 millis") }),
          );
          yield* DurableClock.sleep({ name: "nap", duration: "1 hour" });
        }),
      );
      return "rested";
    }),
});
