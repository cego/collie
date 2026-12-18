import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { evaluateGate, judged } from "../bench/history-size/gate";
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

test("more derivations of the same cards, as a slower build coalesces fewer moves, is not growth", () => {
  expect(judged(at(1000, { derivations: 119 }), at(10_000, { derivations: 154 }))).toEqual([]);
  expect(
    judged(
      at(1000, { derivations: 103, rows_read: 5202 }),
      at(10_000, { derivations: 149, rows_read: 6797 }),
    ),
  ).toEqual([]);
  expect(
    judged(
      at(1000, { derivations: 103, rows_read: 5202 }),
      at(10_000, { derivations: 149, rows_read: 9500 }),
    )[0],
  ).toStartWith("rows_read grows with History");
});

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

test("evaluateGate confirms a single transient failure once, while still failing reproducible regressions", () => {
  let calls = 0;
  const transient = evaluateGate(() => {
    calls += 1;
    return calls === 1
      ? { small: at(1000), large: at(10_000, { build_p99_ms: 1404 }) }
      : { small: at(1000), large: at(10_000, { build_p99_ms: 46 }) };
  }, true);
  expect(calls).toBe(2);
  expect(transient.failures).toEqual([]);

  let regCalls = 0;
  const reproducible = evaluateGate(() => {
    regCalls += 1;
    return { small: at(1000), large: at(10_000, { build_p99_ms: 900 }) };
  }, true);
  expect(regCalls).toBe(2);
  expect(reproducible.failures).toEqual(["build_p99_ms exceeded ceiling at 10000: 900 > 500"]);

  let plantCalls = 0;
  const planted = evaluateGate(() => {
    plantCalls += 1;
    return { small: at(1000), large: at(10_000, { rows_read: 400_000 }) };
  }, false);
  expect(plantCalls).toBe(1);
  expect(planted.failures[0]).toStartWith("rows_read grows with History");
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
