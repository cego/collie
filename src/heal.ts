import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect, Schema } from "effect";
import type { PluginEnv } from "./env";
import { configValue, readConfig } from "./config";
import { HealFinding } from "./metrics";
import type { Metric } from "./metrics";
import { PARK_CAUSES } from "./park-cause";
import type { ParkCause } from "./park-cause";
import { LAYERS } from "./definitions-model";
import { ProducerReport } from "./narrative-model";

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
