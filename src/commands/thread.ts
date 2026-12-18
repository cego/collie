import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Option, Result, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { AskInput, ReplyInput, ThreadsInput, formatThreadsHuman } from "../collaboration-model";
import { askThread, listThreads, replyThread } from "../lifecycle";
import { err, newRequestId } from "../operations";
import { answering, cliDoor, requestIdFlag } from "./shared";

const decodeAsk = Schema.decodeUnknownResult(AskInput);
const decodeReply = Schema.decodeUnknownResult(ReplyInput);
const decodeThreads = Schema.decodeUnknownResult(ThreadsInput);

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
    waitSeconds: Flag.Int("wait-seconds").pipe(
      Flag.withDescription("Bounded inline wait window in seconds (0-120)"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ to, question, thread, subject, task, project, waitSeconds, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const candidate = {
          to,
          question,
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(subject) && { subject: subject.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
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
    requestId: requestIdFlag,
  },
  ({ thread, answer, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const decoded = decodeReply({ thread, answer });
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
          human: `${data.thread} answered (turn ${data.turn}, seq ${data.seq})${data.woke ? "; asker woken" : ""}.`,
        };
      }),
    ),
).pipe(Command.withDescription("Answer an open Collaboration Thread"));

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
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("Maximum number of Threads to return"),
      Flag.optional,
    ),
  },
  ({ thread, task, project, run, status, lastSeq, limit }) =>
    answering((env) =>
      Effect.gen(function* () {
        const statuses = Option.isSome(status)
          ? Arr.filter(Arr.map(Str.split(status.value, ","), Str.trim), (s) => s !== "")
          : undefined;
        const candidate = {
          ...(Option.isSome(thread) && { thread: thread.value }),
          ...(Option.isSome(task) && { task: task.value }),
          ...(Option.isSome(project) && { project: project.value }),
          ...(Option.isSome(run) && { run: run.value }),
          ...(statuses !== undefined && statuses.length > 0 && { status: statuses }),
          ...(Option.isSome(lastSeq) && { lastSeq: lastSeq.value }),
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
