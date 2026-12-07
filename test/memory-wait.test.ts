import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Exit, FileSystem, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { hostname } from "node:os";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { writeConfigValue } from "../src/config";
import {
  holdsBudgetOf,
  MEMORY_WAIT,
  memoryWaitOf,
  waitForMemory,
  waitLine,
} from "../src/memory-wait";
import type { DiskReserve } from "../src/disk";
import { RunRecords } from "../src/run-records";

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const log = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(`${rig.stateDir}/agents/r1/agents.log`)
    .pipe(Effect.orElseSucceed(() => ""));
});

const waiting = (
  asker: string | null = null,
  reserve: DiskReserve = "minimum",
  untilStopped: Effect.Effect<void> = Effect.never,
) =>
  waitForMemory({
    env: rig.pluginEnv(),
    stateDir: rig.stateDir,
    runId: "r1",
    what: "build's agent",
    reserve,
    asker,
    untilStopped,
  });

const bothReserves: ReadonlyArray<DiskReserve> = ["minimum", "disk-intensive"];

const settle = Effect.gen(function* () {
  for (let tries = 0; tries < 50; tries++) {
    yield* TestClock.withLive(Effect.sleep("2 millis"));
  }
});

const onTestClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(TestClock.layer()));

test("a Machine with memory to spare starts at once, leaving no wait behind", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* waiting();
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toBe("");
      }),
    ),
  ));

test("a short Machine holds the start, read again every 15 seconds, until it is not", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2.1);
        const fiber = yield* Effect.forkChild(waiting("r1-build"));
        yield* settle;
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for memory on ${hostname()}: 2.1 of 100.0 GB available`,
        );
        expect(yield* holdsBudgetOf("r1", "r1-build")).toBe(true);
        expect(yield* holdsBudgetOf("r1", "r1-review")).toBe(false);
        expect(yield* log).toContain(
          `build's agent: waiting for memory on ${hostname()}: 2.1 of 100.0 GB available`,
        );

        yield* rig.memory(40);
        yield* TestClock.adjust("14 seconds");
        yield* settle;
        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: waited 15s for memory");
      }),
    ),
  ));

test("pressure is named in the sentence of a start low memory holds", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2, 90.75);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for memory on ${hostname()}: 2.0 of 100.0 GB available, pressure 90.8`,
        );
        yield* Fiber.interrupt(fiber);
      }),
    ),
  ));

test("setting memory_hold to 0 releases a waiting start within one read", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        yield* writeConfigValue(rig.userDir, "memory_hold", 0);
        yield* TestClock.adjust("15 seconds");
        yield* settle;
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
      }),
    ),
  ));

test("a stop ends the wait, and the Run's log says it was stopped", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        yield* TestClock.adjust("30 seconds");
        yield* settle;
        yield* Fiber.interrupt(fiber);
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: stopped after waiting 30s for memory");
      }),
    ),
  ));

test("a stop that lands as memory frees still stops the start", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        let stop = false;
        const fiber = yield* Effect.forkChild(
          waitForMemory({
            env: rig.pluginEnv(),
            stateDir: rig.stateDir,
            runId: "r1",
            what: "build's agent",
            reserve: "minimum",
            // WARNING: the stop lands while memory is read, so memory is seen free before the stop is.
            stopped: Effect.suspend(() =>
              stop
                ? TestClock.withLive(Effect.sleep("100 millis")).pipe(Effect.as(true))
                : Effect.succeed(false),
            ),
            untilStopped: Effect.never,
          }),
        );
        yield* settle;
        yield* TestClock.adjust("14500 millis");
        yield* settle;
        yield* rig.memory(40);
        stop = true;
        yield* TestClock.adjust("500 millis");
        expect(yield* Fiber.join(fiber)).toBe("stopped");
        expect(yield* log).toContain("build's agent: stopped after waiting 15s for memory");
      }),
    ),
  ));

test("a wait whose host died, reading nothing for three of its periods, is no longer shown or held", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* (yield* RunRecords).setControl(
          MEMORY_WAIT,
          "r1",
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            what: "build's agent",
            sentence: "waiting for memory on vm-mk: 2.0 of 100.0 GB available",
            since: 0,
            read: 0,
            every: 15_000,
            asker: "r1-build",
          }).pipe(Effect.orDie),
          "0-1.json",
        );
        expect(yield* memoryWaitOf("r1")).not.toBeNull();
        yield* TestClock.adjust("46 seconds");
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* holdsBudgetOf("r1", "r1-build")).toBe(false);
      }),
    ),
  ));

test("a live wait reads again within its period, so it stays shown however long it waits", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        for (let period = 0; period < 4; period++) {
          yield* TestClock.adjust("15 seconds");
          yield* settle;
        }
        expect(yield* memoryWaitOf("r1")).not.toBeNull();
        yield* Fiber.interrupt(fiber);
      }),
    ),
  ));

const returned = <A, E>(fiber: Fiber.Fiber<A, E>) => {
  const exit = fiber.pollUnsafe();
  return exit !== undefined && Exit.isSuccess(exit) ? exit.value : exit;
};

test("a large volume with tens of GiB free starts a launch and a Check pass at once, however small its share", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(27.6, 290);
        for (const reserve of bothReserves) {
          const fiber = yield* Effect.forkChild(waiting(null, reserve));
          yield* settle;
          expect(returned(fiber)).toBe("free");
        }
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toBe("");
      }),
    ),
  ));

test("with 7 GiB free a launch starts at once and a Check pass waits for disk", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(7);
        const launch = yield* Effect.forkChild(waiting(null, "minimum"));
        yield* settle;
        expect(returned(launch)).toBe("free");
        expect(yield* memoryWaitOf("r1")).toBeNull();

        const check = yield* Effect.forkChild(waiting(null, "disk-intensive"));
        yield* settle;
        expect(returned(check)).toBeUndefined();
        const wait = yield* memoryWaitOf("r1");
        expect(wait === null ? null : waitLine(wait)).toBe(
          `Short of disk on ${hostname()}, waiting for space: / has 7.0 GiB free (7%).`,
        );
        yield* Fiber.interrupt(check);
      }),
    ),
  ));

test("a depleted volume holds every start, saying so on the card, and a stop ends the wait", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(2, 290);
        for (const reserve of bothReserves) {
          const stop = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(waiting(null, reserve, Deferred.await(stop)));
          yield* settle;
          const wait = yield* memoryWaitOf("r1");
          expect(wait === null ? null : waitLine(wait)).toBe(
            `Short of disk on ${hostname()}, waiting for space: / has 2.0 GiB free (0%).`,
          );

          yield* TestClock.adjust("15 seconds");
          yield* settle;
          yield* Deferred.succeed(stop, undefined);
          expect(yield* Fiber.join(fiber)).toBe("stopped");
          expect(yield* memoryWaitOf("r1")).toBeNull();
        }
        expect(yield* log).toContain("build's agent: stopped after waiting 15s for disk");
      }),
    ),
  ));

test("a start held for disk goes ahead at the next read once space frees", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(2, 290);
        const fiber = yield* Effect.forkChild(waiting(null, "disk-intensive"));
        yield* settle;
        expect(yield* memoryWaitOf("r1")).not.toBeNull();

        yield* rig.disk(40, 290);
        yield* TestClock.adjust("14 seconds");
        yield* settle;
        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(yield* Fiber.join(fiber)).toBe("waited");
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: waited 15s for disk");
      }),
    ),
  ));
