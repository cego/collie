import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { gated, judged } from "../bench/history-size/gate";
import type { Sample } from "../bench/history-size/gate";
import { enter, worldOf } from "../bench/history-size/world";

const at = (history: number, over: Partial<Sample> = {}) => {
  const sample: Sample = {
    history,
    host_cpu_ms: 9000,
    build_p99_ms: 12,
    first_board_ms: 480,
    rows_read: 1200,
    derivations: 120,
    cards_derived: 24,
    wakeups: 0,
    board_mismatches: 0,
    ...over,
  };
  return sample;
};

test("a host whose costs stay flat from 1k to 10k History passes the gate", () => {
  expect(judged(at(1000), at(10_000, { host_cpu_ms: 9600, rows_read: 1300 }))).toEqual([]);
});

test("a cost that grows with History fails the gate on the metric it grew", () => {
  const failures = judged(at(1000), at(10_000, { rows_read: 1200 + 10_000 * 40 }));
  expect(failures[0]).toStartWith("rows_read grows with History");
});

test("rows_read or build_p99_ms above the absolute ceilings fails the gate", () => {
  expect(judged(at(1000, { rows_read: 16_000 }), at(10_000, { build_p99_ms: 600 }))).toEqual([
    "rows_read exceeded ceiling at 1000: 16000 > 15000",
    "build_p99_ms exceeded ceiling at 10000: 600 > 500",
  ]);
});

test("more derivations of the same cards, as a slower build coalesces fewer moves, is not growth", () =>
  expect(judged(at(1000, { derivations: 119 }), at(10_000, { derivations: 154 }))).toEqual([]));

test("a host that derives a card for History's Tasks fails the gate on cards derived", () => {
  const failures = judged(at(1000), at(10_000, { cards_derived: 24 + 10_000 }));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toStartWith("cards_derived grows with History");
});

test("a quiet host that wakes, or a board that differs, fails the gate at either size", () => {
  expect(judged(at(1000, { wakeups: 3 }), at(10_000, { board_mismatches: 1 }))).toEqual([
    "3 wake-ups in the quiet window at 1000",
    "1 board mismatches at 10000",
  ]);
});

test("enter clears SHELL so the benchmark host skips login profiles", () => {
  const saved = { ...Bun.env };
  try {
    Bun.env.SHELL = "/bin/bash";
    enter(worldOf("/tmp/history-size-env-test"));
    expect(Bun.env.SHELL).toBeUndefined();
  } finally {
    for (const key of Rec.keys({ ...Bun.env })) {
      if (!(key in saved)) {
        delete Bun.env[key];
      }
    }
    Object.assign(Bun.env, saved);
  }
});

test("gated confirms a timing-only failure with a second sample pair before failing", () => {
  const pairs = [
    { small: at(1000, { first_board_ms: 468 }), large: at(10_000, { first_board_ms: 705 }) },
    { small: at(1000, { first_board_ms: 411 }), large: at(10_000, { first_board_ms: 490 }) },
  ];
  let calls = 0;
  const result = gated(() => pairs[calls++]!);
  expect(calls).toBe(2);
  expect(result.failures).toEqual([]);
  expect(result.large.first_board_ms).toBe(490);
});

test("gated still fails when a timing regression reproduces on the confirming pair", () => {
  const pair = {
    small: at(1000, { first_board_ms: 468 }),
    large: at(10_000, { first_board_ms: 900 }),
  };
  let calls = 0;
  const result = gated(() => {
    calls++;
    return pair;
  });
  expect(calls).toBe(2);
  expect(result.failures).toHaveLength(1);
  expect(result.failures[0]).toStartWith("first_board_ms grows with History");
});

test("gated does not retry when a deterministic counter fails", () => {
  let calls = 0;
  const result = gated(() => {
    calls++;
    return {
      small: at(1000),
      large: at(10_000, { rows_read: 1200 + 10_000, first_board_ms: 900 }),
    };
  });
  expect(calls).toBe(1);
  expect(result.failures[0]).toStartWith("rows_read");
});
