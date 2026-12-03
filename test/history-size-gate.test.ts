import { expect, test } from "bun:test";
import { judged } from "../bench/history-size/gate";
import type { Sample } from "../bench/history-size/gate";

const at = (history: number, over: Partial<Sample> = {}) => {
  const sample: Sample = {
    history,
    host_cpu_ms: 9000,
    first_board_ms: 480,
    rows_read: 9200,
    derivations: 120,
    wakeups: 0,
    board_mismatches: 0,
    ...over,
  };
  return sample;
};

test("a host whose costs stay flat from 1k to 10k History passes the gate", () => {
  expect(judged(at(1000), at(10_000, { host_cpu_ms: 9600, rows_read: 9400 }))).toEqual([]);
});

test("a cost that grows with History fails the gate on the metric it grew", () => {
  const failures = judged(at(1000), at(10_000, { rows_read: 9200 + 10_000 * 40 }));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toStartWith("rows_read grows with History");
});

test("a quiet host that wakes, or a board that differs, fails the gate at either size", () => {
  expect(judged(at(1000, { wakeups: 3 }), at(10_000, { board_mismatches: 1 }))).toEqual([
    "3 wake-ups in the quiet window at 1000",
    "1 board mismatches at 10000",
  ]);
});
