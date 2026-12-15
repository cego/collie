import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "ready-handoff",
  input: Schema.Struct({
    mr: Schema.String,
    ship: Schema.optionalKey(Schema.String),
    head: Schema.optionalKey(Schema.String),
  }),
  hints: { mr: "goal", head: "internal" },
  output: Schema.String,
  followUps: [
    {
      id: "release",
      title: "Release",
      workflow: "self",
      when: "succeeded",
      ships: "release",
      given: { ship: "release" },
      inputs: { mr: "merge-request" },
      eligible: (facts) => facts.sharedTarget === undefined,
    },
    {
      id: "merge",
      title: "Merge",
      workflow: "self",
      when: "succeeded",
      ships: "merge",
      given: { ship: "merge" },
      inputs: { mr: "merge-request" },
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
      if (input.ship) return yield* Effect.never;
      return input.mr;
    }),
});
