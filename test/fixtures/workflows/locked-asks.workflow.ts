// Questions whose answers are the human's: options that ship or are the human's say, a shipping Go, a question that is all the human's, and a follow-up that ships on start.

import { ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "locked-asks",
  title: "Ask what only the human answers",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  followUps: [{ id: "ship-it", title: "Ship it", workflow: "ships-on-start", when: "always" }],
  run: () =>
    Effect.gen(function* () {
      const marked = yield* ask({
        name: "marked",
        prompt: "Which way?",
        options: [
          { id: "Release", shipping: "merge", recommended: true },
          { id: "Shared", humansSay: "release" },
          "Plain",
        ],
      });
      const go = yield* ask({
        name: "go",
        prompt: "Merge it?",
        shipping: { action: "merge", head: "abc123" },
        options: [{ id: "Merge", recommended: true }, "Wait"],
      });
      const say = yield* ask({
        name: "say",
        prompt: "Yours to say?",
        humansSay: "stage",
        options: [{ id: "Yes", recommended: true }, "No"],
      });
      const words = yield* ask({ name: "words", prompt: "In your words?", humansSay: "release" });
      return [marked, go, say, words].join(",");
    }),
});
