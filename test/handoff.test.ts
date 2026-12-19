import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { askRouteTo } from "../src/handoff";
import { SliceBuilt } from "../workflows/slicing";
import { addressedIn } from "./collaboration-calls.test-utils";

const chat = { task: "task-1", terminal: "task-1-chat" };
const planner = { agent: "plan-grill", runId: "r-plan" };

test("every Hand-off, with nobody live too, asks the Task with a collie_ask its tool takes, never a raw deliver or task_chat", () => {
  for (const route of [
    askRouteTo(planner, chat),
    askRouteTo(null, chat),
    askRouteTo(planner),
    askRouteTo(null),
  ]) {
    expect(addressedIn(route, "collie_ask")).toEqual(["task"]);
    expect(route).not.toContain("no planner live");
    expect(route).not.toContain("deliver");
    expect(route).not.toContain("task_chat");
    expect(route).not.toContain("collie run steer");
  }
});

test("the Hand-off names the live Task chat's terminal and the live planner, each only while it is live, and has the builder build from the answer", () => {
  const both = askRouteTo(planner, chat);
  const chatOnly = askRouteTo(null, chat);
  const plannerOnly = askRouteTo(planner);
  for (const [route, terminal, agent] of [
    [both, true, true],
    [chatOnly, true, false],
    [plannerOnly, false, true],
    [askRouteTo(null), false, false],
  ] as const) {
    expect([route, Str.includes("`task-1-chat`")(route)]).toEqual([route, terminal]);
    expect([route, Str.includes("`plan-grill` of Run `r-plan`")(route)]).toEqual([route, agent]);
    expect(route).not.toContain("re-read that ticket");
    expect(route).toContain("Build from the answer itself");
  }
});

test("the Hand-off records an unsettled decision under a field the build Output has", () => {
  const field = /under `(\w+)` in your Output/.exec(askRouteTo(null))?.[1] ?? "no field named";
  expect(SliceBuilt.fields).toHaveProperty(field);
});
