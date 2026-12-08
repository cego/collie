import { parseArgs } from "node:util";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { leftSaid } from "../../src/board-model";
import type { Controlled } from "../../src/board-model";
import { parseJson, stringifyJson } from "../../src/json";
import { root } from "../history-size/world";

export const Sample = Schema.Struct({
  live: Schema.Finite,
  moved_facts: Schema.Int,
  files_read: Schema.Int,
  commands_spawned: Schema.Int,
  rows_read: Schema.Int,
  derivations: Schema.Int,
  files_read_per_fact: Schema.Finite,
  commands_per_fact: Schema.Finite,
  rows_per_fact: Schema.Finite,
  derivations_per_fact: Schema.Finite,
  host_cpu_ms_per_live_run: Schema.Finite,
  board_build_p50_ms: Schema.Finite,
  board_build_p90_ms: Schema.Finite,
  board_build_p99_ms: Schema.Finite,
  faces_first_ms: Schema.Finite,
  verify_first_ms: Schema.Finite,
  git_sync_round_ms: Schema.Finite,
  task_runs_p50_ms: Schema.Finite,
  task_runs_p90_ms: Schema.Finite,
  control_p50_ms: Schema.Finite,
  control_p90_ms: Schema.Finite,
  start_p50_ms: Schema.Finite,
  start_p90_ms: Schema.Finite,
  resume_p50_ms: Schema.Finite,
  resume_p90_ms: Schema.Finite,
  cleanup_listing_first_ms: Schema.Finite,
  cleanup_listing_second_ms: Schema.Finite,
  task_runs_during_cleanup_ms: Schema.NullOr(Schema.Finite),
  task_runs_during_cleanup_sent_ms: Schema.Finite,
  task_runs_during_cleanup_answered_ms: Schema.Finite,
  task_runs_overlapped_cleanup: Schema.Boolean,
  cleanup_tries: Schema.Int,
  board_mismatches: Schema.Finite,
});
export type Sample = typeof Sample.Type;

export const unapplied = (done: typeof Controlled.Type) =>
  done.applied
    ? leftSaid(done)
    : `${done.control} on ${done.runId} was not applied: ${done.detail}`;

interface Span {
  readonly sent: number;
  readonly answered: number;
}
export const duringListing = (listing: Span, read: Span) => {
  const overlapped = read.sent >= listing.sent && read.answered < listing.answered;
  return {
    task_runs_during_cleanup_ms: overlapped ? Math.round(read.answered - read.sent) : null,
    task_runs_during_cleanup_sent_ms: Math.round(read.sent - listing.sent),
    task_runs_during_cleanup_answered_ms: Math.round(read.answered - listing.sent),
    task_runs_overlapped_cleanup: overlapped,
  };
};

export const overlapping = <E, R>(
  attempt: Effect.Effect<readonly [Span, Span], E, R>,
  tries: number,
) =>
  Effect.gen(function* () {
    const pairs = yield* Effect.replicateEffect(attempt, tries);
    const tried = pairs.findIndex(
      ([listing, read]) => duringListing(listing, read).task_runs_overlapped_cleanup,
    );
    return tried === -1
      ? yield* Effect.fail(`no taskRuns answered during a cleanup listing in ${tries} tries`)
      : { listing: pairs[tried]![0], read: pairs[tried]![1], tried: tried + 1 };
  });

export const unobserved = (series: ReadonlyArray<readonly [string, ReadonlyArray<number>]>) =>
  Arr.flatMap(series, ([name, timed]) => (timed.length === 0 ? [`no ${name} was observed`] : []));

// WARNING: each floor is a fraction [numerator, denominator] so the limit is compared exactly.
const GATED = [
  ["files_read_per_fact", "files_read", [1n, 1n]],
  ["commands_per_fact", "commands_spawned", [1n, 4n]],
  ["rows_per_fact", "rows_read", [20n, 1n]],
  ["derivations_per_fact", "derivations", [1n, 2n]],
] as const;
const shown = (n: number) => Math.round(n * 1000) / 1000;

// WARNING: large/largeFacts > 1.1 * small/smallFacts + floor, multiplied out over BigInts.
const over = (
  small: Sample,
  large: Sample,
  count: (typeof GATED)[number][1],
  [up, down]: readonly [bigint, bigint],
) =>
  10n * down * BigInt(small.moved_facts) * BigInt(large[count]) >
  11n * down * BigInt(small[count]) * BigInt(large.moved_facts) +
    10n * up * BigInt(small.moved_facts) * BigInt(large.moved_facts);

export const judged = (small: Sample, large: Sample) => [
  ...Arr.flatMap(GATED, ([metric, count, floor]) => {
    const allowed = (small[count] / small.moved_facts) * 1.1 + Number(floor[0]) / Number(floor[1]);
    return over(small, large, count, floor)
      ? [
          `${metric} grows with live Runs: ${shown(large[count] / large.moved_facts)} at ${large.live} against ${shown(small[count] / small.moved_facts)} at ${small.live}, more than ${shown(allowed)}`,
        ]
      : [];
  }),
  ...Arr.flatMap([small, large], (one) =>
    one.moved_facts > 0 ? [] : [`no moved fact was counted at ${one.live} live`],
  ),
  ...Arr.flatMap([small, large], (one) =>
    one.board_mismatches === 0
      ? []
      : [`${one.board_mismatches} board mismatches at ${one.live} live`],
  ),
];

const sampled = (live: number, env: Record<string, string>) => {
  const ran = Bun.spawnSync(
    [process.execPath, `${root}bench/live-runs/run.ts`, "--live", String(live)],
    { cwd: root, env: { ...Bun.env, ...env }, stdio: ["ignore", "pipe", "inherit"] },
  );
  if (ran.exitCode !== 0) {
    console.error(`live-runs gate: the ${live} sample failed`);
    process.exit(2);
  }
  return parseJson(Sample, ran.stdout.toString().trim().split("\n").at(-1) ?? "");
};

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      plant: { type: "boolean", default: false },
      report: { type: "boolean", default: false },
    },
  });
  const env = { COLLIE_COSTS_PLANT_LIVE: values.plant ? "true" : "false" };
  const small = sampled(5, env);
  const large = sampled(20, env);
  const failures = judged(small, large);
  console.log(stringifyJson({ small, large, failures }));
  for (const failure of failures) {
    console.error(`live-runs gate: ${failure}`);
  }
  process.exit(failures.length === 0 || values.report ? 0 : 1);
}
