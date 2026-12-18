import * as Arr from "effect/Array";
import { flow, Result, Schema } from "effect";

export const THREAD_WAIT = "waiting_on_thread";
export const MAX_INLINE_WAIT_SECONDS = 120;
export const DEFAULT_INLINE_WAIT_SECONDS = 60;
export const DEFAULT_THREADS_LIMIT = 50;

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

export const ThreadMessageKind = Schema.Literals(["ask", "reply", "escalate", "notify"]);
export type ThreadMessageKind = typeof ThreadMessageKind.Type;

export const ThreadActor = Schema.Struct({
  origin: Schema.String,
  name: Schema.String,
  run: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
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
  requester: ThreadActor,
  waitingRun: Schema.NullOr(Schema.String),
  waitingAgent: Schema.NullOr(Schema.String),
  turnCount: Schema.Int,
  hopCount: Schema.Int,
  lastSeq: Schema.Int,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ThreadRecord = typeof ThreadRecord.Type;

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

export const CollaborationError = Schema.Union([
  ThreadNotFound,
  ThreadInvalidInput,
  ThreadTargetUnavailable,
  ThreadConflict,
]);
export type CollaborationError = typeof CollaborationError.Type;

export const AskInput = Schema.Struct({
  to: Schema.String.annotate({
    description: "Who to ask: run:<run id>, agent:<agent name>, or a live Run id",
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
});
export const AskResult = Schema.Union([AskAnswered, AskWaiting]);
export type AskResult = typeof AskResult.Type;

export const ReplyInput = Schema.Struct({
  thread: Schema.String.annotate({
    description: "The Thread id to answer",
  }),
  answer: Schema.String.annotate({
    description: "Your answer to the open inquiry on this Thread",
  }),
  request_id: Schema.optionalKey(Schema.String),
});
export type ReplyInput = typeof ReplyInput.Type;

export const ReplyResult = Schema.Struct({
  status: Schema.Literal("answered"),
  thread: Schema.String,
  seq: Schema.Int,
  turn: Schema.Int,
  woke: Schema.Boolean,
});
export type ReplyResult = typeof ReplyResult.Type;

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
});
export type ThreadsResult = typeof ThreadsResult.Type;

export const ThreadWaitControl = Schema.Struct({
  thread: Schema.String,
  waitingOn: Schema.String,
  since: Schema.String,
});
export type ThreadWaitControl = typeof ThreadWaitControl.Type;

const ThreadWaitJson = Schema.fromJsonString(ThreadWaitControl);
export const decodeThreadWait = Schema.decodeOption(ThreadWaitJson);
export const encodeThreadWait = flow(Schema.encodeResult(ThreadWaitJson), Result.getOrThrow);

const AskResultJson = Schema.fromJsonString(AskResult);
const ReplyResultJson = Schema.fromJsonString(ReplyResult);
const ThreadsResultJson = Schema.fromJsonString(ThreadsResult);

export const encodeAskResult = flow(Schema.encodeResult(AskResultJson), Result.getOrThrow);
export const encodeReplyResult = flow(Schema.encodeResult(ReplyResultJson), Result.getOrThrow);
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
