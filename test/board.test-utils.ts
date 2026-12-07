import { Clock, Effect, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { buildBoard } from "../src/board";
import { encodeCheckRecord } from "../src/check-processes";
import type { CheckRecord } from "../src/check-processes";
import { readEnv } from "../src/env";
import { orderLaunch, recordLaunch } from "../src/launches";
import type { Launched } from "../src/launches";
import { RUNNING_CHECK, RunRecords } from "../src/run-records";
import type { RunFacts } from "../src/runs";
import type { TaskRecord } from "../src/task";
import { epochMs } from "../src/time";
import { appendVerification, encodeVerifying, VERIFYING } from "../src/verify";
import type { Verification } from "../src/verify";

export const recordedCheck = (
  run: RunFacts,
  id: string,
  name = "lint",
  over: Partial<CheckRecord> = {},
) =>
  Effect.gen(function* () {
    yield* (yield* RunRecords).setControl(
      RUNNING_CHECK,
      "",
      encodeCheckRecord({
        id,
        run: run.id,
        name,
        pass: "recheck",
        by: "collie",
        leader: { pid: 4242, started: "1", group: 4242 },
        host: { pid: 4241, started: "1" },
        started: "2026-09-14T10:03:00Z",
        ...over,
      }),
      id,
    );
  });

export const scratch = Effect.fn("board.scratch")(function* () {
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "collie-board-",
  });
  return { dir, env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }) };
});

export const TASK: TaskRecord = {
  id: "task-1",
  workspace: "w1",
  label: "collie | Control plane",
  cwd: "/project",
  created_at: "2026-09-14T09:00:00Z",
};

export const board = Effect.fn("board.build")(function* (
  env: ReturnType<typeof readEnv>,
  runs: ReadonlyArray<RunFacts>,
  over: Partial<Parameters<typeof buildBoard>[0]> = {},
) {
  return yield* buildBoard({
    env,
    runs,
    tasks: [TASK],
    registered: [],
    proposals: [],
    mrStates: new Map(),
    now: epochMs("2026-09-14T10:05:00Z"),
    ...over,
  });
});

export const launched = Effect.fn("board.launched")(function* (
  stateDir: string,
  runId: string,
  operations: ReadonlyArray<string>,
) {
  for (const operation of operations) {
    const launch: Launched = {
      agent: `${runId}-${operation}`,
      output: `${stateDir}/agents/${runId}/${operation}.json`,
      reused: false,
      runId,
      operation,
      role: "implementer",
      workflow: "implement",
      harness: "claude",
    };
    yield* recordLaunch(launch);
    yield* orderLaunch(launch);
  }
});

export const atTime = <A, E, R>(iso: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.make();
    yield* clock.setTime(epochMs(iso));
    return yield* effect.pipe(Effect.provideService(Clock.Clock, clock));
  });

export const checked: (name: string, head: string, result?: "pass" | "fail") => Verification = (
  name,
  head,
  result = "pass",
) => ({
  id: `v-${name}-${head}`,
  run: "r1",
  name,
  executable: "/usr/bin/true",
  argv: [],
  cwd: "/project",
  start: { head_sha: head, fingerprint: "f" },
  end: { head_sha: head, fingerprint: "f" },
  exit: result === "pass" ? 0 : 1,
  seconds: 1,
  expect: "pass",
  tail: { stdout: "", stderr: "" },
  result,
  at: "2026-09-14T09:00:00Z",
  by: "collie",
});

export const marking = Effect.fn("board.marking")(function* (
  run: RunFacts,
  over: Partial<Parameters<typeof encodeVerifying>[0]> = {},
) {
  yield* (yield* RunRecords).setControl(
    VERIFYING,
    run.id,
    encodeVerifying({
      name: "test",
      executable: "bun",
      argv: ["test"],
      pass: "gate",
      round: null,
      revision: "abc",
      base: null,
      started: "2026-09-14T10:01:00Z",
      ...over,
    }),
  );
});

export const took = (run: RunFacts, minutes: number, at: string) =>
  appendVerification(run.evidence, {
    ...checked("test", "abc"),
    id: `v-${run.id}-${at}`,
    run: run.id,
    executable: "/usr/bin/bun",
    argv: ["test"],
    seconds: minutes * 60,
    at,
  });
