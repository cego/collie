import type { ActionProvider } from "collie";
import { Schema } from "effect";

export const implementSelected: ActionProvider = {
  id: "implement-selected",
  title: "Implement selected",
  workflow: "implement",
  selects: "many",
  arguments: { findings: Schema.Array(Schema.String) },
  inputs: { plan: "run-dir" },
  eligible: (facts) => facts.succeeded && facts.openFindings > 0,
};

export const investigateFurther: ActionProvider = {
  id: "investigate-further",
  title: "Investigate further",
  workflow: "investigate",
  selects: "one",
  arguments: { findings: Schema.Array(Schema.String) },
  inputs: { goal: "finding" },
  eligible: (facts) => facts.succeeded && facts.openFindings > 0,
};

export const planThis: ActionProvider = {
  id: "plan-this",
  title: "Plan this",
  workflow: "plan",
  selects: "one",
  arguments: { findings: Schema.Array(Schema.String) },
  inputs: { goal: "finding" },
  eligible: (facts) => facts.succeeded && facts.openFindings > 0,
};

export const investigateFurtherOnReview: ActionProvider = {
  ...investigateFurther,
  eligible: (facts) => facts.openFindings > 0,
};

export const planThisOnReview: ActionProvider = {
  ...planThis,
  eligible: (facts) => facts.openFindings > 0,
};

export const selectedOffers: ReadonlyArray<ActionProvider> = [
  implementSelected,
  investigateFurther,
  planThis,
];

export const reviewFindingOffers: ReadonlyArray<ActionProvider> = [
  investigateFurtherOnReview,
  planThisOnReview,
];
