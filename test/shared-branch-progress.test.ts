import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { progressOf, readSharedBranches } from "../src/shared-branches";
import { writeConfigValue } from "../src/config";
import type { ProjectRecord } from "../src/project";
import { memoryRecords, runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { commit, git, REMOTE } from "./shared-branches.test-utils";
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

test("progressOf scopes Project lookup to localInstallation when resolving Tasks without an MR", () => {
  const localTask = task({
    id: "local-1",
    projectId: mine,
    branch: "mk/local-1",
    target: { branch: SHARED, shared: "Checkout v2" },
  });
  const foreignTask = task({
    id: "foreign-1",
    projectId: { installation: "other-machine", id: mine.id },
    branch: "mk/foreign-1",
    target: { branch: SHARED, shared: "Checkout v2" },
  });

  const progress = progressOf(
    [localTask, foreignTask],
    projects,
    projects[0]!,
    SHARED,
    current,
    mine.installation,
  );

  expect(progress.tasks).toEqual([{ task: "local-1", mr: null, state: "none" }]);
});

test("readSharedBranches rejects non-zero git rev-list and git log exit codes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const rig = yield* Rig.make();
      yield* Effect.addFinalizer(() => Effect.ignore(rig.close()));

      const env = rig.pluginEnv();
      const projectsRoot = path.join(rig.root, "work");
      const origin = path.join(rig.root, "origin.git");
      const checkout = path.join(projectsRoot, "cego", "shop");
      yield* fs.makeDirectory(origin, { recursive: true });
      yield* fs.makeDirectory(checkout, { recursive: true });
      yield* writeConfigValue(env.userDir, "projects.root", projectsRoot);
      yield* git(origin, "init", "-q", "--bare", "-b", "master");
      yield* git(checkout, "init", "-q", "-b", "master");
      yield* git(checkout, "config", "user.name", "Test");
      yield* git(checkout, "config", "user.email", "test@example.com");
      yield* git(checkout, "remote", "add", "origin", REMOTE);
      yield* git(checkout, "config", `url.${origin}.insteadOf`, REMOTE);
      yield* commit(checkout, "app.txt", "shop\n", "Start the shop");
      yield* git(checkout, "push", "-q", "origin", "master");
      yield* git(checkout, "push", "-q", "origin", `HEAD:refs/heads/${SHARED}`);

      const project: ProjectRecord = {
        id: mine.id,
        name: "Shop",
        repository: "github.com/cego/shop",
        created_at: "2026-12-01T00:00:00.000Z",
        shared_branches: [
          {
            name: "Checkout v2",
            branch: SHARED,
            created_at: "2026-12-01T00:00:00.000Z",
            by: "human",
          },
        ],
      };
      const mergedView = into("11", "merged");

      const failingGit = (subcommand: "rev-list" | "log") =>
        ChildProcessSpawner.make((command) => {
          if (
            command._tag === "StandardCommand" &&
            command.command === "git" &&
            command.args[0] === subcommand
          ) {
            return realSpawner.spawn(
              ChildProcess.make("sh", ["-c", `echo "fatal: ${subcommand} broke" >&2; exit 128`]),
            );
          }
          return realSpawner.spawn(command);
        });

      const revListFailed = yield* readSharedBranches(env, project, [mergedView]).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, failingGit("rev-list")),
            memoryRecords,
          ),
        ),
      );
      expect(revListFailed).toHaveLength(1);
      expect(revListFailed[0]!.behind).toBeNull();
      expect(revListFailed[0]!.ready).toBe(false);
      expect(revListFailed[0]!.trial).toMatchObject({
        state: "unavailable",
        why: expect.stringContaining("rev-list"),
      });

      const logFailed = yield* readSharedBranches(env, project, [mergedView]).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, failingGit("log")),
            memoryRecords,
          ),
        ),
      );
      expect(logFailed).toHaveLength(1);
      expect(logFailed[0]!.behind).toBeNull();
      expect(logFailed[0]!.ready).toBe(false);
      expect(logFailed[0]!.trial).toMatchObject({
        state: "unavailable",
        why: expect.stringContaining("log"),
      });
    }),
  ));
