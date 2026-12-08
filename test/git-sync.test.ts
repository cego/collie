import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Branches, branchKey, gitBranches } from "../src/branches";
import type { BranchReader, BranchRun } from "../src/branches";
import { boardLookup, gitSync } from "../src/side-jobs";
import { shell } from "../src/mr";
import { runEffect } from "./support/effect";

const runsOf = (count: number) =>
  Arr.makeBy(count, (at) => ({
    id: `run-${at}`,
    cwd: `/project-${at}`,
    dir: `/runs/run-${at}`,
    branch: `feature-${at}`,
    state: "running",
  }));

type Run = ReturnType<typeof runsOf>[number];

const boardAt = (runs: ReadonlyArray<Run>, seq: number) => ({
  ...boardLookup(runs),
  views: Arr.map(runs, (run) => ({
    id: `task-${run.id}`,
    revision: { epoch: "e", seq },
    runs: [run.id],
  })),
});

const fakeReader = (heads: Map<string, string>) => {
  const reads: Array<string> = [];
  const reader: BranchReader = {
    fingerprint: (run) => Effect.sync(() => heads.get(run.cwd) ?? null),
    read: (run: BranchRun) =>
      Effect.sync(() => {
        reads.push(run.cwd);
        return { head: heads.get(run.cwd) ?? null, project: null, movement: null };
      }),
  };
  return { reads, reader };
};

const syncing = (runs: ReadonlyArray<Run>, reader: BranchReader) =>
  Effect.gen(function* () {
    const boards = yield* Queue.unbounded<ReturnType<typeof boardAt>>();
    const recovered = yield* Queue.unbounded<string>();
    yield* Effect.forkScoped(
      gitSync(
        Stream.fromQueue(boards),
        (run) => Queue.offer(recovered, run).pipe(Effect.asVoid),
        reader,
      ),
    );
    const round = (seq: number) =>
      Effect.andThen(
        Queue.offer(boards, boardAt(runs, seq)),
        Queue.takeBetween(recovered, runs.length, runs.length),
      );
    return { round, recovered };
  });

test("card revisions moving on branches whose fingerprints did not move read no branch", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = runsOf(18);
      const heads = new Map<string, string>(Arr.map(runs, (run) => [run.cwd, "a"]));
      const { reads, reader } = fakeReader(heads);
      const { round } = yield* syncing(runs, reader);
      yield* round(1);
      expect(reads.length).toBe(18);
      yield* round(2);
      yield* round(3);
      expect(reads.length).toBe(18);
    }),
  ));

test("a branch whose head moved outside Collie is read on the next round, and no other", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = runsOf(18);
      const heads = new Map<string, string>(Arr.map(runs, (run) => [run.cwd, "a"]));
      const { reads, reader } = fakeReader(heads);
      const { round } = yield* syncing(runs, reader);
      yield* round(1);
      heads.set("/project-7", "b");
      yield* round(2);
      expect(reads.slice(18)).toEqual(["/project-7"]);
      yield* round(3);
      expect(reads.slice(18)).toEqual(["/project-7"]);
    }),
  ));

test("a read asked for without a state reads a board Run's branch with that Run's state", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = Arr.map(runsOf(3), (run) => ({ ...run, state: "finished" }));
      const reads = yield* Queue.unbounded<string>();
      const reader: BranchReader = {
        fingerprint: () => Effect.succeed("a"),
        read: (run) =>
          Effect.as(Queue.offer(reads, `${run.cwd} ${run.state}`), {
            head: "a",
            project: null,
            movement: null,
          }),
      };
      const { round } = yield* syncing(runs, reader);
      yield* round(1);
      yield* Queue.takeBetween(reads, 3, 3);
      yield* Branches.use((branches) =>
        branches.want({ cwd: "/project-1", dir: "/runs/run-1", branch: "feature-1", state: "" }),
      );
      expect(yield* Queue.take(reads)).toBe("/project-1 finished");
    }),
  ));

test("a stateless push reads its own Run's state when another Run shares the branch, and a stateful ask keeps its own", () =>
  runEffect(
    Effect.gen(function* () {
      const shared = { cwd: "/project", branch: "feature" };
      const runs = [
        { ...shared, id: "old", dir: "/runs/old", state: "running" },
        { ...shared, id: "finished", dir: "/runs/finished", state: "finished" },
      ];
      const reads = yield* Queue.unbounded<string>();
      const reader: BranchReader = {
        fingerprint: () => Effect.succeed("a"),
        read: (run) =>
          Effect.as(Queue.offer(reads, run.state), { head: "a", project: null, movement: null }),
      };
      const { round } = yield* syncing(runs, reader);
      yield* round(1);
      yield* Queue.takeBetween(reads, 1, 1);
      yield* Branches.use((branches) =>
        branches.want({ ...shared, dir: "/runs/finished", state: "" }),
      );
      expect(yield* Queue.take(reads)).toBe("finished");
      yield* Branches.use((branches) =>
        branches.want({ ...shared, dir: "/runs/old", state: "merged" }),
      );
      expect(yield* Queue.take(reads)).toBe("merged");
    }),
  ));

test("the backstop reads every live branch once, moved or not", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = runsOf(5);
      const heads = new Map<string, string>(Arr.map(runs, (run) => [run.cwd, "a"]));
      const { reads, reader } = fakeReader(heads);
      const { round, recovered } = yield* syncing(runs, reader);
      yield* round(1);
      heads.set("/project-2", "b");
      yield* TestClock.adjust("5 minutes");
      yield* Queue.takeBetween(recovered, runs.length, runs.length);
      expect(reads.length).toBe(10);
      expect(new Set(reads.slice(5))).toEqual(new Set(Arr.map(runs, (run) => run.cwd)));
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a round reads at most 4 branches at once, and reads every due branch", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = runsOf(10);
      const open = yield* Deferred.make<void>();
      const atMost = yield* Deferred.make<void>();
      let reading = 0;
      let most = 0;
      const read: Array<string> = [];
      const reader: BranchReader = {
        fingerprint: () => Effect.succeed("a"),
        read: (run) =>
          Effect.gen(function* () {
            reading += 1;
            most = Math.max(most, reading);
            if (reading === 4) {
              yield* Deferred.succeed(atMost, undefined);
            }
            yield* Deferred.await(open);
            reading -= 1;
            read.push(run.cwd);
            return { head: "a", project: null, movement: null };
          }),
      };
      const { round } = yield* syncing(runs, reader);
      const done = yield* Effect.forkScoped(round(1));
      yield* Deferred.await(atMost);
      yield* Effect.yieldNow;
      expect(most).toBe(4);
      yield* Deferred.succeed(open, undefined);
      yield* Fiber.join(done);
      expect(most).toBe(4);
      expect(read.length).toBe(10);
      const rows = yield* Branches.use((branches) => branches.all);
      expect(Arr.map(runs, (run) => rows.has(branchKey(run.cwd, run.branch)))).toEqual(
        Arr.makeBy(10, () => true),
      );
    }),
  ));

const repoWithWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-git-fingerprint-" });
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    shell("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], cwd).pipe(
      Effect.tap((ran) => Effect.sync(() => expect(ran.code).toBe(0))),
    );
  yield* git(root, "init", "-q", "-b", "main");
  yield* git(root, "commit", "-q", "--allow-empty", "-m", "one");
  const tree = `${root}/tree`;
  yield* git(root, "worktree", "add", "-q", "-b", "feature", tree);
  const run = { cwd: tree, dir: `${root}/run`, branch: "feature", state: "running" };
  return { fs, root, tree, git, run, fingerprint: gitBranches().fingerprint };
});

test("a linked worktree's fingerprint moves on a commit to its branch and on a staged file, and not on another branch's commit", () =>
  runEffect(
    Effect.gen(function* () {
      const { fs, root, tree, git, run, fingerprint } = yield* repoWithWorktree;
      const first = yield* fingerprint(run);
      expect(first).not.toBeNull();
      yield* git(root, "commit", "-q", "--allow-empty", "-m", "on main");
      expect(yield* fingerprint(run)).toBe(first);
      yield* git(tree, "commit", "-q", "--allow-empty", "-m", "two");
      const committed = yield* fingerprint(run);
      expect(committed).not.toBe(first);
      yield* fs.writeFileString(`${tree}/file`, "x");
      yield* git(tree, "add", "file");
      expect(yield* fingerprint(run)).not.toBe(committed);
    }),
  ));

test("a packed branch's fingerprint stands when another branch is committed and packed", () =>
  runEffect(
    Effect.gen(function* () {
      const { root, git, run, fingerprint } = yield* repoWithWorktree;
      yield* git(root, "pack-refs", "--all");
      const packed = yield* fingerprint(run);
      yield* git(root, "commit", "-q", "--allow-empty", "-m", "on main");
      yield* git(root, "pack-refs", "--all");
      expect(yield* fingerprint(run)).toBe(packed);
    }),
  ));

test("a push of the branch with no new local commit moves its fingerprint", () =>
  runEffect(
    Effect.gen(function* () {
      const { root, tree, git, run, fingerprint } = yield* repoWithWorktree;
      const origin = `${root}/origin.git`;
      yield* git(root, "init", "-q", "--bare", origin);
      yield* git(root, "remote", "add", "origin", origin);
      const before = yield* fingerprint(run);
      yield* git(tree, "push", "-q", "origin", "HEAD^{commit}:refs/heads/feature");
      expect(yield* fingerprint(run)).not.toBe(before);
    }),
  ));
