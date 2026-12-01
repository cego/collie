import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";

export default defineWorkflow({
  id: "integrates",
  title: "Integrate the default branch",
  description:
    "Parks on an unavailable integration as implement does, and integrates once resumed.",
  input: Schema.Struct({}),
  output: Schema.String,
  run: () =>
    Effect.gen(function* () {
      const host = yield* Host;
      const { id } = yield* Run;
      const { cwd } = yield* host.place(id);
      const done = yield* host.integrate(id, cwd);
      if (done.status === "unavailable") {
        yield* host.parked(id, `not integrated: ${done.reason}`, done.cause);
        return yield* Workflow.suspend(yield* WorkflowInstance);
      }
      yield* host.parked(id, null);
      return `${done.status} ${done.sha}`;
    }),
});
