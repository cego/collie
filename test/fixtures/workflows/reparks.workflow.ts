import { Host, ParkCause, Run, defineWorkflow } from "collie";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";

export default defineWorkflow({
  id: "reparks",
  title: "Park again, then elsewhere",
  description:
    "Parks on its first cause; entered while its gate exists, parks on its second once the gate is gone.",
  input: Schema.Struct({ gate: Schema.String, first: ParkCause, second: ParkCause }),
  hints: { gate: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const { id } = yield* Run;
      const fs = yield* FileSystem.FileSystem;
      const shut = fs.exists(input.gate).pipe(Effect.orElseSucceed(() => false));
      yield* host.parked(id, "first fact is absent", input.first);
      if (yield* shut) {
        yield* host.record(id, "held");
        yield* shut.pipe(
          Effect.repeat({ while: (still) => still, schedule: Schedule.spaced("50 millis") }),
        );
        yield* host.parked(id, "second fact is absent", input.second);
      }
      return yield* Workflow.suspend(yield* WorkflowInstance);
    }),
});
