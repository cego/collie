// A Run whose work source is another Run's plan, waiting at its gate so a note for its last Step is a delivery it takes.

import { defineWorkflow, step } from "collie";
import { Effect, FileSystem, Schedule, Schema } from "effect";

const ship = step({ id: "ship", title: "Ship it", kind: "check" });
const wrap = step({ id: "wrap", title: "Wrap up", kind: "check" });

export default defineWorkflow({
  id: "builds-from-plan",
  title: "Build from a plan",
  description: "Waits at its gate, then wraps up.",
  input: Schema.Struct({ work: Schema.String, gates: Schema.String }),
  hints: { work: "work-source" },
  output: Schema.String,
  path: [ship, wrap],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* ship(
        (yield* FileSystem.FileSystem).exists(`${input.gates}/ship`).pipe(
          Effect.orElseSucceed(() => false),
          Effect.repeat({ until: (open) => open, schedule: Schedule.spaced("100 millis") }),
        ),
      );
      yield* wrap(Effect.void);
      return input.work;
    }),
});
