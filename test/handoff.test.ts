import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { askRouteTo } from "../src/handoff";

const chat = { task: "task-1", terminal: "task-1-chat" };
const planner = { agent: "plan-grill", runId: "r-plan" };

test("the Hand-off names a live Task chat before a live planner", () => {
  const route = askRouteTo(planner, chat);
  const at = (needle: string) => Option.getOrThrow(Str.indexOf(needle)(route));
  expect(at("task_chat")).toBeLessThan(at("collie_do deliver to r-plan"));
});

test("with only the Task chat live, the Hand-off asks there and decides when it cannot answer", () => {
  const route = askRouteTo(null, chat);
  expect(route).toContain('"task":"task-1"');
  expect(route).not.toContain("no planner live");
});

test("with neither live, the Hand-off reads as before", () => {
  expect(askRouteTo(null)).toStartWith("There is no planner live for this work.");
});
