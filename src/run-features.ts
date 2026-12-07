// WARNING: fixed at start: a Run with no record started on an earlier release, so its replay meets nothing new.
import { Effect, Schema } from "effect";
import { RunRecords } from "./run-records";

export const FEATURES_FILE = "features.json";

// WARNING: keys an earlier release recorded, such as inline_plan or agent_sessions, are read past.
export const RunFeatures = Schema.Struct({
  review_delta: Schema.optionalKey(Schema.Boolean),
  before_review: Schema.optionalKey(Schema.Boolean),
  slices: Schema.optionalKey(Schema.Boolean),
  renovate_claims: Schema.optionalKey(Schema.Boolean),
});
export type RunFeatures = typeof RunFeatures.Type;

const FeaturesJson = Schema.fromJsonString(RunFeatures);

export const CURRENT_FEATURES: RunFeatures = {
  review_delta: true,
  before_review: true,
  renovate_claims: true,
};

export const recordFeatures = Effect.fn("RunFeatures.record")(function* (
  run: string,
  takesSlices: boolean,
) {
  const recorded: RunFeatures = takesSlices
    ? { ...CURRENT_FEATURES, slices: true }
    : CURRENT_FEATURES;
  const text = yield* Schema.encodeEffect(FeaturesJson)(recorded).pipe(Effect.orDie);
  yield* RunRecords.use((records) => records.put(run, FEATURES_FILE, text));
});

const NONE: RunFeatures = {};

export const featuresOf = (run: string) =>
  RunRecords.use((records) => records.fact(run, FEATURES_FILE)).pipe(
    Effect.flatMap((text) =>
      text === null ? Effect.succeed(NONE) : Schema.decodeEffect(FeaturesJson)(text),
    ),
    Effect.orElseSucceed(() => NONE),
  );
