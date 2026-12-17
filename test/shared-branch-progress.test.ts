import { expect, test } from "bun:test";
import { progressOf } from "../src/shared-branches";
import { task } from "./support/task";

const SHARED = "feature/checkout-v2";
const mine = { installation: "here", id: "project-shop" };
const projects = [
  { id: mine.id, repository: "github.com/cego/shop" },
  { id: "project-other", repository: "github.com/cego/other" },
];
const into = (
  id: string,
  mrState: "merged" | "open" | "closed",
  projectId: { installation: string; id: string } | undefined = mine,
  repository = "cego/shop",
) => {
  const view = task({
    id,
    mr: `https://github.com/${repository}/pull/${id}`,
    mrState,
    branch: `mk/${id}`,
    target: { branch: SHARED, shared: "Checkout v2" },
  });
  return projectId === undefined ? view : { ...view, projectId };
};
const final = task({
  id: "final",
  projectId: mine,
  branch: SHARED,
  mr: "https://github.com/cego/shop/pull/1",
});
const unfiled = into("5", "open", undefined);
const otherRepository = into("9", "open", mine, "cego/other");
const current = { count: 0, commits: [] };

test("a shared branch's progress names every Task whose merge request targets it in its repository, filed or not, and its own Task as final", () => {
  expect(
    progressOf(
      [into("7", "open"), into("8", "merged"), unfiled, otherRepository, final],
      projects,
      projects[0]!,
      SHARED,
      current,
    ),
  ).toEqual({
    tasks: [
      { task: "7", mr: "https://github.com/cego/shop/pull/7", state: "open" },
      { task: "8", mr: "https://github.com/cego/shop/pull/8", state: "merged" },
      { task: "5", mr: "https://github.com/cego/shop/pull/5", state: "open" },
    ],
    final: { task: "final", mr: "https://github.com/cego/shop/pull/1" },
    ready: false,
  });
});

test("a shared branch is not ready while a Task only its forge target ties to it is open, and is ready once every one is merged and it is not behind", () => {
  const read = (
    views: ReadonlyArray<ReturnType<typeof task>>,
    behind: Parameters<typeof progressOf>[4],
  ) => progressOf(views, projects, projects[0]!, SHARED, behind).ready;
  expect(read([into("7", "merged"), unfiled, final], current)).toBe(false);
  const merged = [into("7", "merged"), into("5", "merged", undefined), otherRepository, final];
  expect(read(merged, current)).toBe(true);
  expect(read(merged, { count: 2, commits: [] })).toBe(false);
  expect(read(merged, null)).toBe(false);
});

test("a Task with no merge request counts toward the shared branch of its Project's repository", () => {
  const none = task({
    id: "3",
    projectId: mine,
    branch: "mk/3",
    target: { branch: SHARED, shared: "Checkout v2" },
  });
  expect(progressOf([none], projects, projects[0]!, SHARED, current).tasks).toEqual([
    { task: "3", mr: null, state: "none" },
  ]);
});

test("closed MRs do not block shared branch readiness and an empty shared branch is not ready", () => {
  expect(progressOf([], projects, projects[0]!, SHARED, current)).toMatchObject({
    tasks: [],
    ready: false,
  });
  expect(progressOf([into("10", "closed")], projects, projects[0]!, SHARED, current)).toMatchObject(
    {
      tasks: [],
      ready: false,
    },
  );
  expect(
    progressOf(
      [into("10", "closed"), into("11", "merged")],
      projects,
      projects[0]!,
      SHARED,
      current,
    ),
  ).toMatchObject({
    tasks: [{ task: "11", mr: "https://github.com/cego/shop/pull/11", state: "merged" }],
    ready: true,
  });
});
