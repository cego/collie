// A Run that ships on start and is followed up into itself, so its follow-up ships too.

import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "ship-follow",
  title: "Ship and carry on",
  shipsOnStart: "release",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  followUps: [
    {
      id: "ship-again",
      title: "Ship it again",
      workflow: "self",
      when: "succeeded",
    },
  ],
  run: ({ input }) => Effect.succeed(input.work),
});
