import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Exit, Queue, Ref, Stream } from "effect";
import type { Fiber } from "effect";
import { TestClock } from "effect/testing";
import { waitForAgents } from "../src/agent-wait";
import { runEffect } from "./support/effect";

const settled = (fiber: Fiber.Fiber<string, never>) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 5; turn++) {
      yield* Effect.yieldNow;
    }
    return fiber.pollUnsafe();
  });

test("a wait that outlives its budget ends at the budget", () =>
  runEffect(
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const waited = yield* waitForAgents({
        budget: 250,
        rosterBudget: 10_000,
        working: Effect.succeed(["helper"]),
        moved: Stream.never,
        untilStopped: Effect.never,
        tell: () => Effect.void,
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("240 millis");
      expect(yield* settled(waited)).toBeUndefined();
      yield* TestClock.adjust("10 millis");
      const ended = yield* settled(waited);
      expect(Exit.isSuccess(ended!) && ended.value).toBe("overrun");
      expect((yield* Clock.currentTimeMillis) - start).toBe(250);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("a stop ends the wait while a roster read is still in flight", () =>
  runEffect(
    Effect.gen(function* () {
      const stop = yield* Deferred.make<void>();
      const waited = yield* waitForAgents({
        budget: 60_000,
        rosterBudget: 10_000,
        working: Effect.never,
        moved: Stream.never,
        untilStopped: Deferred.await(stop),
        tell: () => Effect.void,
      }).pipe(Effect.forkScoped);
      expect(yield* settled(waited)).toBeUndefined();
      yield* Deferred.succeed(stop, undefined);
      const ended = yield* settled(waited);
      expect(Exit.isSuccess(ended!) && ended.value).toBe("stopped");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("the wait ends when core tells that the last agent stopped working, with no clock", () =>
  runEffect(
    Effect.gen(function* () {
      const working = yield* Ref.make<ReadonlyArray<string>>(["helper"]);
      const told = yield* Queue.unbounded<void>();
      const waited = yield* waitForAgents({
        budget: 60_000,
        rosterBudget: 10_000,
        working: Ref.get(working),
        moved: Stream.fromQueue(told),
        untilStopped: Effect.never,
        tell: () => Effect.void,
      }).pipe(Effect.forkScoped);
      expect(yield* settled(waited)).toBeUndefined();
      yield* Ref.set(working, []);
      yield* Queue.offer(told, undefined);
      const ended = yield* settled(waited);
      expect(Exit.isSuccess(ended!) && ended.value).toBe("clear");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
