import { defineWorkflow, mrSet } from "collie";
import { Effect } from "effect";
import handoff from "./ready-handoff.workflow";

export default defineWorkflow({
  ...handoff,
  id: "ready-set",
  releaseSet: "mr",
  run: ({ input }) => {
    const set = mrSet(input.mr);
    if (input.ship === "release" && set !== null && "mrs" in set) {
      return Effect.succeed(String(set.mrs.length));
    }
    return handoff.run({ input });
  },
});
