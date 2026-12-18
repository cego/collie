// WARNING: nothing here runs an action: confirm returns the actions that may run, and their executors run them.
import { StoreWrites, TaskWrites } from "./store-writes";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import type { FrontDoor, GuidanceView, Where } from "./board-model";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Random,
  Schema,
  Semaphore,
  flow,
  Result,
} from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { Action, ActionKind } from "./actions";
import { ActionSchema, EscalationOption } from "./actions";
import { nowIso, epochMs } from "./time";
import { isArchived, listProjects, readProject } from "./project";
import { Artefacts } from "./artefacts";
import { reviveCards, reviveCardsOf } from "./archive";
import type { ProjectRef } from "./project";
import type { DescriptionProposal, ProjectAbout } from "./project-model";

export const EXPIRES_AFTER_MS = 30 * 60 * 1000;

const TargetSchema = Schema.Struct({ run: Schema.String });

const EscalationPayload = Schema.Struct({
  task: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  question: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(EscalationOption)),
  revisions: Schema.Record(Schema.String, Schema.String),
});

export const RecordSchema = Schema.Struct({
  kind: Schema.Literal("proposal"),
  id: Schema.String,
  content_hash: Schema.String,
  interpretation: Schema.String,
  targets: Schema.Array(TargetSchema),
  actions: Schema.Array(ActionSchema),
  allowed_now: Schema.Array(Schema.Int),
  created_at: Schema.String,
  expires_at: Schema.String,
  intent_versions: Schema.Record(Schema.String, Schema.Int),
  // WARNING: a yes about one revision is not a yes once the tree has moved.
  card: Schema.optionalKey(Schema.Struct({ id: Schema.String, revision: Schema.String })),
  // WARNING: a role's name and pane pass to its next occupant, so a delivery must not reach a process that never saw the proposal.
  incarnations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  // WARNING: an escalation waits for the operator: it never expires and only a human's word confirms it.
  escalation: Schema.optionalKey(
    Schema.Struct({
      ...EscalationPayload.fields,
      log: Schema.optionalKey(Schema.String),
    }),
  ),
  by: Schema.String,
  // WARNING: the Project whose Manager raised it, so its Manager reads as waiting on the operator.
  manager: Schema.optionalKey(Schema.String),
  state: Schema.Literal("pending"),
});

export interface Picked {
  readonly option?: string | undefined;
  readonly words?: string | undefined;
}

const SettledSchema = Schema.Struct({
  option: Schema.optionalKey(Schema.String),
  words: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["confirmed", "declined"]),
  id: Schema.String,
  at: Schema.String,
  by: Schema.String,
  conversation: Schema.optionalKey(Schema.String),
  said: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(Schema.String)),
  // WARNING: the operator's own wording for guidance, which replaces what was proposed.
  text: Schema.optionalKey(Schema.String),
});

// WARNING: a started line with no settlement is a crash mid-action: confirm refuses rather than rerunning.
const StepSchema = Schema.Struct({
  kind: Schema.Literal("step"),
  proposal: Schema.String,
  index: Schema.Int,
  state: Schema.Literals(["started", "applied", "failed", "skipped", "unknown"]),
  at: Schema.String,
  note: Schema.optionalKey(Schema.String),
});

export const LineSchema = Schema.Union([RecordSchema, SettledSchema, StepSchema]);
export type ProposalRecord = Schema.Schema.Type<typeof RecordSchema>;
export type ProposalLine = Schema.Schema.Type<typeof LineSchema>;
const LineJson = Schema.fromJsonString(LineSchema);
export const decodeProposalLineOption = Schema.decodeOption(LineJson);
const encodeLine = flow(Schema.encodeResult(LineJson), Result.getOrThrow);

// WARNING: canonical, so a reordered field is the same proposal, but any changed action always hashes differently.
export function contentHash(
  targets: ReadonlyArray<{ readonly run: string }>,
  actions: ReadonlyArray<Action>,
  escalation?: ProposalRecord["escalation"],
) {
  return Bun.hash(
    encodeContent({ targets, actions, ...(escalation !== undefined && { escalation }) }),
  ).toString(16);
}

const encodeContent = flow(
  Schema.encodeResult(
    Schema.fromJsonString(
      Schema.Struct({
        targets: Schema.Array(TargetSchema),
        actions: Schema.Array(ActionSchema),
        escalation: Schema.optionalKey(EscalationPayload),
      }),
    ),
  ),
  Result.getOrThrow,
);

export const PROPOSALS = "collie/proposals";

export interface ProposalsApi {
  readonly lines: (journal: string) => Effect.Effect<ReadonlyArray<ProposalLine>>;
  readonly ofRun: (run: string) => Effect.Effect<ReadonlyArray<ProposalLine>>;
  readonly all: Effect.Effect<ReadonlyArray<ProposalLine>>;
  readonly ofManagers: Effect.Effect<ReadonlyArray<ProposalLine>>;
  readonly guidanceWaiting: Effect.Effect<ReadonlyMap<string, number>>;
  readonly journalOf: (id: string) => Effect.Effect<string | null>;
  readonly append: (journal: string, line: ProposalLine) => Effect.Effect<void>;
  // WARNING: the read and the append are one act, so two confirmations cannot both pass.
  readonly atomically: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export class Proposals extends Context.Service<Proposals, ProposalsApi>()("collie/Proposals") {}

const decoded = (rows: ReadonlyArray<{ readonly line: string }>) =>
  Arr.flatMap(rows, (row) => Option.toArray(decodeProposalLineOption(row.line)));

export const proposalsLayer = Layer.effect(Proposals)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const told = Option.getOrUndefined(yield* Effect.serviceOption(StoreWrites));
    const toldTasks = Option.getOrUndefined(yield* Effect.serviceOption(TaskWrites));
    const lock = Semaphore.makeUnsafe(1);
    const returned: ProposalsApi = {
      lines: (journal) =>
        sql<{ readonly line: string }>`
          SELECT line FROM collie_proposals WHERE journal = ${journal} ORDER BY seq
        `.pipe(Effect.map(decoded), Effect.orDie),
      ofRun: (run) =>
        sql<{ readonly line: string }>`
          SELECT line FROM collie_proposals WHERE proposal IN (
            SELECT proposal FROM collie_proposal_runs WHERE run = ${run}
          ) ORDER BY seq
        `.pipe(Effect.map(decoded), Effect.orDie),
      all: sql<{ readonly line: string }>`SELECT line FROM collie_proposals ORDER BY seq`.pipe(
        Effect.map(decoded),
        Effect.orDie,
      ),
      ofManagers: sql<{ readonly line: string }>`
        SELECT line FROM collie_proposals WHERE proposal IN (
          SELECT proposal FROM collie_proposals WHERE manager IS NOT NULL
        )
      `.pipe(Effect.map(decoded), Effect.orDie),
      guidanceWaiting: sql<{ readonly project: string; readonly waiting: number }>`
        SELECT project, count(*) AS waiting FROM collie_guidance_waiting GROUP BY project
      `.pipe(
        Effect.map((rows) => new Map(Arr.map(rows, (row) => [row.project, row.waiting] as const))),
        Effect.orDie,
      ),
      journalOf: (id) =>
        sql<{ readonly journal: string }>`
          SELECT journal FROM collie_proposals WHERE proposal = ${id} AND kind = 'proposal' LIMIT 1
        `.pipe(
          Effect.map((rows) => rows[0]?.journal ?? null),
          Effect.orDie,
        ),
      append: (journal, line) =>
        Effect.gen(function* () {
          const { runs, escalated } = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO collie_proposals (journal, line) VALUES (${journal}, ${encodeLine(line)})`;
              const runs = yield* sql<{ readonly run: string }>`
                SELECT run FROM collie_proposal_runs WHERE proposal = (
                  SELECT proposal FROM collie_proposals WHERE seq = last_insert_rowid()
                )
              `;
              const escalated = yield* sql<{ readonly task: string | null }>`
                SELECT json_extract(line, '$.escalation.task') AS task FROM collie_proposals
                WHERE kind = 'proposal' AND proposal = (
                  SELECT proposal FROM collie_proposals WHERE seq = last_insert_rowid()
                )
              `;
              if (line.kind === "proposal") {
                const targetRuns = Arr.map(line.targets, (target) => target.run);
                const targetTasks =
                  line.escalation?.task === undefined ? [] : [line.escalation.task];
                yield* reviveCardsOf(targetRuns).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.provideService(Reactivity.Reactivity, reactivity),
                );
                yield* reviveCards(targetTasks).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.provideService(Reactivity.Reactivity, reactivity),
                );
              }
              return { runs, escalated };
            }),
          );
          told?.(Arr.map(runs, (row) => row.run));
          toldTasks?.(Arr.flatMap(escalated, (row) => (row.task === null ? [] : [row.task])));
          yield* reactivity.invalidate([PROPOSALS]);
        }).pipe(Effect.orDie),
      atomically: lock.withPermits(1),
    };
    return returned;
  }),
);

export const proposalsOf = (run: string) => Proposals.use((proposals) => proposals.ofRun(run));

export const everyProposal = Proposals.use((proposals) => proposals.all);

export const guidanceWaiting = Proposals.use((proposals) => proposals.guidanceWaiting);

export const journalOf = (id: string) => Proposals.use((proposals) => proposals.journalOf(id));

export const append = (journal: string, line: ProposalLine) =>
  Proposals.use((proposals) => proposals.append(journal, line));

export const read = (journal: string) => Proposals.use((proposals) => proposals.lines(journal));

export const atomically = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Proposals.use((proposals) => proposals.atomically(effect));

export interface Recorded {
  readonly id?: string;
  readonly interpretation: string;
  readonly targets: ReadonlyArray<{ readonly run: string }>;
  readonly actions: ReadonlyArray<Action>;
  readonly allowedNow: ReadonlyArray<number>;
  readonly intentVersions: Record<string, number>;
  readonly card?: { readonly id: string; readonly revision: string };
  readonly incarnations?: Record<string, string>;
  readonly escalation?: ProposalRecord["escalation"];
  readonly manager?: string;
  readonly by: string;
}

export const proposalLine = Effect.fn("Proposals.line")(function* (what: Recorded) {
  const now = yield* DateTime.now;
  const at = DateTime.formatIso(now);
  // WARNING: the clock alone does not tell two identical proposals apart.
  const nonce = yield* Random.nextInt;
  const hash = contentHash(what.targets, what.actions, what.escalation);
  const line: ProposalRecord = {
    kind: "proposal",
    id: what.id ?? `p-${Bun.hash(`${at}${nonce}${what.by}${hash}`).toString(16)}`,
    content_hash: hash,
    interpretation: what.interpretation,
    targets: [...what.targets],
    actions: [...what.actions],
    allowed_now: [...what.allowedNow],
    created_at: at,
    expires_at: DateTime.formatIso(DateTime.addDuration(now, Duration.millis(EXPIRES_AFTER_MS))),
    intent_versions: what.intentVersions,
    by: what.by,
    state: "pending",
  };
  const bound: ProposalRecord = what.card === undefined ? line : { ...line, card: what.card };
  const addressed: ProposalRecord =
    what.incarnations === undefined ? bound : { ...bound, incarnations: what.incarnations };
  const escalated: ProposalRecord =
    what.escalation === undefined ? addressed : { ...addressed, escalation: what.escalation };
  const written: ProposalRecord =
    what.manager === undefined ? escalated : { ...escalated, manager: what.manager };
  return written;
});

export function escalationOf(line: ProposalRecord) {
  const { task, project, options = [], question } = line.escalation ?? {};
  const recommended = Option.getOrUndefined(
    Arr.findFirst(options, (one) => one.recommended === true),
  );
  return {
    proposal: line.id,
    hash: line.content_hash,
    question: question ?? line.interpretation,
    ...(project !== undefined && { project }),
    ...(task !== undefined && { task }),
    options,
    ...(recommended !== undefined && { recommended: recommended.id }),
  };
}

export const record = Effect.fn("Proposals.record")(function* (journal: string, what: Recorded) {
  const written = yield* proposalLine(what);
  yield* atomically(append(journal, written));
  return written;
});

// WARNING: chat is stamped by its entrypoint: the bridge inherits a terminal, so a tty check would read a model as a person.
export interface Actor extends Voice {
  readonly origin: FrontDoor;
  readonly requestId: string;
  readonly from?: Where | undefined;
  readonly evidence?: ReadonlyArray<string> | undefined;
}

export interface Voice {
  readonly conversation?: string;
  readonly said?: string;
  readonly attachments?: ReadonlyArray<string>;
  readonly project?: ProjectRef;
  readonly why?: string | undefined;
  readonly step?: string | undefined;
}

export type Asker = Omit<Actor, "requestId">;

export function voiceOf({ conversation, said, attachments, project, why }: Voice) {
  let voice: Voice = {};
  if (why !== undefined && why !== "") {
    voice = { ...voice, why };
  }
  if (conversation !== undefined) {
    voice = { ...voice, conversation };
  }
  if (project !== undefined) {
    voice = { ...voice, project };
  }
  if (said !== undefined) {
    voice = { ...voice, said };
  }
  if (attachments !== undefined && attachments.length > 0) {
    voice = { ...voice, attachments };
  }
  return voice;
}

export function isHuman(actor: Pick<Actor, "origin">) {
  return actor.origin === "cli-tty" || actor.origin === "board" || actor.origin === "desktop";
}

export const speaksForHuman = (actor: Asker) =>
  isHuman(actor) || (actor.origin === "chat" && actor.said !== undefined);

export function humanOf(actor: Asker | undefined) {
  if (actor === undefined || !speaksForHuman(actor)) {
    return null;
  }
  return actor.conversation === undefined
    ? { origin: actor.origin }
    : { origin: actor.origin, conversation: actor.conversation };
}

export function actorName(actor: Actor) {
  return `${isHuman(actor) ? "human" : actor.origin}:${actor.requestId}`;
}

export type ConfirmRefusal =
  | "not_found"
  | "not_pending"
  | "expired"
  | "hash_mismatch"
  | "intent_moved"
  | "reconcile_required"
  | "operator_only"
  | "invalid_input"
  | "not_editable";

export interface Confirmed {
  readonly proposal: ProposalRecord;
  readonly actions: ReadonlyArray<Action>;
  readonly resumed?: boolean;
  readonly settledSteps?: ReadonlyMap<
    number,
    { readonly state: "applied" | "failed" | "skipped" | "unknown"; readonly note: string }
  >;
}

const settledStepsOf = (lines: ReadonlyArray<ProposalLine>, id: string) => {
  const settled = new Map<
    number,
    { readonly state: "applied" | "failed" | "skipped" | "unknown"; readonly note: string }
  >();
  for (const line of lines) {
    if (line.kind === "step" && line.proposal === id && line.state !== "started") {
      settled.set(line.index, { state: line.state, note: line.note ?? "" });
    }
  }
  return settled;
};

export const AllowUnstartedProposalResume = Context.Reference<boolean>(
  "collie/AllowUnstartedProposalResume",
  { defaultValue: () => false },
);

const remainingAfterCrash = (
  lines: ReadonlyArray<ProposalLine>,
  found: ProposalRecord,
  answer: Schema.Schema.Type<typeof SettledSchema>,
  allowUnstarted = false,
) => {
  if (answer.kind !== "confirmed") {
    return false;
  }
  const selected = Option.getOrUndefined(
    Arr.findFirst(found.escalation?.options ?? [], (one) => one.id === answer.option),
  );
  const steps = selected === undefined ? found.actions : (selected.actions ?? []);
  const settled = settledStepsOf(lines, found.id);
  if (steps.length === 0 || settled.size >= steps.length) {
    return false;
  }
  if (settled.size === 0) {
    return allowUnstarted;
  }
  // WARNING: an ask_human or refusal stops carry-out cleanly and is never a crash to resume past.
  for (let index = 0; index < steps.length; index += 1) {
    const done = settled.get(index);
    if (done === undefined) {
      return true;
    }
    if (steps[index]?.kind === "ask_human") {
      return false;
    }
    if (
      done.state === "skipped" &&
      !Str.startsWith("reconciled as ")(done.note) &&
      done.note !== LEFT_AS_IT_IS &&
      done.note !== "after_failure"
    ) {
      return false;
    }
  }
  return false;
};

// WARNING: reconcile may answer only an unsettled start: settling one that never ran records a human's word about nothing.
function unsettled(lines: ReadonlyArray<ProposalLine>, id: string) {
  const indices: Array<number> = [];
  for (const line of lines) {
    if (line.kind !== "step" || line.proposal !== id || line.state !== "started") {
      continue;
    }
    const answered = Arr.some(
      lines,
      (other) =>
        other.kind === "step" &&
        other.proposal === id &&
        other.index === line.index &&
        other.state !== "started",
    );
    if (!answered && !indices.includes(line.index)) {
      indices.push(line.index);
    }
  }
  return indices;
}

const indexedOpen = new WeakMap<
  ReadonlyArray<ProposalLine>,
  {
    readonly now: number;
    readonly byTask: ReadonlyMap<string, ReadonlyArray<ProposalRecord>>;
    readonly byRun: ReadonlyMap<string, ReadonlyArray<ProposalRecord>>;
  }
>();

const escalationTask = (line: ProposalRecord) => line.escalation?.task;

const runTargets = (line: ProposalRecord) =>
  line.escalation !== undefined
    ? []
    : line.targets.length <= 1
      ? Arr.map(line.targets, (target) => target.run)
      : Arr.dedupe(Arr.map(line.targets, (target) => target.run));

// WARNING: an escalation is shown on the Task it names, never again on a Task its Runs belong to.
export function openIndexOf(lines: ReadonlyArray<ProposalLine>, nowMs: number) {
  const kept = indexedOpen.get(lines);
  if (kept?.now === nowMs) {
    return kept;
  }
  const byTask = new Map<string, Array<ProposalRecord>>();
  const byRun = new Map<string, Array<ProposalRecord>>();
  for (const line of unanswered(lines, nowMs)) {
    const task = escalationTask(line);
    if (task !== undefined) {
      const list = byTask.get(task);
      if (list === undefined) {
        byTask.set(task, [line]);
      } else {
        list.push(line);
      }
    }
    for (const run of runTargets(line)) {
      const list = byRun.get(run);
      if (list === undefined) {
        byRun.set(run, [line]);
      } else {
        list.push(line);
      }
    }
  }
  const built = { now: nowMs, byTask, byRun };
  indexedOpen.set(lines, built);
  return built;
}

export function pendingFor(lines: ReadonlyArray<ProposalLine>, run: string, nowMs: number) {
  return openIndexOf(lines, nowMs).byRun.get(run) ?? [];
}

export function escalationsFor(lines: ReadonlyArray<ProposalLine>, task: string, nowMs: number) {
  return openIndexOf(lines, nowMs).byTask.get(task) ?? [];
}

export const isGuidance = (line: ProposalRecord) =>
  line.actions.length === 1 && line.actions[0]?.kind === "guidance";

export const isDescription = (line: ProposalRecord) =>
  line.actions.length === 1 && line.actions[0]?.kind === "project_description";

const takesWording = (line: ProposalRecord) => isGuidance(line) || isDescription(line);

export const LEFT_AS_IT_IS = "left as it is";

type Completed = Extract<Action, { readonly kind: "linear_complete" }>;
export interface FinishedMove {
  readonly proposal: string;
  readonly at: string;
  readonly action: Completed;
  back: boolean;
}

// WARNING: a move back is matched by issue to every applied move before it, so a later move of the issue can be undone again.
export const finishedMoves = (lines: ReadonlyArray<ProposalLine>) => {
  const proposals = new Map<string, ProposalRecord>();
  const confirmedAt = new Map<string, string>();
  const moves: Array<FinishedMove> = [];
  for (const line of lines) {
    if (line.kind === "proposal") {
      proposals.set(line.id, line);
    } else if (line.kind === "confirmed") {
      confirmedAt.set(line.id, line.at);
    } else if (line.kind === "step" && line.state === "applied") {
      const action = proposals.get(line.proposal)?.actions[line.index];
      if (action?.kind === "linear_complete") {
        moves.push({
          proposal: line.proposal,
          at: confirmedAt.get(line.proposal) ?? line.at,
          action,
          back: false,
        });
      } else if (action?.kind === "linear_move_back") {
        for (const move of moves) {
          move.back ||= move.action.issue === action.issue;
        }
      }
    }
  }
  return moves;
};

export const isFinishedSuggestion = (line: ProposalRecord) =>
  line.actions.length > 0 && Arr.every(line.actions, (action) => action.kind === "linear_complete");

// WARNING: what waits for the operator never expires and only a human's word answers it.
const waitsForOperator = (line: ProposalRecord) =>
  line.escalation !== undefined || takesWording(line) || isFinishedSuggestion(line);

const lapsed = (line: ProposalRecord, nowMs: number) =>
  !waitsForOperator(line) && epochMs(line.expires_at) <= nowMs;

const lastUnanswered = new WeakMap<
  ReadonlyArray<ProposalLine>,
  { readonly nowMs: number; readonly records: ReadonlyArray<ProposalRecord> }
>();

export function unanswered(lines: ReadonlyArray<ProposalLine>, nowMs: number) {
  const kept = lastUnanswered.get(lines);
  if (kept?.nowMs === nowMs) {
    return kept.records;
  }
  const answered = new Set(
    Arr.flatMap(lines, (line) =>
      line.kind === "confirmed" || line.kind === "declined" ? [line.id] : [],
    ),
  );
  const records = Arr.filter(
    lines,
    (line): line is ProposalRecord =>
      line.kind === "proposal" && !answered.has(line.id) && !lapsed(line, nowMs),
  );
  lastUnanswered.set(lines, { nowMs, records });
  return records;
}

const answersTo = (lines: ReadonlyArray<ProposalLine>, id: string) =>
  Arr.filter(
    lines,
    (line): line is Schema.Schema.Type<typeof SettledSchema> =>
      (line.kind === "confirmed" || line.kind === "declined") && line.id === id,
  );

// WARNING: a human's later yes outranks their Not now on the same Proposal.
export const effectiveAnswer = (answers: ReadonlyArray<Schema.Schema.Type<typeof SettledSchema>>) =>
  Option.getOrUndefined(Arr.findFirst(answers, (line) => line.kind === "confirmed")) ?? answers[0];

// WARNING: pure: the caller writes under the lock, so the check and the write are one act.
export function judgeConfirmation(
  lines: ReadonlyArray<ProposalLine>,
  id: string,
  hash: string,
  actor: Actor,
  nowMs: number,
  currentVersions: ReadonlyMap<string, number>,
  edited?: string,
  pick: Picked = {},
  allowUnstarted = false,
) {
  const found = Option.getOrUndefined(
    Arr.findFirst(
      lines,
      (line): line is ProposalRecord => line.kind === "proposal" && line.id === id,
    ),
  );
  if (!found) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "not_found",
      detail: `no proposal "${id}"`,
    };
    return returned;
  }

  const waiting = unsettled(lines, id);
  if (waiting.length > 0) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "reconcile_required",
      detail: `action ${Arr.join(
        Arr.map(waiting, (part) =>
          part === null || part === undefined ? "" : globalThis.String(part),
        ),
        ", ",
      )} started and never settled; reconcile it before confirming again`,
    };
    return returned;
  }

  const answers = answersTo(lines, id);
  const settled = effectiveAnswer(answers);
  const latestSuggestion = Arr.findLast(
    lines,
    (line): line is ProposalRecord => line.kind === "proposal" && isFinishedSuggestion(line),
  );
  // WARNING: only the human's Not now on the Project's latest suggestion is undone by a later yes.
  const putOff =
    answers.length === 1 &&
    settled?.kind === "declined" &&
    doorIn(settled.by) !== "host" &&
    Option.isSome(latestSuggestion) &&
    latestSuggestion.value.id === id;
  const resuming =
    settled !== undefined && remainingAfterCrash(lines, found, settled, allowUnstarted);
  if (settled && !putOff && !resuming) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "not_pending",
      detail: `"${id}" is already ${settled.kind}`,
    };
    return returned;
  }

  if (
    edited !== undefined &&
    (!takesWording(found) || (isGuidance(found) && Str.trim(edited) === ""))
  ) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "not_editable",
      detail: isGuidance(found)
        ? "guidance needs wording; accept it as proposed or write the instruction"
        : `"${id}" is carried out as proposed; only guidance and a Project description take the operator's own wording`,
    };
    return returned;
  }

  // WARNING: an agent's yes would let it authorise its own irreversible act, or write its own guidance.
  if (waitsForOperator(found) && !speaksForHuman(actor)) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "operator_only",
      detail: `"${id}" waits for the operator's yes, and ${actorName(actor)} does not speak for them`,
    };
    return returned;
  }
  if (!resuming && lapsed(found, nowMs)) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "expired",
      detail: `"${id}" expired at ${found.expires_at}`,
    };
    return returned;
  }
  if (found.content_hash !== hash) {
    const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
      refused: "hash_mismatch",
      detail: `"${id}" is ${found.content_hash}, not ${hash}`,
    };
    return returned;
  }
  const effectivePick: Picked = resuming
    ? {
        ...(settled?.option !== undefined && { option: settled.option }),
        ...(settled?.words !== undefined && { words: settled.words }),
      }
    : pick;
  const options = found.escalation?.options;
  const selected = Option.getOrUndefined(
    Arr.findFirst(options ?? [], (one) => one.id === effectivePick.option),
  );
  if ((options !== undefined || effectivePick.option !== undefined) && selected === undefined) {
    return {
      refused: "invalid_input" as const,
      detail:
        options === undefined
          ? "This proposal takes no option."
          : `Choose an option for ${id}: ${Arr.join(
              Arr.map(options, (one) => one.id + " (" + one.title + ")"),
              ", ",
            )}. Nothing was done.`,
    };
  }
  if (!resuming) {
    for (const [run, version] of Rec.toEntries(found.intent_versions)) {
      const now = currentVersions.get(run);
      if (now !== undefined && now !== version) {
        const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } =
          {
            refused: "intent_moved",
            detail: `run ${run}'s Intent is v${now}, not v${version}`,
          };
        return returned;
      }
    }
  }
  const returned: Confirmed | { readonly refused: ConfirmRefusal; readonly detail: string } = {
    proposal: found,
    actions: selected === undefined ? found.actions : (selected.actions ?? []),
    ...(resuming && { resumed: true, settledSteps: settledStepsOf(lines, id) }),
  };
  return returned;
}

export const confirm = Effect.fn("Proposals.confirm")(function* (
  journal: string,
  id: string,
  hash: string,
  actor: Actor,
  currentVersions: ReadonlyMap<string, number>,
  edited?: string,
  pick: Picked = {},
  allowUnstarted?: boolean,
) {
  const at = yield* nowIso;
  const resumeUnstarted = allowUnstarted ?? (yield* AllowUnstartedProposalResume);
  return yield* atomically(
    Effect.gen(function* () {
      const judged = judgeConfirmation(
        yield* read(journal),
        id,
        hash,
        actor,
        epochMs(at),
        currentVersions,
        edited,
        pick,
        resumeUnstarted,
      );
      if ("refused" in judged) {
        return judged;
      }
      if (judged.resumed === true) {
        return judged;
      }
      const answer: ProposalLine = {
        kind: "confirmed",
        ...(pick.option !== undefined && { option: pick.option }),
        ...(pick.words !== undefined && { words: pick.words }),
        id,
        at,
        by: actorName(actor),
        ...voiceOf(actor),
      };
      yield* append(journal, edited === undefined ? answer : { ...answer, text: Str.trim(edited) });
      return judged;
    }),
  );
});

export interface Settled {
  readonly refused: ConfirmRefusal | null;
  readonly detail: string;
  readonly id: string;
}

function settledAs(refused: ConfirmRefusal | null, detail: string, id: string) {
  return { refused, detail, id };
}

export const decline = Effect.fn("Proposals.decline")(function* (
  journal: string,
  id: string,
  actor: Actor,
) {
  const at = yield* nowIso;
  return yield* atomically(
    Effect.gen(function* () {
      const lines = yield* read(journal);
      if (!Arr.some(lines, (line) => line.kind === "proposal" && line.id === id)) {
        return settledAs("not_found", `no proposal "${id}"`, id);
      }
      // WARNING: a second answer would leave the journal saying both confirmed and declined.
      const settled = effectiveAnswer(answersTo(lines, id));
      if (settled) {
        return settledAs("not_pending", `"${id}" is already ${settled.kind}`, id);
      }
      yield* append(journal, { kind: "declined", id, at, by: actorName(actor), ...voiceOf(actor) });
      return settledAs(null, "", id);
    }),
  );
});

export const doorIn = (by: string) =>
  pipe(
    by,
    Str.slice(
      0,
      Option.getOrElse(pipe(by, Str.indexOf(":")), () => by.length),
    ),
  );

const approverOf = (by: string) => {
  const door = doorIn(by);
  return door === "human" ? "operator" : door === "chat" ? "operator, in chat" : door;
};

// WARNING: the wording is the operator's answer when there is one; the proposal keeps what was asked.
export function guidanceOf(lines: ReadonlyArray<ProposalLine>) {
  const answers = new Map<string, Schema.Schema.Type<typeof SettledSchema>>();
  for (const line of lines) {
    if ((line.kind === "confirmed" || line.kind === "declined") && !answers.has(line.id)) {
      answers.set(line.id, line);
    }
  }
  return Arr.flatMap(lines, (line) => {
    const asked = line.kind === "proposal" ? line.actions[0] : undefined;
    if (line.kind !== "proposal" || !isGuidance(line) || asked?.kind !== "guidance") {
      return [];
    }
    const answer = answers.get(line.id);
    const entry: Omit<GuidanceView, "project_name" | "archived"> = {
      id: line.id,
      hash: line.content_hash,
      project: asked.project,
      task: asked.task ?? null,
      proposed: asked.text,
      rationale: line.interpretation,
      proposed_by: doorIn(line.by),
      proposed_at: line.created_at,
      state:
        answer === undefined ? "pending" : answer.kind === "confirmed" ? "accepted" : "rejected",
      text: answer?.kind === "confirmed" ? (answer.text ?? asked.text) : null,
      approver: answer === undefined ? null : approverOf(answer.by),
      answered_at: answer?.at ?? null,
    };
    return [entry];
  });
}

// WARNING: an archived Project's guidance and pending proposals stay listed, marked archived.
export const guidanceListing = Effect.fn("Proposals.guidanceListing")(function* (
  project: string | undefined,
) {
  const projects = new Map(Arr.map(yield* listProjects, (one) => [one.id, one] as const));
  return Arr.flatMap(guidanceOf(yield* everyProposal), (entry) => {
    if (project !== undefined && entry.project !== project) {
      return [];
    }
    const kept = projects.get(entry.project);
    return [
      {
        ...entry,
        project_name: kept?.name ?? entry.project,
        archived: kept !== undefined && isArchived(kept),
      } satisfies GuidanceView,
    ];
  });
});

export function descriptionProposals(lines: ReadonlyArray<ProposalLine>, project: string) {
  const answered = new Set(
    Arr.flatMap(lines, (line) =>
      line.kind === "confirmed" || line.kind === "declined" ? [line.id] : [],
    ),
  );
  return Arr.flatMap(lines, (line) => {
    const asked = line.kind === "proposal" ? line.actions[0] : undefined;
    if (
      line.kind !== "proposal" ||
      !isDescription(line) ||
      asked?.kind !== "project_description" ||
      asked.project !== project ||
      answered.has(line.id)
    ) {
      return [];
    }
    const entry: DescriptionProposal = {
      id: line.id,
      hash: line.content_hash,
      text: asked.text,
      base: asked.base,
      rationale: line.interpretation,
      proposed_by: doorIn(line.by),
      proposed_at: line.created_at,
    };
    return [entry];
  });
}

export const projectAbout = Effect.fn("Proposals.projectAbout")(function* (id: string) {
  const project = yield* readProject(id);
  if (project === null) {
    return null;
  }
  const about: ProjectAbout = {
    project: project.id,
    name: project.name,
    archived: isArchived(project),
    proposals: descriptionProposals(yield* everyProposal, project.id),
    artefacts: Arr.filter(
      yield* Artefacts.use((catalogue) => catalogue.list(project.id)),
      (item) => item.removed === undefined,
    ),
  };
  return project.description === undefined ? about : { ...about, description: project.description };
});

export function guidanceText(entries: ReadonlyArray<GuidanceView>, project: string | undefined) {
  if (entries.length === 0) {
    return project === undefined
      ? "No guidance has been proposed on this Machine."
      : `No guidance has been proposed for Project ${project}.`;
  }
  const groups = Arr.groupBy(entries, (entry) => entry.project);
  return Arr.join(
    Arr.map(Rec.values(groups), (group) => {
      const head = group[0];
      const title = `${head.project_name} (${head.project}${head.archived ? ", archived" : ""})`;
      return Arr.join(
        [
          title,
          ...Arr.map(group, (entry) =>
            Arr.join(
              [
                entry.state === "accepted"
                  ? `- guidance: "${entry.text}"`
                  : `- ${entry.state}: "${entry.proposed}"`,
                ...(entry.state === "accepted" && entry.text !== entry.proposed
                  ? [`  edited from: "${entry.proposed}"`]
                  : []),
                `  why: ${entry.rationale}`,
                `  proposed by ${entry.proposed_by} at ${entry.proposed_at}${
                  entry.task === null ? "" : ` from Task ${entry.task}`
                }`,
                entry.approver === null
                  ? `  waits for the operator: collie confirm ${entry.id} --hash ${entry.hash} [--text "<their wording>"], or collie decline`
                  : `  ${entry.state} by ${entry.approver} at ${entry.answered_at}`,
              ],
              "\n",
            ),
          ),
        ],
        "\n",
      );
    }),
    "\n\n",
  );
}

export function answeredBy(lines: ReadonlyArray<ProposalLine>, request: string) {
  return Option.getOrUndefined(
    Arr.findFirst(
      lines,
      (line): line is Schema.Schema.Type<typeof SettledSchema> =>
        (line.kind === "confirmed" || line.kind === "declined") &&
        pipe(
          line.by,
          Str.slice(Option.getOrElse(pipe(line.by, Str.indexOf(":")), () => -1) + 1),
        ) === request,
    ),
  );
}

// WARNING: an action never reached is skipped as not_run, except after the ask_human a carry-out stops at.
export function stepResults(lines: ReadonlyArray<ProposalLine>, id: string) {
  const proposal = Option.getOrUndefined(
    Arr.findFirst(
      lines,
      (line): line is ProposalRecord => line.kind === "proposal" && line.id === id,
    ),
  );
  const last = new Map<number, Schema.Schema.Type<typeof StepSchema>>();
  for (const line of lines) {
    if (line.kind === "step" && line.proposal === id) {
      last.set(line.index, line);
    }
  }
  const answer = effectiveAnswer(answersTo(lines, id));
  const selected = Option.getOrUndefined(
    Arr.findFirst(proposal?.escalation?.options ?? [], (one) => one.id === answer?.option),
  );
  const results = [];
  for (const [index, action] of (selected?.actions ?? proposal?.actions ?? []).entries()) {
    const step = last.get(index);
    const asked = results.at(-1)?.kind === "ask_human";
    if (step === undefined && asked) {
      break;
    }
    const [state, note] =
      step === undefined
        ? (["skipped", "not_run"] as const)
        : step.state === "started"
          ? (["unknown", "started and never settled, so it may have run"] as const)
          : ([step.state, step.note ?? ""] as const);
    results.push({
      index,
      kind: action.kind,
      state,
      note,
      run: "run" in action ? action.run : null,
    });
  }
  return results;
}

export const stepStarted = Effect.fn("Proposals.stepStarted")(function* (
  journal: string,
  proposal: string,
  index: number,
) {
  yield* append(journal, {
    kind: "step",
    proposal,
    index,
    state: "started",
    at: yield* nowIso,
  });
});

export const stepSettled = Effect.fn("Proposals.stepSettled")(function* (
  journal: string,
  proposal: string,
  index: number,
  state: "applied" | "failed" | "skipped" | "unknown",
  note?: string,
) {
  const at = yield* nowIso;
  const line: ProposalLine = { kind: "step", proposal, index, state, at };
  yield* append(journal, note === undefined ? line : { ...line, note });
});

// WARNING: a timeout never counts as an answer: callers establish what happened before retrying.
export const reconcileStep = Effect.fn("Proposals.reconcileStep")(function* (
  journal: string,
  proposal: string,
  index: number,
  as: "applied" | "not-applied",
  actor: Actor,
) {
  return yield* atomically(
    Effect.gen(function* () {
      const lines = yield* read(journal);
      if (!Arr.some(lines, (line) => line.kind === "proposal" && line.id === proposal)) {
        return settledAs("not_found", `no proposal "${proposal}"`, proposal);
      }
      if (!unsettled(lines, proposal).includes(index)) {
        return settledAs(
          "not_pending",
          `action ${index} of "${proposal}" is not waiting to be reconciled`,
          proposal,
        );
      }
      yield* stepSettled(
        journal,
        proposal,
        index,
        as === "applied" ? "applied" : "skipped",
        `reconciled as ${as} by ${actorName(actor)}`,
      );
      return settledAs(null, "", proposal);
    }),
  );
});

export interface AdmissionContext {
  readonly run: { readonly id: string; readonly status: string } | null;
  readonly pendingChoice?: string | null;
  readonly pendingChoices?: ReadonlyArray<string>;
  readonly incarnation: string | null;
  readonly proposedIncarnation: string | null;
  readonly intentVersion: number | null;
  readonly proposedIntentVersion: number | null;
  readonly revision: { readonly card: string; readonly now: string } | null;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "stopped"]);

const NOT_ABOUT_A_RUN: ReadonlySet<ActionKind> = new Set([
  "ask_human",
  "none",
  "start",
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
  "linear_intake",
  "issue_intake",
  "linear_publish",
  "linear_progress",
  "linear_complete",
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
  "guidance",
  "project_describe",
  "project_description",
  "project_artefact_remove",
  "project_artefact_restore",
  "update_defaults",
  "fork_definition",
  "home_cleanup",
  "cleanup",
  "schedule_add",
  "schedule_pause",
  "schedule_resume",
  "schedule_remove",
  "upgrade",
  "onboard",
]);

// WARNING: re-asks everything the proposal assumed: time passes between reading a proposal and confirming it.
export function admit(action: Action, ctx: AdmissionContext) {
  if (NOT_ABOUT_A_RUN.has(action.kind)) {
    return null;
  }
  if (!ctx.run) {
    return "the run is gone";
  }

  const terminal = TERMINAL_STATUSES.has(ctx.run.status);
  if (action.kind === "followup" && !terminal) {
    return "a follow-up is a child of a finished run, and this one is still going";
  }
  // WARNING: a finished Run's live agents still take steering; only actions needing a step to run are refused.
  if (terminal && (action.kind === "hold" || action.kind === "release")) {
    return "a finished Run has no step left to hold; stop closes its agents";
  }
  if (terminal && action.kind === "set_verification") {
    return "its checks were collected when it finished; remember_verification keeps them for the next Run";
  }

  if (action.kind === "hold" && action.until !== undefined) {
    return "nothing lifts a hold at a time: hold it, and release it when it should go on";
  }
  if (action.kind === "answer") {
    const choices =
      ctx.pendingChoices ??
      (ctx.pendingChoice === null || ctx.pendingChoice === undefined ? [] : [ctx.pendingChoice]);
    const matched =
      action.choiceId === "" ? choices.length === 1 : choices.includes(action.choiceId);
    if (!matched) {
      if (choices.length === 0) {
        return "the run is not asking a Choice";
      }
      return choices.length === 1
        ? `the run is asking "${choices[0]}" now, not "${action.choiceId}"`
        : `the run is asking ${Arr.join(
            Arr.map(choices, (name) => `"${name}"`),
            ", ",
          )} now, not "${action.choiceId}"`;
    }
  }

  if (ctx.proposedIncarnation !== null && ctx.incarnation !== ctx.proposedIncarnation) {
    return "the agent this was about is not the one in that pane now";
  }
  if (
    ctx.proposedIntentVersion !== null &&
    ctx.intentVersion !== null &&
    ctx.intentVersion !== ctx.proposedIntentVersion
  ) {
    return `the Intent is v${ctx.intentVersion}, not v${ctx.proposedIntentVersion}`;
  }
  if (ctx.revision !== null && ctx.revision.card !== ctx.revision.now) {
    return "revision_moved";
  }
  return null;
}

export function raisedByManagers(lines: ReadonlyArray<ProposalLine>, nowMs: number) {
  return new Set(
    Arr.flatMap(unanswered(lines, nowMs), (line) =>
      line.manager === undefined ? [] : [line.manager],
    ),
  );
}

// WARNING: names no Run, so pendingFor would let these expire unseen.
export function pendingHerdWide(lines: ReadonlyArray<ProposalLine>, nowMs: number) {
  return Arr.filter(unanswered(lines, nowMs), (line) => line.targets.length === 0);
}
