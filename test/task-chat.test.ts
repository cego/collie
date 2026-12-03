import { expect, test } from "bun:test";
import { taskContext } from "../desktop/src/bun/task-chat";
import type { TaskContextRead } from "../src/task-context-model";
import { epochMs } from "../src/time";
import { task } from "./support/task";

const NOW = epochMs("2026-12-03T12:00:00Z");

const read: TaskContextRead = {
  task: "t-1",
  label: "Handle duplicate refunds",
  instruction: "Stop paying twice",
  current: {
    revision: 2,
    at: "2026-12-01T10:00:00Z",
    actor: "mk",
    rationale: null,
    objective: "A refund is paid once however often it is asked for.",
    done: "A replayed refund request is refused.",
    text: "",
    tickets: [{ id: "01", title: "Refuse a replay", blockedBy: [], criteria: [], afterMerge: [] }],
    source: null,
  },
  spec: null,
  revisions: [],
  comparison: null,
  activity: {
    posts: [
      {
        seq: 1,
        id: "post-1",
        kind: "decision",
        at: "2026-12-02T09:00:00Z",
        actor: { by: "mk", kind: "human" },
        text: "Keep the ledger row",
        about: [],
        source: null,
      },
      {
        seq: 2,
        id: "post-2",
        kind: "comment",
        at: "2026-12-02T09:30:00Z",
        actor: { by: "mk", kind: "human" },
        text: "Refunds over 1000 need a second look",
        about: [],
        source: null,
      },
    ],
    older: 0,
  },
  decisions: ["post-1"],
  unresolved: ["post-9"],
};

const contextOf = (over: Parameters<typeof task>[0], kept?: string) =>
  taskContext({
    id: "t-1",
    machine: "vm-mk",
    task: task({ id: "t-1", run: "r-1", runs: ["r-1"], name: "Handle duplicate refunds", ...over }),
    read,
    kept,
    now: NOW,
  });

test("a Task chat's turn is seeded from its Task context: goal, Done when, tickets, decisions and notes", () => {
  const said = contextOf({}, "task_post: applied — post-3");
  expect(said).toStartWith('This is the chat of the Task "Handle duplicate refunds" (vm-mk:t-1).');
  expect(said).toContain("kept as a Task note, which the Task's next Hand-over reads");
  expect(said).toContain("Never type into a Run's pane");
  expect(said).toContain("Keeping their words as a Task note: task_post: applied — post-3");
  expect(said).toContain("Goal:\n- A refund is paid once however often it is asked for.");
  expect(said).toContain("Done when:\n- A replayed refund request is refused.");
  expect(said).toContain("Tickets:\n- 01 Refuse a replay");
  expect(said).toContain("Decisions:\n- Keep the ledger row (post-1)");
  expect(said).toContain("Unresolved challenges:\n- post-9");
  expect(said).toContain("mk (comment): Refunds over 1000 need a second look");
  expect(said).toContain("run r-1: Handle duplicate refunds");
});

test("while a Slice builds the chat acts through Collie; held, parked or finished, it may edit code", () => {
  const building = "A Slice is building on Run vm-mk:r-1: act through Collie";
  const free =
    "No Slice is building on Run vm-mk:r-1 (it is held, finished or parked), so you may edit its code.";
  expect(contextOf({})).toContain(building);
  // WARNING: a Run waiting on the human's answer is still mid-Slice.
  expect(contextOf({ state: "blocked" })).toContain(building);
  expect(contextOf({ held: "held" })).toContain(free);
  expect(contextOf({ heldBy: { by: "mk", reason: "looking" } })).toContain(free);
  expect(contextOf({ park: { cause: "no-progress", kind: "needs-you" } })).toContain(free);
  expect(contextOf({ state: "done" })).toContain(free);
  expect(contextOf({ queued: true })).toContain("No Run has started on this Task yet.");
});

test("a Task context that could not be read is said, and the chat still opens on what the board knows", () => {
  const said = taskContext({
    id: "t-1",
    machine: "vm-mk",
    task: task({ id: "t-1", run: "r-1", runs: ["r-1"], name: "Handle duplicate refunds" }),
    read: null,
    unread: "vm-mk did not answer",
    kept: undefined,
    now: NOW,
  });
  expect(said).toContain("Its Task context could not be read: vm-mk did not answer");
  expect(said).toContain('the Task "Handle duplicate refunds"');
  expect(said).not.toContain("Keeping their words");
});
