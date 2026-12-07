import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Option } from "effect";
import type {
  ChangeThreads,
  ChangeThreadsRead,
  ThreadNote,
  ThreadWrite,
  ThreadWritten,
} from "../board-model";
import type { Answered, ForgeHttp } from "./http";

const KEY_RE = /^[\w.-]{1,64}$/;
const MARKED_RE = /\s*<!-- collie-op:([\w.-]{1,64}) -->\s*$/;

export const markedBody = (body: string, key: string) => `${body}\n\n<!-- collie-op:${key} -->`;

export const threadNote = (id: string, author: string, at: string, body: string) => {
  const marked = MARKED_RE.exec(body);
  const note: ThreadNote = {
    id,
    author,
    at,
    body: marked === null ? body : Str.slice(0, marked.index)(body),
    key: marked?.[1] ?? null,
  };
  return note;
};

export interface ThreadEdge {
  readonly where: string;
  readonly display: string;
  readonly read: Effect.Effect<ChangeThreadsRead, never, ForgeHttp>;
  readonly send: (write: ThreadWrite) => Effect.Effect<Answered<string | null>, never, ForgeHttp>;
}

const refused = (reason: string, transient: boolean) => {
  const returned: ThreadWritten = { _tag: "WriteRefused", reason, transient };
  return returned;
};

const written = (thread: string | null, reconciled: boolean) => {
  const returned: ThreadWritten = { _tag: "Written", thread, reconciled };
  return returned;
};

const threadIn = (read: ChangeThreads, id: string) =>
  Option.getOrUndefined(Arr.findFirst(read.threads, (one) => one.id === id));

const landedIn = (read: ChangeThreads, write: ThreadWrite) => {
  if (write._tag === "ResolveThread") {
    const thread = threadIn(read, write.thread);
    return thread !== undefined && thread.resolved === write.resolved ? thread.id : undefined;
  }
  return Option.getOrUndefined(
    Arr.findFirst(read.threads, (one) => Arr.some(one.notes, (note) => note.key === write.key)),
  )?.id;
};

const refusalOf = (read: ChangeThreads, write: ThreadWrite, edge: ThreadEdge) => {
  if (write._tag === "StartThread") {
    return read.canStart
      ? null
      : `your ${edge.display} login may read ${edge.where} but not start a thread on it`;
  }
  const thread = threadIn(read, write.thread);
  if (thread === undefined) {
    return `${edge.where} has no thread ${write.thread}`;
  }
  if (write._tag === "ReplyThread") {
    return thread.canReply ? null : `your ${edge.display} login may not reply on this thread`;
  }
  return thread.canResolve
    ? null
    : `your ${edge.display} login may not ${write.resolved ? "resolve" : "reopen"} this thread`;
};

// WARNING: the forge is read before every write and after an unanswered one, so a retry with the same key never lands twice.
export const writeThread = (edge: ThreadEdge, write: ThreadWrite) =>
  Effect.gen(function* () {
    if (write._tag !== "ResolveThread" && !KEY_RE.test(write.key)) {
      return refused(`${write.key} is not an operation key`, false);
    }
    const before = yield* edge.read;
    if (before._tag !== "ChangeThreads") {
      return refused(
        `could not read ${edge.where}'s threads, so nothing was sent: ${before.reason}`,
        before.transient === true,
      );
    }
    const already = landedIn(before, write);
    if (already !== undefined) {
      return written(already, true);
    }
    const refusal = refusalOf(before, write, edge);
    if (refusal !== null) {
      return refused(refusal, false);
    }
    const sent = yield* edge.send(write);
    if (sent.ok) {
      return written(sent.value ?? (write._tag === "StartThread" ? null : write.thread), false);
    }
    if (sent.transient !== true) {
      return refused(sent.reason, false);
    }
    const after = yield* edge.read;
    if (after._tag !== "ChangeThreads") {
      const returned: ThreadWritten = {
        _tag: "WriteUnknown",
        reason: `${edge.display} did not answer (${sent.reason}), and ${edge.where} could not be read to see whether the write landed: ${after.reason}`,
      };
      return returned;
    }
    const landed = landedIn(after, write);
    return landed === undefined ? refused(sent.reason, true) : written(landed, true);
  });
