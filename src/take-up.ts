import * as Arr from "effect/Array";
import { Effect } from "effect";
import { LANDED_STATES } from "./board-model";
import { STOP } from "./controls";
import { AWAITED } from "./engine";
import type { RegistryApi, RunView } from "./engine";
import { mrOf, readMrStates } from "./merges";
import { mrIdIn, shell } from "./mr";
import { RunRecords } from "./run-records";
import { factsOfView } from "./runs";

const resumeTarget = (
  registry: RegistryApi,
  view: RunView,
  recoveryPark?: string,
  healing?: string,
) =>
  Effect.gen(function* () {
    if (recoveryPark !== undefined || healing !== undefined || view.parent === null) {
      return view;
    }
    const records = yield* RunRecords;
    const seen = new Set<string>([view.runId]);
    let cur = view;
    while (cur.parent !== null && !seen.has(cur.parent)) {
      const parentId = cur.parent;
      // WARNING: only walk up to a parent actively awaiting this child via Children.result, never across independent offer/--parent children.
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Walks parent pointers one hop at a time; each hop discovers the next parent id.
      const awaited = yield* records.controlsOf(AWAITED, parentId);
      if (!Arr.some(awaited, (row) => row.key === cur.runId)) {
        break;
      }
      seen.add(parentId);
      const next = yield* registry.view(parentId);
      if (next === null) {
        break;
      }
      cur = next;
    }
    return cur.status.status === "suspended" || cur.controls.includes(STOP) ? cur : view;
  });

// WARNING: A Run stopped after its merge request landed stays stopped.
export const takeUp = (
  opts: { readonly registry: RegistryApi; readonly stateDir: string },
  view: RunView,
  recoveryPark?: string,
  healing?: string,
) =>
  Effect.gen(function* () {
    const target = yield* resumeTarget(opts.registry, view, recoveryPark, healing);
    const { runId } = target;
    const run = factsOfView(opts.stateDir, target);
    const mr = run.state !== "stopped" ? null : mrOf(run);
    const id = mr === null ? null : yield* mrIdIn(mr, run.cwd, shell);
    const states =
      id === null
        ? new Map()
        : yield* readMrStates(opts.stateDir).pipe(Effect.orElseSucceed(() => new Map()));
    const state = id === null ? undefined : states.get(id);
    if (state === undefined || !LANDED_STATES.has(state)) {
      return yield* opts.registry.resume(runId, recoveryPark, healing);
    }
    return {
      runId,
      control: STOP,
      set: false,
      left: [],
      applied: false,
      detail: `${runId} was stopped after its merge request merged; there is nothing left to resume`,
    };
  });
