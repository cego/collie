import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import type { TaskRoomEntry, ThreadRecord } from "../../../../src/collaboration-model";
import { foldTaskRoom } from "../task-room";

const thread = (status: ThreadRecord["status"], turnCount: number) => {
  const record: ThreadRecord = {
    id: "thread-1",
    task: "task-1",
    project: null,
    subject: "Cache key",
    status,
    deliveryState: status === "answered" ? "answered" : "delivered",
    owner: "task:task-1",
    ownerRung: "task",
    ownerAgent: null,
    remindedTurn: 0,
    decision: null,
    grant: null,
    requester: { origin: "agent", name: "run-a-build-r1", run: "run-a", agent: "run-a-build-r1" },
    waitingRun: null,
    waitingAgent: null,
    turnCount,
    hopCount: 0,
    lastSeq: 0,
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
  };
  return record;
};

const said = (
  seq: number,
  kind: "ask" | "reply" | "notify",
  body: string,
  record: ThreadRecord,
) => {
  const entry: TaskRoomEntry = {
    _tag: "ThreadMessage",
    seq,
    task: "task-1",
    at: "2026-12-18T10:00:00.000Z",
    thread: record,
    message: {
      seq: seq * 10,
      thread: "thread-1",
      turn: record.turnCount,
      kind,
      from: record.requester,
      to: record.owner,
      body,
      request: null,
      decision: null,
      specRevision: null,
      at: "2026-12-18T10:00:00.000Z",
    },
  };
  return entry;
};

const decision: TaskRoomEntry = {
  _tag: "Decision",
  seq: 2,
  task: "task-1",
  at: "2026-12-18T10:01:00.000Z",
  id: "post-1",
  text: "Keys are per tenant.",
  actor: { by: "mk", kind: "human" },
  about: [],
  thread: null,
};

test("the Task Room folds deltas into one timeline and keeps each open Thread's question until it settles", () => {
  const opened = foldTaskRoom(null, {
    task: "task-1",
    entries: [said(1, "ask", "Per tenant?", thread("waiting", 1)), decision],
    lastSeq: 2,
  });
  expect(Arr.map(opened.entries, (entry) => entry.seq)).toEqual([1, 2]);
  expect(opened.open).toEqual([
    {
      id: "thread-1",
      subject: "Cache key",
      status: "waiting",
      owner: "task:task-1",
      ownerRung: "task",
      asker: "run-a-build-r1",
      question: "Per tenant?",
      turn: 1,
    },
  ]);

  const noted = foldTaskRoom(opened, {
    task: "task-1",
    entries: [decision, said(3, "notify", "FYI the schema moved.", thread("waiting", 1))],
    lastSeq: 3,
  });
  expect(Arr.map(noted.entries, (entry) => entry.seq)).toEqual([1, 2, 3]);
  expect(noted.open[0]!.question).toBe("Per tenant?");

  const settled = foldTaskRoom(noted, {
    task: "task-1",
    entries: [said(4, "reply", "Yes.", thread("answered", 1))],
    lastSeq: 4,
  });
  expect(settled.open).toEqual([]);
  expect(settled.lastSeq).toBe(4);
});
