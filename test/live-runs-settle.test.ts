import { expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { settled } from "../bench/live-runs/settle";
import { runEffect } from "./support/effect";

interface Reading {
  readonly facts: number;
  readonly board: "as seeded" | "a card behind";
}

const steady = (earlier: Reading, later: Reading) =>
  earlier.facts === later.facts && later.board === "as seeded";

const settling = (moves: (now: Reading) => Reading, every: number) =>
  Effect.gen(function* () {
    let now: Reading = { facts: 219, board: "a card behind" };
    yield* Effect.forkScoped(
      Effect.sync(() => {
        now = moves(now);
      }).pipe(Effect.delay(every), Effect.forever),
    );
    const reading = yield* Effect.forkScoped(
      settled(
        Effect.sync(() => now),
        steady,
      ),
    );
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.await(reading);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

test("the readings wait for a moved fact that lands after the workload ended", () =>
  runEffect(
    Effect.gen(function* () {
      const exit = yield* settling(() => ({ facts: 220, board: "as seeded" }), 1500);
      expect(exit).toEqual(Exit.succeed({ facts: 220, board: "as seeded" }));
    }),
  ));

test("a host whose moved facts never stop fails the sample instead of reading", () =>
  runEffect(
    Effect.gen(function* () {
      const exit = yield* settling((now) => ({ facts: now.facts + 1, board: "as seeded" }), 500);
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  ));

test("a board that never matches the seeded world fails the sample instead of reading", () =>
  runEffect(
    Effect.gen(function* () {
      const exit = yield* settling((now) => now, 1000);
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  ));
