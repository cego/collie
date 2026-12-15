import * as Activity from "effect/workflow/Activity";
import * as Arr from "effect/Array";
import { Host, leaveOutstanding, Run, agentWork, contentOf, defineWorkflow, step } from "collie";
import { Effect, Schema } from "effect";
import markdown from "./investigate.md" with { type: "text" };
import { measuredBy } from "./measuring.ts";

const Findings = Schema.Struct({
  summary: Schema.String,
  blocker: Schema.optionalKey(Schema.String),
  next_action: Schema.optionalKey(Schema.String),
  report: Schema.optionalKey(
    Schema.Struct({
      installation: Schema.String,
      run: Schema.String,
      id: Schema.String,
      revision: Schema.Int,
      step: Schema.String,
    }),
  ),
  findings: Schema.Array(Schema.Struct({ what: Schema.String, evidence: Schema.String })),
});
const content = contentOf(markdown);
const investigate = step({
  id: "investigate",
  title: "Investigate",
  description: "The investigator finds the cause and reports the evidence.",
  kind: "agent",
  role: "investigator",
  produces: "evidence",
});

export default defineWorkflow({
  id: "investigate",
  title: "investigate — find and report",
  description: "One agent investigates a goal, reports its evidence and closes after reporting.",
  input: Schema.Struct({ goal: Schema.String }),
  output: Findings,
  agents: { effort: "high" },
  path: [investigate],
  hints: { goal: "goal" },
  checkout: "branch",
  closes: "reported",
  actions: [
    {
      id: "implement-selected",
      title: "Implement selected",
      workflow: "implement",
      selects: "many",
      arguments: { findings: Schema.Array(Schema.String) },
      inputs: { plan: "run-dir" },
      eligible: (facts) => facts.succeeded && facts.openFindings > 0,
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const run = yield* Run;
      const host = yield* Host;
      const place = yield* host.place(run.id);
      const result = yield* agentWork({
        operation: "investigate",
        role: "investigator",
        instructions: content.template("investigate", {
          goal: Schema.String,
          run: Schema.Struct({ dir: Schema.String }),
          measure: Schema.String,
        }),
        input: {
          goal: input.goal,
          run: { dir: place.dir },
          measure: measuredBy("measure.task", `${place.dir}/handoffs/<slug>.benchmark.json`),
        },
        output: Findings,
      });
      const ref = result.report;
      yield* leaveOutstanding(
        place.dir,
        Arr.map(result.findings, (one, index) => ({
          id: `${run.id}-F${index + 1}`,
          title: one.what,
          severity: "minor",
          evidence: one.evidence,
          ...(ref && {
            report: `${ref.installation}/${ref.run}/${ref.id}@${ref.revision} (${ref.step})`,
          }),
        })),
      );
      yield* Activity.make({
        name: "nothing-to-land",
        success: Schema.NullOr(Schema.String),
        execute: host.nothingToLand(run.id, place.cwd),
      });
      return result;
    }).pipe(investigate),
});
