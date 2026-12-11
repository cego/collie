import { expect, test } from "bun:test";
import { progressOf } from "../src/shared-branches";
import { task } from "./support/task";

const SHARED = "feature/checkout-v2";
const mine = { installation: "here", id: "project-shop" };
const into = (id: string, mrState: "merged" | "open", projectId = mine) =>
  task({
    id,
    projectId,
    mr: `https://github.com/cego/shop/pull/${id}`,
    mrState,
    branch: `mk/${id}`,
    target: { branch: SHARED, shared: "Checkout v2" },
  });
const final = task({
  id: "final",
  projectId: mine,
  branch: SHARED,
  mr: "https://github.com/cego/shop/pull/1",
});
const elsewhere = into("9", "open", { installation: "here", id: "project-other" });
const current = { count: 0, commits: [] };

test("a shared branch's progress names only its Project's Tasks merging into it, and its own Task as final", () => {
  expect(
    progressOf(
      [into("7", "open"), into("8", "merged"), elsewhere, final],
      mine.id,
      SHARED,
      current,
    ),
  ).toEqual({
    tasks: [
      { task: "7", mr: "https://github.com/cego/shop/pull/7", state: "open" },
      { task: "8", mr: "https://github.com/cego/shop/pull/8", state: "merged" },
    ],
    final: { task: "final", mr: "https://github.com/cego/shop/pull/1" },
    ready: false,
  });
});

test("a shared branch is ready once every one of its Project's Tasks is merged in and it is not behind, whatever another Project's Tasks on a branch of that name are", () => {
  const merged = [into("7", "merged"), into("8", "merged"), elsewhere, final];
  expect(progressOf(merged, mine.id, SHARED, current).ready).toBe(true);
  expect(progressOf(merged, mine.id, SHARED, { count: 2, commits: [] }).ready).toBe(false);
  expect(progressOf(merged, mine.id, SHARED, null).ready).toBe(false);
});
