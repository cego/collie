import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Queue, Schedule, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";
import { buildBoard } from "../src/board";
import { Branches, branchKey } from "../src/branches";
import { appendCard, buildCard } from "../src/cards";
import { readEnv } from "../src/env";
import { shell } from "../src/mr";
import type { RunFacts } from "../src/runs";
import type { TaskView } from "../src/board-model";
import { boardLookup, gitSync } from "../src/side-jobs";
import { epochMs } from "../src/time";
import { runEffect } from "./support/effect";
import { madeRun } from "./support/records";

const NOW = epochMs("2026-10-30T10:00:00Z");
const AT = "2026-10-30T09:30:00Z";

const finishedOn = (headSha: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-board-branches-" });
    const run = yield* madeRun(dir, {
      state: "succeeded",
      branch: "feature",
      cwd: "/project",
      created: "2026-10-30T09:00:00Z",
      finished: AT,
    });
    yield* appendCard(
      run.dir,
      buildCard({
        run: run.id,
        kind: "final",
        step: "finish",
        iteration: 1,
        at: AT,
        intentVersion: 1,
        revision: { branch: "feature", head_sha: headSha, fingerprint: "f1", dirty: false },
        changes: { files: [], commits: [] },
        requested: { goal: null, constraints: [] },
        verifications: [],
        claims: [],
        missing: [],
        inspect: [],
        links: {},
        drift: [],
        deliveries: [],
        narrative: null,
        aligned: "unverified",
        crossRun: "none",
        significance: {
          readiness: "claimed",
          mrTouched: false,
          pendingChoice: false,
          driftUnresolved: false,
          pendingProposal: false,
          correctionUnacknowledged: false,
          blockingDrift: false,
          correctionSent: false,
          intentChanged: false,
          ended: null,
        },
      }),
    );
    return { env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }), run };
  });

const finishedOnFeature = finishedOn("abc");

const drawn = (env: ReturnType<typeof readEnv>, run: RunFacts) =>
  Effect.gen(function* () {
    const started: Array<string> = [];
    const views = yield* buildBoard({
      env,
      runs: [run],
      registered: [],
      now: NOW,
      offers: () => Effect.succeed([]),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          started.push(command._tag === "StandardCommand" ? command.command : "pipeline");
          return Effect.die(new Error("a board build must not start a process"));
        }),
      ),
    );
    return { views, started };
  });

test("a build with no synced row for a branch runs no git, shows no movement and asks Git sync for it", () =>
  runEffect(
    Effect.gen(function* () {
      const { env, run } = yield* finishedOnFeature;
      const { views, started } = yield* drawn(env, run);
      expect(started).toEqual([]);
      expect(views[0]?.drift).toBeNull();
      const wanted = yield* Branches.use((branches) => branches.wanted);
      expect(Arr.map(wanted, (one) => branchKey(one.cwd, one.branch))).toContain(
        branchKey("/project", "feature"),
      );
    }),
  ));

test("a card whose synced row records the branch moving says so", () =>
  runEffect(
    Effect.gen(function* () {
      const { env, run } = yield* finishedOnFeature;
      const said = "Pushed branch moved past the finished record.";
      yield* Branches.use((branches) =>
        branches.put(
          new Map([
            [
              branchKey("/project", "feature"),
              { head: "def", project: null, movement: { finished: "abc", said } },
            ],
          ]),
        ),
      );
      const { views, started } = yield* drawn(env, run);
      expect(started).toEqual([]);
      expect(views[0]?.drift).toBe(said);
    }),
  ));

const committed = (dir: string, message: string) =>
  Effect.gen(function* () {
    const args = ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q"];
    expect((yield* shell("git", [...args, "--allow-empty", "-m", message], dir)).code).toBe(0);
    return Str.trim((yield* shell("git", ["rev-parse", "HEAD"], dir)).stdout);
  });

const featureRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-git-sync-" });
  expect((yield* shell("git", ["init", "-q", "-b", "feature"], dir)).code).toBe(0);
  return { dir, head: yield* committed(dir, "one") };
});

test("a push read without a state still records a finished Run's progress past its record", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, head } = yield* featureRepo;
      const origin = `${dir}/origin.git`;
      expect((yield* shell("git", ["init", "-q", "--bare", origin], dir)).code).toBe(0);
      expect((yield* shell("git", ["remote", "add", "origin", origin], dir)).code).toBe(0);
      expect((yield* shell("git", ["push", "-q", "origin", "feature"], dir)).code).toBe(0);
      const { run: finished } = yield* finishedOn(head);
      const run: RunFacts = { ...finished, cwd: dir };
      yield* Effect.forkScoped(gitSync(Stream.make({ views: [], ...boardLookup([run]) })));
      const pushed = yield* committed(dir, "two");
      expect((yield* shell("git", ["push", "-q", "origin", "feature"], dir)).code).toBe(0);
      const branches = yield* Branches;
      yield* branches.want({ cwd: dir, dir: run.dir, branch: "feature", state: "" });
      const row = yield* branches.all.pipe(
        Effect.map((rows) => rows.get(branchKey(dir, "feature"))),
        Effect.filterOrFail((found) => found?.head === pushed),
        Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
      );
      expect(row?.movement?.said).toContain(`1 commit past ${head}`);
    }),
  ));

test("Git sync reads a branch a build asked for on its next round", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, head } = yield* featureRepo;
      const branches = yield* Branches;
      yield* branches.want({ cwd: dir, dir: `${dir}/run`, branch: "feature", state: "running" });
      yield* Effect.forkScoped(gitSync(Stream.make({ views: [], ...boardLookup([]) })));
      const row = yield* branches.all.pipe(
        Effect.map((rows) => rows.get(branchKey(dir, "feature"))),
        Effect.filterOrFail((found) => found !== undefined),
        Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
      );
      expect(row?.head).toBe(head);
    }),
  ));

test("a push by a Run's agent is read on Git sync's next event, and no timer before the backstop reads it", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, head } = yield* featureRepo;
      const { env, run: finished } = yield* finishedOnFeature;
      const run: RunFacts = { ...finished, cwd: dir, state: "running" };
      const [view] = (yield* drawn(env, run)).views;
      const boards = yield* Queue.unbounded<{
        readonly runs: ReadonlyArray<RunFacts>;
        readonly views: ReadonlyArray<TaskView>;
      }>();
      const moved = (seq: number) =>
        Queue.offer(boards, { runs: [run], views: [{ ...view!, revision: { epoch: "e", seq } }] });
      const branches = yield* Branches;
      const headRead = branches.all.pipe(
        Effect.map((rows) => rows.get(branchKey(dir, "feature"))?.head ?? null),
      );
      const readAs = (sha: string) =>
        headRead.pipe(
          Effect.filterOrFail((read) => read === sha),
          Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
          TestClock.withLive,
        );
      yield* Effect.forkScoped(
        gitSync(Stream.map(Stream.fromQueue(boards), (at) => ({ ...at, ...boardLookup(at.runs) }))),
      );
      yield* moved(1);
      yield* readAs(head);

      const pushed = yield* committed(dir, "two");
      yield* TestClock.adjust("4 minutes");
      yield* branches.want({ cwd: dir, dir: `${dir}/run`, branch: "main", state: "running" });
      yield* branches.all.pipe(
        Effect.filterOrFail((rows) => rows.has(branchKey(dir, "main"))),
        Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
        TestClock.withLive,
      );
      expect(yield* headRead).toBe(head);

      yield* moved(2);
      yield* readAs(pushed);

      const outside = yield* committed(dir, "three");
      yield* TestClock.adjust("1 minute");
      yield* readAs(outside);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("Git sync reads an unstamped card's branch again on each event", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, head } = yield* featureRepo;
      const { env, run: finished } = yield* finishedOnFeature;
      const run: RunFacts = { ...finished, cwd: dir, state: "running" };
      const [view] = (yield* drawn(env, run)).views;
      const boards = yield* Queue.unbounded<{
        readonly runs: ReadonlyArray<RunFacts>;
        readonly views: ReadonlyArray<TaskView>;
      }>();
      expect(view!.revision).toBeUndefined();
      const told = Queue.offer(boards, { runs: [run], views: [view!] });
      const branches = yield* Branches;
      const readAs = (sha: string) =>
        branches.all.pipe(
          Effect.map((rows) => rows.get(branchKey(dir, "feature"))?.head ?? null),
          Effect.filterOrFail((read) => read === sha),
          Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
        );
      yield* Effect.forkScoped(
        gitSync(Stream.map(Stream.fromQueue(boards), (at) => ({ ...at, ...boardLookup(at.runs) }))),
      );
      yield* told;
      yield* readAs(head);
      const pushed = yield* committed(dir, "two");
      yield* told;
      yield* readAs(pushed);
    }),
  ));
