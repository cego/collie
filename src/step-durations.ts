import * as Arr from "effect/Array";
import { Effect } from "effect";
import { MAX_STEP_SAMPLE_MS, RunRecords, STEP_SAMPLES } from "./run-records";

const medianOf = (sorted: ReadonlyArray<number>) => {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
};

const usualOf = (samples: ReadonlyArray<number>) => {
  const bounded = Arr.filter(samples, (ms) => ms >= 0 && ms <= MAX_STEP_SAMPLE_MS);
  if (bounded.length < 3) {
    return undefined;
  }
  const sorted = [...bounded].sort((a, b) => a - b);
  if (sorted.length < 4) {
    return medianOf(sorted);
  }
  const mid = Math.floor(sorted.length / 2);
  const q1 = medianOf(sorted.slice(0, mid));
  const q3 = medianOf(sorted.slice(sorted.length % 2 === 0 ? mid : mid + 1));
  const upper = Math.max(q3 + 3 * (q3 - q1), medianOf(sorted) * 5);
  const kept = Arr.filter(sorted, (ms) => ms <= upper);
  return kept.length < 3 ? undefined : medianOf(kept);
};

export const stepTimesByWorkflow = RunRecords.use((records) => records.stepSamples).pipe(
  Effect.map((rows) => {
    const byStep = new Map<string, Map<string, Array<number>>>();
    for (const row of rows) {
      if (row.ms < 0 || row.ms > MAX_STEP_SAMPLE_MS) {
        continue;
      }
      const steps = byStep.get(row.workflow) ?? new Map<string, Array<number>>();
      byStep.set(row.workflow, steps);
      const list = steps.get(row.step) ?? [];
      if (list.length < STEP_SAMPLES) {
        list.push(row.ms);
        steps.set(row.step, list);
      }
    }
    const byWorkflow = new Map<string, ReadonlyMap<string, number>>();
    for (const [workflow, steps] of byStep) {
      const usual = new Map<string, number>();
      for (const [step, samples] of steps) {
        const median = usualOf(samples);
        if (median !== undefined) {
          usual.set(step, median);
        }
      }
      byWorkflow.set(workflow, usual);
    }
    return byWorkflow;
  }),
);

export const usualStepTimes = (workflow: string) =>
  stepTimesByWorkflow.pipe(Effect.map((all) => all.get(workflow) ?? new Map<string, number>()));
