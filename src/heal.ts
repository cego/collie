import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect, Schema } from "effect";
import type * as Types from "effect/Types";
import type { PluginEnv } from "./env";
import { FALLBACK_DEFAULTS, configValue, loadDefaults, readConfig } from "./config";
import { resolveWithRoom } from "./harness";
import type { Preferences } from "./harness";
import { HealFinding } from "./metrics";
import type { Metric } from "./metrics";
import { PARK_CAUSES } from "./park-cause";
import type { ParkCause } from "./park-cause";
import { LAYERS } from "./definitions-model";
import { ProducerReport } from "./narrative-model";
import { entryString, planRoute } from "./routing";
import { epochMs } from "./time";
import { roomFor } from "./usage-model";
import type { UsageReading } from "./usage-model";

export const HEALS_PER_RUN = 3;

const HealSaid = {
  ...ProducerReport.fields,
  diagnosis: Schema.String,
  actions: Schema.Array(Schema.String),
  finding: HealFinding,
  diagnosis_complete: Schema.optionalKey(Schema.Boolean),
};
export const HealOutput = Schema.Union([
  Schema.Struct({
    ...HealSaid,
    result: Schema.Literal("resumed"),
    needs_person: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...HealSaid,
    result: Schema.Literal("escalate"),
    needs_person: Schema.String,
  }),
]);
export type HealOutput = typeof HealOutput.Type;

const healsIn = (recoveries: ReadonlyArray<Metric>) =>
  Arr.filter(recoveries, (line) => line.action === "healed" && line.outcome !== "skipped");

export const passedOver = (facts: {
  readonly cause: ParkCause;
  readonly isHeal: boolean;
  readonly slices: boolean;
  readonly on: boolean;
  readonly waitsOnYou: boolean;
  readonly recoveries: ReadonlyArray<Metric>;
}) => {
  const entry = PARK_CAUSES[facts.cause];
  if (entry.kind !== "asks-agent" && entry.neverHeals === true) {
    return entry.kind === "needs-you"
      ? "only a person can act on its cause"
      : "only what its recheck reads can clear its cause";
  }
  if (facts.isHeal) {
    return "it is itself a Heal";
  }
  if (facts.slices) {
    return "the slice path never heals";
  }
  if (!facts.on) {
    return "recovery.heal is off";
  }
  if (facts.waitsOnYou) {
    return "it already waits on you";
  }
  if (healsIn(facts.recoveries).length >= HEALS_PER_RUN) {
    return `it has had ${HEALS_PER_RUN} Heals`;
  }
  return null;
};

// WARNING: Imported when asked: discovery loads modules through the engine, which imports this.
export const healerFor = (env: Pick<PluginEnv, "pluginRoot" | "userDir">, project: string) =>
  Effect.promise(() => import("./discovery")).pipe(
    Effect.flatMap(({ savedModules }) =>
      savedModules({ pluginRoot: env.pluginRoot, userDir: env.userDir, cwd: project }),
    ),
    Effect.map((saved) =>
      Option.getOrNull(
        Arr.findFirst(LAYERS, (layer) =>
          Arr.findFirst(saved.entries, (entry) => entry.heals === true && entry.layer === layer),
        ),
      ),
    ),
  );

export const healRequest = (run: string, park: string, nth = 1) =>
  nth === 1 ? `heal:${run}:${park}` : `heal:${run}:${park}:${nth}`;

export const healOn = (userDir: string) =>
  readConfig(userDir).pipe(Effect.map((raw) => configValue(raw, "recovery.heal") !== false));

export const healerExhausted = (
  userDir: string,
  readings: ReadonlyArray<UsageReading>,
  now: number,
) =>
  Effect.gen(function* () {
    if (readings.length === 0) {
      return false;
    }
    const defaults = yield* loadDefaults(userDir).pipe(
      Effect.orElseSucceed(() => FALLBACK_DEFAULTS),
    );
    const plan = planRoute({
      role: "healer",
      domain: "general",
      modelPool: defaults.modelPool,
      roleModels: defaults.roleModels,
      effortHint: defaults.effort,
      extraModels: defaults.models,
    });
    const configured: Types.Mutable<Preferences> =
      plan.primary === null
        ? { harness: defaults.harness, model: defaults.model, effort: defaults.effort }
        : { harness: plan.primary.harness, model: plan.primary.model };
    if (plan.primary !== null && plan.primary.effort !== null) {
      configured.effort = plan.primary.effort;
    }
    const fallbacks =
      plan.fallbacks.length === 0
        ? defaults.fallbacks
        : [
            ...Arr.map(plan.fallbacks, entryString),
            ...Arr.filter(
              defaults.fallbacks,
              (entry) => !Arr.some(plan.fallbacks, (one) => entryString(one) === entry),
            ),
          ];
    const resolved = resolveWithRoom(
      [configured],
      fallbacks,
      roomFor(readings, now),
      defaults.models,
    );
    return (
      resolved.ok &&
      resolved.chosen.exhausted !== undefined &&
      epochMs(resolved.chosen.exhausted.resetsAt) > now
    );
  });
