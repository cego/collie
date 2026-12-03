// A custom workflow that works on a branch and waits to be told it is done, so a test can
// commit on that branch before the Run ends.

import { Host, Run, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "drafts",
  title: "Draft on a branch",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  checkout: "branch",
  run: () =>
    Effect.gen(function* () {
      yield* (yield* Host).place((yield* Run).id);
      return yield* ask({ name: "done", prompt: "Done?", options: ["yes"] });
    }),
});
