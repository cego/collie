import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import {
  Cause,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  SubscriptionRef,
} from "effect";
import type { SharedSetting, SharedSettings } from "../../../src/board-model";
import type { SharedDefinition } from "../../../src/definitions-model";
import { latestEdits } from "../../../src/flock-settings";
import { editSettings, FlockSettings, NO_FLOCK_SETTINGS, takeFrom } from "../shared/flock-settings";
import type { FlockSetting } from "../shared/flock-settings";
import { ActionFailed } from "../shared/flock";

const FlockSettingsFile = Schema.fromJsonString(FlockSettings);
const FILE = "flock-settings.json";

export const readFlockSettings = Effect.fn("FlockSettings.read")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString((yield* Path.Path).join(dir, FILE)).pipe(
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    ),
    Effect.flatMap((text) =>
      text === null
        ? Effect.succeed(NO_FLOCK_SETTINGS)
        : Schema.decodeEffect(FlockSettingsFile)(text),
    ),
  );
});

export const writeFlockSettings = Effect.fn("FlockSettings.write")(function* (
  dir: string,
  flock: FlockSettings,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* readFlockSettings(dir);
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    (yield* Path.Path).join(dir, FILE),
    yield* Schema.encodeEffect(FlockSettingsFile)(flock).pipe(Effect.orDie),
  );
});

export const FlockDefinitions = Schema.Record(
  Schema.String,
  Schema.Struct({
    base64: Schema.NullOr(Schema.String),
    at: Schema.String,
    from: Schema.String,
  }),
);
export type FlockDefinitions = typeof FlockDefinitions.Type;

const FlockDefinitionsFile = Schema.fromJsonString(FlockDefinitions);
const DEFINITIONS_FILE = "flock-definitions.json";

export const readFlockDefinitions = Effect.fn("FlockDefinitions.read")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString((yield* Path.Path).join(dir, DEFINITIONS_FILE)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(FlockDefinitionsFile)),
    Effect.orElseSucceed(() => ({})),
  );
});

export const writeFlockDefinitions = Effect.fn("FlockDefinitions.write")(function* (
  dir: string,
  flock: FlockDefinitions,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    (yield* Path.Path).join(dir, DEFINITIONS_FILE),
    yield* Schema.encodeEffect(FlockDefinitionsFile)(flock).pipe(Effect.orDie),
  );
});

const heldDefinitions = (flock: FlockDefinitions) =>
  Arr.map(Rec.toEntries(flock), ([path, { base64, at }]) => ({
    path,
    base64,
    at,
  }));
const byPath = (definition: { readonly path: string }) => definition.path;

export const takeDefinitions = (
  flock: FlockDefinitions,
  machine: string,
  has: ReadonlyArray<SharedDefinition>,
) => {
  const taken = { ...flock };
  for (const { path, base64, at } of latestEdits(heldDefinitions(flock), has, byPath).take) {
    taken[path] = { base64, at, from: machine };
  }
  return { flock: taken, give: latestEdits(heldDefinitions(taken), has, byPath).give };
};

export interface DefinitionsDoor<E> {
  readonly sharedDefinitions: Effect.Effect<ReadonlyArray<SharedDefinition>, E>;
  readonly setSharedDefinitions: (asked: {
    readonly definitions: ReadonlyArray<SharedDefinition>;
    readonly request: string;
  }) => Effect.Effect<ReadonlyArray<SharedDefinition>, E>;
}

export interface SettingsDoor<E> {
  readonly settings: Effect.Effect<SharedSettings, E>;
  readonly setSettings: (asked: {
    readonly settings: ReadonlyArray<SharedSetting>;
    readonly request: string;
  }) => Effect.Effect<SharedSettings, E>;
}

// WARNING: asked even with nothing to give, so the Machine records that a Desktop shares its settings.
export const syncSettings = <E>(
  flock: FlockSettings,
  name: string,
  door: SettingsDoor<E>,
  request: string,
) =>
  Effect.gen(function* () {
    const { give } = takeFrom(flock, name, (yield* door.settings).settings);
    return (yield* door.setSettings({ settings: give, request })).settings;
  });

export interface SettingsMachine<E> {
  readonly name: string;
  readonly door: SettingsDoor<E>;
}

const Refusal = Schema.Struct({ reason: Schema.String });

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const said = Option.match(Schema.decodeUnknownOption(Refusal)(error), {
    onSome: ({ reason }) => reason,
    onNone: () => (error instanceof Error ? error.message : String(error)),
  });
  return pipe_(said, Str.startsWith("Unknown request tag"))
    ? "its Collie is too old for this; upgrade it"
    : said;
};

interface Synced<T, M, SaveError> {
  readonly flock: SubscriptionRef.SubscriptionRef<T>;
  readonly machines: () => ReadonlyArray<M>;
  readonly save: (flock: T) => Effect.Effect<void, SaveError>;
  readonly request: Effect.Effect<string>;
  readonly told: (machine: M, failed: string | null) => Effect.Effect<void>;
}

// WARNING: a Machine's answer is taken as it is by then, so an edit made meanwhile survives.
const latestSync = <T, Has, M extends { readonly name: string }, SaveError, ExchangeError>(
  options: Synced<T, M, SaveError> & {
    readonly what: string;
    readonly exchange: (held: T, machine: M, request: string) => Effect.Effect<Has, ExchangeError>;
    readonly take: (now: T, machine: string, has: Has) => T;
    readonly edits: (held: T) => Readonly<Record<string, { readonly at: string }>>;
  },
) =>
  Effect.gen(function* () {
    const syncing = yield* Semaphore.make(1);
    const took = (machine: M) =>
      syncing.withPermits(1)(
        Effect.gen(function* () {
          const has = yield* options.exchange(
            yield* SubscriptionRef.get(options.flock),
            machine,
            yield* options.request,
          );
          const [before, after] = yield* SubscriptionRef.modify(options.flock, (now) => {
            const taken = options.take(now, machine.name, has);
            return [[now, taken] as const, taken];
          });
          yield* options.save(after);
          const was = options.edits(before);
          return Arr.some(
            Rec.toEntries(options.edits(after)),
            ([key, { at }]) => was[key]?.at !== at,
          );
        }),
      );
    const syncOn: (machine: M) => Effect.Effect<string | null> = (machine) =>
      took(machine).pipe(
        Effect.tap(() => options.told(machine, null)),
        Effect.flatMap((changed) =>
          changed
            ? Effect.forEach(
                Arr.filter(options.machines(), ({ name }) => name !== machine.name),
                syncOn,
                { discard: true },
              )
            : Effect.void,
        ),
        Effect.as(null),
        Effect.catchCause((cause) => {
          const failed = reasonOf(cause);
          return Effect.logWarning(`${options.what} not synced with ${machine.name}`, cause).pipe(
            Effect.andThen(options.told(machine, failed)),
            Effect.as(failed),
          );
        }),
      );
    const syncEvery = () =>
      Effect.forEach(options.machines(), syncOn, { concurrency: "unbounded", discard: true });
    return { syncOn, syncEvery };
  });

export const flockSync = <E, M extends SettingsMachine<E>, SaveError>(
  options: Synced<FlockSettings, M, SaveError>,
) =>
  Effect.gen(function* () {
    const sync = yield* latestSync({
      ...options,
      what: "Settings",
      exchange: (flock, { name, door }, request) => syncSettings(flock, name, door, request),
      take: (now, name, has: ReadonlyArray<SharedSetting>) => takeFrom(now, name, has).flock,
      edits: (flock) => flock.settings,
    });
    const commit = <A>(
      change: (
        current: FlockSettings,
      ) => Effect.Effect<readonly [A, FlockSettings], ActionFailed> | readonly [A, FlockSettings],
    ) =>
      SubscriptionRef.modifyEffect(options.flock, (current) =>
        Effect.gen(function* () {
          const changed = change(current);
          const [result, next] = Effect.isEffect(changed) ? yield* changed : changed;
          yield* options.save(next).pipe(
            Effect.mapError(
              () =>
                new ActionFailed({
                  reason: "Not set: the Flock's settings could not be read or saved",
                }),
            ),
          );
          return [result, next] as const;
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.forEach(
            options.machines(),
            (machine) => options.told(machine, "Delivery pending"),
            { discard: true },
          ),
        ),
        Effect.tap(() => sync.syncEvery()),
      );
    return {
      ...sync,
      edit: (
        changes: ReadonlyArray<{ readonly key: string; readonly value: string }>,
        now: string,
      ) =>
        commit((current) => {
          const edited = editSettings(current, changes, now);
          return "refused" in edited
            ? Effect.fail(new ActionFailed({ reason: edited.refused }))
            : ([edited, edited] as const);
        }),
      remove: (key: string) =>
        commit((current) => {
          const held = current.settings[key];
          return held === undefined
            ? Effect.fail(new ActionFailed({ reason: `${key} is not in the Flock's settings` }))
            : ([held, { ...current, settings: Rec.remove(current.settings, key) }] as const);
        }),
      restore: (key: string, held: FlockSetting) =>
        commit(
          (current) =>
            [held, { ...current, settings: { ...current.settings, [key]: held } }] as const,
        ),
    };
  });

export const definitionsSync = <
  E,
  M extends { readonly name: string; readonly door: DefinitionsDoor<E> },
  SaveError,
>(
  options: Synced<FlockDefinitions, M, SaveError>,
) =>
  latestSync({
    ...options,
    what: "Definitions",
    exchange: (flock, { name, door }, request) =>
      Effect.gen(function* () {
        const has = yield* door.sharedDefinitions;
        const { give } = takeDefinitions(flock, name, has);
        return give.length === 0
          ? has
          : yield* door.setSharedDefinitions({ definitions: give, request });
      }),
    take: (now, name, has: ReadonlyArray<SharedDefinition>) =>
      takeDefinitions(now, name, has).flock,
    edits: (flock) => flock,
  });
