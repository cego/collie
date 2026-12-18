import { expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Stream } from "effect";
import { followVerify } from "../src/host";
import { everyOnForge } from "../src/syncers/forge";
import { everyOnGit } from "../src/syncers/git";
import { everyOnModules } from "../src/syncers/modules";
import { runEffect } from "./support/effect";

test("followVerify exits immediately on interruption without attempting to reconnect or retry", () =>
  runEffect(
    Effect.gen(function* () {
      let declareCalls = 0;
      const interrupted = Stream.concat(
        Stream.make({
          _tag: "Started" as const,
          check: "chk-1",
          command: "bun test",
          at: "2026-12-18T00:00:00.000Z",
        }),
        Stream.failCause(Cause.interrupt()),
      );
      const directExit = yield* Stream.runDrain(
        followVerify("/nonexistent-state-dir", interrupted, () =>
          Effect.sync(() => {
            declareCalls += 1;
          }),
        ),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(directExit)).toBe(true);
      if (Exit.isFailure(directExit)) {
        expect(Cause.hasInterruptsOnly(directExit.cause)).toBe(true);
      }

      const started = yield* Deferred.make<void>();
      const events = Stream.concat(
        Stream.make({
          _tag: "Started" as const,
          check: "chk-2",
          command: "bun test",
          at: "2026-12-18T00:00:00.000Z",
        }),
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ).pipe(Stream.flatMap(() => Stream.empty)),
      );
      const fiber = yield* Stream.runDrain(
        followVerify("/nonexistent-state-dir", events, () =>
          Effect.sync(() => {
            declareCalls += 1;
          }),
        ),
      ).pipe(Effect.forkChild);

      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(declareCalls).toBe(0);
    }),
  ));

for (const [name, loop] of [
  ["everyOnForge", everyOnForge],
  ["everyOnGit", everyOnGit],
  ["everyOnModules", everyOnModules],
] as const) {
  test(`${name} exits immediately on interruption without retrying or logging a failure warning`, () =>
    runEffect(
      Effect.gen(function* () {
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(message);
          }
        });
        let runs = 0;
        const exit = yield* loop(
          "1 millis",
          Effect.suspend(() => {
            runs += 1;
            return Effect.interrupt;
          }),
        ).pipe(Effect.provide(Logger.layer([logger])), Effect.exit);

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }
        expect(runs).toBe(1);
        expect(warnings).toEqual([]);
      }),
    ));
}
