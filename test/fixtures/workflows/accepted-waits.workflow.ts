// Reviewers' parts are accepted, then the Run waits, parks, or holds on without launching anyone; again reviews once more after the answer.

import { Host, Run, agentWork, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";

const Verdict = Schema.Struct({ verdict: Schema.String });

export default defineWorkflow({
  id: "accepted-waits",
  title: "Build, review, then wait",
  description: "Reviews, then waits on a person, parks, or holds on.",
  input: Schema.Struct({
    work: Schema.String,
    build: Schema.Boolean,
    reviewers: Schema.Number,
    next: Schema.Literals(["ask", "park", "hold", "again"]),
  }),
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
      yield* Effect.forEach(
        Arr.range(1, input.reviewers),
        (n) =>
          agentWork({
            operation: n === 1 ? "review" : `review-${n}`,
            role: "reviewer",
            instructions: "Review it.",
            output: Verdict,
          }),
        { concurrency: "unbounded" },
      );
      if (input.next === "hold") {
        return yield* Effect.never;
      }
      if (input.next === "park") {
        const host = yield* Host;
        const { id } = yield* Run;
        yield* host.parked(id, "waiting on a pane");
        return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance);
      }
      const answer = yield* ask({
        name: "next",
        prompt: "What next?",
        options: ["Finish", "Carry on"],
      });
      if (input.next === "again") {
        yield* agentWork({
          operation: "re-review",
          agent: "review",
          role: "reviewer",
          instructions: "Review it again.",
          output: Verdict,
        });
      }
      return answer;
    }),
});
