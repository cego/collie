import { WorkflowError, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import implement from "../../../workflows/implement.workflow.ts";

export default defineWorkflow({
  id: "takes-over",
  input: Schema.Struct({
    plan: Schema.String,
    recovery: Schema.optionalKey(Schema.String),
  }),
  output: Schema.String,
  hints: { plan: "work-source" },
  checkout: "branch",
  followUps: (implement.followUps ?? []).filter((offer) => offer.id === "follow-up"),
  run: ({ input }) =>
    input.recovery === undefined
      ? Effect.fail(new WorkflowError({ reason: "stopped before publishing" }))
      : Effect.succeed("took over"),
});
