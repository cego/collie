import { defineWorkflow } from "collie";
import { Schema } from "effect";
import review, { IMPROVE_ACTION, ReviewInputFields, runReview } from "./review.workflow.ts";
import { reviewFindingOffers } from "./selected.ts";

export default defineWorkflow({
  ...review,
  id: "review-improve",
  title: "Improve the open findings",
  input: Schema.Struct({
    ...ReviewInputFields,
    findings: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description: "The findings this Run is to improve, by id",
      }),
    ),
  }),
  follows: undefined,
  actions: [IMPROVE_ACTION, ...reviewFindingOffers],
  run: ({ input }) => runReview({ ...input, improving: true }),
});
