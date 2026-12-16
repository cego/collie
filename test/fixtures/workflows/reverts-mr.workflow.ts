import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "reverts-mr",
  title: "Open a merge request reverting the one it was pointed at",
  input: Schema.Struct({ mr: Schema.String, opened: Schema.String }),
  hints: { mr: "diff-target" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.opened);
      return input.opened;
    }),
});
