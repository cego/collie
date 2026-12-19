import { Host, Run, agentWork, contentOf, defineWorkflow, step } from "collie";
import { Effect, Schema } from "effect";
import markdown from "./helper.md" with { type: "text" };

const HelperReport = Schema.Struct({
  summary: Schema.String,
  findings: Schema.optionalKey(
    Schema.Array(Schema.Struct({ what: Schema.String, evidence: Schema.String })),
  ),
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  next_action: Schema.optionalKey(Schema.String),
});

const content = contentOf(markdown);
const help = step({
  id: "helper",
  title: "Helper",
  description: "The helper completes the delegated goal and reports on its linked Thread.",
  kind: "agent",
  role: "helper",
  produces: "evidence",
});

export default defineWorkflow({
  id: "helper",
  title: "helper — delegated helper child Run",
  description:
    "One lightweight helper completes a delegated goal on its linked Thread and closes after reporting.",
  input: Schema.Struct({
    goal: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(["read-only", "isolated-worktree"])),
    thread: Schema.optionalKey(Schema.String),
    parent: Schema.optionalKey(Schema.String),
  }),
  output: HelperReport,
  path: [help],
  hints: { goal: "goal" },
  closes: "reported",
  run: ({ input }) =>
    Effect.gen(function* () {
      const run = yield* Run;
      const host = yield* Host;
      const place = yield* host.place(run.id);
      const mode = input.mode ?? "read-only";
      const modeRule =
        mode === "read-only"
          ? "Do NOT modify any files or git state in this working tree."
          : "You are running in an isolated git worktree; edits and checks here will not modify your parent's working tree.";
      return yield* agentWork({
        operation: "helper",
        role: "helper",
        instructions: content.template("helper", {
          goal: Schema.String,
          mode: Schema.String,
          modeRule: Schema.String,
          thread: Schema.String,
          parent: Schema.String,
          run: Schema.Struct({ dir: Schema.String }),
        }),
        input: {
          goal: input.goal,
          mode,
          modeRule,
          thread: input.thread ?? "none",
          parent: input.parent === undefined ? "task" : `run:${input.parent}`,
          run: { dir: place.dir },
        },
        output: HelperReport,
      });
    }).pipe(help),
});
