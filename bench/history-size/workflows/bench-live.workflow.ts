import { Host, Run, agentWork, ask, defineWorkflow, step } from "collie";
import { Effect, Schema } from "effect";

const STEPS = Array.from({ length: 4 }, (_, at) =>
  step({ id: `s${at + 1}`, title: `Step ${at + 1}`, kind: "check" }),
);

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  note: Schema.String,
});

export default defineWorkflow({
  id: "bench-live",
  title: "Hold one kind of Live Task",
  description: "Asks, opens a merge request, keeps an agent working, or finishes.",
  input: Schema.Struct({
    on: Schema.Literals(["ask", "mr", "agent", "done"]),
    mr: Schema.String,
  }),
  hints: { on: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      for (const one of STEPS) {
        yield* one(Effect.void);
      }
      if (input.on === "ask") {
        return yield* ask({ name: "go", prompt: "Go ahead?" });
      }
      if (input.on === "mr") {
        yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
        return `opened ${input.mr}`;
      }
      if (input.on === "agent") {
        const verdict = yield* agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the work.",
          input: {},
          output: Verdict,
        });
        return `${verdict.verdict}: ${verdict.note}`;
      }
      return "finished the work";
    }),
});
