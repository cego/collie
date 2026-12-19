import { expect, test } from "bun:test";
import { askRouteTo } from "../src/handoff";

const chat = { task: "task-1", terminal: "task-1-chat" };
const planner = { agent: "plan-grill", runId: "r-plan" };

test("with a Task chat or a planner live, the Hand-off asks the Task with collie_ask, never a raw deliver or task_chat", () => {
  for (const route of [askRouteTo(planner, chat), askRouteTo(null, chat), askRouteTo(planner)]) {
    expect(route).toContain('collie_ask {"to":"task"');
    expect(route).not.toContain("deliver");
    expect(route).not.toContain("task_chat");
    expect(route).not.toContain("collie run steer");
  }
});

test("the Hand-off names the live Task chat's terminal and the live planner it may reach", () => {
  const route = askRouteTo(planner, chat);
  expect(route).toContain("task-1-chat");
  expect(route).toContain("plan-grill");
  expect(askRouteTo(null, chat)).not.toContain("no planner live");
});

test("with neither live, the Hand-off reads as before", () => {
  expect(askRouteTo(null)).toStartWith("There is no planner live for this work.");
});
