import { expect, test } from "bun:test";
import { Effect } from "effect";
import { duringListing, judged, overlapping, unapplied, unobserved } from "../bench/live-runs/gate";
import type { Sample } from "../bench/live-runs/gate";

interface Counts {
  readonly files_read: number;
  readonly commands_spawned: number;
  readonly rows_read: number;
  readonly derivations: number;
}

const at = (live: number, moved_facts: number, counts: Counts, over: Partial<Sample> = {}) => {
  const sample: Sample = {
    live,
    moved_facts,
    ...counts,
    files_read_per_fact: counts.files_read / moved_facts,
    commands_per_fact: counts.commands_spawned / moved_facts,
    rows_per_fact: counts.rows_read / moved_facts,
    derivations_per_fact: counts.derivations / moved_facts,
    host_cpu_ms_per_live_run: 900,
    board_build_p50_ms: 40,
    board_build_p90_ms: 90,
    board_build_p99_ms: 120,
    faces_first_ms: 30,
    verify_first_ms: 20,
    git_sync_round_ms: 50,
    task_runs_p50_ms: 30,
    task_runs_p90_ms: 60,
    control_p50_ms: 20,
    control_p90_ms: 40,
    start_p50_ms: 80,
    start_p90_ms: 120,
    resume_p50_ms: 90,
    resume_p90_ms: 150,
    cleanup_listing_first_ms: 900,
    cleanup_listing_second_ms: 800,
    task_runs_during_cleanup_ms: 70,
    task_runs_during_cleanup_sent_ms: 0,
    task_runs_during_cleanup_answered_ms: 70,
    task_runs_overlapped_cleanup: true,
    cleanup_tries: 1,
    board_mismatches: 0,
    ...over,
  };
  return sample;
};

const usual = { files_read: 400, commands_spawned: 50, rows_read: 6000, derivations: 120 };
const small = at(5, 100, usual);

test("a host whose cost per moved fact stays within 10 % plus its floor from 5 to 20 live passes", () =>
  expect(
    judged(
      small,
      at(20, 100, { files_read: 530, commands_spawned: 70, rows_read: 8500, derivations: 180 }),
    ),
  ).toEqual([]));

test("a count past 10 % plus its floor fails the gate, naming the count and both readings", () =>
  expect(judged(small, at(20, 100, { ...usual, files_read: 550 }))).toEqual([
    "files_read_per_fact grows with live Runs: 5.5 at 20 against 4 at 5, more than 5.4",
  ]));

test("each gated count is judged on its own floor", () =>
  expect(
    judged(
      small,
      at(20, 100, { files_read: 400, commands_spawned: 85, rows_read: 8700, derivations: 190 }),
    ),
  ).toEqual([
    "commands_per_fact grows with live Runs: 0.85 at 20 against 0.5 at 5, more than 0.8",
    "rows_per_fact grows with live Runs: 87 at 20 against 60 at 5, more than 86",
    "derivations_per_fact grows with live Runs: 1.9 at 20 against 1.2 at 5, more than 1.82",
  ]));

const twoNine = { files_read: 580, commands_spawned: 580, rows_read: 580, derivations: 580 };
const atLimit = { files_read: 3352, commands_spawned: 2752, rows_read: 18_552, derivations: 2952 };

test("a cost exactly at its limit passes", () =>
  expect(judged(at(5, 200, twoNine), at(20, 800, atLimit))).toEqual([]));

test("a cost one count past its limit fails", () =>
  expect(
    judged(
      at(5, 200, twoNine),
      at(20, 800, {
        files_read: 3353,
        commands_spawned: 2753,
        rows_read: 18_553,
        derivations: 2953,
      }),
    ),
  ).toEqual([
    "files_read_per_fact grows with live Runs: 4.191 at 20 against 2.9 at 5, more than 4.19",
    "commands_per_fact grows with live Runs: 3.441 at 20 against 2.9 at 5, more than 3.44",
    "rows_per_fact grows with live Runs: 23.191 at 20 against 2.9 at 5, more than 23.19",
    "derivations_per_fact grows with live Runs: 3.691 at 20 against 2.9 at 5, more than 3.69",
  ]));

test("a cost just past its limit fails, however close", () =>
  expect(
    judged(
      at(5, 100, { ...usual, derivations: 125 }),
      at(20, 1000, { ...usual, derivations: 1876 }),
    ),
  ).toEqual([
    "derivations_per_fact grows with live Runs: 1.876 at 20 against 1.25 at 5, more than 1.875",
  ]));

test("a sample in which no moved fact was counted fails, whatever its costs", () =>
  expect(
    judged(small, at(20, 0, { files_read: 0, commands_spawned: 0, rows_read: 0, derivations: 0 })),
  ).toEqual(["no moved fact was counted at 20 live"]));

test("a timing that grows is reported, not judged", () =>
  expect(
    judged(small, at(20, 100, usual, { host_cpu_ms_per_live_run: 9000, board_build_p90_ms: 9000 })),
  ).toEqual([]));

test("a board mismatch fails the gate at either size", () => {
  expect(judged(at(5, 100, usual, { board_mismatches: 2 }), at(20, 100, usual))).toEqual([
    "2 board mismatches at 5 live",
  ]);
  expect(judged(small, at(20, 100, usual, { board_mismatches: 1 }))).toEqual([
    "1 board mismatches at 20 live",
  ]);
});

test("a timed series with no timing is named as unobserved, so the sample fails instead of reporting 0", () =>
  expect(
    unobserved([
      ["taskRuns answer", [12, 40]],
      ["control answer", []],
      ["cleanup listing", [900]],
      ["taskRuns answer during a cleanup listing", []],
    ]),
  ).toEqual([
    "no control answer was observed",
    "no taskRuns answer during a cleanup listing was observed",
  ]));

test("a control the host recorded without telling the Run, or that left an agent running, is named so the sample fails", () => {
  const done = { runId: "run-1", control: "stop", set: true, applied: true, detail: "", left: [] };
  expect(unapplied(done)).toBeNull();
  expect(unapplied({ ...done, applied: false, detail: "no host runs it" })).toBe(
    "stop on run-1 was not applied: no host runs it",
  );
  expect(unapplied({ ...done, left: ["builder is still working"] })).toBe(
    "Recorded stop run-1, but builder is still working.",
  );
});

test("a taskRuns answered before the listing it was sent during counts as during it, and one answered after is kept apart with its times", () => {
  expect(duringListing({ sent: 1000, answered: 9000 }, { sent: 1000, answered: 4000 })).toEqual({
    task_runs_during_cleanup_ms: 3000,
    task_runs_during_cleanup_sent_ms: 0,
    task_runs_during_cleanup_answered_ms: 3000,
    task_runs_overlapped_cleanup: true,
  });
  expect(duringListing({ sent: 1000, answered: 5200 }, { sent: 1000, answered: 5800 })).toEqual({
    task_runs_during_cleanup_ms: null,
    task_runs_during_cleanup_sent_ms: 0,
    task_runs_during_cleanup_answered_ms: 4800,
    task_runs_overlapped_cleanup: false,
  });
});

const late = [
  { sent: 0, answered: 6000 },
  { sent: 0, answered: 10_900 },
] as const;
const inside = [
  { sent: 0, answered: 9000 },
  { sent: 0, answered: 3000 },
] as const;
const attempts = (...pairs: ReadonlyArray<typeof late | typeof inside>) => {
  const taken = { count: 0 };
  return { taken, attempt: Effect.sync(() => pairs[taken.count++]!) };
};

test("every pair is taken whichever overlaps, so the counted workload is the same, and the first that overlapped is kept with its try", () => {
  const { taken, attempt } = attempts(late, inside, inside);
  expect(Effect.runSync(overlapping(attempt, 3))).toEqual({
    listing: inside[0],
    read: inside[1],
    tried: 2,
  });
  expect(taken.count).toBe(3);
});

test("a sample whose taskRuns never answered inside a listing fails as incomplete", () =>
  expect(Effect.runSync(Effect.flip(overlapping(attempts(late, late, late).attempt, 3)))).toBe(
    "no taskRuns answered during a cleanup listing in 3 tries",
  ));
