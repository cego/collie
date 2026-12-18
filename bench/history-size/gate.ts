import { parseArgs } from "node:util";
import { Schema } from "effect";
import * as Arr from "effect/Array";
import { parseJson, stringifyJson } from "../../src/json";
import { root } from "./world";

export const Sample = Schema.Struct({
  history: Schema.Finite,
  host_cpu_ms: Schema.Finite,
  build_p99_ms: Schema.optionalKey(Schema.Finite),
  first_board_ms: Schema.Finite,
  rows_read: Schema.Finite,
  derivations: Schema.Finite,
  cards_derived: Schema.Finite,
  wakeups: Schema.Finite,
  board_mismatches: Schema.Finite,
});
export type Sample = typeof Sample.Type;

// WARNING: derivations is reported, not judged: it counts the same cards again as builds coalesce differently.
const GROWS = ["host_cpu_ms", "rows_read", "cards_derived", "first_board_ms"] as const;
export const MARGIN = 0.1;
export const MAX_ROWS_READ = 15_000;
export const MAX_BUILD_P99_MS = 500;
export const FLOORS: Record<(typeof GROWS)[number], number> = {
  host_cpu_ms: 1500,
  rows_read: 200,
  cards_derived: 20,
  first_board_ms: 150,
};

export const judged = (small: Sample, large: Sample) => [
  ...Arr.flatMap(GROWS, (metric) => {
    const allowed = small[metric] * (1 + MARGIN) + FLOORS[metric];
    return large[metric] > allowed
      ? [
          `${metric} grows with History: ${large[metric]} at ${large.history} against ${small[metric]} at ${small.history}, more than ${Math.round(allowed)}`,
        ]
      : [];
  }),
  ...Arr.flatMap([small, large], (one) => [
    ...(one.rows_read <= MAX_ROWS_READ
      ? []
      : [`rows_read exceeded ceiling at ${one.history}: ${one.rows_read} > ${MAX_ROWS_READ}`]),
    ...(one.build_p99_ms === undefined || one.build_p99_ms <= MAX_BUILD_P99_MS
      ? []
      : [
          `build_p99_ms exceeded ceiling at ${one.history}: ${one.build_p99_ms} > ${MAX_BUILD_P99_MS}`,
        ]),
    ...(one.board_mismatches === 0
      ? []
      : [`${one.board_mismatches} board mismatches at ${one.history}`]),
    ...(one.wakeups === 0 ? [] : [`${one.wakeups} wake-ups in the quiet window at ${one.history}`]),
  ]),
];

const TIMING_FAILURE = /^(?:host_cpu_ms|first_board_ms|build_p99_ms)\b/;

export const timingOnly = (failures: ReadonlyArray<string>) =>
  failures.length > 0 && Arr.every(failures, (failure) => TIMING_FAILURE.test(failure));

export const gated = (
  take: () => { readonly small: Sample; readonly large: Sample },
  onRetry?: (failures: ReadonlyArray<string>) => void,
) => {
  const first = take();
  const failures = judged(first.small, first.large);
  if (!timingOnly(failures)) {
    return { ...first, failures };
  }
  onRetry?.(failures);
  const second = take();
  return { ...second, failures: judged(second.small, second.large) };
};

const sampled = (history: number, env: Record<string, string>) => {
  const ran = Bun.spawnSync(
    [process.execPath, `${root}bench/history-size/run.ts`, "--history", String(history)],
    { cwd: root, env: { ...Bun.env, ...env }, stdio: ["ignore", "pipe", "inherit"] },
  );
  if (ran.exitCode !== 0) {
    console.error(`history-size gate: the ${history} sample failed`);
    process.exit(2);
  }
  return parseJson(Sample, ran.stdout.toString().trim().split("\n").at(-1) ?? "");
};

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { plant: { type: "boolean", default: false } },
  });
  const prepared = Bun.spawnSync([process.execPath, `${root}bench/history-size/prepare.ts`], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (prepared.exitCode !== 0) {
    process.exit(2);
  }
  const env = { COLLIE_COSTS_PLANT_HISTORY: values.plant ? "true" : "false" };
  const { small, large, failures } = gated(
    () => ({ small: sampled(1000, env), large: sampled(10_000, env) }),
    (firstFailures) => {
      for (const failure of firstFailures) {
        console.error(`history-size gate: confirming timing-only failure (${failure})`);
      }
    },
  );
  console.log(stringifyJson({ small, large, failures }));
  for (const failure of failures) {
    console.error(`history-size gate: ${failure}`);
  }
  process.exit(failures.length === 0 ? 0 : 1);
}
