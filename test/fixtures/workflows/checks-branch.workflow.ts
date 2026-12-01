// Works on a branch for the merge request it is given and runs each of its Run's checks there once, as a gate's pass does.

import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "checks-branch",
  title: "Check a branch at its gate",
  description: "Runs each of its checks once, in the checkout of its branch.",
  input: Schema.Struct({ work: Schema.String, mr: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  checkout: "branch",
  run: ({ input }) =>
    Effect.gen(function* () {
      const runId = (yield* Run).id;
      const host = yield* Host;
      const { cwd } = yield* host.place(runId);
      yield* host.mergeRequest(runId, input.mr);
      const results: Array<string> = [];
      for (const spec of yield* host.approved(runId)) {
        const ran = yield* host.verify({ runId, name: spec.name, cwd, pass: "gate" });
        results.push(`${spec.name}:${ran.result}`);
      }
      return results.join(",");
    }),
});
