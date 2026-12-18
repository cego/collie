import { expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { singleFlightCache } from "../src/single-flight";
import { runEffect } from "./support/effect";

test("interrupting the leader fiber while a sibling waiter awaits does not fail the sibling and runs compute once", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<string>();
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let runs = 0;

      const compute = Effect.gen(function* () {
        runs += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(gate);
        return "computed";
      });

      const leader = yield* Effect.forkChild(cache.get("k", compute));
      yield* Deferred.await(started);

      const waiter = yield* Effect.forkChild(cache.get("k", compute));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(leader);
      const leaderExit = yield* Fiber.await(leader);
      expect(Exit.hasInterrupts(leaderExit)).toBe(true);

      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(waiter)).toBe("computed");
      expect(runs).toBe(1);
      expect(yield* cache.get("k", compute)).toBe("computed");
      expect(runs).toBe(1);
    }),
  ));

test("interrupting a waiter exits promptly without poisoning siblings, and interrupting all waiters interrupts the shared computation", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<string>();
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const computeInterrupted = yield* Deferred.make<void>();
      let runs = 0;

      const compute = Effect.gen(function* () {
        runs += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(gate);
        return "value";
      }).pipe(Effect.onInterrupt(() => Deferred.succeed(computeInterrupted, undefined)));

      const first = yield* Effect.forkChild(cache.get("k", compute));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(cache.get("k", compute));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(second);
      const secondExit = yield* Fiber.await(second);
      expect(Exit.hasInterrupts(secondExit)).toBe(true);
      expect(yield* Deferred.isDone(computeInterrupted)).toBe(false);

      yield* Fiber.interrupt(first);
      const firstExit = yield* Fiber.await(first);
      expect(Exit.hasInterrupts(firstExit)).toBe(true);
      yield* Deferred.await(computeInterrupted);

      const fresh = yield* Effect.forkChild(cache.get("k", Effect.succeed("fresh")));
      expect(yield* Fiber.join(fresh)).toBe("fresh");
      expect(runs).toBe(1);
    }),
  ));

test("respects TTL, bounded LRU capacity, and conditional shouldCache", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<{ readonly ok: boolean; readonly n: number }>({
        ttlMs: 1000,
        capacity: 2,
        shouldCache: (v) => v.ok,
      });

      let seq = 0;
      const compute = (ok: boolean) =>
        Effect.sync(() => {
          seq += 1;
          return { ok, n: seq };
        });

      expect(yield* cache.get("a", compute(false))).toEqual({ ok: false, n: 1 });
      expect(yield* cache.get("a", compute(true))).toEqual({ ok: true, n: 2 });
      expect(yield* cache.get("a", compute(true))).toEqual({ ok: true, n: 2 });

      expect(yield* cache.get("b", compute(true))).toEqual({ ok: true, n: 3 });
      expect(yield* cache.get("a", compute(true))).toEqual({ ok: true, n: 2 });
      expect(yield* cache.get("c", compute(true))).toEqual({ ok: true, n: 4 });
      expect(yield* cache.get("a", compute(true))).toEqual({ ok: true, n: 2 });
      expect(yield* cache.get("b", compute(true))).toEqual({ ok: true, n: 5 });

      yield* TestClock.adjust(1000);
      expect(yield* cache.get("b", compute(true))).toEqual({ ok: true, n: 6 });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("clear prevents stale pre-clear in-flight computations from writing into post-clear cache state", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<string>({ ttlMs: 10_000 });
      const oldStarted = yield* Deferred.make<void>();
      const oldGate = yield* Deferred.make<void>();

      const oldFiber = yield* Effect.forkChild(
        cache.get(
          "k",
          Effect.gen(function* () {
            yield* Deferred.succeed(oldStarted, undefined);
            yield* Deferred.await(oldGate);
            return "stale";
          }),
        ),
      );
      yield* Deferred.await(oldStarted);

      cache.clear();

      expect(yield* cache.get("k", Effect.succeed("fresh"))).toBe("fresh");

      yield* Deferred.succeed(oldGate, undefined);
      expect(yield* Fiber.join(oldFiber)).toBe("stale");

      expect(yield* cache.get("k", Effect.succeed("unused"))).toBe("fresh");
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("propagates typed errors to concurrent waiters without caching failures", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<string, string>({ ttlMs: 10_000 });
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let runs = 0;

      const failing = Effect.gen(function* () {
        runs += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(gate);
        return yield* Effect.fail("boom");
      });

      const first = yield* Effect.forkChild(Effect.exit(cache.get("k", failing)));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(Effect.exit(cache.get("k", failing)));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      expect(yield* Fiber.join(first)).toEqual(Exit.fail("boom"));
      expect(yield* Fiber.join(second)).toEqual(Exit.fail("boom"));
      expect(runs).toBe(1);

      expect(yield* cache.get("k", Effect.succeed("recovered"))).toBe("recovered");
    }),
  ));

test("isValid revalidates cached entries and recomputes when invalid", () =>
  runEffect(
    Effect.gen(function* () {
      const cache = singleFlightCache<string>({ ttlMs: 10_000 });
      let valid = true;
      let runs = 0;
      const compute = Effect.sync(() => {
        runs += 1;
        return `v${runs}`;
      });

      expect(yield* cache.get("k", compute, { isValid: () => Effect.succeed(valid) })).toBe("v1");
      expect(yield* cache.get("k", compute, { isValid: () => Effect.succeed(valid) })).toBe("v1");
      expect(runs).toBe(1);

      valid = false;
      expect(yield* cache.get("k", compute, { isValid: () => Effect.succeed(valid) })).toBe("v2");
      expect(runs).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
