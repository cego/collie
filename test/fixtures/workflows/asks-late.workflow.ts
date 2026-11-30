// A Run that asks, then stays awake while its gate file exists before it sleeps on the question,
// so a stop can land after the question shows and before the Run is asleep. It parks when stopped.

import { Host, Run, defineWorkflow } from "collie";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as DurableDeferred from "effect/workflow/DurableDeferred";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";

export default defineWorkflow({
  id: "asks-late",
  title: "Ask, then sleep late",
  description: "Asks, and only sleeps on the question once its gate is open.",
  input: Schema.Struct({ gate: Schema.String }),
  hints: { gate: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const fs = yield* FileSystem.FileSystem;
      return yield* Activity.make({
        name: "wait",
        success: Schema.String,
        execute: Effect.gen(function* () {
          const wait = yield* WorkflowEngine.WorkflowInstance;
          yield* host.record(runId, "wait");
          if (yield* host.stopRequested(runId)) {
            yield* host.record(runId, "stopped");
            return yield* Workflow.suspend(wait);
          }
          yield* host.asking(runId, { name: "decision", prompt: "Go on?", options: [] });
          yield* fs.exists(input.gate).pipe(
            Effect.orElseSucceed(() => false),
            Effect.repeat({ while: (shut) => shut, schedule: Schedule.spaced("50 millis") }),
          );
          return yield* DurableDeferred.await(
            DurableDeferred.make("decision", { success: Schema.String }),
          );
        }),
      });
    }),
});
