// A Run that finishes at once and can be followed up.

import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "plain-follow",
  title: "Finish at once",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  followUps: [
    {
      id: "carry-on",
      title: "Carry it on",
      workflow: "self",
      when: "succeeded",
    },
  ],
  run: ({ input }) => Effect.succeed(input.work),
});
