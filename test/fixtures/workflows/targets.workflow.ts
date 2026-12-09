import { Children, Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";

export default defineWorkflow({
  id: "targets",
  title: "A workflow that merges into a branch it is given",
  description: "Records one line and completes; asked to chain, it runs itself once as a child.",
  input: Schema.Struct({ note: Schema.String, onto: Schema.optionalKey(Schema.String) }),
  hints: { note: "goal", onto: "target-branch" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      if (input.note === "chain") {
        const children = yield* Children;
        const child = yield* children.start({
          invocation: "child",
          workflow: "targets",
          input: { note: "child" },
        });
        return String(yield* children.result(child));
      }
      const host = yield* Host;
      yield* Activity.make({
        name: "only",
        success: Schema.String,
        execute: host.record((yield* Run).id, "targets").pipe(Effect.as("done")),
      });
      return `targets:${input.note}`;
    }),
});
