import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  AskInput,
  DelegateInput,
  EscalateInput,
  NotifyInput,
  ReplyInput,
  ThreadsInput,
  formatThreadsHuman,
} from "../collaboration-model";
import {
  askThread,
  delegateThread,
  escalateThread,
  listThreads,
  notifyThread,
  replyThread,
} from "../lifecycle";
import { err, newRequestId } from "../operations";
import { answering, cliDoor, requestIdFlag } from "./shared";

const decodeAsk = Schema.decodeUnknownResult(AskInput);
const decodeReply = Schema.decodeUnknownResult(ReplyInput);
const decodeEscalate = Schema.decodeUnknownResult(EscalateInput);
const decodeNotify = Schema.decodeUnknownResult(NotifyInput);
const decodeDelegate = Schema.decodeUnknownResult(DelegateInput);
const decodeThreads = Schema.decodeUnknownResult(ThreadsInput);
const decodeCursorsJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int)),
);

export const ask = Command.make(
  "ask",
  {
    to: Argument.String("to").pipe(
      Argument.withDescription("Target to ask: run:<id>, agent:<name>, or a live Run id"),
    ),
    question: Argument.String("question").pipe(
      Argument.withDescription("The question to ask on the Thread"),
    ),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("Existing Thread id to continue a multi-turn Thread"),
      Flag.optional,
    ),
    subject: Flag.String("subject").pipe(
      Flag.withDescription("Short subject line when opening a new Thread"),
      Flag.optional,
    ),
    task: Flag.String("task").pipe(
      Flag.withDescription("Task id this Thread belongs to"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Project id this Thread belongs to"),
      Flag.optional,
    ),
    grant: Flag.String("grant").pipe(
      Flag.withDescription("Optional grant kind being requested"),
      Flag.optional,
    ),
    waitSeconds: Flag.Int("wait-seconds").pipe(
      Flag.withDescription("Bounded inline wait window in seconds (0-120)"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ to, question, thread, subject, task, project, grant, waitSeconds, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const candidate = {
          to,
          question,
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(subject) && { subject: subject.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
          ...(Option.isSome(grant) && { grant: grant.value }),
          ...(Option.isSome(waitSeconds) && { waitSeconds: waitSeconds.value }),
        };
        const decoded = decodeAsk(candidate);
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const request = Option.isSome(requestId) ? requestId.value : yield* newRequestId();
        const res = yield* askThread(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
          request,
        });
        if (!res.ok) {
          return res;
        }
        const data = res.value;
        const human =
          data.status === "answered"
            ? `${data.thread} answered (turn ${data.turn}, seq ${data.seq}) by ${data.reply.from.name}: ${data.reply.body}`
            : `${data.thread} waiting on ${data.waitingOn} (turn ${data.turn}, seq ${data.seq}).`;
        return { ok: true as const, data, human };
      }),
    ),
).pipe(Command.withDescription("Ask another agent a question on a Collaboration Thread"));

export const reply = Command.make(
  "reply",
  {
    thread: Argument.String("thread").pipe(Argument.withDescription("The Thread id to answer")),
    answer: Argument.String("answer").pipe(Argument.withDescription("Your answer")),
    decision: Flag.String("decision").pipe(
      Flag.withDescription("Optional durable Task Decision to record atomically with this reply"),
      Flag.optional,
    ),
    specFile: Flag.String("spec-file").pipe(
      Flag.withDescription(
        "Optional path to updated Task Spec markdown to persist with this reply",
      ),
      Flag.optional,
    ),
    specExpected: Flag.Int("spec-expected").pipe(
      Flag.withDescription("Expected current Task Spec revision when using --spec-file"),
      Flag.optional,
    ),
    specRationale: Flag.String("spec-rationale").pipe(
      Flag.withDescription("Short rationale for the Task Spec revision when using --spec-file"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ thread, answer, decision, specFile, specExpected, specRationale, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        let spec_revision:
          | {
              readonly text: string;
              readonly expected?: number;
              readonly rationale?: string;
            }
          | undefined = undefined;
        if (Option.isSome(specFile)) {
          const fs = yield* FileSystem.FileSystem;
          const text = yield* fs.readFileString(specFile.value).pipe(
            Effect.mapError(() => `could not read spec file ${specFile.value}`),
            Effect.result,
          );
          if (Result.isFailure(text)) {
            return err("invalid_input", text.failure);
          }
          spec_revision = {
            text: text.success,
            ...(Option.isSome(specExpected) && { expected: specExpected.value }),
            ...(Option.isSome(specRationale) && { rationale: specRationale.value }),
          };
        }
        const candidate = {
          thread,
          answer,
          ...(Option.isSome(decision) && { decision: decision.value }),
          ...(spec_revision !== undefined && { spec_revision }),
        };
        const decoded = decodeReply(candidate);
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const request = Option.isSome(requestId) ? requestId.value : yield* newRequestId();
        const res = yield* replyThread(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
          request,
        });
        if (!res.ok) {
          return res;
        }
        const data = res.value;
        return {
          ok: true as const,
          data,
          human: `${data.thread} answered (turn ${data.turn}, seq ${data.seq})${data.decision ? `; decision ${data.decision}` : ""}${data.specRevision ? `; spec r${data.specRevision}` : ""}${data.woke ? "; asker woken" : ""}.`,
        };
      }),
    ),
).pipe(Command.withDescription("Answer an open Collaboration Thread"));

export const escalate = Command.make(
  "escalate",
  {
    thread: Argument.String("thread").pipe(Argument.withDescription("The Thread id to escalate")),
    to: Argument.String("to").pipe(
      Argument.withDescription("Authority rung to escalate to: task, pm, or human"),
    ),
    reason: Argument.String("reason").pipe(
      Argument.withDescription("Why this Thread is being escalated"),
    ),
    requestId: requestIdFlag,
  },
  ({ thread, to, reason, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const decoded = decodeEscalate({ thread, to, reason });
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const request = Option.isSome(requestId) ? requestId.value : yield* newRequestId();
        const res = yield* escalateThread(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
          request,
        });
        if (!res.ok) {
          return res;
        }
        const data = res.value;
        return {
          ok: true as const,
          data,
          human: `${data.thread} escalated to ${data.owner} (hop ${data.hopCount}, seq ${data.seq})${data.decision === null ? "" : `; decision ${data.decision}`}.`,
        };
      }),
    ),
).pipe(Command.withDescription("Escalate an open Collaboration Thread up the authority ladder"));

export const notify = Command.make(
  "notify",
  {
    to: Argument.String("to").pipe(
      Argument.withDescription("Target to notify: task, pm, human, run:<id>, or agent:<name>"),
    ),
    message: Argument.String("message").pipe(
      Argument.withDescription("Non-blocking notification message"),
    ),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("Existing Thread id to append this notification to"),
      Flag.optional,
    ),
    subject: Flag.String("subject").pipe(
      Flag.withDescription("Short subject line when opening a new notification Thread"),
      Flag.optional,
    ),
    task: Flag.String("task").pipe(
      Flag.withDescription("Task id this notification belongs to"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Project id this notification belongs to"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ to, message, thread, subject, task, project, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const candidate = {
          to,
          message,
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(subject) && { subject: subject.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
        };
        const decoded = decodeNotify(candidate);
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const request = Option.isSome(requestId) ? requestId.value : yield* newRequestId();
        const res = yield* notifyThread(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
          request,
        });
        if (!res.ok) {
          return res;
        }
        const data = res.value;
        return {
          ok: true as const,
          data,
          human: `${data.thread} notified (seq ${data.seq})${data.queued ? "; queued for warm delivery" : ""}.`,
        };
      }),
    ),
).pipe(Command.withDescription("Send a non-blocking Collaboration Thread notification"));

export const threads = Command.make(
  "threads",
  {
    thread: Flag.String("thread").pipe(
      Flag.withDescription("Read a single Thread by id"),
      Flag.optional,
    ),
    task: Flag.String("task").pipe(
      Flag.withDescription("Filter Threads belonging to this Task id"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Filter Threads belonging to this Project id"),
      Flag.optional,
    ),
    run: Flag.String("run").pipe(
      Flag.withDescription("Filter Threads involving this Run id"),
      Flag.optional,
    ),
    status: Flag.String("status").pipe(
      Flag.withDescription("Comma-separated Thread statuses to filter by"),
      Flag.optional,
    ),
    lastSeq: Flag.Int("last-seq").pipe(
      Flag.withDescription("Return only Threads and messages with seq > last-seq"),
      Flag.optional,
    ),
    cursors: Flag.String("cursors").pipe(
      Flag.withDescription(
        "JSON object of per-host lastSeq cursors keyed by installation id for multi-host unfiltered reads",
      ),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("Maximum number of Threads to return"),
      Flag.optional,
    ),
  },
  ({ thread, task, project, run, status, lastSeq, cursors, limit }) =>
    answering((env) =>
      Effect.gen(function* () {
        const statuses = Option.isSome(status)
          ? Arr.filter(Arr.map(Str.split(status.value, ","), Str.trim), (s) => s !== "")
          : undefined;
        let parsedCursors: Record<string, number> | undefined;
        if (Option.isSome(cursors)) {
          const decodedCursors = decodeCursorsJson(cursors.value);
          if (Result.isFailure(decodedCursors)) {
            return err(
              "invalid_input",
              `invalid --cursors JSON: ${decodedCursors.failure.message}`,
            );
          }
          parsedCursors = decodedCursors.success;
        }
        const candidate = {
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
          ...(Option.isSome(run) && { run: run.value }),
          ...(statuses !== undefined && statuses.length > 0 && { status: statuses }),
          ...(Option.isSome(lastSeq) && { lastSeq: lastSeq.value }),
          ...(parsedCursors !== undefined && { cursors: parsedCursors }),
          ...(Option.isSome(limit) && { limit: limit.value }),
        };
        const decoded = decodeThreads(candidate);
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const res = yield* listThreads(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
        });
        if (!res.ok) {
          return res;
        }
        return { ok: true as const, data: res.value, human: formatThreadsHuman(res.value) };
      }),
    ),
).pipe(Command.withDescription("List or read Collaboration Threads with incremental deltas"));

export const delegate = Command.make(
  "delegate",
  {
    goal: Argument.String("goal").pipe(
      Argument.withDescription("Focused goal for the delegated lightweight helper child Run"),
    ),
    mode: Flag.String("mode").pipe(
      Flag.withDescription('Execution mode: "read-only" (default) or "isolated-worktree"'),
      Flag.optional,
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Optional model override for the helper agent"),
      Flag.optional,
    ),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("Existing Thread id to link this helper delegation to"),
      Flag.optional,
    ),
    task: Flag.String("task").pipe(
      Flag.withDescription("Task id this helper belongs to"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Project id this helper belongs to"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ goal, mode, model, thread, task, project, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const candidate = {
          goal,
          ...(Option.isSome(mode) && { mode: mode.value }),
          ...(Option.isSome(model) && { model: model.value }),
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
        };
        const decoded = decodeDelegate(candidate);
        if (Result.isFailure(decoded)) {
          return err("invalid_input", decoded.failure.message);
        }
        const request = Option.isSome(requestId) ? requestId.value : yield* newRequestId();
        const res = yield* delegateThread(env, {
          ...decoded.success,
          door: yield* cliDoor(env),
          request,
        });
        if (!res.ok) {
          return res;
        }
        const data = res.value;
        const human =
          data.status === "delegated"
            ? `${data.runId} delegated (${data.mode}, depth ${data.depth}) on ${data.thread} (seq ${data.seq})${data.worktree === undefined ? "" : `; worktree ${data.worktree}`}.`
            : `${data.thread} escalated to ${data.waitingOn} (depth ${data.depth} > ${data.limit}, seq ${data.seq})${data.decision === undefined ? "" : `; decision ${data.decision}`}.`;
        return { ok: true as const, data, human };
      }),
    ),
).pipe(Command.withDescription("Delegate work to a lightweight helper child Run on a Thread"));
