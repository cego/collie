import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "carries-on",
  title: "Record a merge request a later Run can carry on",
  input: Schema.Struct({ mr: Schema.String, handed: Schema.optionalKey(Schema.String) }),
  hints: { mr: "goal" },
  output: Schema.String,
  followUps: [
    {
      id: "carry-on",
      title: "Carry on in a new Run",
      workflow: "self",
      when: "succeeded",
      inputs: { mr: "started-with", handed: "run-dir" },
    },
    {
      id: "look-again",
      title: "Look again",
      workflow: "self",
      when: "succeeded",
      inputs: { mr: "started-with" },
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
      return input.mr;
    }),
});
