import { Effect } from "effect";
import { WorkflowError } from "collie";

export const slicePath = Effect.fail(
  new WorkflowError({
    reason: "The Slice path is not built yet. Set slice_path to off, then start the Run again.",
  }),
);
