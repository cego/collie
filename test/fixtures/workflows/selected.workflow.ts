import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "selected",
  title: "Build findings",
  description: "Accept the selected findings.",
  input: Schema.Struct({
    plan: Schema.String,
    findings: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  hints: { plan: "work-source" },
  output: Schema.String,
  run: ({ input }) => Effect.succeed(input.plan),
});
