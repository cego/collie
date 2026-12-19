import * as Cache from "effect/Cache";
import * as Str from "effect/String";
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import {
  LONG_CACHE_TTL,
  SHORT_CACHE_TTL,
  mergeCacheTtlPolicies,
  readCacheTtlConfig,
  resolveCacheTtlTier,
  warmWindowOf,
} from "./cache-ttl-model";
import type { CacheTtlPolicy, CacheTtlRole } from "./cache-ttl-model";
import { FALLBACK_DEFAULTS, loadDefaults } from "./config";
import type { PluginEnv } from "./env";
import { envValues, parseProfile, roleProfile } from "./profile";
import { isJsonObject, isString } from "./schema";
import type { JsonObject } from "./schema";
import { observedCacheTtlOf } from "./usage-ledger-model";
import type { CacheTelemetrySample } from "./usage-ledger-model";

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

export type EffectiveCacheTtlSource = "telemetry" | "config" | "fallback";

export interface EffectiveCacheTtl {
  readonly ttl: Duration.Duration;
  readonly warmWindow: Duration.Duration;
  readonly source: EffectiveCacheTtlSource;
}

export interface EffectiveCacheTtlInput {
  readonly harness: string;
  readonly role: CacheTtlRole;
  readonly policy: CacheTtlPolicy;
  readonly operatorEnv: Readonly<Record<string, string | undefined>>;
  readonly profileEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeSettings?: JsonObject;
  readonly opencodeSettings?: JsonObject;
  readonly observedTtl?: Duration.Duration | null;
  readonly telemetry?: ReadonlyArray<CacheTelemetrySample>;
}

const isTruthyFlag = (value: string | undefined) => {
  if (value === undefined) {
    return false;
  }
  const normalized = Str.toLowerCase(Str.trim(value));
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

const parseTtlLiteral = (value: Schema.Json | undefined) => {
  if (!isString(value)) {
    return null;
  }
  const normalized = Str.toLowerCase(Str.trim(value));
  if (normalized === "1h" || normalized === "long") {
    return LONG_CACHE_TTL;
  }
  if (normalized === "5m" || normalized === "short") {
    return SHORT_CACHE_TTL;
  }
  return null;
};

const opencodeCacheTtl = (settings: JsonObject | undefined) => {
  if (settings === undefined) {
    return null;
  }
  const provider = isJsonObject(settings.provider) ? settings.provider : undefined;
  const anthropic =
    provider !== undefined && isJsonObject(provider.anthropic) ? provider.anthropic : undefined;
  const options =
    anthropic !== undefined && isJsonObject(anthropic.options) ? anthropic.options : undefined;
  const cacheControl =
    options !== undefined && isJsonObject(options.cacheControl) ? options.cacheControl : undefined;
  return parseTtlLiteral(cacheControl?.ttl);
};

export function resolveEffectiveCacheTtl(input: EffectiveCacheTtlInput) {
  const fromObserved =
    input.observedTtl ??
    (input.telemetry !== undefined && input.telemetry.length > 0
      ? observedCacheTtlOf(input.telemetry)
      : null);
  if (fromObserved !== null) {
    const returned: EffectiveCacheTtl = {
      ttl: fromObserved,
      warmWindow: warmWindowOf(fromObserved),
      source: "telemetry",
    };
    return returned;
  }

  const forced5m =
    isTruthyFlag(input.profileEnv.FORCE_PROMPT_CACHING_5M) ||
    isTruthyFlag(input.operatorEnv.FORCE_PROMPT_CACHING_5M);

  if (input.harness === "claude") {
    if (forced5m) {
      const returned: EffectiveCacheTtl = {
        ttl: SHORT_CACHE_TTL,
        warmWindow: warmWindowOf(SHORT_CACHE_TTL),
        source: "config",
      };
      return returned;
    }
    const explicit =
      parseTtlLiteral(input.profileEnv.CLAUDE_CODE_PROMPT_CACHE_TTL) ??
      parseTtlLiteral(input.operatorEnv.CLAUDE_CODE_PROMPT_CACHE_TTL) ??
      parseTtlLiteral(input.claudeSettings?.promptCacheTtl);
    const ttl =
      explicit ??
      (resolveCacheTtlTier(input.policy, input.role, "claude") === "long"
        ? LONG_CACHE_TTL
        : SHORT_CACHE_TTL);
    const returned: EffectiveCacheTtl = {
      ttl,
      warmWindow: warmWindowOf(ttl),
      source: "config",
    };
    return returned;
  }

  if (input.harness === "pi") {
    const explicit =
      parseTtlLiteral(input.profileEnv.PI_CACHE_RETENTION) ??
      parseTtlLiteral(input.operatorEnv.PI_CACHE_RETENTION);
    const ttl =
      explicit ??
      (resolveCacheTtlTier(input.policy, input.role, "pi") === "long"
        ? LONG_CACHE_TTL
        : SHORT_CACHE_TTL);
    const returned: EffectiveCacheTtl = {
      ttl,
      warmWindow: warmWindowOf(ttl),
      source: "config",
    };
    return returned;
  }

  if (input.harness === "opencode") {
    if (forced5m) {
      const returned: EffectiveCacheTtl = {
        ttl: SHORT_CACHE_TTL,
        warmWindow: warmWindowOf(SHORT_CACHE_TTL),
        source: "config",
      };
      return returned;
    }
    const explicit = opencodeCacheTtl(input.opencodeSettings);
    const ttl =
      explicit ??
      (resolveCacheTtlTier(input.policy, input.role, "opencode") === "long"
        ? LONG_CACHE_TTL
        : SHORT_CACHE_TTL);
    const returned: EffectiveCacheTtl = {
      ttl,
      warmWindow: warmWindowOf(ttl),
      source: "config",
    };
    return returned;
  }

  const returned: EffectiveCacheTtl = {
    ttl: SHORT_CACHE_TTL,
    warmWindow: warmWindowOf(SHORT_CACHE_TTL),
    source: "fallback",
  };
  return returned;
}

export interface CacheTtlKey {
  readonly id: string;
  readonly harness: string;
  readonly role: CacheTtlRole;
}

export interface CacheTtlResolverApi {
  readonly resolve: (key: CacheTtlKey) => Effect.Effect<EffectiveCacheTtl>;
  readonly invalidate: (key: CacheTtlKey) => Effect.Effect<void>;
  readonly invalidateAll: Effect.Effect<void>;
}

export class CacheTtlResolver extends Context.Service<CacheTtlResolver, CacheTtlResolverApi>()(
  "collie/CacheTtlResolver",
) {}

const encodeCacheKey = (key: CacheTtlKey) => `${key.id}\0${key.harness}\0${key.role}`;

const decodeCacheKey = (encoded: string) => {
  const [id, harness = "", role = "run"] = Str.split(encoded, "\0");
  const typedRole: CacheTtlRole =
    role === "pm" || role === "task_chat" || role === "helper" ? role : "run";
  const key: CacheTtlKey = { id, harness, role: typedRole };
  return key;
};

export const makeCacheTtlResolver = Effect.fn("CacheTtl.makeResolver")(function* (
  lookup: (key: CacheTtlKey) => Effect.Effect<EffectiveCacheTtlInput>,
  opts?: { readonly capacity?: number; readonly entryTtl?: Duration.Input },
) {
  const cache = yield* Cache.make({
    capacity: opts?.capacity ?? 256,
    timeToLive: opts?.entryTtl ?? Duration.seconds(30),
    lookup: (encoded: string) =>
      Effect.map(lookup(decodeCacheKey(encoded)), resolveEffectiveCacheTtl),
  });
  const api: CacheTtlResolverApi = {
    resolve: (key) => Cache.get(cache, encodeCacheKey(key)),
    invalidate: (key) => Cache.invalidate(cache, encodeCacheKey(key)),
    invalidateAll: Cache.invalidateAll(cache),
  };
  return api;
});

export const cacheTtlResolverLayer = (
  lookup: (key: CacheTtlKey) => Effect.Effect<EffectiveCacheTtlInput>,
  opts?: { readonly capacity?: number; readonly entryTtl?: Duration.Input },
) => Layer.effect(CacheTtlResolver)(makeCacheTtlResolver(lookup, opts));

export const readOperatorClaudeSettings = Effect.fn("CacheTtl.readOperatorClaudeSettings")(
  function* (env: PluginEnv) {
    const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    if (Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
      const empty: JsonObject = {};
      return empty;
    }
    const dir = env.raw["CLAUDE_CONFIG_DIR"] ?? pathOpt.value.join(env.home, ".claude");
    const file = pathOpt.value.join(dir, "settings.json");
    const text = yield* fsOpt.value.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    if (text === "") {
      const empty: JsonObject = {};
      return empty;
    }
    const decoded = decodeJsonObject(text);
    const returned: JsonObject = Option.isSome(decoded) ? decoded.value : {};
    return returned;
  },
);

export const readOperatorOpencodeSettings = (env: PluginEnv) => {
  const raw = env.raw.OPENCODE_CONFIG_CONTENT;
  if (raw === undefined || Str.trim(raw) === "") {
    return undefined;
  }
  const decoded = decodeJsonObject(raw);
  const returned: JsonObject | undefined = Option.isSome(decoded) ? decoded.value : undefined;
  return returned;
};

export interface RoleProfileCacheInputs {
  readonly profileEnv: Readonly<Record<string, string>>;
  readonly claudeOverlay: JsonObject;
}

export const readRoleProfileCacheInputs = Effect.fn("CacheTtl.readRoleProfileInputs")(function* (
  env: PluginEnv,
  agentProfileRaw: string,
  profileRole: string,
) {
  const parsed = parseProfile(agentProfileRaw);
  if ("refused" in parsed) {
    const empty: RoleProfileCacheInputs = { profileEnv: {}, claudeOverlay: {} };
    return empty;
  }
  const role = roleProfile(parsed.profile, profileRole);
  const hasFs = Option.isSome(yield* Effect.serviceOption(FileSystem.FileSystem));
  const profileEnv =
    hasFs && role.env !== undefined
      ? yield* envValues(role.env, env.home).pipe(Effect.orElseSucceed(() => ({})))
      : {};
  const claudeOverlay: JsonObject =
    role.claude !== undefined && isJsonObject(role.claude) ? role.claude : {};
  const returned: RoleProfileCacheInputs = { profileEnv, claudeOverlay };
  return returned;
});

export const resolveRoleCacheTtlInput = Effect.fn("CacheTtl.resolveRoleInput")(function* (opts: {
  readonly env: PluginEnv;
  readonly harness: string;
  readonly role: CacheTtlRole;
  readonly observedTtl: Duration.Duration | null;
}) {
  const hasFs = Option.isSome(yield* Effect.serviceOption(FileSystem.FileSystem));
  const hasPath = Option.isSome(yield* Effect.serviceOption(Path.Path));
  const defaults =
    hasFs && hasPath
      ? yield* loadDefaults(opts.env.userDir).pipe(Effect.orElseSucceed(() => FALLBACK_DEFAULTS))
      : FALLBACK_DEFAULTS;
  const policy = mergeCacheTtlPolicies(defaults.cacheTtl, yield* readCacheTtlConfig);
  const profileRole = opts.role === "pm" ? "manager" : opts.role;
  const { profileEnv, claudeOverlay } = yield* readRoleProfileCacheInputs(
    opts.env,
    defaults.agentProfile,
    profileRole,
  );
  const operatorClaude = yield* readOperatorClaudeSettings(opts.env);
  const claudeSettings: JsonObject = { ...operatorClaude, ...claudeOverlay };
  const opencodeSettings = readOperatorOpencodeSettings(opts.env);
  const input: EffectiveCacheTtlInput = {
    harness: opts.harness,
    role: opts.role,
    policy,
    operatorEnv: opts.env.raw,
    profileEnv,
    claudeSettings,
    ...(opencodeSettings !== undefined && { opencodeSettings }),
    observedTtl: opts.observedTtl,
  };
  return input;
});

export const hostCacheTtlResolverLayer = (opts: {
  readonly env: PluginEnv;
  readonly observedTtlFor: (
    key: CacheTtlKey,
  ) => Effect.Effect<Duration.Duration | null, never, FileSystem.FileSystem | Path.Path>;
  readonly capacity?: number;
  readonly entryTtl?: Duration.Input;
}) =>
  Layer.effect(CacheTtlResolver)(
    Effect.gen(function* () {
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      return yield* makeCacheTtlResolver(
        (key) =>
          Effect.gen(function* () {
            const observedTtl = yield* opts.observedTtlFor(key);
            return yield* resolveRoleCacheTtlInput({
              env: opts.env,
              harness: key.harness,
              role: key.role,
              observedTtl,
            });
          }).pipe(Effect.provide(services)),
        {
          ...(opts.capacity !== undefined && { capacity: opts.capacity }),
          ...(opts.entryTtl !== undefined && { entryTtl: opts.entryTtl }),
        },
      );
    }),
  );
