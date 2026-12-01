import { expect, test } from "bun:test";
import { Effect, Schedule } from "effect";
import { adoptCosts, costsBuffer, syncer } from "../src/costs";
import { runEffect } from "./support/effect";

test("a syncer's sleep is no wake-up, and any other sleep is one", () =>
  runEffect(
    Effect.gen(function* () {
      adoptCosts(new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT));
      const wakeups = () => Number(new BigInt64Array(costsBuffer()!)[2]);
      const before = wakeups();
      yield* syncer(Effect.sleep("5 millis"));
      yield* syncer(
        Effect.repeat(Effect.void, { times: 2, schedule: Schedule.spaced("5 millis") }),
      );
      expect(wakeups()).toBe(before);
      yield* Effect.sleep("5 millis");
      expect(wakeups()).toBe(before + 1);
    }),
  ));
