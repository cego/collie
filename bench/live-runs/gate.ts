import { parseArgs } from "node:util";
import { Schema } from "effect";
import * as Arr from "effect/Array";
import { parseJson, stringifyJson } from "../../src/json";
import { root } from "../history-size/world";

export const Sample = Schema.Struct({
  live: Schema.Finite,
  moved_facts: Schema.Finite,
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
  board_mismatches: Schema.Finite,
});
export type Sample = typeof Sample.Type;

const GATED = [
  "files_read_per_fact",
  "commands_per_fact",
  "rows_per_fact",
  "derivations_per_fact",
] as const;
export const MARGIN = 0.1;
export const FLOORS: Record<(typeof GATED)[number], number> = {
  files_read_per_fact: 1,
  commands_per_fact: 0.25,
  rows_per_fact: 20,
  derivations_per_fact: 0.5,
};
const shown = (n: number) => Math.round(n * 1000) / 1000;

export const judged = (small: Sample, large: Sample) => [
  ...Arr.flatMap(GATED, (metric) => {
    const allowed = small[metric] * (1 + MARGIN) + FLOORS[metric];
    return large[metric] > allowed
      ? [
          `${metric} grows with live Runs: ${shown(large[metric])} at ${large.live} against ${shown(small[metric])} at ${small.live}, more than ${shown(allowed)}`,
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
