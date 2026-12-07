import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Branches, branchKey } from "../src/branches";
import type { BranchReader, BranchRun } from "../src/branches";
import { gitSync } from "../src/side-jobs";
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
  runs,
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
