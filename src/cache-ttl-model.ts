import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Config, Duration, Effect, Option, Schema } from "effect";
import { isJsonObject } from "./schema";
import type { JsonObject } from "./schema";

export const CACHE_TTL_TIERS = ["short", "long"] as const;
export const CacheTtlTier = Schema.Literals(CACHE_TTL_TIERS);
export type CacheTtlTier = typeof CacheTtlTier.Type;

export const CACHE_TTL_ROLES = ["pm", "task_chat", "run", "helper"] as const;
export const CacheTtlRole = Schema.Literals(CACHE_TTL_ROLES);
export type CacheTtlRole = typeof CacheTtlRole.Type;

export const CACHE_TTL_HARNESSES = ["claude", "codex", "opencode", "pi", "antigravity"] as const;
export const CacheTtlHarness = Schema.Literals(CACHE_TTL_HARNESSES);
export type CacheTtlHarness = typeof CacheTtlHarness.Type;

export const CACHE_TTL_ROLE_DEFAULTS: Readonly<Record<CacheTtlRole, CacheTtlTier>> = {
  pm: "long",
  task_chat: "long",
  run: "long",
  helper: "short",
};

export const SHORT_CACHE_TTL = Duration.minutes(5);
export const LONG_CACHE_TTL = Duration.hours(1);
export const WARM_WINDOW_FACTOR = 0.85;

export const CacheTtlPolicy = Schema.Struct({
  default: Schema.optionalKey(CacheTtlTier),
  roles: Schema.optionalKey(Schema.Record(Schema.String, CacheTtlTier)),
  harnesses: Schema.optionalKey(Schema.Record(Schema.String, CacheTtlTier)),
});
export type CacheTtlPolicy = typeof CacheTtlPolicy.Type;

const CacheTtlPolicyJson = Schema.fromJsonString(CacheTtlPolicy);
const decodePolicyJson = Schema.decodeUnknownResult(CacheTtlPolicyJson, {
  onExcessProperty: "error",
});
const decodeTier = Schema.decodeUnknownOption(CacheTtlTier);

const isRole = (value: string): value is CacheTtlRole =>
  Arr.some(CACHE_TTL_ROLES, (one) => one === value);

const isHarness = (value: string): value is CacheTtlHarness =>
  Arr.some(CACHE_TTL_HARNESSES, (one) => one === value);

export function cacheTtlProblem(policy: CacheTtlPolicy) {
  for (const key of Rec.keys(policy.roles ?? {})) {
    const parts = Str.split(key, ":");
    if (parts.length > 2 || !isRole(parts[0] ?? "")) {
      return `"${key}" must be <role> or <role>:<harness> (${Arr.join(CACHE_TTL_ROLES, ", ")})`;
    }
    if (parts.length === 2 && !isHarness(parts[1] ?? "")) {
      return `"${key}" names unknown harness "${parts[1]}" (${Arr.join(CACHE_TTL_HARNESSES, ", ")})`;
    }
  }
  for (const key of Rec.keys(policy.harnesses ?? {})) {
    if (!isHarness(key)) {
      return `harnesses."${key}" names unknown harness (${Arr.join(CACHE_TTL_HARNESSES, ", ")})`;
    }
  }
  return null;
}

export function parseCacheTtl(text: string) {
  const trimmed = Str.trim(text);
  if (trimmed === "") {
    const returned: { readonly policy: CacheTtlPolicy } | { readonly refused: string } = {
      policy: {},
    };
    return returned;
  }
  const shorthand = decodeTier(trimmed);
  if (Option.isSome(shorthand)) {
    const returned: { readonly policy: CacheTtlPolicy } | { readonly refused: string } = {
      policy: { default: shorthand.value },
    };
    return returned;
  }
  const decoded = decodePolicyJson(trimmed);
  if (decoded._tag === "Failure") {
    const returned: { readonly policy: CacheTtlPolicy } | { readonly refused: string } = {
      refused: `cache_ttl must be "short", "long", or a JSON policy object: ${String(decoded.failure)}`,
    };
    return returned;
  }
  const problem = cacheTtlProblem(decoded.success);
  if (problem !== null) {
    const returned: { readonly policy: CacheTtlPolicy } | { readonly refused: string } = {
      refused: `cache_ttl: ${problem}`,
    };
    return returned;
  }
  const returned: { readonly policy: CacheTtlPolicy } | { readonly refused: string } = {
    policy: decoded.success,
  };
  return returned;
}

interface MutableCacheTtlPolicy {
  default?: CacheTtlTier;
  roles?: Record<string, CacheTtlTier>;
  harnesses?: Record<string, CacheTtlTier>;
}

export const mergeCacheTtlPolicies: (
  base: CacheTtlPolicy,
  override: CacheTtlPolicy,
) => CacheTtlPolicy = (base, override) => {
  const merged: MutableCacheTtlPolicy = {};
  const tier = override.default ?? base.default;
  if (tier !== undefined) {
    merged.default = tier;
  }
  if (base.roles !== undefined || override.roles !== undefined) {
    merged.roles = { ...base.roles, ...override.roles };
  }
  if (base.harnesses !== undefined || override.harnesses !== undefined) {
    merged.harnesses = { ...base.harnesses, ...override.harnesses };
  }
  return merged;
};

export const resolveCacheTtlTier: (
  policy: CacheTtlPolicy,
  role: CacheTtlRole,
  harness: string,
) => CacheTtlTier = (policy, role, harness) => {
  const byRoleHarness = policy.roles?.[`${role}:${harness}`];
  if (byRoleHarness !== undefined) {
    return byRoleHarness;
  }
  const byRole = policy.roles?.[role];
  if (byRole !== undefined) {
    return byRole;
  }
  const byHarness = policy.harnesses?.[harness];
  if (byHarness !== undefined) {
    return byHarness;
  }
  if (policy.default !== undefined) {
    return policy.default;
  }
  return CACHE_TTL_ROLE_DEFAULTS[role];
};

export const readCacheTtlConfig = Config.option(Config.String("COLLIE_CACHE_TTL")).pipe(
  Effect.map((raw) => {
    if (Option.isNone(raw)) {
      const empty: CacheTtlPolicy = {};
      return empty;
    }
    const parsed = parseCacheTtl(raw.value);
    const returned: CacheTtlPolicy = "policy" in parsed ? parsed.policy : {};
    return returned;
  }),
  Effect.orElseSucceed(() => {
    const empty: CacheTtlPolicy = {};
    return empty;
  }),
);

export const warmWindowOf = (ttl: Duration.Duration) =>
  Duration.millis(Math.max(0, Math.round(Duration.toMillis(ttl) * WARM_WINDOW_FACTOR)));

export const DEFAULT_SMALL_TRANSCRIPT_BYTES = 32_768;

export const readSmallTranscriptBytesConfig = Config.Number(
  "COLLIE_TASK_CHAT_SMALL_TRANSCRIPT_BYTES",
).pipe(
  Config.withDefault(DEFAULT_SMALL_TRANSCRIPT_BYTES),
  Effect.orElseSucceed(() => DEFAULT_SMALL_TRANSCRIPT_BYTES),
);

export type TaskChatReopenDecision = "resume" | "cold-start";

export function decideTaskChatReopen(opts: {
  readonly idleMs: number;
  readonly warmWindowMs: number;
  readonly transcriptBytes: number | null;
  readonly maxSmallTranscriptBytes?: number;
}) {
  if (opts.transcriptBytes === null) {
    const returned: TaskChatReopenDecision = "cold-start";
    return returned;
  }
  const limit = opts.maxSmallTranscriptBytes ?? DEFAULT_SMALL_TRANSCRIPT_BYTES;
  const returned: TaskChatReopenDecision =
    opts.idleMs < opts.warmWindowMs || opts.transcriptBytes <= limit ? "resume" : "cold-start";
  return returned;
}

const isTruthyFlag = (value: string | undefined) => {
  if (value === undefined) {
    return false;
  }
  const normalized = Str.toLowerCase(Str.trim(value));
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

const nonEmpty = (value: string | undefined) =>
  value !== undefined && Str.trim(value) !== "" ? Str.trim(value) : undefined;

export interface HarnessCacheLaunchInput {
  readonly harness: string;
  readonly tier: CacheTtlTier;
  readonly operatorEnv: Readonly<Record<string, string | undefined>>;
  readonly profileEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeSettings?: JsonObject;
  readonly opencodeSettings?: JsonObject;
}

export interface HarnessCacheLaunchResult {
  readonly env: Readonly<Record<string, string>>;
  readonly claudeSettings: JsonObject;
  readonly opencodeSettings: JsonObject | undefined;
}

export function harnessCacheLaunch(input: HarnessCacheLaunchInput) {
  const forced5m =
    isTruthyFlag(input.operatorEnv.FORCE_PROMPT_CACHING_5M) ||
    isTruthyFlag(input.profileEnv.FORCE_PROMPT_CACHING_5M);
  const ttlLiteral: "5m" | "1h" = input.tier === "long" ? "1h" : "5m";

  if (input.harness === "claude") {
    const explicitEnv =
      nonEmpty(input.profileEnv.CLAUDE_CODE_PROMPT_CACHE_TTL) ??
      nonEmpty(input.operatorEnv.CLAUDE_CODE_PROMPT_CACHE_TTL);
    const explicitSetting = input.claudeSettings?.promptCacheTtl !== undefined;
    if (forced5m || explicitEnv !== undefined || explicitSetting) {
      const returned: HarnessCacheLaunchResult = {
        env: {},
        claudeSettings: {},
        opencodeSettings: input.opencodeSettings,
      };
      return returned;
    }
    const returned: HarnessCacheLaunchResult = {
      env: { CLAUDE_CODE_PROMPT_CACHE_TTL: ttlLiteral },
      claudeSettings: { promptCacheTtl: ttlLiteral },
      opencodeSettings: input.opencodeSettings,
    };
    return returned;
  }

  if (input.harness === "pi") {
    const explicitPi =
      nonEmpty(input.profileEnv.PI_CACHE_RETENTION) ??
      nonEmpty(input.operatorEnv.PI_CACHE_RETENTION);
    const returned: HarnessCacheLaunchResult = {
      env: explicitPi !== undefined ? {} : { PI_CACHE_RETENTION: input.tier },
      claudeSettings: {},
      opencodeSettings: input.opencodeSettings,
    };
    return returned;
  }

  if (input.harness === "opencode") {
    const base = input.opencodeSettings ?? {};
    if (forced5m) {
      const returned: HarnessCacheLaunchResult = {
        env: {},
        claudeSettings: {},
        opencodeSettings: input.opencodeSettings,
      };
      return returned;
    }
    const provider: JsonObject = isJsonObject(base.provider) ? base.provider : {};
    const anthropic: JsonObject = isJsonObject(provider.anthropic) ? provider.anthropic : {};
    const options: JsonObject = isJsonObject(anthropic.options) ? anthropic.options : {};
    const nextSettings: JsonObject =
      options.cacheControl !== undefined
        ? base
        : {
            ...base,
            provider: {
              ...provider,
              anthropic: {
                ...anthropic,
                options: {
                  ...options,
                  cacheControl: { type: "ephemeral", ttl: ttlLiteral },
                },
              },
            },
          };
    const returned: HarnessCacheLaunchResult = {
      env: {},
      claudeSettings: {},
      opencodeSettings: nextSettings,
    };
    return returned;
  }

  const returned: HarnessCacheLaunchResult = {
    env: {},
    claudeSettings: {},
    opencodeSettings: input.opencodeSettings,
  };
  return returned;
}
