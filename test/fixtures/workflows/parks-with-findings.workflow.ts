// A parent/child workflow that leaves open findings and either parks or asks a question.

import { Host, ParkCause, Run, ask, child, defineWorkflow, leaveReview } from "collie";
import { Effect, Schema } from "effect";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";

const SEVERITIES = ["blocker", "major", "minor"] as const;

export default defineWorkflow({
  id: "parks-with-findings",
  title: "Leaves findings then parks or asks",
  input: Schema.Struct({
    role: Schema.Literals(["parent", "child"]),
    findings: Schema.Finite,
    mode: Schema.Literals(["park", "ask"]),
    cause: Schema.optionalKey(Schema.String),
  }),
  hints: { role: "goal" },
  output: Schema.String,
  run: ({ input }) =>
    Effect.gen(function* () {
      if (input.role === "parent") {
        return yield* child({
          invocation: "kid",
          workflow: "self",
          input: {
            role: "child",
            findings: input.findings,
            mode: input.mode,
            ...(input.cause === undefined ? {} : { cause: input.cause }),
          },
        });
      }
      const host = yield* Host;
      const { id } = yield* Run;
      if (input.findings > 0) {
        const place = yield* host.place(id);
        const open = Array.from({ length: input.findings }, (_, index) => {
          const n = index + 1;
          return {
            id: `F${n}`,
            status: "open" as const,
            severity: SEVERITIES[index % SEVERITIES.length]!,
            file: `src/mod-${n}.ts`,
            line: n * 10,
            title: `Finding ${n}`,
          };
        });
        yield* leaveReview(place.dir, {
          verdict: "findings",
          summary: `${input.findings} open findings`,
          findings: [
            ...open,
            {
              id: "F-fixed",
              status: "fixed" as const,
              severity: "major",
              file: "src/fixed.ts",
              line: 99,
              title: "Already fixed",
            },
          ],
          disputed: [],
          dropped: [],
          fixed: [],
        });
      }
      if (input.mode === "ask") {
        return yield* ask({
          name: "q1",
          prompt: "How should we address these?",
          options: ["fix", "stop"],
        });
      }
      const named =
        input.cause === undefined || input.cause === "none"
          ? undefined
          : Schema.decodeUnknownSync(ParkCause)(input.cause);
      yield* host.parked(id, "parked with findings", named);
      return yield* Workflow.suspend(yield* WorkflowInstance);
    }),
});
