import { expect, test } from "bun:test";
import { judged } from "../bench/live-runs/gate";
import type { Sample } from "../bench/live-runs/gate";

const at = (live: number, over: Partial<Sample> = {}) => {
  const sample: Sample = {
    live,
    moved_facts: live * 12,
    files_read_per_fact: 4,
    commands_per_fact: 0.5,
    rows_per_fact: 60,
    derivations_per_fact: 1.2,
    host_cpu_ms_per_live_run: 900,
    board_build_p50_ms: 40,
    board_build_p90_ms: 90,
    board_build_p99_ms: 120,
    faces_first_ms: 30,
    verify_first_ms: 20,
    git_sync_round_ms: 50,
    board_mismatches: 0,
    ...over,
  };
  return sample;
};

test("a host whose cost per moved fact stays within 10 % plus its floor from 5 to 20 live passes", () =>
  expect(
    judged(
      at(5),
      at(20, {
        files_read_per_fact: 5.3,
        commands_per_fact: 0.7,
        rows_per_fact: 85,
        derivations_per_fact: 1.8,
      }),
    ),
  ).toEqual([]));

test("a count past 10 % plus its floor fails the gate, naming the count and both readings", () =>
  expect(judged(at(5), at(20, { files_read_per_fact: 5.5 }))).toEqual([
    "files_read_per_fact grows with live Runs: 5.5 at 20 against 4 at 5, more than 5.4",
  ]));

test("each gated count is judged on its own floor", () =>
  expect(
    judged(
      at(5),
      at(20, { commands_per_fact: 0.85, rows_per_fact: 87, derivations_per_fact: 1.9 }),
    ),
  ).toEqual([
    "commands_per_fact grows with live Runs: 0.85 at 20 against 0.5 at 5, more than 0.8",
    "rows_per_fact grows with live Runs: 87 at 20 against 60 at 5, more than 86",
    "derivations_per_fact grows with live Runs: 1.9 at 20 against 1.2 at 5, more than 1.82",
  ]));

test("a cost just past its limit fails, however close", () =>
  expect(
    judged(at(5, { derivations_per_fact: 1.25 }), at(20, { derivations_per_fact: 1.876 })),
  ).toEqual([
    "derivations_per_fact grows with live Runs: 1.876 at 20 against 1.25 at 5, more than 1.875",
  ]));

test("a sample in which no moved fact was counted fails, whatever its costs", () =>
  expect(
    judged(
      at(5),
      at(20, {
        moved_facts: 0,
        files_read_per_fact: 0,
        commands_per_fact: 0,
        rows_per_fact: 0,
        derivations_per_fact: 0,
      }),
    ),
  ).toEqual(["no moved fact was counted at 20 live"]));

test("a timing that grows is reported, not judged", () =>
  expect(
    judged(at(5), at(20, { host_cpu_ms_per_live_run: 9000, board_build_p90_ms: 9000 })),
  ).toEqual([]));

test("a board mismatch fails the gate at either size", () => {
  expect(judged(at(5, { board_mismatches: 2 }), at(20))).toEqual(["2 board mismatches at 5 live"]);
  expect(judged(at(5), at(20, { board_mismatches: 1 }))).toEqual(["1 board mismatches at 20 live"]);
});
