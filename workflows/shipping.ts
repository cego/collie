import type { FollowUp } from "collie";

export const shippingOffers: ReadonlyArray<FollowUp> = [
  {
    id: "release",
    connections: ["gitlab"],
    title: "Release",
    workflow: "release",
    when: "succeeded",
    inputs: { mr: "merge-request" },
    given: { ship: "release" },
    ships: "release",
    confirm:
      "Your Release gives the first Go for this head. Once the merge request is approved, green and proved, Collie merges, tags the release and deploys the tag to stage where it has one. Production waits for a second Go.",
    eligible: (facts) => facts.mrUrl !== null && facts.sharedTarget === undefined,
  },
  {
    id: "merge",
    connections: ["gitlab"],
    title: "Merge",
    workflow: "release",
    when: "succeeded",
    inputs: { mr: "merge-request" },
    given: { ship: "merge" },
    ships: "merge",
    confirm:
      "Your Merge gives the Go for this head. Once the merge request is approved, green and proved, Collie merges and stops, so nothing is tagged or deployed.",
    eligible: (facts) => facts.mrUrl !== null,
  },
  {
    id: "stage",
    connections: ["gitlab"],
    title: "Stage",
    workflow: "stage",
    when: "succeeded",
    inputs: { mr: "merge-request" },
    eligible: (facts) => facts.mrUrl !== null && facts.sharedTarget === undefined,
  },
];
