import { expect, test } from "bun:test";
import { judgedChecks } from "../src/forge/github";
import { greenOf } from "../src/review-wait";

const aikido = { context: "Aikido Security: check code", state: "SUCCESS" };
const actionsRun = {
  name: "test",
  detailsUrl: "https://github.com/cego/collie/actions/runs/12/job/34",
  status: "COMPLETED",
  conclusion: "SUCCESS",
};

test("a status alone is not a green pipeline where the repo has workflows", () => {
  expect(judgedChecks([aikido], true)).toEqual({ state: "running" });
});

test("a head an Actions run has been on is green where the repo has workflows", () => {
  expect(judgedChecks([aikido, actionsRun], true)).toEqual({ state: "passed" });
});

test("a repo with no workflows keeps a passing status as its green", () => {
  expect(judgedChecks([aikido], false)).toEqual({ state: "passed" });
});

test("a conflicting merge request is not green even when its checks passed", () => {
  expect(
    greenOf({ pipeline: "passed", mergeable: { state: "blocked", said: "conflicting" } }),
  ).toBe(false);
});

test("a merge request that can merge is green when its checks passed", () => {
  expect(
    greenOf({ pipeline: "passed", mergeable: { state: "mergeable", said: "mergeable" } }),
  ).toBe(true);
});
