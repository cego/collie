// Stands in for the shipped implement: it takes a plan directory and asks before it builds.

import { ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "implement",
  title: "Build a plan",
  input: Schema.Struct({ plan: Schema.String }),
  hints: { plan: "work-source" },
  output: Schema.String,
  run: () =>
    ask({ name: "build", prompt: "Build it?", options: ["yes", "no"] }).pipe(
      Effect.andThen(Effect.never),
    ),
});
