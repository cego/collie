import { agentWork, defineWorkflow, Host, Run, step, watch } from "collie";
import { Effect, Schema } from "effect";

const workStep = step({ id: "work", title: "Work", kind: "agent" });

const unit = agentWork({
  operation: "work",
  agent: "worker",
  role: "implementer",
  instructions: "Do {{mode}}",
  input: { mode: "work" },
  output: Schema.String,
});

export default defineWorkflow({
  id: "step-waits",
  title: "Step waits",
  description: "Exercises clean, hold, park, and watch Step completion through the host.",
  input: Schema.Struct({ mode: Schema.String }),
  hints: { mode: "goal" },
  output: Schema.String,
  path: [workStep],
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const run = yield* Run;
      if (input.mode === "clean" || input.mode === "hold") {
        yield* workStep(unit);
        return "done";
      }
      if (input.mode === "park") {
        yield* workStep(
          Effect.gen(function* () {
            yield* host.parked(run.id, "simulated park");
            yield* host.parked(run.id, null);
          }),
        );
        return "done";
      }
      yield* workStep(
        watch({
          name: "wait-mr",
          target: "!1",
          cwd: "/work",
          cursor: { head: "abc", seen: [], pipeline: "passed" },
        }),
      );
      return "done";
    }),
});
