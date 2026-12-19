import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Data, flow, Result, Schema } from "effect";
import type { SpecComparison } from "./task-spec";

export const THREAD_WAIT = "waiting_on_thread";
export const THREADS = "collie/threads";
export const MAX_INLINE_WAIT_SECONDS = 120;
export const DEFAULT_INLINE_WAIT_SECONDS = 60;
export const DEFAULT_THREADS_LIMIT = 50;
export const MAX_THREAD_TURNS = 6;
export const MAX_THREAD_HOPS = 2;
export const MAX_DELEGATION_DEPTH = 2;
export const MAX_CONCURRENT_DELEGATIONS = 4;

export const DelegationMode = Schema.Literals(["read-only", "isolated-worktree"]);
export type DelegationMode = typeof DelegationMode.Type;

export const AuthorityRung = Schema.Literals(["peer", "task", "pm", "human"]);
export type AuthorityRung = typeof AuthorityRung.Type;

export const EscalateTarget = Schema.Literals(["task", "pm", "human"]);
export type EscalateTarget = typeof EscalateTarget.Type;

const RUNG_RANK: Record<AuthorityRung, number> = {
  peer: 0,
  task: 1,
  pm: 2,
  human: 3,
};

export const rungRank = (rung: AuthorityRung) => RUNG_RANK[rung];

export const nextRungUp = (rung: AuthorityRung) => {
  const next: EscalateTarget | null = rung === "task" ? "pm" : rung === "pm" ? "human" : null;
  return next;
};

export const waitingLabel = (rung: AuthorityRung, owner: string) =>
  rung === "task"
    ? "Waiting on Task chat"
    : rung === "pm"
      ? "Waiting on Project Manager"
      : `Waiting on ${Str.split(Str.replace(/^(run|agent):/, "")(owner), ":")[0]}`;

export const ThreadStatus = Schema.Literals([
  "open",
  "waiting",
  "answered",
  "escalated",
  "timed_out",
  "closed",
]);
export type ThreadStatus = typeof ThreadStatus.Type;

export const DeliveryState = Schema.Literals([
  "queued",
  "delivered",
  "failed",
  "answered",
  "escalated",
  "timed_out",
]);
export type DeliveryState = typeof DeliveryState.Type;

export type DeliveryPhase = Data.TaggedEnum<{
  Queued: { readonly owner: string };
  Delivered: { readonly owner: string; readonly reminded: boolean };
  Failed: { readonly owner: string };
  Answered: { readonly seq: number };
  Escalated: { readonly to: string; readonly hopCount: number };
  TimedOut: { readonly owner: string };
}>;
export const DeliveryPhase = Data.taggedEnum<DeliveryPhase>();

export const ThreadMessageKind = Schema.Literals(["ask", "reply", "escalate", "notify"]);
export type ThreadMessageKind = typeof ThreadMessageKind.Type;

export const ThreadActor = Schema.Struct({
  origin: Schema.String,
  name: Schema.String,
  run: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  machine: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ThreadActor = typeof ThreadActor.Type;

export const ThreadMessage = Schema.Struct({
  seq: Schema.Int,
  thread: Schema.String,
  turn: Schema.Int,
  kind: ThreadMessageKind,
  from: ThreadActor,
  to: Schema.String,
  body: Schema.String,
  request: Schema.NullOr(Schema.String),
  decision: Schema.NullOr(Schema.String),
  specRevision: Schema.NullOr(Schema.Int),
  at: Schema.String,
});
export type ThreadMessage = typeof ThreadMessage.Type;

export const ThreadRecord = Schema.Struct({
  id: Schema.String,
  task: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  status: ThreadStatus,
  deliveryState: DeliveryState,
  owner: Schema.String,
  ownerRung: AuthorityRung,
  ownerAgent: Schema.NullOr(Schema.String),
  remindedTurn: Schema.Int,
  decision: Schema.NullOr(Schema.String),
  grant: Schema.NullOr(Schema.String),
  requester: ThreadActor,
  waitingRun: Schema.NullOr(Schema.String),
  waitingAgent: Schema.NullOr(Schema.String),
  waitingMachine: Schema.optionalKey(Schema.NullOr(Schema.String)),
  turnCount: Schema.Int,
  hopCount: Schema.Int,
  lastSeq: Schema.Int,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ThreadRecord = typeof ThreadRecord.Type;

export const deliveryPhaseOf = (thread: ThreadRecord) => {
  let phase: DeliveryPhase;
  switch (thread.deliveryState) {
    case "queued":
      phase = DeliveryPhase.Queued({ owner: thread.owner });
      break;
    case "delivered":
      phase = DeliveryPhase.Delivered({
        owner: thread.owner,
        reminded: thread.remindedTurn >= thread.turnCount && thread.turnCount > 0,
      });
      break;
    case "failed":
      phase = DeliveryPhase.Failed({ owner: thread.owner });
      break;
    case "answered":
      phase = DeliveryPhase.Answered({ seq: thread.lastSeq });
      break;
    case "escalated":
      phase = DeliveryPhase.Escalated({
        to: thread.owner,
        hopCount: thread.hopCount,
      });
      break;
    case "timed_out":
      phase = DeliveryPhase.TimedOut({ owner: thread.owner });
      break;
  }
  return phase;
};

export const ThreadWithMessages = Schema.Struct({
  thread: ThreadRecord,
  messages: Schema.Array(ThreadMessage),
});
export type ThreadWithMessages = typeof ThreadWithMessages.Type;

export const ThreadEvent = Schema.Union([
  Schema.TaggedStruct("Opened", { thread: ThreadRecord, message: ThreadMessage }),
  Schema.TaggedStruct("Message", { thread: ThreadRecord, message: ThreadMessage }),
  Schema.TaggedStruct("Settled", { thread: ThreadRecord, message: ThreadMessage }),
]);
export type ThreadEvent = typeof ThreadEvent.Type;

export class ThreadNotFound extends Schema.TaggedError<
  ThreadNotFound,
  { readonly brand: unique symbol }
>()("ThreadNotFound", { thread: Schema.String }) {}

export class ThreadInvalidInput extends Schema.TaggedError<
  ThreadInvalidInput,
  { readonly brand: unique symbol }
>()("ThreadInvalidInput", { reason: Schema.String }) {}

export class ThreadTargetUnavailable extends Schema.TaggedError<
  ThreadTargetUnavailable,
  { readonly brand: unique symbol }
>()("ThreadTargetUnavailable", { target: Schema.String, reason: Schema.String }) {}

export class ThreadConflict extends Schema.TaggedError<
  ThreadConflict,
  { readonly brand: unique symbol }
>()("ThreadConflict", { thread: Schema.String, reason: Schema.String }) {}

export class ThreadCrossProject extends Schema.TaggedError<
  ThreadCrossProject,
  { readonly brand: unique symbol }
>()("ThreadCrossProject", {
  fromProject: Schema.String,
  targetProject: Schema.String,
  target: Schema.String,
  reason: Schema.String,
}) {}

export class ThreadTargetSettled extends Schema.TaggedError<
  ThreadTargetSettled,
  { readonly brand: unique symbol }
>()("ThreadTargetSettled", {
  target: Schema.String,
  status: Schema.String,
  reason: Schema.String,
}) {}

export class ThreadGrantLocked extends Schema.TaggedError<
  ThreadGrantLocked,
  { readonly brand: unique symbol }
>()("ThreadGrantLocked", {
  grant: Schema.String,
  target: Schema.String,
  reason: Schema.String,
}) {}

export class DelegationConcurrencyLimit extends Schema.TaggedError<
  DelegationConcurrencyLimit,
  { readonly brand: unique symbol }
>()("DelegationConcurrencyLimit", {
  task: Schema.String,
  active: Schema.Int,
  limit: Schema.Int,
  reason: Schema.String,
}) {}

export const CollaborationError = Schema.Union([
  ThreadNotFound,
  ThreadInvalidInput,
  ThreadTargetUnavailable,
  ThreadConflict,
  ThreadCrossProject,
  ThreadTargetSettled,
  ThreadGrantLocked,
  DelegationConcurrencyLimit,
]);
export type CollaborationError = typeof CollaborationError.Type;

export const AskInput = Schema.Struct({
  to: Schema.String.annotate({
    description: "Who to ask: task, pm, human, run:<run id>, agent:<agent name>, or a live Run id",
  }),
  question: Schema.String.annotate({
    description: "The question to ask; be specific so the recipient can answer in one turn",
  }),
  thread: Schema.optionalKey(
    Schema.String.annotate({
      description: "Existing Thread id to continue a multi-turn Thread",
    }),
  ),
  subject: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short subject line when opening a new Thread",
    }),
  ),
  task: Schema.optionalKey(
    Schema.String.annotate({
      description: "Task id this Thread belongs to; inferred from the asking Run when omitted",
    }),
  ),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description: "Project id this Thread belongs to; inferred from the asking Run when omitted",
    }),
  ),
  grant: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Optional grant kind being requested (locked human-only grants always route to human)",
    }),
  ),
  waitSeconds: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Bounded inline wait window in seconds (0-${MAX_INLINE_WAIT_SECONDS}, default ${DEFAULT_INLINE_WAIT_SECONDS})`,
    }),
  ),
  request_id: Schema.optionalKey(Schema.String),
});
export type AskInput = typeof AskInput.Type;

export const AskAnswered = Schema.Struct({
  status: Schema.Literal("answered"),
  thread: Schema.String,
  seq: Schema.Int,
  turn: Schema.Int,
  reply: ThreadMessage,
});
export const AskWaiting = Schema.Struct({
  status: Schema.Literal("waiting"),
  thread: Schema.String,
  seq: Schema.Int,
  turn: Schema.Int,
  waitingOn: Schema.String,
  decision: Schema.optionalKey(Schema.String),
});
export const AskResult = Schema.Union([AskAnswered, AskWaiting]);
export type AskResult = typeof AskResult.Type;

export const EscalateInput = Schema.Struct({
  thread: Schema.String.annotate({
    description: "The Thread id to escalate",
  }),
  to: EscalateTarget.annotate({
    description: "Authority rung to escalate to: task, pm, or human",
  }),
  reason: Schema.String.annotate({
    description: "Why this Thread is being escalated up the authority ladder",
  }),
  request_id: Schema.optionalKey(Schema.String),
});
export type EscalateInput = typeof EscalateInput.Type;

export const EscalateResult = Schema.Struct({
  status: Schema.Literal("escalated"),
  thread: Schema.String,
  seq: Schema.Int,
  turn: Schema.Int,
  hopCount: Schema.Int,
  owner: Schema.String,
  decision: Schema.NullOr(Schema.String),
});
export type EscalateResult = typeof EscalateResult.Type;

export const ReplyDecisionInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    text: Schema.String.annotate({
      description: "The durable Task Decision text to record atomically with this reply",
    }),
    about: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description: "Optional Task post or Decision ids this Decision relates to",
      }),
    ),
  }),
]);
export type ReplyDecisionInput = typeof ReplyDecisionInput.Type;

export const ReplySpecRevisionInput = Schema.Struct({
  text: Schema.String.annotate({
    description: "Full updated Task Spec markdown (SPEC.md) for the new revision",
  }),
  expected: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Expected current Task Spec revision for optimistic concurrency",
    }),
  ),
  rationale: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short rationale explaining why the Task Spec is being amended",
    }),
  ),
});
export type ReplySpecRevisionInput = typeof ReplySpecRevisionInput.Type;

export const SpecDiffSummary = Schema.Struct({
  from: Schema.Int,
  to: Schema.Int,
  rationale: Schema.NullOr(Schema.String),
  sectionsChanged: Schema.Array(Schema.String),
  addedTickets: Schema.Array(Schema.String),
  removedTickets: Schema.Array(Schema.String),
  changedTickets: Schema.Array(Schema.String),
  summary: Schema.String,
});
export type SpecDiffSummary = typeof SpecDiffSummary.Type;

const padTicketId = (id: string) => Str.padStart(2, "0")(id);

export const summarizeSpecDiff = (comparison: SpecComparison) => {
  const sectionsChanged = Arr.map(comparison.sections, (s) => s.heading || "(preamble)");
  const addedTickets = Arr.map(comparison.addedTickets, (t) => padTicketId(t.id));
  const removedTickets = Arr.map(comparison.removedTickets, (t) => padTicketId(t.id));
  const changedTickets = Arr.map(comparison.changedTickets, (t) => padTicketId(t.id));
  const lines: Array<string> = [
    `Spec amended r${comparison.from} -> r${comparison.to}${comparison.rationale === null || comparison.rationale === "" ? "" : ` (${comparison.rationale})`}:`,
  ];
  if (sectionsChanged.length > 0) {
    lines.push(`- Sections changed: ${Arr.join(sectionsChanged, ", ")}`);
  }
  if (addedTickets.length > 0) {
    lines.push(
      `- Added tickets: ${Arr.join(
        Arr.map(comparison.addedTickets, (t) => `${padTicketId(t.id)} ${t.title}`),
        ", ",
      )}`,
    );
  }
  if (removedTickets.length > 0) {
    lines.push(
      `- Removed tickets: ${Arr.join(
        Arr.map(comparison.removedTickets, (t) => `${padTicketId(t.id)} ${t.title}`),
        ", ",
      )}`,
    );
  }
  if (changedTickets.length > 0) {
    lines.push(
      `- Changed tickets: ${Arr.join(
        Arr.map(
          comparison.changedTickets,
          (t) => `${padTicketId(t.id)} ${t.title} (+${t.added.length}/-${t.removed.length})`,
        ),
        ", ",
      )}`,
    );
  }
  const returned: SpecDiffSummary = {
    from: comparison.from,
    to: comparison.to,
    rationale: comparison.rationale,
    sectionsChanged,
    addedTickets,
    removedTickets,
    changedTickets,
    summary: Arr.join(lines, "\n"),
  };
  return returned;
};

export const ReplyInput = Schema.Struct({
  thread: Schema.String.annotate({
    description: "The Thread id to answer",
  }),
  answer: Schema.String.annotate({
    description: "Your answer to the open inquiry on this Thread",
  }),
  decision: Schema.optionalKey(
    ReplyDecisionInput.annotate({
      description: "Optional durable Task Decision to record atomically with this reply",
    }),
  ),
  spec_revision: Schema.optionalKey(
    ReplySpecRevisionInput.annotate({
      description:
        "Optional updated Task Spec revision to persist atomically, diff via compareSpecs, and sync to unread upcoming tickets",
    }),
  ),
  request_id: Schema.optionalKey(Schema.String),
});
export type ReplyInput = typeof ReplyInput.Type;

export const ReplyResult = Schema.Struct({
  status: Schema.Literal("answered"),
  thread: Schema.String,
  seq: Schema.Int,
  turn: Schema.Int,
  woke: Schema.Boolean,
  decision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  specRevision: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  specDiff: Schema.optionalKey(Schema.NullOr(SpecDiffSummary)),
});
export type ReplyResult = typeof ReplyResult.Type;

export const NotifyInput = Schema.Struct({
  to: Schema.String.annotate({
    description:
      "Target to notify: task, pm, human, run:<run id>, agent:<agent name>, or a live Run id",
  }),
  message: Schema.String.annotate({
    description: "Non-blocking notification message to append to the Thread / Task Room",
  }),
  thread: Schema.optionalKey(
    Schema.String.annotate({
      description: "Existing Thread id to append this notification to",
    }),
  ),
  subject: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short subject line when opening a new notification Thread",
    }),
  ),
  task: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Task id this notification belongs to; inferred from the calling Run when omitted",
    }),
  ),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Project id this notification belongs to; inferred from the calling Run when omitted",
    }),
  ),
  request_id: Schema.optionalKey(Schema.String),
});
export type NotifyInput = typeof NotifyInput.Type;

export const NotifyResult = Schema.Struct({
  status: Schema.Literal("notified"),
  thread: Schema.String,
  seq: Schema.Int,
  queued: Schema.Boolean,
});
export type NotifyResult = typeof NotifyResult.Type;

export const ThreadsInput = Schema.Struct({
  thread: Schema.optionalKey(
    Schema.String.annotate({
      description: "Read a single Thread by id",
    }),
  ),
  task: Schema.optionalKey(
    Schema.String.annotate({
      description: "Filter Threads belonging to this Task id",
    }),
  ),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description: "Filter Threads belonging to this Project id",
    }),
  ),
  run: Schema.optionalKey(
    Schema.String.annotate({
      description: "Filter Threads involving this Run id",
    }),
  ),
  status: Schema.optionalKey(
    Schema.Array(ThreadStatus).annotate({
      description: "Filter Threads in any of these statuses",
    }),
  ),
  lastSeq: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Return only Threads and messages with seq > lastSeq (incremental delta read)",
    }),
  ),
  cursors: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Int).annotate({
      description:
        "Per-host lastSeq cursors keyed by installation id for multi-host unfiltered incremental reads",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Maximum number of Threads to return (default ${DEFAULT_THREADS_LIMIT})`,
    }),
  ),
});
export type ThreadsInput = typeof ThreadsInput.Type;

export const ThreadsResult = Schema.Struct({
  threads: Schema.Array(ThreadWithMessages),
  lastSeq: Schema.Int,
  cursors: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
});
export type ThreadsResult = typeof ThreadsResult.Type;

export const DEFAULT_TASK_ROOM_LIMIT = 100;

export const TaskRoomInput = Schema.Struct({
  task: Schema.String.annotate({
    description: "Task id whose unified Task Room timeline to read",
  }),
  lastSeq: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Return only Task Room entries with seq > lastSeq (incremental delta read)",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Maximum number of entries to return (default ${DEFAULT_TASK_ROOM_LIMIT})`,
    }),
  ),
});
export type TaskRoomInput = typeof TaskRoomInput.Type;

export const TaskRoomEntry = Schema.Union([
  Schema.TaggedStruct("ThreadMessage", {
    seq: Schema.Int,
    task: Schema.String,
    at: Schema.String,
    thread: ThreadRecord,
    message: ThreadMessage,
  }),
  Schema.TaggedStruct("Decision", {
    seq: Schema.Int,
    task: Schema.String,
    at: Schema.String,
    id: Schema.String,
    text: Schema.String,
    actor: Schema.Struct({
      by: Schema.String,
      kind: Schema.Literals(["human", "agent", "host"]),
    }),
    about: Schema.Array(Schema.String),
    thread: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("SpecRevision", {
    seq: Schema.Int,
    task: Schema.String,
    at: Schema.String,
    revision: Schema.Int,
    actor: Schema.String,
    rationale: Schema.NullOr(Schema.String),
    ticketCount: Schema.Int,
  }),
  Schema.TaggedStruct("RunMilestone", {
    seq: Schema.Int,
    task: Schema.String,
    at: Schema.String,
    id: Schema.String,
    kind: Schema.Literals(["run_started", "run_ended"]),
    run: Schema.NullOr(Schema.String),
    text: Schema.String,
  }),
]);
export type TaskRoomEntry = typeof TaskRoomEntry.Type;

export const TaskRoomResult = Schema.Struct({
  task: Schema.String,
  entries: Schema.Array(TaskRoomEntry),
  lastSeq: Schema.Int,
});
export type TaskRoomResult = typeof TaskRoomResult.Type;

export const QueuedInquiry = Schema.Struct({
  thread: Schema.String,
  text: Schema.String,
  from: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});
export type QueuedInquiry = typeof QueuedInquiry.Type;

export const ThreadWaitControl = Schema.Struct({
  thread: Schema.String,
  waitingOn: Schema.String,
  since: Schema.String,
});
export type ThreadWaitControl = typeof ThreadWaitControl.Type;

const ThreadWaitJson = Schema.fromJsonString(ThreadWaitControl);
export const decodeThreadWait = Schema.decodeOption(ThreadWaitJson);
export const encodeThreadWait = flow(Schema.encodeResult(ThreadWaitJson), Result.getOrThrow);

export const DelegateInput = Schema.Struct({
  goal: Schema.String.annotate({
    description: "Focused goal for the delegated lightweight helper child Run",
  }),
  mode: Schema.optionalKey(
    DelegationMode.annotate({
      description: 'Execution mode: "read-only" (default) or "isolated-worktree" for edits',
    }),
  ),
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: "Optional model override for the helper agent",
    }),
  ),
  thread: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Existing Thread id to link this helper delegation to; opens a new Thread when omitted",
    }),
  ),
  task: Schema.optionalKey(
    Schema.String.annotate({
      description: "Task id this helper belongs to; inferred from the calling Run when omitted",
    }),
  ),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description: "Project id this helper belongs to; inferred from the calling Run when omitted",
    }),
  ),
  request_id: Schema.optionalKey(Schema.String),
});
export type DelegateInput = typeof DelegateInput.Type;

export const DelegateSpawned = Schema.Struct({
  status: Schema.Literal("delegated"),
  runId: Schema.String,
  thread: Schema.String,
  seq: Schema.Int,
  mode: DelegationMode,
  depth: Schema.Int,
  model: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
});
export const DelegateEscalated = Schema.Struct({
  status: Schema.Literal("escalated"),
  thread: Schema.String,
  seq: Schema.Int,
  waitingOn: Schema.Literal("human"),
  depth: Schema.Int,
  limit: Schema.Int,
  reason: Schema.String,
  decision: Schema.optionalKey(Schema.String),
});
export const DelegateResult = Schema.Union([DelegateSpawned, DelegateEscalated]);
export type DelegateResult = typeof DelegateResult.Type;

const AskResultJson = Schema.fromJsonString(AskResult);
const ReplyResultJson = Schema.fromJsonString(ReplyResult);
const EscalateResultJson = Schema.fromJsonString(EscalateResult);
const NotifyResultJson = Schema.fromJsonString(NotifyResult);
const DelegateResultJson = Schema.fromJsonString(DelegateResult);
const ThreadsResultJson = Schema.fromJsonString(ThreadsResult);

export const encodeAskResult = flow(Schema.encodeResult(AskResultJson), Result.getOrThrow);
export const encodeReplyResult = flow(Schema.encodeResult(ReplyResultJson), Result.getOrThrow);
export const encodeEscalateResult = flow(
  Schema.encodeResult(EscalateResultJson),
  Result.getOrThrow,
);
export const encodeNotifyResult = flow(Schema.encodeResult(NotifyResultJson), Result.getOrThrow);
export const encodeDelegateResult = flow(
  Schema.encodeResult(DelegateResultJson),
  Result.getOrThrow,
);
export const encodeThreadsResult = flow(Schema.encodeResult(ThreadsResultJson), Result.getOrThrow);

export const formatThreadsHuman = (result: ThreadsResult) => {
  if (result.threads.length === 0) {
    return `No threads (lastSeq ${result.lastSeq}).`;
  }
  return Arr.join(
    [
      ...Arr.map(result.threads, ({ thread, messages }) => {
        const header = `- ${thread.id} [${thread.status}] owner=${thread.owner} turns=${thread.turnCount} lastSeq=${thread.lastSeq}${thread.subject === null ? "" : ` (${thread.subject})`}`;
        const lines = Arr.map(
          messages,
          (msg) =>
            `  #${msg.seq} [turn ${msg.turn} ${msg.kind}] ${msg.from.name} -> ${msg.to}: ${msg.body}`,
        );
        return Arr.join([header, ...lines], "\n");
      }),
      `lastSeq: ${result.lastSeq}`,
    ],
    "\n",
  );
};
