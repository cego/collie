import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import {
  FindingSchema,
  Children,
  Host,
  PlanOutputSchema,
  ReviewOutputSchema,
  Run,
  WorkflowError,
  agentWork,
  ask,
  benchmarkRefusalOf,
  contentOf,
  defineWorkflow,
  forecast,
  formatFindings,
  planReposOf,
  renderApproved,
  step,
} from "collie";
import type { VerifySpec } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import markdown from "./plan.md" with { type: "text" };
import { connection } from "./connections.ts";

const content = contentOf(markdown);
const text = Schema.String;

const planning = {
  inputs: Schema.Struct({ goal: text }),
  run: Schema.Struct({ dir: text, id: text }),
  rooting: text,
  attendance: text,
};

const prompts = {
  grill: content.template("grill", { ...planning, linear: text, kinds: text }),
  spec: content.template("spec", { ...planning, deciding: text }),
  tickets: content.template("tickets", { ...planning, checks: text }),
  unbuildable: content.template("unbuildable", { ...planning, refusal: text }),
  secondOpinion: content.template("second-opinion", planning),
  revise: content.template("revise", { ...planning, findings: text }),
  offload: content.template("offload", {
    ...planning,
    config: Schema.Struct({ linear: Schema.Struct({ team: text }) }),
  }),
  refine: content.template("refine", planning),
};

const checksOf = (approved: ReadonlyArray<VerifySpec>) =>
  approved.length === 0 ? "" : `\n\nThis Run's Checks:\n\n${renderApproved(approved)}`;

const Decided = Schema.optionalKey(Schema.Array(Schema.String)).annotate({
  description: "what we settled, one line each",
});

const Grilled = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
  slug: Schema.String.annotate({ description: "short kebab-case name for this work" }),
  outcome: Schema.String.annotate({
    description:
      "one of feature, bug, refactor, investigation, docs or migration — empty where none fits",
  }),
  decided: Decided,
});

const Spec = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
  spec: Schema.String.annotate({ description: "the spec you wrote, as a path" }),
  slug: Schema.optionalKey(Grilled.fields.slug),
  outcome: Schema.optionalKey(Grilled.fields.outcome),
  decided: Decided,
});

const Revised = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
  disputed: Schema.optionalKey(Schema.Array(FindingSchema)),
  changed: Schema.optionalKey(Schema.Array(Schema.String)),
  changelog: Schema.String.annotate({
    description:
      "one or two sentences on what changed in the plan, written for an implementer already building from it",
  }),
});

const Offloaded = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
  issue: Schema.String.annotate({ description: "the id of the one issue you created" }),
  url: Schema.String,
});

// WARNING: absent rather than empty, exactly as a front door passes them.
const launch = (options: Record<string, string>) =>
  Rec.fromEntries(Arr.filter(Rec.toEntries(options), ([, value]) => value !== ""));

const rootingOf = (options: Readonly<Record<string, string>>) =>
  options.workspace === "projects-root" ? (content.sections.get("projects-root") ?? "") : "";

const section = (name: string) => content.sections.get(name) ?? "";

const decidingOf = (task: string | null) =>
  Arr.join(
    [
      section("linear"),
      section("decide"),
      section("kinds"),
      ...(task === null ? [] : [pipe_(section("task-decision"), Str.replaceAll("{{task}}", task))]),
      "",
    ],
    "\n\n",
  );

const IMPLEMENT = "Implement now";
const ARCHITECTURE = "Architecture first";
const OPINION = "Second opinion";
const OFFLOAD = "Offload to Linear";
const REFINE = "Refine";
const FINISH = "Finish planning";
const CHOICES = [IMPLEMENT, ARCHITECTURE, OPINION, OFFLOAD, REFINE, FINISH];

// WARNING: the menu's bound is what stops a plan nobody is finishing from asking forever.
const ROUNDS = 6;

const OPINIONS = 2;

const PLANNER = "grill";

const grill = step({
  id: "grill",
  title: "Grill",
  description:
    "The planner reads the goal and the repository, and asks only what changes the work.",
  kind: "agent",
  role: "planner",
});
const spec = step({
  id: "spec",
  title: "Spec",
  description: "The planner writes SPEC.md into the Run's plan directory.",
  kind: "agent",
  role: "planner",
  produces: "plan",
});
const tickets = step({
  id: "tickets",
  title: "Tickets",
  description: "The planner writes one ticket per slice beside the spec.",
  kind: "agent",
  role: "planner",
  produces: "plan",
});
const menu = step({
  id: "menu",
  title: "End menu",
  description: "What becomes of the plan: built, second-guessed, offloaded, refined or finished.",
  kind: "question",
});
const unbuildable = step({
  id: "unbuildable",
  title: "Unbuildable",
  description: "The planner is told once why its tickets cannot be built.",
  kind: "agent",
  role: "planner",
  produces: "plan",
});
const opinion = step({
  id: "second-opinion",
  title: "Second opinion",
  description: "A reviewer of its own reads the plan.",
  kind: "agent",
  role: "reviewer",
  produces: "review",
});
const revise = step({
  id: "revise",
  title: "Revise",
  description: "The planner answers the second opinion's findings.",
  kind: "agent",
  role: "planner",
  produces: "plan",
});
const offload = step({
  id: "offload",
  title: "Offload to Linear",
  description: "The planner files the tickets as Linear issues, in the team it was told.",
  kind: "agent",
  role: "planner",
});
const refine = step({
  id: "refine",
  title: "Refine",
  description: "Another planner round over the plan.",
  kind: "agent",
  role: "planner",
  produces: "plan",
});

export default defineWorkflow({
  id: "plan",
  slices: true,
  connections: {
    uses: {
      linear: {
        with: "Offers to hand the plan to Linear",
        without: "No Linear offer",
      },
    },
  },
  title: "plan — turn a goal into a spec and tickets",
  description:
    "Turns a goal into a spec and tickets, using the repository for context and asking only for missing decisions.",
  input: Schema.Struct({
    goal: Schema.String,
    // oxlint-disable-next-line unicorn/no-thenable -- The workflow input selects the next step using string values.
    then: Schema.optionalKey(
      Schema.Union([
        Schema.Literal("").annotate({ title: "Ask when the plan is written" }),
        Schema.Literal("implement").annotate({ title: "Build it" }),
      ]).annotate({
        description:
          "implement to build the plan as soon as it is written, with nobody asked anything; empty to be asked what next",
      }),
    ),
  }),
  output: Schema.String,
  agents: {
    harness: "claude",
    model: "opus",
    effort: "high",
    roles: { reviewer: { harness: "claude", model: "opus", effort: "high" } },
  },
  // oxlint-disable-next-line unicorn/no-thenable -- the Input is named `then`
  hints: { goal: "goal", then: "reach" },
  path: [grill, spec, tickets, menu],
  outcome: { fixed: "plan" },
  followUps: [
    {
      id: "implement-now",
      title: "Implement now",
      workflow: "implement",
      when: "succeeded",
      inputs: { plan: "plan-dir" },
    },
  ],
  run: ({ input: asked }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const children = yield* Children;
      const run = yield* Run;
      const place = yield* host.place(run.id);
      const nobodyAsked = asked.then === "implement";
      const slices = place.features?.slices === true;
      if (nobodyAsked || slices) {
        yield* forecast([
          ...(slices ? [] : [grill]),
          spec,
          tickets,
          ...(nobodyAsked ? [] : [menu]),
        ]);
      }
      const input = {
        inputs: { goal: asked.goal },
        run: { dir: place.dir, id: run.id },
        rooting: rootingOf(place.options),
        attendance: pipe_(
          content.sections.get(nobodyAsked ? "unattended" : "attended") ?? "",
          Str.replaceAll("{{run.id}}", run.id),
        ),
      };
      const planDir = `${place.dir}/plan`;
      const refusalOf = (at: string) =>
        Activity.make({
          name: `repos.${at}`,
          success: Schema.NullOr(Schema.String),
          execute: planReposOf(planDir, place.cwd).pipe(
            Effect.map((plan) => plan.refusal?.message ?? null),
            Effect.catch((cause) =>
              Effect.succeed(`the plan at ${planDir} could not be read: ${cause.message}`),
            ),
          ),
        });
      const planner = { agent: PLANNER, role: "planner" };

      const grilled = slices
        ? null
        : yield* grill(
            agentWork({
              ...planner,
              operation: "grill",
              instructions: prompts.grill,
              input: { ...input, linear: section("linear"), kinds: section("kinds") },
              output: Grilled,
            }),
          );
      const specced = yield* spec(
        agentWork({
          ...planner,
          operation: "spec",
          skill: "to-spec",
          instructions: prompts.spec,
          input: { ...input, deciding: slices ? decidingOf(place.task) : "" },
          output: Spec,
        }),
      );
      const named = grilled ?? specced;
      const written = yield* tickets(
        Effect.gen(function* () {
          const done = yield* agentWork({
            ...planner,
            operation: "tickets",
            skill: "to-tickets",
            instructions: prompts.tickets,
            input: { ...input, checks: checksOf(yield* host.approved(run.id)) },
            output: PlanOutputSchema,
          });
          const refused = yield* Activity.make({
            name: "benchmarks.tickets",
            success: Schema.NullOr(Schema.String),
            execute: benchmarkRefusalOf(planDir),
          });
          if (refused !== null) {
            return yield* new WorkflowError({
              reason: `a ticket's benchmark plan is not one collie measure takes: ${refused}`,
            });
          }
          return done;
        }),
      );
      const refusal = yield* refusalOf("tickets");
      if (refusal !== null) {
        yield* unbuildable(
          agentWork({
            ...planner,
            operation: "unbuildable",
            instructions: prompts.unbuildable,
            input: { ...input, refusal },
            output: PlanOutputSchema,
          }),
        );
        const still = yield* refusalOf("unbuildable");
        if (still !== null) {
          return yield* new WorkflowError({ reason: still });
        }
      }

      let opinions = 0;
      const linear = yield* connection("linear");
      const choices = Arr.filter(
        CHOICES,
        (one) => (one !== OFFLOAD || linear.state === "ok") && (one !== OPINION || !slices),
      );
      for (let round = 1; round <= ROUNDS; round++) {
        const chosen = nobodyAsked
          ? IMPLEMENT
          : yield* menu(
              ask({
                name: `next-${round}`,
                prompt: "What next?",
                options: Arr.map(
                  opinions < OPINIONS ? choices : Arr.filter(choices, (one) => one !== OPINION),
                  (id) => ({ id, recommended: id === IMPLEMENT }),
                ),
              }),
              { round },
            );
        if (chosen === FINISH) {
          return `${written.issues_dir}: finished planning`;
        }

        if (chosen === IMPLEMENT) {
          const unrunnable = yield* refusalOf(`implement-${round}`);
          if (unrunnable !== null) {
            if (nobodyAsked) {
              return yield* new WorkflowError({ reason: unrunnable });
            }
            yield* host.record(run.id, `${IMPLEMENT} cannot run here: ${unrunnable}`);
            yield* host.parked(run.id, `${IMPLEMENT} cannot run here: ${unrunnable}`);
            continue;
          }
          yield* host.parked(run.id, null);
        }

        if (chosen === IMPLEMENT || chosen === ARCHITECTURE) {
          const building = chosen === IMPLEMENT;
          const child = yield* children.start({
            invocation: building ? "implement" : "architecture",
            workflow: building ? "implement" : "architecture",
            input: !building
              ? { goal: asked.goal }
              : nobodyAsked
                ? // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
                  { plan: planDir, then: "finish" }
                : { plan: planDir },
            options: launch({
              task: building ? (named.slug ?? "") : "",
              outcome: building ? (named.outcome ?? "") : "",
              workspace: !building && rootingOf(place.options) !== "" ? "projects-root" : "",
            }),
          });
          yield* children.result(child);
          return `${written.issues_dir}: ${chosen} as ${child.runId}`;
        }

        if (chosen === OPINION) {
          opinions += 1;
          const said = yield* opinion(
            agentWork({
              operation: `second-opinion-${opinions}`,
              role: "reviewer",
              instructions: prompts.secondOpinion,
              input,
              output: ReviewOutputSchema,
            }),
            { round: opinions, of: OPINIONS },
          );
          if (said.findings.length === 0) {
            continue;
          }
          yield* revise(
            agentWork({
              ...planner,
              operation: `revise-${opinions}`,
              instructions: prompts.revise,
              input: { ...input, findings: formatFindings(said.findings) },
              output: Revised,
            }),
            { round: opinions, of: OPINIONS },
          );
          continue;
        }

        if (chosen === OFFLOAD) {
          yield* offload(
            Effect.gen(function* () {
              const board = yield* ask({
                name: "linear-team",
                prompt: "Which Linear team do new issues go to",
              });
              yield* agentWork({
                ...planner,
                operation: `offload-${round}`,
                instructions: prompts.offload,
                input: { ...input, config: { linear: { team: board } } },
                output: Offloaded,
              });
            }),
          );
          continue;
        }

        yield* refine(
          agentWork({
            ...planner,
            operation: `refine-${round}`,
            instructions: prompts.refine,
            input,
            output: Revised,
          }),
        );
      }
      return `${written.issues_dir}: asked ${ROUNDS} times what to do next`;
    }),
});
