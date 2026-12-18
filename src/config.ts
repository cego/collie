import * as Cause from "effect/Cause";

import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { Data, Effect, FileSystem, Option, Path, Schema } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { isHostName } from "./gitlab-token";
import { permissionsAsWritten } from "./harness";
import { byKey, latestEdits } from "./flock-settings";
import { ensureLockDir, withLock } from "./lock";
import { isNumber, isString } from "./schema";
import {
  FALLBACK_DEFAULTS,
  parseRoleModels,
  parseShared,
  roleModelsProblem,
  SETTINGS,
  WORKTREES_DIRECTORY,
} from "./settings";
import type { Defaults, SettingValue } from "./settings";
import type { SharedSetting, SharedSettings } from "./board-model";
import { isReachKey, REACH_SETTING, reachKey } from "./reach";
import { isYamlMap, YamlMapSchema } from "./yaml";
import type { YamlMap, YamlValue } from "./yaml";
import { stringifyJson } from "./json";

export { type Defaults, FALLBACK_DEFAULTS } from "./settings";

const ConfigJson = Schema.fromJsonString(YamlMapSchema);
const Models = Schema.Record(Schema.String, Schema.Array(Schema.String));
const StringList = Schema.Array(Schema.String);
const Notifications = Schema.Record(Schema.String, Schema.Boolean);
const MODEL_POOL_KEY = "model_pool";

export const readConfig = Effect.fn("Config.readConfig")(function* (userDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const path = paths.join(userDir, "config.json");
  if (!(yield* fs.exists(path))) {
    return {};
  }
  const text = yield* fs.readFileString(path);
  return yield* Schema.decodeEffect(ConfigJson)(text).pipe(
    Effect.mapError((cause) => new Cause.UnknownError(cause, `${path}: ${String(cause)}`)),
  );
});

export function configValue(raw: YamlMap, dotted: string) {
  if (dotted === "models") {
    return raw[MODEL_POOL_KEY] ?? (Arr.isArray(raw.models) ? raw.models : undefined);
  }
  let node: YamlValue = raw;
  for (const key of Str.split(dotted, ".")) {
    if (!isYamlMap(node)) {
      return undefined;
    }
    const next: YamlValue | undefined = node[key];
    if (next === undefined) {
      return undefined;
    }
    node = next;
  }
  return node;
}

// WARNING: numbers must be written as numbers, since loadDefaults ignores strings; null removes a key, while an empty string is a value.
export const writeConfigValue = Effect.fn("Config.writeConfigValue")(function* (
  userDir: string,
  dotted: string,
  value: SettingValue | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const raw = yield* readConfig(userDir);
  const storageKey = dotted === "models" ? MODEL_POOL_KEY : dotted;
  const keys = Str.split(storageKey, ".");
  let node = raw;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    const child: YamlMap = next !== undefined && isYamlMap(next) ? next : {};
    node[key] = child;
    node = child;
  }
  const last = keys.at(-1);
  if (last === undefined) {
    return;
  }
  if (value === null) {
    delete node[last];
  } else {
    node[last] = value;
  }
  yield* fs.makeDirectory(userDir, { recursive: true });
  yield* fs.writeFileString(
    paths.join(userDir, "config.json"),
    `${yield* Schema.encodeEffect(ConfigJson)(raw).pipe(Effect.orDie)}\n`,
  );
});

export const SettingsSet = Schema.Struct({
  set: Schema.Record(Schema.String, Schema.String),
  flock: Schema.optionalKey(Schema.Struct({ by: Schema.String, at: Schema.String })),
});
export type SettingsSet = typeof SettingsSet.Type;
const SettingsSetJson = Schema.fromJsonString(SettingsSet);
const SET_FILE = "settings-set.json";

export const readSettingsSet = Effect.fn("Config.readSettingsSet")(function* (userDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  return yield* fs.readFileString(paths.join(userDir, SET_FILE)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SettingsSetJson)),
    Effect.orElseSucceed(() => {
      const returned: SettingsSet = { set: {} };
      return returned;
    }),
  );
});

export const writeSettingsSet = Effect.fn("Config.writeSettingsSet")(function* (
  userDir: string,
  stamps: SettingsSet,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  yield* fs.makeDirectory(userDir, { recursive: true });
  yield* fs.writeFileString(
    paths.join(userDir, SET_FILE),
    `${yield* Schema.encodeEffect(SettingsSetJson)(stamps).pipe(Effect.orDie)}\n`,
  );
});

const settingsLocked = <A, E, R>(userDir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lock = (yield* Path.Path).join(userDir, "settings.lock");
    yield* ensureLockDir(lock);
    return yield* withLock(
      lock,
      Effect.fail(new Cause.TimeoutError(`${lock} could not be acquired; not writing unlocked`)),
      effect,
    );
  });

const writeSetting = Effect.fn("Config.writeSetting")(function* (
  userDir: string,
  key: string,
  value: SettingValue | null,
  at: string,
) {
  yield* writeConfigValue(userDir, key, value);
  const stamps = yield* readSettingsSet(userDir);
  yield* writeSettingsSet(userDir, { ...stamps, set: { ...stamps.set, [key]: at } });
});

export const setSetting = (userDir: string, key: string, value: SettingValue | null, at: string) =>
  settingsLocked(userDir, writeSetting(userDir, key, value, at));

const readShared = Effect.fn("Config.sharedSettings")(function* (userDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const raw = yield* readConfig(userDir);
  const stamps = yield* readSettingsSet(userDir);
  const written = yield* fs.stat(paths.join(userDir, "config.json")).pipe(
    Effect.map((info) => Option.getOrUndefined(info.mtime)?.toISOString()),
    Effect.orElseSucceed(() => undefined),
  );
  const shared = [
    ...Arr.map(
      Arr.filter(SETTINGS, (setting) => setting.machine !== true),
      ({ key }) => key,
    ),
    ...new Set([...reachKeysIn(raw), ...Arr.filter(Rec.keys(stamps.set), isReachKey)]),
  ];
  const settings = Arr.flatMap(shared, (key) => {
    const value = configValue(raw, key) ?? null;
    const at = stamps.set[key] ?? (value === null ? undefined : written);
    return at === undefined ? [] : [{ key, value, at }];
  });
  // WARNING: recorded the first time, so a later write to the file does not make them newer.
  const unstamped = Arr.filter(settings, ({ key }) => stamps.set[key] === undefined);
  if (unstamped.length > 0) {
    yield* writeSettingsSet(userDir, {
      ...stamps,
      set: {
        ...stamps.set,
        ...Rec.fromEntries(Arr.map(unstamped, ({ key, at }) => [key, at] as const)),
      },
    });
  }
  const returned: SharedSettings = { settings, flock: stamps.flock ?? null };
  return returned;
});

function reachKeysIn(raw: YamlMap) {
  const held = raw[REACH_SETTING];
  if (held === undefined || !isYamlMap(held)) {
    return [];
  }
  return Arr.flatMap(Rec.toEntries(held), ([workflow, projects]) =>
    isYamlMap(projects)
      ? Arr.map(Rec.toEntries(projects), ([project]) => `${REACH_SETTING}.${workflow}.${project}`)
      : [],
  );
}

export const savedReach = (userDir: string, workflow: string, project: string) =>
  readConfig(userDir).pipe(
    Effect.map((raw) => {
      const value = configValue(raw, reachKey(workflow, project));
      return isString(value) && value !== "" ? value : null;
    }),
    Effect.orElseSucceed(() => null),
  );

export const savedReaches = (userDir: string) =>
  readConfig(userDir).pipe(
    Effect.map((raw) =>
      Arr.flatMap(reachKeysIn(raw), (key) => {
        const value = configValue(raw, key);
        const [, workflow = "", project = ""] = Str.split(key, ".");
        return isString(value) && value !== ""
          ? [{ workflow, project: decodeURIComponent(project), value }]
          : [];
      }),
    ),
    Effect.orElseSucceed(() => []),
  );

export const sharedSettings = (userDir: string) => settingsLocked(userDir, readShared(userDir));

export const standingDirectionOn = (userDir: string) =>
  sharedSettings(userDir).pipe(
    Effect.map(({ settings }) => {
      const held = Arr.findFirst(settings, ({ key }) => key === "standing_direction");
      return Option.match(held, {
        onNone: () => undefined,
        onSome: ({ value, at }) =>
          isString(value) && Str.trim(value) !== "" ? { text: value, at } : undefined,
      });
    }),
  );

export class SettingRefused extends Data.TaggedError("SettingRefused")<{
  readonly reason: string;
}> {}

// WARNING: not a table: a shared setting the board reads, told moved when one is taken.
export const SETTINGS_MOVED = "collie/settings";

// WARNING: refused whole, with why, where any one value is not one its setting takes.
export const takeShared = (
  userDir: string,
  given: ReadonlyArray<SharedSetting>,
  by: string | null,
  now: string,
) =>
  settingsLocked(
    userDir,
    Effect.gen(function* () {
      const parsed = [];
      for (const { key, value, at } of given) {
        const one = parseShared(key, value);
        if ("refused" in one) {
          return yield* new SettingRefused({ reason: one.refused });
        }
        parsed.push({ key, value: one.value, at });
      }
      const before = Arr.map(Rec.toEntries((yield* readSettingsSet(userDir)).set), ([key, at]) => ({
        key,
        at,
      }));
      const { take } = latestEdits(before, parsed, byKey);
      for (const { key, value, at } of take) {
        yield* writeSetting(userDir, key, value, at);
      }
      if (take.length > 0) {
        yield* Reactivity.invalidate([SETTINGS_MOVED]);
      }
      if (by !== null) {
        yield* writeSettingsSet(userDir, {
          ...(yield* readSettingsSet(userDir)),
          flock: { by, at: now },
        });
      }
      return yield* readShared(userDir);
    }),
  );

export const worktreesDirectory = (env: { readonly home: string; readonly userDir: string }) =>
  readConfig(env.userDir).pipe(
    Effect.map((raw) => raw.worktrees_directory),
    Effect.orElseSucceed(() => undefined),
    Effect.map((set) => {
      const dir = isString(set) && set !== "" ? set : WORKTREES_DIRECTORY;
      return pipe_(dir, Str.startsWith("~/")) ? `${env.home}/${pipe_(dir, Str.slice(2))}` : dir;
    }),
  );

export const gitlabHostOf = Effect.fn("Config.gitlabHostOf")(function* (env: {
  readonly raw: Readonly<Record<string, string | undefined>>;
  readonly userDir: string;
}) {
  const given = env.raw["GITLAB_HOST"];
  return given !== undefined && isHostName(given)
    ? given
    : (yield* loadDefaults(env.userDir)).gitlabHost;
});

export function autoCompactWindowAsWritten(value: YamlValue | undefined) {
  if (value === undefined) {
    return FALLBACK_DEFAULTS.claudeAutoCompactWindow;
  }
  return isNumber(value) || isString(value) ? value : stringifyJson(value);
}

const positiveDaysOf = (value: YamlValue | undefined, fallback: number) =>
  isNumber(value) && Number.isSafeInteger(value) && value >= 1 ? value : fallback;

const doneDaysOf = (value: YamlValue | undefined) =>
  positiveDaysOf(value, FALLBACK_DEFAULTS.doneDays);

const roleModelsOf = (value: YamlValue | undefined) => {
  if (isString(value) && Str.trim(value) !== "") {
    const parsed = parseRoleModels(value);
    const returned: Readonly<Record<string, ReadonlyArray<string>>> =
      "refused" in parsed ? {} : parsed.roleModels;
    return returned;
  }
  const decoded = Schema.decodeUnknownOption(Models)(value);
  if (Option.isSome(decoded) && roleModelsProblem(decoded.value) === null) {
    const returned: Readonly<Record<string, ReadonlyArray<string>>> = decoded.value;
    return returned;
  }
  const returned: Readonly<Record<string, ReadonlyArray<string>>> = {};
  return returned;
};

export const loadDefaults = Effect.fn("Config.loadDefaults")(function* (userDir: string) {
  const raw = yield* readConfig(userDir);
  const harness = isString(raw.harness) ? raw.harness : FALLBACK_DEFAULTS.harness;
  const model = isString(raw.model) ? raw.model : FALLBACK_DEFAULTS.model;
  const fallbacks = Option.getOrElse(
    Schema.decodeUnknownOption(StringList)(raw.fallbacks),
    () => [],
  );
  const explicitPool = Schema.decodeUnknownOption(StringList)(
    raw[MODEL_POOL_KEY] ?? (Arr.isArray(raw.models) ? raw.models : undefined),
  );
  const modelPool = Option.getOrElse(explicitPool, () => []);
  const defaults: Defaults = {
    harness,
    model,
    maxIterations: isNumber(raw.max_iterations)
      ? raw.max_iterations
      : FALLBACK_DEFAULTS.maxIterations,
    handoffTimeoutMs: isNumber(raw.handoff_timeout_ms)
      ? raw.handoff_timeout_ms
      : FALLBACK_DEFAULTS.handoffTimeoutMs,
    quietMs: isNumber(raw.quiet_ms) ? raw.quiet_ms : FALLBACK_DEFAULTS.quietMs,
    boardQuietMs: isNumber(raw.board_quiet_ms)
      ? raw.board_quiet_ms
      : FALLBACK_DEFAULTS.boardQuietMs,
    doneDays: doneDaysOf(configValue(raw, "board.done_days")),
    idleCloseMs: isNumber(raw.idle_close_ms) ? raw.idle_close_ms : FALLBACK_DEFAULTS.idleCloseMs,
    worktreeAbandonCleanDays: positiveDaysOf(
      raw.worktree_abandon_clean_days,
      FALLBACK_DEFAULTS.worktreeAbandonCleanDays,
    ),
    worktreeAbandonDirtyDays: positiveDaysOf(
      raw.worktree_abandon_dirty_days,
      FALLBACK_DEFAULTS.worktreeAbandonDirtyDays,
    ),
    // WARNING: only an explicit false turns it off; keep the !== false test.
    runModel: raw.run_model !== false,
    memoryHold: isNumber(raw.memory_hold) ? raw.memory_hold : FALLBACK_DEFAULTS.memoryHold,
    cpuHold:
      raw.cpu_hold === "off" ||
      (isNumber(raw.cpu_hold) && Number.isFinite(raw.cpu_hold) && raw.cpu_hold > 0)
        ? raw.cpu_hold
        : FALLBACK_DEFAULTS.cpuHold,
    checkConcurrency:
      isNumber(raw.check_concurrency) &&
      Number.isSafeInteger(raw.check_concurrency) &&
      raw.check_concurrency >= 1
        ? raw.check_concurrency
        : FALLBACK_DEFAULTS.checkConcurrency,
    compactAtTokens: isNumber(raw.compact_at_tokens)
      ? raw.compact_at_tokens
      : FALLBACK_DEFAULTS.compactAtTokens,
    claudeAutoCompactWindow: autoCompactWindowAsWritten(raw.claude_auto_compact_window),
    models: Option.getOrElse(Schema.decodeUnknownOption(Models)(raw.models), () => ({})),
    modelPool,
    roleModels: roleModelsOf(raw.role_models),
    fallbacks,
    decisionApiKey: isString(raw.decision_api_key)
      ? Str.trim(raw.decision_api_key)
      : FALLBACK_DEFAULTS.decisionApiKey,
    decisionModel:
      isString(raw.decision_model) && Str.trim(raw.decision_model) !== ""
        ? Str.trim(raw.decision_model)
        : FALLBACK_DEFAULTS.decisionModel,
    trust: raw.trust === "auto" || raw.trust === "never" ? raw.trust : FALLBACK_DEFAULTS.trust,
    // WARNING: kept as written, not coerced, since readers would otherwise hide it; validation names it.
    permissions: permissionsAsWritten(raw.permissions) ?? FALLBACK_DEFAULTS.permissions,
    notifications: Option.getOrElse(
      Schema.decodeUnknownOption(Notifications)(raw.notifications),
      () => ({}),
    ),
    // WARNING: only an explicit false turns it off; anything else leaves a human told what happened.
    proactive: raw.proactive !== false,
    gitlabHost:
      isString(raw.gitlab_host) && isHostName(raw.gitlab_host)
        ? raw.gitlab_host
        : FALLBACK_DEFAULTS.gitlabHost,
    agentProfile: isString(raw.agent_profile) ? raw.agent_profile : FALLBACK_DEFAULTS.agentProfile,
  };
  if (isString(raw.effort)) {
    defaults.effort = raw.effort;
  }
  return defaults;
});
