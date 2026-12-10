import { Children, Host, Run, ask, defineWorkflow } from "collie";
import { Effect, Result, Schema } from "effect";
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
      if (input.note === "override") {
        const children = yield* Children;
        const child = yield* children.start({
          invocation: "child",
          workflow: "targets",
          input: { note: "child", onto: "feature/x" },
        });
        return String(yield* children.result(child));
      }
      if (input.note === "chain" || input.note === "replay") {
        const children = yield* Children;
        const invocation = {
          invocation: "child",
          workflow: "targets",
          input: { note: "child" },
        };
        if (input.note === "replay") {
          yield* ask({ name: "start-child", prompt: "Start the child?" });
        }
        const child = yield* children.start(invocation);
        if (input.note === "replay") {
          yield* ask({ name: "replay-child", prompt: "Replay the child?" });
          const replayed = yield* children.start(invocation);
          const other = yield* children
            .start({ ...invocation, input: { ...invocation.input, onto: "master" } })
            .pipe(Effect.result);
          if (
            replayed.runId !== child.runId ||
            replayed.fresh ||
            !Result.isFailure(other) ||
            !other.failure.reason.includes("with other arguments")
          ) {
            return "The invocation changed";
          }
        }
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
