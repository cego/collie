import { expect, test } from "bun:test";
import { Effect, Schedule } from "effect";
import { adoptCosts, costsBuffer, syncer } from "../src/costs";
import { runEffect } from "./support/effect";

test("a syncer's sleep is no wake-up, and any other sleep is one", async () => {
  adoptCosts(new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT));
  const wakeups = () => Number(new BigInt64Array(costsBuffer()!)[2]);
  const before = wakeups();
  await runEffect(syncer(Effect.sleep("5 millis")));
  await runEffect(
    syncer(Effect.repeat(Effect.void, { times: 2, schedule: Schedule.spaced("5 millis") })),
  );
  expect(wakeups()).toBe(before);
  await runEffect(Effect.sleep("5 millis"));
  expect(wakeups()).toBe(before + 1);
});
