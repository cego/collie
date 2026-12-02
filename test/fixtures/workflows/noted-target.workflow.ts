import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";

export default defineWorkflow({
  id: "noted-target",
  title: "A workflow pointed at a change, with a note",
  description: "Reports the target it was handed beside a note that may name another change.",
  input: Schema.Struct({ notes: Schema.String, target: Schema.String }),
  output: Schema.String,
  hints: { target: "diff-target" },
  run: ({ input }) =>
    Activity.make({
      name: "report",
      success: Schema.String,
      execute: Effect.succeed(input.target),
    }),
});
