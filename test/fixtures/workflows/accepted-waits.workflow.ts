// A reviewer's part is accepted, then the Run waits or parks without launching anyone.

import { Host, Run, agentWork, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";

const Verdict = Schema.Struct({ verdict: Schema.String });

export default defineWorkflow({
  id: "accepted-waits",
  title: "Build, review, then wait",
  description: "Reviews once, then waits on a person or parks.",
  input: Schema.Struct({ work: Schema.String, build: Schema.Boolean, park: Schema.Boolean }),
  hints: { work: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      if (input.build) {
        yield* agentWork({
          operation: "build",
          agent: "builder",
          role: "implementer",
          instructions: "Build it.",
          output: Verdict,
        });
      }
      yield* agentWork({
        operation: "review",
        role: "reviewer",
        instructions: "Review it.",
        output: Verdict,
      });
      if (input.park) {
        const host = yield* Host;
        const { id } = yield* Run;
        yield* host.parked(id, "waiting on a pane");
        return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance);
      }
      return yield* ask({ name: "next", prompt: "What next?", options: ["Finish", "Carry on"] });
    }),
});
