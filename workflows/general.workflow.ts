import { Host, Run, WorkflowError, agentWork, ask, contentOf, defineWorkflow, step } from "collie";
import { Effect, Schema } from "effect";
import markdown from "./general.md" with { type: "text" };
import { measuredBy } from "./measuring.ts";

const content = contentOf(markdown);

const Told = {
  inputs: Schema.Struct({ goal: Schema.String }),
  run: Schema.Struct({ dir: Schema.String, id: Schema.String }),
  rooting: Schema.String,
};

const task = content.template("task", { ...Told, measure: Schema.String });
const resume = content.template("resume", { ...Told, blocker: Schema.String });

const Done = Schema.Struct({
  summary: Schema.String.annotate({
    description: "what you did, or what you found, in a few sentences; it is what the card says",
  }),
  blocked: Schema.optionalKey(Schema.String).annotate({
    description:
      "a decision, approval or action only a person can give before you can finish, naming it and the options you see; leave it out when the task is done or when it went wrong",
  }),
  failed: Schema.optionalKey(Schema.String).annotate({
    description:
      "what went wrong such that the task cannot be done, whatever a person decides; leave it out when the task is done or only waits on a person",
  }),
});

const given = (text: string | undefined) => (text === undefined || text === "" ? null : text);

const taskStep = step({
  id: "task",
  title: "Task",
  description: "The generalist completes the requested work in its checkout.",
  kind: "agent",
  role: "generalist",
});

export default defineWorkflow({
  id: "general",
  title: "general — one ad-hoc task, done in place",
  description:
    "One agent does one ad-hoc task in the checkout it was started in, or finds the repository from the Projects root, and ends with its summary. Not for planning, building a change to a merge request, reviewing, renovating or an architecture survey.",
  input: Schema.Struct({ goal: Schema.String }),
  hints: { goal: "goal" },
  output: Schema.String,
  agents: { harness: "claude", model: "opus", effort: "high" },
  path: [taskStep],
  run: ({ input: asked }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const run = yield* Run;
      const place = yield* host.place(run.id);
      const told = {
        inputs: { goal: asked.goal },
        run: { dir: place.dir, id: run.id },
        rooting:
          place.options.workspace === "projects-root"
            ? (content.sections.get("projects-root") ?? "")
            : "",
      };
      let done = yield* agentWork({
        operation: "task",
        agent: "task",
        role: "generalist",
        instructions: task,
        input: {
          ...told,
          measure: measuredBy("measure.task", `${place.dir}/handoffs/<slug>.benchmark.json`),
        },
        output: Done,
      });
      for (let round = 1; ; round++) {
        const failed = given(done.failed);
        if (failed !== null) {
          return yield* new WorkflowError({ reason: failed });
        }
        const blocker = given(done.blocked);
        if (blocker === null) {
          return done.summary;
        }
        const answer = yield* ask({
          name: round === 1 ? "blocked" : `blocked-${round}`,
          prompt: `${blocker}\n\nResume sends the generalist back to the task; Finish ends this Run complete with this left undone. Tell the generalist your decision itself as a message.`,
          options: [
            {
              id: "Resume",
              detail: "The same generalist carries on, taking what you told it as your decision.",
              recommended: true,
            },
            { id: "Finish", detail: "Ends this Run complete, naming this as left undone." },
          ],
        });
        if (answer !== "Resume") {
          return `${done.summary}\n\nLeft undone: ${blocker}`;
        }
        done = yield* agentWork({
          operation: `task-${round + 1}`,
          agent: "task",
          role: "generalist",
          instructions: resume,
          input: { ...told, blocker },
          output: Done,
        });
      }
    }).pipe(taskStep),
});
