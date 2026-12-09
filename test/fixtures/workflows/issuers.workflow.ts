import { Database } from "bun:sqlite";
import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

const db = new Database(":memory:");
const read = () => db.query("SELECT 'issued' AS who").all();
const readsHere = Effect.fn("issuers.here")(function* () {
  yield* Effect.sync(read);
});
const readsThere = Effect.fn("issuers.there")(function* () {
  yield* Effect.sync(read);
});

export default defineWorkflow({
  id: "issuers",
  title: "Read the same SQL from two spans and from none",
  input: Schema.Struct({ note: Schema.String }),
  hints: { note: "goal" },
  output: Schema.String,
  run: () =>
    Effect.acquireUseRelease(
      Effect.sync(() => setInterval(read, 20)),
      () =>
        Effect.forever(
          Effect.andThen(Effect.all([readsHere(), readsThere()]), Effect.sleep("20 millis")),
        ),
      (timer) => Effect.sync(() => clearInterval(timer)),
    ),
});
