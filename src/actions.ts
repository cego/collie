import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, Predicate, Result, Schema, Struct } from "effect";
import { VerifySpecSchema } from "./verify-spec";
import {
  ProjectRef as ProjectRefSchema,
  QuietHours,
  CHECK_INS,
  Grant,
  ReleasePolicy,
} from "./project";
import { SavedStart } from "./schedule-model";
import { stringifyJson } from "./json";

const Attachments = Schema.Array(Schema.String).annotate({
  description:
    "Files to give the work, copied into the Run's own directory. In Native chat, paths on this Machine. In Desktop's Flock chat, a path on the computer Desktop runs on or <machine>:<path>; left out, the files of the human's message that asked for it go with it, and [] sends none.",
});

const Repository = Schema.String.annotate({
  description:
    "A remote URL (HTTPS or SSH), host/path, or the absolute path of a checkout whose origin names it",
});

// WARNING: set_verification.command and start.verify run as Collie's own process at the gate, outside agents' permission rules: a deliberate hole.
export const ActionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("update_intent"),
    run: Schema.String,
    change: Schema.Literals(["set-goal", "set-outcome", "add-constraint", "remove-constraint"]),
    patch: Schema.String,
    base_version: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("set_verification"),
    run: Schema.String,
    name: Schema.String,
    // WARNING: absent withdraws the check of that name.
    command: Schema.optionalKey(VerifySpecSchema.mapFields(Struct.omit(["name"]))),
  }),
  Schema.Struct({
    kind: Schema.Literal("remember_verification"),
    run: Schema.String,
    replace: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    run: Schema.String,
    step: Schema.optional(Schema.String),
    agent: Schema.optionalKey(Schema.String),
    to: Schema.optionalKey(Schema.String),
    text: Schema.String,
    // WARNING: absent means now: a human's message is about the work under way, not the next step.
    mode: Schema.Literals(["boundary", "now", "interrupt"]).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("now" as const)),
    ),
    attachments: Schema.optionalKey(Attachments),
    plan: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("hold"),
    run: Schema.String,
    before: Schema.optionalKey(Schema.String),
    // WARNING: refused at admission rather than dropped, as nothing lifts a hold at a time.
    until: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("release"),
    run: Schema.String,
    before: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("withdraw_note"), run: Schema.String, note: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("stop"), run: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("set_finding"),
    run: Schema.String,
    id: Schema.String,
    status: Schema.Literals(["dismissed", "open"]),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("answer"),
    run: Schema.String,
    choiceId: Schema.String,
    answer: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("start"),
    machine: Schema.optionalKey(Schema.String),
    workflow: Schema.String,
    inputs: Schema.Record(Schema.String, Schema.String),
    decisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    // WARNING: optional in the schema, but a start without one is refused rather than rooted where the agent asks.
    workspace: Schema.optionalKey(Schema.String),
    // WARNING: a Task named here is started into, never a new one opened beside it.
    task: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(
      Schema.Union([Schema.String, ProjectRefSchema]).annotate({
        description:
          'The Project for a new Task: <machine>:<id>, a bare id, a ProjectRef, or "none" in Desktop chat',
      }),
    ),
    fit: Schema.optionalKey(Schema.Boolean),
    title: Schema.optionalKey(Schema.String),
    verify: Schema.optionalKey(Schema.Array(VerifySpecSchema)),
    attachments: Schema.optionalKey(Attachments),
    onto: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("create_task"),
    machine: Schema.optionalKey(
      Schema.String.annotate({ description: "The Machine to create the Task on, in Flock chat" }),
    ),
    instruction: Schema.String,
    label: Schema.optionalKey(Schema.String),
    workspace: Schema.optionalKey(
      Schema.String.annotate({
        description: "The checkout or <machine>:<workspace> in Flock chat",
      }),
    ),
    // WARNING: a Task filed as it is queued can be opened on its Project straight away.
    project: Schema.optionalKey(
      Schema.Union([Schema.String, ProjectRefSchema]).annotate({
        description:
          'The Project for the Task: <machine>:<id>, a bare id, a ProjectRef, or "none" in Desktop chat',
      }),
    ),
    fit: Schema.optionalKey(Schema.Boolean),
    onto: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_create"),
    name: Schema.optionalKey(
      Schema.String.annotate({
        description: "What the sidebar calls it; a suggestion's own name when left out",
      }),
    ),
    suggestion: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "A served suggestion's key (repo:<host/path> or linear:<project id>): the Project takes its name, repository and Linear project, and its Tasks move in",
      }),
    ),
    machine: Schema.optionalKey(
      Schema.String.annotate({
        description: "The Machine that will own the Project in Flock chat",
      }),
    ),
    repository: Schema.optionalKey(Repository),
    linear: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description:
          "The Linear project's URL, slug id or id, linked in the same operation; null links none, not even a suggestion's",
      }),
    ),
    description: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Its first description, the whole markdown text; only a door speaking for the human gives one",
      }),
    ),
    source: Schema.optionalKey(
      Schema.String.annotate({
        description: "The prefill the description came from, as readme:<repo> or linear:<project>",
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_suggestion_dismiss"),
    key: Schema.String.annotate({
      description: "The suggestion's key, repo:<host/path> or linear:<project id>",
    }),
    machine: Schema.optionalKey(
      Schema.String.annotate({ description: "The Machine that suggests it, in Flock chat" }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_set_repository"),
    project: Schema.String.annotate({
      description: "The Project's id, or <machine>:<project> in Flock chat",
    }),
    repository: Schema.NullOr(Repository),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_shared_branch"),
    project: Schema.String.annotate({ description: "The Project's id" }),
    name: Schema.String.annotate({ description: "What the shared branch is called" }),
    branch: Schema.optionalKey(
      Schema.String.annotate({
        description: "The branch on origin; feature/<slug of name> when left out",
      }),
    ),
  }),
  ...Arr.map(
    ["project_star", "project_unstar", "project_archive", "project_restore"] as const,
    (kind) => Schema.Struct({ kind: Schema.Literal(kind), project: Schema.String }),
  ),
  Schema.Struct({
    kind: Schema.Literal("project_link_linear"),
    project: Schema.String,
    linear: Schema.String.annotate({
      description:
        "The Linear project's URL, slug id or id, in the workspace of this Machine's key",
    }),
  }),
  Schema.Struct({ kind: Schema.Literal("project_unlink_linear"), project: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("linear_intake"),
    issue: Schema.String.annotate({
      description: "The Linear issue's identifier (PAY-12), URL or id, in this Machine's workspace",
    }),
    project: Schema.optionalKey(Schema.String),
    // WARNING: a second Task for an issue already taken in is only ever asked for explicitly.
    distinct: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("issue_intake"),
    issue: Schema.String.annotate({
      description: "The forge issue's URL, host/path#n, or #n against the Project's repository",
    }),
    project: Schema.optionalKey(Schema.String),
    distinct: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("linear_publish"),
    task: Schema.String,
    team: Schema.String.annotate({
      description: "The Linear team's key (PAY) or id, in the workspace of this Machine's key",
    }),
    // WARNING: what Linear shows is public, so the caller may word it apart from the Task's own words.
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("linear_progress"),
    task: Schema.String,
    event: Schema.String.annotate({
      description:
        "What backs the update: the id of a decision, resolution or challenge post on the Task, or a Run of the Task whose merge is recorded",
    }),
    // WARNING: the caller words it for Linear's readers; the Task's own words may hold private context.
    text: Schema.String.annotate({ description: "The public words the linked issue shows" }),
  }),
  // WARNING: proposed only by the host, and carried out only on a human's yes.
  Schema.Struct({
    kind: Schema.Literal("linear_complete"),
    project: Schema.String,
    issue: Schema.String,
    identifier: Schema.String,
    state: Schema.Struct({ id: Schema.String, name: Schema.String }),
    from: Schema.Struct({ id: Schema.String, name: Schema.String }),
  }),
  Schema.Struct({
    kind: Schema.Literal("linear_move_back"),
    issue: Schema.String.annotate({
      description: "The moved issue's id or identifier, from the Project backlog's moved",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("task_file"),
    filings: Schema.Array(
      Schema.Struct({
        task: Schema.String,
        // WARNING: a qualified entry names the owner it is expected on, so a wrong host refuses it.
        installation: Schema.optionalKey(Schema.String),
        // WARNING: absent leaves the Task unassigned; a qualified destination is resolved at its owner.
        project: Schema.optionalKey(ProjectRefSchema),
        // WARNING: the membership the operator saw; a move that names another loses to the one that won.
        expected: Schema.optionalKey(Schema.Finite),
      }),
    ),
  }),
  ...Arr.map(["task_follow", "task_unfollow"] as const, (kind) =>
    Schema.Struct({ kind: Schema.Literal(kind), task: Schema.String }),
  ),
  Schema.Struct({ kind: Schema.Literal("task_archive"), task: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("task_restore"), task: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("task_chat"),
    task: Schema.String,
    workspace: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_open"),
    project: Schema.String.annotate({ description: "The Project's id" }),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_set"),
    project: Schema.String.annotate({ description: "The Project's id" }),
    agent: Schema.optionalKey(
      Schema.String.annotate({ description: "harness or harness/model, as a fallbacks entry" }),
    ),
    effort: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: "null drops only the override's effort",
      }),
    ),
    fallbacks: Schema.optionalKey(Schema.Array(Schema.String)),
    default: Schema.optionalKey(
      Schema.Literal(true).annotate({
        description: "Clears this Project's override, back to the manager settings",
      }),
    ),
    wake: Schema.optionalKey(
      Schema.Struct({
        routine: Schema.optionalKey(
          Schema.Literals(["warm", "next"]).annotate({
            description:
              "warm: routine News wakes it within five minutes of its last turn; next: routine waits for its next wake",
          }),
        ),
        quiet: Schema.optionalKey(
          Schema.NullOr(QuietHours).annotate({
            description:
              "HH:MM to HH:MM in the host's time zone when only urgent News wakes it; null clears",
          }),
        ),
        checkIn: Schema.optionalKey(Schema.Literals(CHECK_INS)),
      }),
    ),
    paused: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "true stops its wakes and check-in; false resumes" }),
    ),
    grants: Schema.optionalKey(
      Schema.Record(Schema.String, Grant).annotate({
        description:
          "Manager grants to change, by kind (start, follow_up, heal, answer, past_usage, merge_shared): own lets it act on its own, ask makes it escalate. Only the human, or chat carrying their words, sets own; merge_default, release and stage are locked",
      }),
    ),
    release: Schema.optionalKey(
      ReleasePolicy.annotate({
        description:
          "Project Release policy: manual (default) or automatic. Only the human, or chat carrying their words, sets automatic; setting manual is open to anyone",
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_tell"),
    project: Schema.String.annotate({ description: "The Project's id" }),
    words: Schema.optionalKey(
      Schema.String.annotate({ description: "Sent with what is held; left out, it wakes it now" }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_undo"),
    project: Schema.String.annotate({ description: "The Project's id" }),
    entry: Schema.String.annotate({
      description: "The Manager log entry to undo, by the id collie_handover lists",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_rotate"),
    project: Schema.String.annotate({ description: "The Project's id" }),
  }),
  Schema.Struct({
    kind: Schema.Literal("manager_reply"),
    to: Schema.String.annotate({ description: "Who or what this answers" }),
    words: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("task_edit_spec"),
    task: Schema.String,
    text: Schema.String,
    rationale: Schema.optionalKey(Schema.String),
    // WARNING: the revision the editor saw; an edit that names another is refused with the current one.
    base_revision: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("task_start"),
    task: Schema.String,
    // WARNING: the spec revision the caller read; a moved spec refuses it, naming the current one.
    revision: Schema.Int,
    workflow: Schema.optionalKey(
      Schema.String.annotate({
        description: "A Workflow whose launch Input is a work source; implement when left out",
      }),
    ),
    inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    workspace: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Where it is placed; the checkout the Task planned in when left out, else projects-root",
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("task_adopt_plan"),
    task: Schema.String,
    run: Schema.String,
    rationale: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("criterion_tick"),
    task: Schema.NonEmptyString,
    ticket: Schema.NonEmptyString,
    criterion: Schema.NonEmptyString,
    ticked: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("task_post"),
    task: Schema.String,
    text: Schema.String,
    // WARNING: posts on the same Task only, so an answer's link never dangles.
    about: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          "The Task's posts this answers or rests on, such as a consult and an earlier decision",
      }),
    ),
    evidence: Schema.optionalKey(
      Schema.String.annotate({ description: "The Run whose work or evidence this rests on" }),
    ),
    commitment: Schema.optionalKey(
      Schema.String.annotate({ description: "<project>:<commitment> whose outcome this records" }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("task_decision"),
    task: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("task_challenge"),
    task: Schema.String,
    decision: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("task_resolve"),
    task: Schema.String,
    decision: Schema.String,
    challenge: Schema.String,
    text: Schema.String,
  }),
  // WARNING: a commitment is kept by the host that keeps its Project, and named by the id it was given there.
  Schema.Struct({
    kind: Schema.Literal("commitment_open"),
    project: Schema.String,
    text: Schema.String,
    task: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(
      Schema.String.annotate({
        description: "Where it came from: <machine>:<run>, an agent, a review or a link",
      }),
    ),
    awaiting: Schema.optionalKey(
      Schema.String.annotate({ description: "The response still outstanding, and from whom" }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("commitment_check"),
    project: Schema.String,
    commitment: Schema.String,
    reply: Schema.optionalKey(Schema.String),
    // WARNING: a follow-up recorded by its post is recorded once, whoever records it again.
    post: Schema.optionalKey(
      Schema.String.annotate({ description: "The post on its Task this follow-up is" }),
    ),
    // WARNING: "" says nothing is outstanding any more.
    awaiting: Schema.optionalKey(Schema.String),
  }),
  // WARNING: proposed only, never acted: it becomes guidance through the operator's yes alone.
  Schema.Struct({
    kind: Schema.Literal("guidance"),
    project: Schema.String,
    text: Schema.String,
    task: Schema.optionalKey(
      Schema.String.annotate({ description: "The Task this instruction came out of" }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_describe"),
    project: Schema.String,
    text: Schema.String.annotate({ description: "The whole markdown text; empty clears it" }),
    base: Schema.optionalKey(
      Schema.Int.annotate({
        description: "The revision this text replaces; a moved one is refused",
      }),
    ),
    source: Schema.optionalKey(
      Schema.String.annotate({
        description: "The prefill it came from, as readme:<repo> or linear:<project>",
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_artefact_remove"),
    project: Schema.String,
    id: Schema.String.annotate({ description: "The Project artefact's id" }),
  }),
  Schema.Struct({
    kind: Schema.Literal("project_artefact_restore"),
    project: Schema.String,
    id: Schema.String.annotate({ description: "The removed Project artefact's id" }),
  }),
  // WARNING: proposed only, never acted: it becomes the description through the operator's yes alone.
  Schema.Struct({
    kind: Schema.Literal("project_description"),
    project: Schema.String,
    text: Schema.String,
    base: Schema.Int.annotate({ description: "The description's revision this text replaces" }),
  }),
  Schema.Struct({
    kind: Schema.Literal("commitment_close"),
    project: Schema.String,
    commitment: Schema.String,
    outcome: Schema.Literals(["fulfilled", "cancelled"]),
    text: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("resume"), run: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("followup"),
    run: Schema.String,
    text: Schema.String,
    attachments: Schema.optionalKey(Attachments),
  }),
  Schema.Struct({
    kind: Schema.Literal("take_offer"),
    reviewed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    run: Schema.String,
    offer: Schema.String,
    inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    attachments: Schema.optionalKey(Attachments),
  }),
  Schema.Struct({
    kind: Schema.Literal("navigate"),
    run: Schema.String,
    agent: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("clear_override"),
    run: Schema.String,
    agent: Schema.String,
  }),
  // WARNING: standing authority is not settable here: widening what Runs may do without asking is a grant, and a model that could ask for one would authorise itself.
  Schema.Struct({
    kind: Schema.Literal("update_defaults"),
    change: Schema.Literals(["add-constraint", "remove-constraint"]),
    // WARNING: named rather than inherited: defaults are filed per workspace, so a board confirmation would otherwise write a file no Run reads.
    workspace: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("fork_definition"),
    what: Schema.Literals(["workflow", "persona"]),
    name: Schema.String,
    as: Schema.String,
    layer: Schema.optionalKey(Schema.Literals(["user", "project"])),
    mode: Schema.optionalKey(Schema.Literals(["extends", "copy"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("home_cleanup"),
    machine: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("cleanup"), machine: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("schedule_add"),
    machine: Schema.optionalKey(Schema.String),
    name: Schema.String,
    cron: Schema.String,
    tz: Schema.optionalKey(Schema.String),
    start: SavedStart.mapFields((fields) => ({
      ...fields,
      workspace: Schema.optionalKey(fields.workspace),
      verify: Schema.optionalKey(fields.verify),
    })),
  }),
  ...Arr.map(["schedule_pause", "schedule_resume", "schedule_remove"] as const, (kind) =>
    Schema.Struct({
      kind: Schema.Literal(kind),
      machine: Schema.optionalKey(Schema.String),
      name: Schema.String,
      added: Schema.optionalKey(Schema.String),
      toggled: Schema.optionalKey(Schema.String),
    }),
  ),
  Schema.Struct({ kind: Schema.Literal("upgrade") }),
  Schema.Struct({
    kind: Schema.Literal("onboard"),
    skip: Schema.optionalKey(Schema.Array(Schema.Literals(["helle", "linear"]))),
  }),
  Schema.Struct({ kind: Schema.Literal("ask_human"), question: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("none"), why: Schema.String }),
]);
export type Action = Schema.Schema.Type<typeof ActionSchema>;

export const EscalationOption = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  recommended: Schema.optionalKey(Schema.Boolean),
  actions: Schema.optionalKey(Schema.Array(ActionSchema)),
});

export const Escalate = Schema.Union([
  Schema.String,
  Schema.Struct({
    task: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String),
    question: Schema.String,
    options: Schema.Array(EscalationOption),
  }),
]);
export type Escalate = typeof Escalate.Type;
export const decodeEscalation = Schema.decodeUnknownOption(Escalate, { onExcessProperty: "error" });
export type ActionKind = Action["kind"];

const KINDS: ReadonlySet<unknown> = new Set(
  Arr.map(ActionSchema.members, ({ fields }) => fields.kind.literal),
);

export const refusedAction = (actions: ReadonlyArray<unknown>) => {
  for (const [at, action] of actions.entries()) {
    const decoded = Schema.decodeUnknownResult(ActionSchema)(action);
    if (Result.isSuccess(decoded)) {
      continue;
    }
    const kind = Predicate.hasProperty(action, "kind") ? action.kind : null;
    return KINDS.has(kind)
      ? `actions[${at}] (kind "${String(kind)}"): ${pipe_(decoded.failure.message, Str.replaceAll(/\s+/g, " "))}`
      : `actions[${at}] has kind ${stringifyJson(kind)}, which is not a kind Collie takes`;
  }
  return null;
};

export const recipientOf = (action: Extract<Action, { kind: "deliver" }>) =>
  action.agent ?? action.to ?? "the agent at work";
