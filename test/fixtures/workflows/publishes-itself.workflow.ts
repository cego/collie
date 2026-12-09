import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";

export default defineWorkflow({
  id: "publishes-itself",
  input: Schema.Struct({
    note: Schema.String,
    file: Schema.String,
    head: Schema.optional(Schema.String),
  }),
  hints: { note: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const { id } = yield* Run;
      return yield* Activity.make({
        name: "publish",
        success: Schema.String,
        execute: host
          .publish({ runId: id, title: "Keep cached results", file: input.file, head: input.head })
          .pipe(
            Effect.map((published) => published.url),
            Effect.orDie,
          ),
      });
    }),
});
