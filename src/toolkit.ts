// WARNING: no effects and nothing Bun-only, so Desktop's Flock chat serves the same definitions.
import * as Struct from "effect/Struct";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { Context, Effect, Option, Result, Schema, Stream } from "effect";
import * as AiError from "effect/ai/AiError";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { ActionSchema, Escalate } from "./actions";
import { DEFAULT_LIMIT, ListState } from "./run-list";
import { DEFAULT_LINES } from "./text-lines";
import { RegisterArtefact } from "./artefact-model";
import {
  AskInput,
  DelegateInput,
  EscalateInput,
  NotifyInput,
  ReplyInput,
  ThreadsInput,
} from "./collaboration-model";
import {
  ASKED_KINDS,
  ENDED_AGENT,
  headerSentence,
  mrLabel,
  mrReadiness,
  sectionOf,
  SECTIONS,
  shippingLabel,
  mrNounOf,
  sentenceAt,
} from "./board-model";
import type { ProjectSuggestion, TaskView } from "./board-model";
import { isString } from "./schema";
import type { JsonObject } from "./schema";
import { stringifyJson } from "./json";

// WARNING: a key a tool does not take is refused, never stripped: a model told 'started' would believe the goal is in force.
export const STRICT = { onExcessProperty: "error", errors: "all" } as const;

export const decodeStrict = <S extends Schema.ConstraintDecoder<unknown, never>>(schema: S) => {
  const decode = Schema.decodeUnknownResult(schema, STRICT);
  return (input: JsonObject) => Result.mapError(decode(input), (error) => error.message);
};

export const RunInput = Schema.Struct({ run: Schema.optionalKey(Schema.String) });
const specs = (description: string) =>
  Schema.optionalKey(Schema.Array(Schema.String).annotate({ description }));
const TrialInput = Schema.Struct({
  compare: specs(
    "Instead of one Run, compare two sets: the first set's Runs, each <run> or <run>=<case>",
  ),
  against: specs("The second set's Runs, as compare takes them"),
  audit: specs("<run>=<review-run>: the review Run of that Run's final tree"),
  plant: specs("<case>=<file>:<line>: a regression planted in that case"),
});

const LinesFields = {
  start: Schema.optionalKey(
    Schema.Int.annotate({
      description: "The first line, counted from 1; a search looks from here",
    }),
  ),
  count: Schema.optionalKey(
    Schema.Int.annotate({
      description: `How many lines, or matches with search; ${DEFAULT_LINES} by default`,
    }),
  ),
  search: Schema.optionalKey(
    Schema.String.annotate({
      description: "A regular expression: each matching line, with the line either side",
    }),
  ),
};
const RefField = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "A reference of the Run's to read by line or search: log, review, diff:<path>, evidence:<name>, plan:<file>, verification:<id>, or the one collie verify named",
  }),
);

export const RunListInput = Schema.Struct({
  run: Schema.optionalKey(
    Schema.String.annotate({
      description: "The Run id, as collie_herd lists it; omit for the board's selection",
    }),
  ),
  list: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "List Runs instead of answering about one" }),
  ),
  all: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "With list: History too, not only the Runs of Live Tasks",
    }),
  ),
  status: Schema.optionalKey(
    Schema.Array(ListState).annotate({
      description: "With list: only Runs in these states; a finished state reads History",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.annotate({
      description: `With list: at most this many, ${DEFAULT_LIMIT} by default`,
    }),
  ),
  fields: Schema.optionalKey(
    Schema.Literals(["summary", "full"]).annotate({
      description: "With list: summary (the default) or each Run's whole view",
    }),
  ),
  after: Schema.optionalKey(
    Schema.String.annotate({ description: "With list: a page's `next`, given alone" }),
  ),
  since: Schema.optionalKey(
    Schema.String.annotate({ description: "With list: only Runs changed after a page's `cursor`" }),
  ),
  ref: RefField,
  ...LinesFields,
  ...TrialInput.fields,
});
export const HoldInput = Schema.Struct({
  run: Schema.optionalKey(Schema.String.annotate({ description: "The Run to hold" })),
  task: Schema.optionalKey(
    Schema.String.annotate({ description: "Hold every unfinished Run of this Task" }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({ description: "Why, in the human's own words" }),
  ),
});
export const DefinitionInput = Schema.Struct({
  workflow: Schema.optionalKey(
    Schema.String.annotate({ description: "Show this Workflow, checked" }),
  ),
  persona: Schema.optionalKey(
    Schema.String.annotate({ description: "Show this Persona's instructions" }),
  ),
});

export const refused = (tool: string, why: string, takes: string) =>
  `${tool} refused the request (InvalidInput): ${why}. Nothing was done. ${takes}`;

const WhyField = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "Why you are doing this, in a sentence: a Manager's act keeps it in its Project's Manager log",
  }),
);
const EvidenceField = Schema.optionalKey(
  Schema.Array(Schema.String).annotate({
    description:
      "What you based it on: Run, Task, merge request or artefact ids, or links, kept with the why",
  }),
);

export const ProposeInput = Schema.Struct({
  interpretation: Schema.String,
  actions: Schema.Array(ActionSchema),
  request_id: Schema.optionalKey(Schema.String),
  why: WhyField,
  evidence: EvidenceField,
  escalate: Schema.optionalKey(
    Escalate.annotate({
      description:
        "A Task id for a destructive yes/no choice, or a Manager's {task or project, question, options}. Give 2–4 options with distinct ids, title, one-line detail and optional actions, exactly one recommended. Leave top-level actions empty for options.",
    }),
  ),
});

const ProjectOwnerField = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "In place of run: the Project the artefact belongs to, as <project id> or <machine>:<project id>",
  }),
);

const SettleSchema = Schema.Union([
  Schema.Struct({
    ...RegisterArtefact.fields,
    kind: Schema.Literal("artefact_register"),
    run: Schema.optionalKey(Schema.String),
    project: ProjectOwnerField,
    artefactKind: RegisterArtefact.fields.kind,
  }),
  Schema.Struct({
    kind: Schema.Literal("confirm"),
    option: Schema.optionalKey(Schema.String),
    words: Schema.optionalKey(Schema.String),
    proposal: Schema.String,
    hash: Schema.String,
    text: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Guidance or a Project description only: the operator's own wording, accepted instead of the proposed one",
      }),
    ),
    skip: Schema.optionalKey(
      Schema.Array(Schema.Int).annotate({
        description:
          "A suggestion to move finished Linear issues only: the indices of its actions to leave as they are",
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("decline"), proposal: Schema.String, hash: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("disposition"),
    run: Schema.String,
    became: Schema.Literals(["merged", "abandoned", "superseded"]),
    ref: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("seen"), run: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("artefact_seen"),
    run: Schema.optionalKey(Schema.String),
    project: ProjectOwnerField,
    id: Schema.String,
    revision: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("artefact_unseen"),
    run: Schema.optionalKey(Schema.String),
    project: ProjectOwnerField,
    id: Schema.String,
  }),
]);
export type Settle = Schema.Schema.Type<typeof SettleSchema>;
export const SETTLE_KINDS = [
  "artefact_register",
  "confirm",
  "decline",
  "disposition",
  "seen",
  "artefact_seen",
  "artefact_unseen",
] as const;

export const DO_ACTION_KINDS = [
  ...ASKED_KINDS,
  "create_task",
  "project_create",
  "project_star",
  "project_unstar",
  "project_archive",
  "project_restore",
  "project_link_linear",
  "project_set_repository",
  "project_shared_branch",
  "project_suggestion_dismiss",
  "project_unlink_linear",
  "project_describe",
  "project_artefact_remove",
  "project_artefact_restore",
  "linear_intake",
  "issue_intake",
  "linear_publish",
  "linear_progress",
  "linear_move_back",
  "task_file",
  "task_follow",
  "task_unfollow",
  "task_archive",
  "task_restore",
  "task_chat",
  "manager_open",
  "manager_set",
  "manager_tell",
  "manager_rotate",
  "manager_undo",
  "manager_reply",
  "task_start",
  "task_edit_spec",
  "task_adopt_plan",
  "criterion_tick",
  "task_post",
  "task_decision",
  "task_challenge",
  "task_resolve",
  "commitment_open",
  "commitment_check",
  "commitment_close",
] as const;

export const DO_KINDS: ReadonlySet<string> = new Set([...DO_ACTION_KINDS, ...SETTLE_KINDS]);
const SETTLE_KIND_SET: ReadonlySet<string> = new Set(SETTLE_KINDS);

const MEMBERS = new Map<
  string,
  (typeof ActionSchema.members | typeof SettleSchema.members)[number]
>(
  Arr.map([...ActionSchema.members, ...SettleSchema.members], (member) => [
    member.fields.kind.literal,
    member,
  ]),
);

const DO_MEMBERS = Arr.filter([...MEMBERS.values()], (member) =>
  DO_KINDS.has(member.fields.kind.literal),
);

export const RUN_SCOPED_KINDS: ReadonlySet<string> = new Set(
  Arr.flatMap(DO_MEMBERS, (member) => ("run" in member.fields ? [member.fields.kind.literal] : [])),
);

const AskedInput = Schema.Struct({
  actions: Schema.Array(Schema.Union(DO_MEMBERS)),
  request_id: Schema.optionalKey(Schema.String),
  why: WhyField,
  evidence: EvidenceField,
});
export const decodeAsked = decodeStrict(AskedInput);

const DoInput = Schema.Struct({
  request_id: Schema.optionalKey(Schema.String),
  why: WhyField,
  evidence: EvidenceField,
  actions: Schema.Array(
    Schema.Union(
      Arr.map(DO_MEMBERS, (member) =>
        "run" in member.fields
          ? member.mapFields((fields) => ({ ...fields, run: Schema.optionalKey(Schema.String) }))
          : member,
      ),
    ),
  ),
});

function wrongActions(tool: string, input: JsonObject) {
  const loose = decodeLoose(input);
  if (loose._tag === "None") {
    return [];
  }
  return Arr.flatMap(loose.value.actions, (action, at) => {
    const kind = isString(action["kind"]) ? action["kind"] : stringifyJson(action["kind"] ?? null);
    const member = MEMBERS.get(kind);
    if (!member) {
      return [
        `actions[${at}] has kind ${kind}, which is none of ${Arr.join([...MEMBERS.keys()], ", ")}`,
      ];
    }
    if (tool === "collie_do" && !DO_KINDS.has(kind)) {
      return [
        `actions[${at}] (kind "${kind}") is carried out through collie_propose, not collie_do`,
      ];
    }
    if (tool === "collie_propose" && SETTLE_KIND_SET.has(kind)) {
      return [
        `actions[${at}] (kind "${kind}") is carried out through collie_do, not collie_propose`,
      ];
    }
    const takes = Struct.keys(member.fields);
    const extra = Arr.filter(
      Struct.keys(action),
      (key) => !Arr.some(takes, (name) => name === key),
    );
    if (extra.length === 0) {
      const own = decodeStrict(member)(action);
      return Result.isFailure(own) ? [`actions[${at}] (kind "${kind}"): ${own.failure}`] : [];
    }
    const hints = Arr.filter(
      [
        extra.includes("goal") ? 'a Run\'s goal is an Input: put it in "inputs"' : null,
        extra.includes("constraints") || extra.includes("constraint")
          ? "constraints are added with update_intent on the started Run, or update_defaults on the workspace before it starts"
          : null,
      ],
      (hint) => hint !== null,
    );
    return [
      `actions[${at}] (kind "${kind}") does not take ${Arr.join(extra, ", ")}; a ${kind} takes ${Arr.join(takes, ", ")}${hints.length > 0 ? ` (${Arr.join(hints, "; ")})` : ""}`,
    ];
  });
}

export const refusedActions = (tool: string, input: JsonObject, why: string, takes: string) => {
  const wrong = wrongActions(tool, input);
  return refused(tool, wrong.length > 0 ? Arr.join(wrong, "; ") : why, takes);
};

const collieTool = <const Name extends string, P extends Schema.Constraint>(
  name: Name,
  options: {
    readonly title: string;
    readonly readOnly: boolean;
    readonly description: string;
    readonly parameters: P;
  },
) =>
  Tool.make(name, {
    description: options.description,
    parameters: options.parameters,
    success: Schema.String,
    failureMode: "return",
    needsApproval: false,
  })
    .annotate(Tool.Title, options.title)
    .annotate(Tool.Readonly, options.readOnly);

export const searchesArtefacts = (input: {
  readonly run?: string;
  readonly project?: string;
  readonly query?: string;
  readonly kind?: string;
  readonly role?: string;
  readonly unseen?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}) =>
  (input.run === undefined && input.project === undefined) ||
  Arr.some(
    [input.query, input.kind, input.role, input.unseen, input.cursor, input.limit],
    (given) => given !== undefined,
  );

export const CollieTools = Toolkit.make(
  collieTool("collie_artefacts", {
    readOnly: true,
    title: "A Run's retained material",
    description:
      "List a Run's attachments, plan, evidence and handoffs without marking them seen. Without run, or with query, kind, role, unseen, cursor or limit, search retained material across Runs and Machines instead: by words in a title, description, URL or source path (not file contents); run then filters to one Run, as <installation>:<run> or <machine>:<run> where the bare id is on two Machines; a page names each Machine not searched, and next is the cursor for more. Give id to inspect metadata; give id and revision to read that revision: a text one by line (start, count, or search for matching lines with one line either side), anything else, or with offset, an immutable part as base64. Give run and ref to read one of the Run's references (log, review, diff:<path>, evidence:<name>, plan:<file>, verification:<id>) the same way. A read by line states total, from and to, complete, and next: the start that reads on. refresh reconciles source files. Use collie_do artefact_seen with the inspected revision or artefact_unseen to change the receipt. To hand over a file you made, collie_do artefact_register with run and an absolute path: the host keeps a copy and follows later changes; a retry with the same path returns the same artefact.",
    parameters: Schema.Struct({
      run: Schema.optionalKey(Schema.String),
      project: ProjectOwnerField,
      id: Schema.optionalKey(Schema.String),
      revision: Schema.optionalKey(Schema.Int),
      offset: Schema.optionalKey(Schema.Int),
      refresh: Schema.optionalKey(Schema.Boolean),
      query: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(Schema.String),
      role: Schema.optionalKey(Schema.String),
      unseen: Schema.optionalKey(Schema.Boolean),
      cursor: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
      ref: RefField,
      ...LinesFields,
    }),
  }),
  collieTool("collie_herd", {
    readOnly: true,
    title: "The Herd",
    description:
      "The board as the human sees it, card for card: its header sentence, then every " +
      "card under Needs you, Working, Waiting on you and Finished with its run id, state, " +
      "merge request or branch, agents and sentence. Herd-wide and never narrowed by what " +
      "the board is filtered to or which card is open. It ends with `complete`; where more " +
      "cards exist than fit, it says how many were left out and the `next` to give back as " +
      "`after` for the rest. Read this before answering anything about " +
      "the flock, and again when the answer has to be current.",
    parameters: Schema.Struct({
      machine: Schema.optionalKey(Schema.String),
      after: Schema.optionalKey(
        Schema.String.annotate({
          description: "A previous answer's `next`, for the cards after it",
        }),
      ),
    }),
  }),
  collieTool("collie_run", {
    readOnly: true,
    title: "One Run",
    description:
      "One Run in detail: its goal, the constraints bounding it, the Choice it is waiting " +
      "on with every option and the collie_do action that answers it, each Choice already " +
      "answered with who answered it and when, what it ended with, the Runs it started, " +
      "its merge request with the state and checks the merge watch last recorded and its " +
      "branch, where its plan is, its findings, disposition and outcome to prove, the last " +
      "lines it recorded, the offers it makes now and why any is unavailable, " +
      "the work it has handed over with the evidence and the gaps in it, " +
      "and any drift nobody has settled. Use it when a question is about a particular Run " +
      "rather than the flock. " +
      "Name the Run; with no `run` it answers about whatever the board has selected, and " +
      "says which that was. With `list: true` it lists the flock's Runs instead, as " +
      "`collie run list` does: a page of summaries, newest first, with `complete`, `next` " +
      "(give it back as `after` for the rest) and `cursor` (give it back as `since` for what " +
      "changed after it). With `run` and `ref` it reads one of the Run's references by line " +
      "instead: `start` and `count`, or `search` for the matching lines with one line either " +
      "side; the answer states `total`, `from`, `to`, `complete` and `next`, the `start` " +
      "that reads on. With `compare` and `against` it compares two sets of Runs instead, " +
      "as `collie run metrics --compare … --against …` does.",
    parameters: RunListInput,
  }),
  collieTool("collie_workspaces", {
    readOnly: true,
    title: "Where work can be started",
    description:
      "The open Tasks, with the directory each works in, the Projects root, and each " +
      "workflow that can be started with the Inputs it takes. Read this before proposing a " +
      "launch: a Run belongs to the repository it is about, and the Home is Collie's own " +
      "namespace, not anybody's checkout. A start names a checkout's path — a path on the " +
      "Machine the start goes to — or a repository's directory name under that Machine's " +
      "Projects root, so a repository missing from this list is no reason to send the human " +
      "to the board.",
    parameters: Tool.EmptyParams,
  }),
  collieTool("collie_task_changes", {
    readOnly: true,
    title: "A Task's merge requests and reviews",
    description:
      "One Task's merge requests, each once by its repository and number with every Run that " +
      "opened or targeted it, the Runs whose bare merge request number names no repository, " +
      "and every review report its Runs keep: each reviewer's and the synthesis apart, with " +
      "its verdict, findings, open findings and the revision it recorded. A revision the " +
      "report did not record is said as not recorded, never taken from the merge request.",
    parameters: Schema.Struct({
      task: Schema.String.annotate({ description: "The Task's id, as collie_workspaces lists it" }),
    }),
  }),
  collieTool("collie_change_diff", {
    readOnly: true,
    title: "A merge request's exact diff",
    description:
      "The diff of one merge request a Run opened or targeted, as GitLab or GitHub has it at its " +
      "newest head or at the head given: its base, start and head, and a page of its files, each " +
      "with its status, counts and what the forge left out. Give file for that file's patch, a " +
      "page of lines at a time; a very long line is cut and says how much. Each page says the " +
      "start that reads on. The Run's own branch patch is collie_artefacts' ref diff:<path>.",
    parameters: Schema.Struct({
      run: Schema.String.annotate({ description: "The Run whose merge request it is" }),
      mr: Schema.String.annotate({
        description: "The merge request: its URL, or as collie_task_changes names it",
      }),
      head: Schema.optionalKey(
        Schema.String.annotate({ description: "The revision to read at; the newest by default" }),
      ),
      file: Schema.optionalKey(
        Schema.String.annotate({ description: "One file's path, for its patch by line" }),
      ),
      start: Schema.optionalKey(
        Schema.Int.annotate({ description: "The first file, or with file the first line, from 1" }),
      ),
      count: Schema.optionalKey(
        Schema.Int.annotate({
          description: `How many files or lines; ${DEFAULT_LINES} by default`,
        }),
      ),
    }),
  }),
  collieTool("collie_receipts", {
    readOnly: true,
    title: "What actually happened",
    description:
      "Everything one Run is waiting on the human for — the Choice it asks with how to " +
      "answer it, and the proposals with their id and hash — and every message that has been sent " +
      "to its agents with the state each actually reached. `submitted` is that it was sent, " +
      "`acknowledged` is that the agent took a turn after it, and whether the work went " +
      "where it was told is the drift judgement in collie_run — different facts, none of " +
      "them standing in for another. Read this instead of saying that something was done. With no `run` it " +
      "answers about whatever the board has selected, and says which that was.",
    parameters: RunInput.mapFields((fields) => ({
      run: fields.run.annotate({ description: "The Run id; omit for the board's selection" }),
    })),
  }),
  collieTool("collie_handover", {
    readOnly: true,
    title: "A Project's handover",
    description:
      "A Project's grants, what its Manager does on its own and what it asks the human for, " +
      "then the commitments its Manager has made and not yet closed, kept by the host " +
      "that keeps the Project across chats, harnesses and restarts: each with its Task, " +
      "where it came from, the response still outstanding, its replies and when it was last " +
      "checked. One unchecked for a while is marked stale: recheck its source, then record " +
      "what you found with `commitment_check`. `about` puts the entries most relevant to " +
      "a question first; `task` and `source` keep only that Task's or source's; " +
      "`closed` adds the fulfilled and cancelled ones with their outcome. Pages by `after`. " +
      "Then the Manager log, newest first: each act its Manager carried out on its own, with " +
      "its grant, its why and evidence, its receipt and its undo; `log_before` reads on.",
    parameters: Schema.Struct({
      project: Schema.optionalKey(
        Schema.String.annotate({ description: "The Project's id; a Project's chat means its own" }),
      ),
      about: Schema.optionalKey(Schema.String),
      task: Schema.optionalKey(Schema.String),
      source: Schema.optionalKey(Schema.String),
      closed: Schema.optionalKey(Schema.Boolean),
      after: Schema.optionalKey(Schema.Finite),
      limit: Schema.optionalKey(Schema.Finite),
      log_before: Schema.optionalKey(
        Schema.String.annotate({ description: "Read the Manager log on from this entry's id" }),
      ),
    }),
  }),
  collieTool("collie_linear", {
    readOnly: true,
    title: "A Project's Linear backlog",
    description:
      "The open issues of the Linear project a Project is linked to, read by the host that " +
      "keeps the Project with that Machine's own Linear key, which no agent sees. Nothing is " +
      "taken into Collie by reading: the board shows only the work taken in. Pages by " +
      "`after`, the cursor the previous answer ended with. Link or relink a Project with " +
      "collie_do and `project_link_linear`; relinking changes only this backlog.",
    parameters: Schema.Struct({
      project: Schema.optionalKey(
        Schema.String.annotate({ description: "The Project's id; a Project's chat means its own" }),
      ),
      after: Schema.optionalKey(Schema.String),
    }),
  }),
  collieTool("collie_backlog", {
    readOnly: true,
    title: "A Project's backlog",
    description:
      "The open work a Project's backlog shows: its linked Linear project's open issues, else " +
      "its repository's open forge issues, each with the Task it was taken in as. Nothing is " +
      "taken in by reading. Take one in with collie_do and `linear_intake` or `issue_intake`. " +
      "Pages by `after`, the cursor the previous answer ended with.",
    parameters: Schema.Struct({
      project: Schema.optionalKey(
        Schema.String.annotate({ description: "The Project's id; a Project's chat means its own" }),
      ),
      after: Schema.optionalKey(Schema.String),
    }),
  }),
  collieTool("collie_guidance", {
    readOnly: true,
    title: "Project guidance",
    description:
      "The instructions the operator approved for a Project, and the guidance proposals " +
      "still waiting or rejected: each with the wording proposed, the rationale, the Task " +
      "it came from, who proposed it and who answered it when. An accepted entry's wording " +
      "is the operator's, which may differ from what was proposed. Propose guidance with " +
      "collie_propose and one `guidance` action, the rationale as the interpretation. A " +
      "request carrying the human's words — their own, or a chat's turn on them — accepts, " +
      "edits or rejects a waiting proposal itself, with collie_do `confirm` (their wording " +
      "as `text`) or `decline`. Use the proposal id and hash shown here. Only a request " +
      "carrying the human's words can confirm. Omit `project` for every Project, including archived ones.",
    parameters: Schema.Struct({
      project: Schema.optionalKey(
        Schema.String.annotate({ description: "The Project's id; omit for every Project" }),
      ),
    }),
  }),
  collieTool("collie_project", {
    readOnly: true,
    title: "A Project's description",
    description:
      "What a Project is, in the human's own words: its markdown description with its " +
      "revision, who wrote it and when, read from the host that keeps the Project, and the " +
      "description proposals waiting for the operator. It is context, not an instruction. " +
      "A request carrying the human's words — their own, or a chat's turn on them — writes " +
      "it with collie_do and one `project_describe` action holding the whole new text and " +
      "the revision it read as `base`, and answers a waiting proposal with `confirm` or " +
      "`decline` using the proposal id and hash shown here. An agent without the human's " +
      "words proposes a change with collie_propose and one " +
      "`project_description` action holding the whole new text and the revision it read as " +
      "`base`, its reason as the interpretation, for the human to accept, edit or decline.",
    parameters: Schema.Struct({
      project: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "The Project's id, or <machine>:<project> for one another Machine keeps; a Project's chat means its own",
        }),
      ),
      sources: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "Also read what could prefill an empty description: the linked Linear project's overview and README.md from the checkout of the Project's latest Run. Nothing is saved",
        }),
      ),
    }),
  }),
  collieTool("collie_report", {
    readOnly: true,
    title: "How Runs went",
    description:
      "`collie run report`: every Run since a date tallied by how it ended, then the " +
      "measures Collie is judged by — review rounds and how many hit the cap, merged " +
      "against superseded against abandoned, steers, follow-ups, deliveries and " +
      "corrections by who sent them, verifications with the repeated ones and the ones " +
      "named only by their executable, parks by reason, and peak context tokens. Each " +
      "measure names the Run ids it counts, so an answer can cite them.",
    parameters: Schema.Struct({
      since: Schema.optionalKey(
        Schema.String.annotate({
          description: "Only Runs admitted at or after this ISO date; omit for every Run",
        }),
      ),
    }),
  }),
  collieTool("collie_news", {
    readOnly: false,
    title: "What has happened since you last looked",
    description:
      "Meaningful developments nobody has told you about yet: Runs that ended, halted, " +
      "are waiting on the human, cannot show what they set out to prove, drifted past what " +
      "Collie could correct, or are going round in circles. Routine activity is not here " +
      "and is not meant to be — it is on the board. Reading this marks the items read, so " +
      "read it when a turn begins and tell the human what is in it; do not read it twice " +
      "for one answer. It says how many older items it left out.",
    parameters: Tool.EmptyParams,
  }),
  collieTool("collie_definitions", {
    readOnly: true,
    title: "What can be run, and what it says",
    description:
      "The Workflows and Personas this installation has, in every Layer. With no input " +
      "it names them all; `workflow` shows one resolved — its Steps, the Inputs it takes " +
      "and anything that would stop it running — and `persona` shows one's instructions. " +
      "Read this before proposing a launch or a fork: a Workflow's real Inputs are what " +
      "it resolves to, not what its file looks like.",
    parameters: DefinitionInput,
  }),
  collieTool("collie_installation", {
    // WARNING: doctor fetches refs, which writes to the object store: bounded, and still not a read.
    readOnly: false,
    title: "This installation",
    description:
      "Everything that is not about a Run: what Collie needs and whether it is there, " +
      "which workspace this Herd's Home is and what proves it, the panes an older " +
      "release left that a cleanup would close, what a cleanup sweep would remove and keep, " +
      "this Machine's Schedules — when each fires next, whether it is paused and what its " +
      "last occurrence became — " +
      "the constraints every new Run begins " +
      "with, and which harness this conversation is running in. Read this before " +
      "proposing an upgrade, an onboarding, a cleanup, a change to the defaults or to a Schedule.",
    parameters: Tool.EmptyParams,
  }),
  collieTool("collie_models", {
    readOnly: true,
    title: "Which models a Machine can run",
    description:
      "Which models and efforts each harness installed on a Machine offers, as that " +
      "Machine's host last read them from the harnesses themselves, with each model's " +
      "default effort and whether the harness hides it. A harness that could not be read " +
      "says why and lists Collie's own table instead. `machine` names one Machine; without " +
      "it the answer is for every Machine there is to ask. `harness` keeps one harness. " +
      "Read this before saying which model or effort a Machine can run.",
    parameters: Schema.Struct({
      machine: Schema.optionalKey(Schema.String),
      harness: Schema.optionalKey(Schema.String),
    }),
  }),
  collieTool("collie_connections", {
    readOnly: true,
    title: "Which services each Machine is logged in to",
    description:
      "Each Machine's Connections: GitLab, GitHub, Linear, Helle and Slack, with the account, " +
      "whether its login is absent or broken, and the fix. `machine` keeps one Machine; " +
      "without it the Flock chat reads every Machine it can reach. Credentials are never returned.",
    parameters: Schema.Struct({ machine: Schema.optionalKey(Schema.String) }),
  }),
  collieTool("collie_hold", {
    readOnly: false,
    title: "Hold a Run, or a whole Task",
    description:
      "Stop a Run — or every unfinished Run of a Task — taking on new work. What is " +
      "already running carries on; the Run parks at its next boundary instead of starting " +
      "the next thing. Carried out at once, because it is the human's own instruction: do " +
      "not propose a hold they asked for. Name the Run by the id `collie_herd` lists, or " +
      "the Task by the id `collie_workspaces` lists. It is held until someone " +
      "releases it; nothing lifts a hold at a time.",
    parameters: HoldInput,
  }),
  collieTool("collie_do", {
    readOnly: false,
    title: "Do what the board does",
    description:
      "Carry out, at once, anything the board does: its own actions " +
      `on a named Run (${Arr.join(ASKED_KINDS, ", ")}), \`create_task\` to queue a Task from one ` +
      "instruction before any Run exists, `task_post`, `task_decision`, `task_challenge` " +
      "and `task_resolve` to write on a Task (a `task_post` can name the posts it answers in " +
      "`about` and the Run it rests on as `evidence`), `commitment_open`, `commitment_check` " +
      "(with `post` to record a follow-up once) and " +
      "`commitment_close` to keep a Project's handover (close one only once fulfilled or " +
      "cancelled, never for its age), `task_edit_spec` to amend its plan against the " +
      "revision you read, `task_adopt_plan` to adopt a Run's plan, `criterion_tick` to tick " +
      "or untick one of its acceptance criteria, `task_chat` to open a Task's chat in a core " +
      "terminal (or name the one already live; `workspace` plans it in a detached checkout or " +
      "at `projects-root`; `text` types a human's words into it; a Run's agent asks it with `collie_ask` to `task` instead), `task_start` to hand a ready spec revision to Collie (a Workflow whose " +
      "work source it fills with that revision's plan; handed over at once for humans, chats and " +
      "Project Managers, and waiting for a human's yes on the Task when a Run agent asks), " +
      "`disposition` to record what became of a finished Run's work, and `seen` to acknowledge " +
      "a finished Run's report for every board. To `confirm` or `decline`, use the proposal id " +
      "and hash from `collie_guidance` for guidance, `collie_project` for descriptions or " +
      "`collie_receipts` for a Run. In Desktop chat with several Machines, set `proposal` " +
      "to `<machine>:<proposal id>` using the Machine that listed it. " +
      "`take_offer` takes one of a Run's offers by the id `collie_run` lists, with " +
      "what its own arguments take as `inputs`. For a selecting offer, give `findings` as a JSON array of distinct finding IDs encoded as a string. " +
      "Use `set_finding` with run, id, status dismissed and a reason, or status open to reopen. When the human asks for what a Run offers " +
      '("release it", "stage it", "fix the findings"), take the matching offer rather than ' +
      "start its Workflow fresh. `release` lifts a hold; it does not release a merge " +
      "request. This is not a proposal: it is done, and the board shows the result. Do not " +
      "send the human to the board for one of these. Name a Run by the id " +
      "`collie_herd` lists, or leave `run` out to act on the card the board has open, " +
      "which the answer then names. What is not here is what you would be asking for yourself — " +
      "amending an Intent, forking a definition, changing the defaults, upgrading, " +
      "cleaning up — and that is `collie_propose`. Reuse request_id with the same actions " +
      "when explicitly retrying an unconfirmed request; inspect unknown outcomes first.",
    parameters: DoInput,
  }),
  collieTool("collie_propose", {
    readOnly: false,
    title: "Carry out a request",
    description:
      "Carry out the human's requested actions and return their results, including the " +
      "kinds `collie_do` does not take: amending an Intent, forking a definition, changing " +
      "a workspace's defaults, a cleanup, an upgrade, onboarding this Machine, " +
      "or schedule_add, schedule_pause, schedule_resume and schedule_remove. " +
      "A schedule_add names its cron, optional tz and start (workflow, every Input, " +
      "workspace and optional verify); the others name the Schedule. In Desktop's Flock " +
      "chat name machine, or qualify the Schedule's name or start.workspace with <machine>:; " +
      "a cleanup or home_cleanup there names machine. " +
      "Native chat acts on its own Machine and reports which. No separate " +
      "confirmation: they asked. " +
      "Reuse request_id when retrying the same request. Use reads for questions, not this. " +
      "Name every Run by the id `collie_herd` lists — a Run that does not exist is refused " +
      "rather than guessed at, and if you are not sure which the human meant, ask them " +
      "instead of proposing. `interpretation` is what you understood, in their words. " +
      "With `escalate` naming a Task, nothing is carried out: a destructive choice with no " +
      "recoverable backup waits for the operator's confirm, bound to its actions and each " +
      "named Run's tree. A Manager escalates what needs the human's pick with a question and options. " +
      "Only the human or chat carrying their words answers with collie_do confirm, option id and optional words.",
    parameters: ProposeInput,
  }),
  collieTool("collie_ask", {
    readOnly: false,
    title: "Ask another agent on a Collaboration Thread",
    description:
      "Ask a live Run or agent a question on a host-owned Collaboration Thread. Pass `thread` to " +
      "continue an existing multi-turn Thread. Blocks briefly inline (up to `waitSeconds`, default 60s) " +
      'and returns the reply directly if answered in time; otherwise returns `{ status: "waiting", ' +
      "thread, waitingOn }` and places the asking step in `waiting_on_thread` until Delivery wakes it " +
      "with the answer.",
    parameters: AskInput,
  }),
  collieTool("collie_reply", {
    readOnly: false,
    title: "Answer an open Collaboration Thread",
    description:
      "Answer an open Collaboration Thread by its `thread` id. Settles the current turn, clears " +
      "the requester's wait state, and wakes the asking agent directly (inline or via host Delivery).",
    parameters: ReplyInput,
  }),
  collieTool("collie_escalate", {
    readOnly: false,
    title: "Escalate a Collaboration Thread up the authority ladder",
    description:
      "Transfer ownership of an open Collaboration Thread up the authority ladder (`task` -> `pm` " +
      "-> `human`), increment hop count, and open a standard Collie Decision when escalated to `human`.",
    parameters: EscalateInput,
  }),
  collieTool("collie_notify", {
    readOnly: false,
    title: "Send a non-blocking Collaboration Thread notification",
    description:
      "Append a non-blocking notification to an existing Thread or Task Room and enqueue it for " +
      "warm-batched delivery without blocking the caller or cold-waking sleeping targets.",
    parameters: NotifyInput,
  }),
  collieTool("collie_threads", {
    readOnly: true,
    title: "List or read Collaboration Threads",
    description:
      "Read Collaboration Threads filtered by `thread`, `task`, `project`, `run`, or `status`, " +
      "with incremental `lastSeq` (`seq > lastSeq`) delta reads so you never replay full transcripts.",
    parameters: ThreadsInput,
  }),
  collieTool("collie_delegate", {
    readOnly: false,
    title: "Delegate work to a lightweight helper child Run",
    description:
      "Spawn a built-in lightweight `helper` child Run inside the caller's Task linked to a new " +
      'or existing Thread. Defaults to `"read-only"` mode (no working-tree edits) or ' +
      '`"isolated-worktree"` for isolated edits, uses the `short` (5m) prompt-cache TTL policy, ' +
      'auto-closes on report (`closes: "reported"`), and enforces depth/concurrency caps.',
    parameters: DelegateInput,
  }),
);

export type ToolName = keyof typeof CollieTools.tools;

export const SubmitInput = Schema.Struct({ output: Schema.Json });

export const SubmitTool = collieTool("collie_submit", {
  readOnly: false,
  title: "Hand in your Output",
  description:
    "Submit the Output your step's contract describes, as `output`: the same JSON you would " +
    'write to its file. It is decoded as the file is, and answers "accepted" or every problem ' +
    "it found, with nothing written: correct them and submit again. Writing the file still works.",
  parameters: SubmitInput,
});

export const ROLE_TOOLS = new Map<string, ReadonlyArray<ToolName>>([
  [
    "implementer",
    [
      "collie_run",
      "collie_artefacts",
      "collie_report",
      "collie_do",
      "collie_ask",
      "collie_reply",
      "collie_escalate",
      "collie_notify",
      "collie_threads",
      "collie_delegate",
    ],
  ],
  [
    "reviewer",
    [
      "collie_run",
      "collie_artefacts",
      "collie_report",
      "collie_ask",
      "collie_reply",
      "collie_escalate",
      "collie_notify",
      "collie_threads",
      "collie_delegate",
    ],
  ],
  [
    "healer",
    [
      "collie_do",
      "collie_artefacts",
      "collie_report",
      "collie_run",
      "collie_ask",
      "collie_reply",
      "collie_escalate",
      "collie_notify",
      "collie_threads",
      "collie_delegate",
    ],
  ],
  [
    "helper",
    [
      "collie_run",
      "collie_artefacts",
      "collie_report",
      "collie_ask",
      "collie_reply",
      "collie_escalate",
      "collie_notify",
      "collie_threads",
      "collie_delegate",
    ],
  ],
]);

export const TAKES: Record<ToolName, string> = {
  collie_artefacts:
    'It takes {"run":"<run id>","id":"<optional artefact id>","revision":1,"offset":0,"refresh":false}, {"run":"<run id>","ref":"log","start":1,"count":200,"search":"<optional pattern>"}, or to search {"query":"<words>","run":"<optional run>","kind":"<optional>","role":"<optional>","unseen":true,"cursor":"<optional>","limit":50}.',
  collie_herd: 'It takes nothing, or {"machine": "<name>"} and {"after": "<next>"}.',
  collie_run: `It takes {"run": "<run id>"}, nothing at all for the board's selection, {"list": true} with "status", "limit", "fields", "since", or "after" alone, {"run": "<run id>", "ref": "log"} with "start", "count" or "search", or {"compare": [...], "against": [...]} with optional "audit" and "plant" to compare two sets of Runs.`,
  collie_workspaces: "It takes nothing.",
  collie_task_changes: 'It takes {"task": "<task id>"}.',
  collie_change_diff:
    'It takes {"run": "<run id>", "mr": "<merge request>"}, with "head", "file", "start" or "count".',
  collie_receipts: `It takes {"run": "<run id>"}, or nothing at all for the board's selection.`,
  collie_handover:
    'It takes {"project": "<project id>"}, with "about", "task", "source", "closed", "after", "limit" or "log_before".',
  collie_guidance: 'It takes nothing, or {"project": "<project id>"}.',
  collie_linear: 'It takes {"project": "<project id>"}, with "after".',
  collie_backlog: 'It takes {"project": "<project id>"}, with "after".',
  collie_project: 'It takes {"project": "<project id>"} or {"project": "<machine>:<project id>"}.',
  collie_report: 'It takes nothing, or {"since": "<ISO date>"}.',
  collie_news: "It takes nothing.",
  collie_definitions: 'It takes {"workflow": "<name>"} or {"persona": "<name>"}.',
  collie_installation: "It takes nothing.",
  collie_models: 'It takes nothing, or {"machine": "<name>"} and {"harness": "<harness>"}.',
  collie_connections: 'It takes nothing, or {"machine": "<name>"}.',
  collie_hold: 'It takes {"run": "..."} or {"task": "..."}, and optionally "reason".',
  collie_do:
    'It takes {"actions": [...]}, and every action has to be one of the kinds in the schema. An action with no "run" acts on the board\'s selection.',
  collie_propose:
    'It takes {"interpretation": "...", "actions": [...]}, and every action has to be one of the kinds in the schema.',
  collie_ask:
    'It takes {"to": "task|pm|human|run:<id>|agent:<name>", "question": "..."}, with optional "thread", "subject", "task", "project", "grant", "waitSeconds" (0-120), and "request_id".',
  collie_reply:
    'It takes {"thread": "<thread id>", "answer": "..."}, with optional "decision", "spec_revision", and "request_id".',
  collie_escalate:
    'It takes {"thread": "<thread id>", "to": "task|pm|human", "reason": "..."}, with optional "request_id".',
  collie_notify:
    'It takes {"to": "task|pm|human|run:<id>|agent:<name>", "message": "..."}, with optional "thread", "subject", "task", "project", and "request_id".',
  collie_threads:
    'It takes optional "thread", "task", "project", "run", "status" (array), "lastSeq", and "limit".',
  collie_delegate:
    'It takes {"goal": "..."}, with optional "mode" ("read-only" | "isolated-worktree"), "model", "thread", "task", "project", and "request_id".',
};

const HERD_CARDS = 40;

export function cardLine(view: TaskView, now: number) {
  if (view.queued === true) {
    return `- task ${view.id}: ${view.name}${view.project === "" ? "" : ` (${view.project})`}, queued, no Run. ${view.sentence}`;
  }
  const project = view.project === "" ? "" : ` (${view.project})`;
  const mrs = view.mrs ?? [];
  const where =
    mrs.length > 1
      ? `, merge requests ${Arr.join(
          Arr.map(mrs, (one) => `${one.short} (${mrReadiness(one, mrs)})`),
          "; ",
        )}`
      : view.mr !== null
        ? `, ${mrNounOf(view.mr)} ${mrLabel(view.mr)}`
        : view.branch !== null
          ? `, branch ${view.branch}`
          : "";
  const working = Arr.filter(view.agents, (agent) => agent.status !== ENDED_AGENT);
  const agents =
    working.length === 0
      ? ""
      : `, agents ${Arr.join(
          Arr.map(working, (agent) => agent.name),
          ", ",
        )}`;
  const offers = Arr.map(
    view.offers ?? (view.offer === null ? [] : [view.offer]),
    (offer) =>
      `${offer.title} (${offer.id} on run ${offer.run ?? view.run})${offer.unavailable === undefined ? "" : `: ${offer.unavailable}`}`,
  );
  return `- run ${view.run}: ${view.name}${project}, task ${view.id}, ${view.state}${where}${agents}. ${shippingLabel(view)}${sentenceAt(view, now)}${view.drift === null ? "" : ` ${view.drift}`}${offers.length === 0 ? "" : ` Offers: ${Arr.join(offers, "; ")}.`}`;
}

export const suggestionLines = (
  suggestions: ReadonlyArray<{
    readonly machine?: string;
    readonly suggestion: ProjectSuggestion;
  }>,
) =>
  suggestions.length === 0
    ? ""
    : Arr.join(
        [
          `## Suggested Projects · ${suggestions.length}`,
          "collie_do project_create {suggestion: <key>} makes one and moves its Tasks in; project_suggestion_dismiss {key} stops suggesting it.",
          ...Arr.map(suggestions, ({ machine, suggestion }) => {
            const on = machine === undefined ? "" : ` on ${machine}`;
            const repository =
              suggestion.repository === undefined ? "" : `, repository ${suggestion.repository}`;
            const linear =
              suggestion.linear === undefined ? "" : `, Linear project "${suggestion.linear.name}"`;
            return `- ${suggestion.key}${on}: "${suggestion.name}"${repository}${linear}, Tasks ${Arr.join(suggestion.tasks, ", ")}`;
          }),
        ],
        "\n",
      );

export function herdLines(views: ReadonlyArray<TaskView>, now: number, after = 0) {
  if (views.length === 0) {
    return "- (no Runs in this Herd)";
  }
  const lines = [headerSentence(views, now).text];
  let skip = after;
  let room = HERD_CARDS;
  for (const [section, title] of SECTIONS) {
    const cards = Arr.filter(views, (view) => sectionOf(view) === section);
    const shown = cards.slice(skip, skip + room);
    skip = Math.max(0, skip - cards.length);
    room -= shown.length;
    if (shown.length > 0) {
      lines.push(
        "",
        `## ${title} · ${cards.length}`,
        ...Arr.map(shown, (view) => cardLine(view, now)),
      );
    }
  }
  const left = views.length - after - (HERD_CARDS - room);
  lines.push(
    "",
    left > 0
      ? `- (${left} more card(s) not listed here) complete: false, next: "${views.length - left}" — give it as "after"`
      : "- complete: true",
  );
  return Arr.join(lines, "\n");
}

const LooseActions = Schema.Struct({
  actions: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
});
export const decodeLoose = Schema.decodeUnknownOption(LooseActions);

export const jsonSchemaOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  // WARNING: a JSON Schema document is JSON, which is what JsonObject says.
  return { ...document.schema, $defs: document.definitions } as JsonObject;
};

export const inputSchemaOf = (tool: Tool.Any) => jsonSchemaOf(tool.parametersSchema);

export const isToolName = (name: string): name is ToolName =>
  Arr.some(Struct.keys(CollieTools.tools), (key) => key === name);

export const answerWith = Effect.fn("Toolkit.answer")(function* <
  Tools extends Record<string, Tool.Any>,
>(toolkit: Toolkit.WithHandler<Tools>, name: string, input: JsonObject) {
  if (!Rec.has(toolkit.tools, name)) {
    return "";
  }
  // WARNING: `handle` decodes it, which is what makes untrusted JSON a tool's parameters.
  const results = yield* toolkit.handle(name, input, undefined, STRICT);
  const last = yield* Stream.runLast(results);
  if (Option.isNone(last)) {
    return "";
  }
  const result: unknown = last.value.result;
  if (isString(result)) {
    return result;
  }
  const why = !AiError.isAiError(result)
    ? String(result)
    : result.reason._tag === "ToolParameterValidationError"
      ? result.reason.description
      : result.message;
  return refusedActions(name, input, why, isToolName(name) ? TAKES[name] : "");
});

export const describeTool = (tool: Tool.Any) => ({
  name: tool.name,
  title: Context.getUnsafe(tool.annotations, Tool.Title),
  description: tool.description ?? "",
  input: () => inputSchemaOf(tool),
  readOnly: Context.get(tool.annotations, Tool.Readonly),
});
