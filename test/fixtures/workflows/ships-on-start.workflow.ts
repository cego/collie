// A start that ships with no further Go, so only the human starts it.

import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "ships-on-start",
  title: "Ship on start",
  shipsOnStart: "release",
  output: Schema.String,
  run: () => Effect.succeed("shipped"),
});
