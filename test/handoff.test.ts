import * as Str from "effect/String";
import { Schema } from "effect";
import { expect, test } from "bun:test";
import { askRouteTo, recordsIn } from "../src/handoff";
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

test("the Hand-off records an unsettled decision only under a field the agent's Output keeps", () => {
  const recorded = (output: Schema.Top) =>
    /under `(\w+)` in your Output/.exec(askRouteTo(null, null, recordsIn(output)))?.[1];
  expect(recorded(SliceBuilt)).toBe("assumed");
  expect(recorded(Schema.Struct({ summary: Schema.String, ok: Schema.Boolean }))).toBe("summary");
  expect(recorded(Schema.Struct({ issues_dir: Schema.String }))).toBeUndefined();
  expect(recorded(Schema.String)).toBeUndefined();
});
