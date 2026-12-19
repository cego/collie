import * as Arr from "effect/Array";
import { Schema } from "effect";
import { AuthorityRung, TaskRoomEntry, ThreadStatus } from "../../../src/collaboration-model";
import type { TaskRoomResult } from "../../../src/collaboration-model";

export const ThreadSummary = Schema.Struct({
  id: Schema.String,
  subject: Schema.NullOr(Schema.String),
  status: ThreadStatus,
  owner: Schema.String,
  ownerRung: AuthorityRung,
  asker: Schema.String,
  question: Schema.String,
  turn: Schema.Int,
});
export type ThreadSummary = typeof ThreadSummary.Type;

export const TaskRoomView = Schema.Struct({
  task: Schema.String,
  entries: Schema.Array(TaskRoomEntry),
  open: Schema.Array(ThreadSummary),
  lastSeq: Schema.Int,
});
export type TaskRoomView = typeof TaskRoomView.Type;

const OPEN: ReadonlySet<ThreadStatus> = new Set(["open", "waiting", "escalated"]);

export const foldTaskRoom = (view: TaskRoomView | null, delta: TaskRoomResult) => {
  const fresh =
    view === null ? delta.entries : Arr.filter(delta.entries, (entry) => entry.seq > view.lastSeq);
  const open = new Map(Arr.map(view?.open ?? [], (one) => [one.id, one] as const));
  for (const entry of fresh) {
    if (entry._tag !== "ThreadMessage") {
      continue;
    }
    const { thread, message } = entry;
    if (!OPEN.has(thread.status)) {
      open.delete(thread.id);
      continue;
    }
    const had = open.get(thread.id);
    open.set(thread.id, {
      id: thread.id,
      subject: thread.subject,
      status: thread.status,
      owner: thread.owner,
      ownerRung: thread.ownerRung,
      asker: thread.requester.name,
      question: message.kind === "ask" || had === undefined ? message.body : had.question,
      turn: thread.turnCount,
    });
  }
  const folded: TaskRoomView = {
    task: delta.task,
    entries: [...(view?.entries ?? []), ...fresh],
    open: [...open.values()],
    lastSeq: Math.max(view?.lastSeq ?? 0, delta.lastSeq),
  };
  return folded;
};
