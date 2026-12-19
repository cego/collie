import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Duration, Effect, FileSystem, Layer, Path } from "effect";
import * as TestClock from "effect/testing/TestClock";
import {
  CACHE_TTL_ROLE_DEFAULTS,
  decideTaskChatReopen,
  harnessCacheLaunch,
  parseCacheTtl,
  readCacheTtlConfig,
  resolveCacheTtlTier,
  warmWindowOf,
} from "../src/cache-ttl-model";
import {
  cacheTtlResolverLayer,
  makeCacheTtlResolver,
  resolveEffectiveCacheTtl,
} from "../src/cache-ttl";
import { taskChatLaunch, taskChatTranscriptFile } from "../src/chat";
import { OPENCODE_USAGE } from "../src/compactors";
import { stringifyJson } from "../src/json";
import { managerWarmWindowMs } from "../src/manager-wake";
import { parseSetting, settingOf } from "../src/settings";
import { epochMs } from "../src/time";
import { observedCacheTtlOf, readSource } from "../src/usage-ledger-model";
import { runEffect } from "./support/effect";

describe("cache_ttl policy model and setting", () => {
  test("defaults long-lived roles to long and helper runs to short", () => {
    expect(CACHE_TTL_ROLE_DEFAULTS).toEqual({
      pm: "long",
      task_chat: "long",
      run: "long",
      helper: "short",
    });
    expect(resolveCacheTtlTier({}, "pm", "claude")).toBe("long");
    expect(resolveCacheTtlTier({}, "task_chat", "claude")).toBe("long");
    expect(resolveCacheTtlTier({}, "run", "opencode")).toBe("long");
    expect(resolveCacheTtlTier({}, "helper", "claude")).toBe("short");
  });

  test("resolves policy precedence: role:harness > role > harness > default > built-in", () => {
    const parsed = parseCacheTtl(
      stringifyJson({
        default: "short",
        harnesses: { claude: "long" },
        roles: {
          run: "short",
          "run:claude": "long",
          helper: "long",
        },
      }),
    );
    expect("policy" in parsed).toBe(true);
    if (!("policy" in parsed)) {
      return;
    }
    expect(resolveCacheTtlTier(parsed.policy, "run", "claude")).toBe("long");
    expect(resolveCacheTtlTier(parsed.policy, "run", "pi")).toBe("short");
    expect(resolveCacheTtlTier(parsed.policy, "pm", "claude")).toBe("long");
    expect(resolveCacheTtlTier(parsed.policy, "pm", "pi")).toBe("short");
    expect(resolveCacheTtlTier(parsed.policy, "helper", "pi")).toBe("long");
  });

  test("registers cache_ttl setting and rejects invalid roles, harnesses, or tiers", () => {
    expect(settingOf("cache_ttl")?.kind).toBe("json");
    expect(
      parseSetting("cache_ttl", stringifyJson({ roles: { helper: "short", pm: "long" } })),
    ).toEqual({ value: stringifyJson({ roles: { helper: "short", pm: "long" } }) });
    expect("refused" in parseSetting("cache_ttl", stringifyJson({ default: "2h" }))).toBe(true);
    expect(
      "refused" in parseSetting("cache_ttl", stringifyJson({ roles: { unknown: "long" } })),
    ).toBe(true);
    expect(
      "refused" in parseSetting("cache_ttl", stringifyJson({ harnesses: { bogus: "short" } })),
    ).toBe(true);
  });

  test("reads COLLIE_CACHE_TTL via Effect Config as shorthand tier or JSON policy", () =>
    runEffect(
      Effect.gen(function* () {
        const shorthand = yield* readCacheTtlConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_CACHE_TTL: "short" })),
          ),
        );
        expect(shorthand).toEqual({ default: "short" });

        const json = yield* readCacheTtlConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                COLLIE_CACHE_TTL: stringifyJson({
                  roles: { run: "short" },
                  harnesses: { pi: "long" },
                }),
              }),
            ),
          ),
        );
        expect(json).toEqual({ roles: { run: "short" }, harnesses: { pi: "long" } });
      }),
    ));
});

describe("harness cache_ttl launch mapping", () => {
  test("maps long and short tiers to Claude env and settings without clobbering operator overrides", () => {
    const longClaude = harnessCacheLaunch({
      harness: "claude",
      tier: "long",
      operatorEnv: {},
      profileEnv: {},
    });
    expect(longClaude.env).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" });
    expect(longClaude.claudeSettings).toEqual({ promptCacheTtl: "1h" });

    const shortClaude = harnessCacheLaunch({
      harness: "claude",
      tier: "short",
      operatorEnv: {},
      profileEnv: {},
    });
    expect(shortClaude.env).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
    expect(shortClaude.claudeSettings).toEqual({ promptCacheTtl: "5m" });

    const forced5m = harnessCacheLaunch({
      harness: "claude",
      tier: "long",
      operatorEnv: { FORCE_PROMPT_CACHING_5M: "1" },
      profileEnv: {},
    });
    expect(forced5m.env).toEqual({});
    expect(forced5m.claudeSettings).toEqual({});

    const explicitEnv = harnessCacheLaunch({
      harness: "claude",
      tier: "long",
      operatorEnv: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
      profileEnv: {},
    });
    expect(explicitEnv.env).toEqual({});
    expect(explicitEnv.claudeSettings).toEqual({});

    const explicitSetting = harnessCacheLaunch({
      harness: "claude",
      tier: "long",
      operatorEnv: {},
      profileEnv: {},
      claudeSettings: { promptCacheTtl: "5m" },
    });
    expect(explicitSetting.env).toEqual({});
    expect(explicitSetting.claudeSettings).toEqual({});
  });

  test("maps Pi and OpenCode cache config while preserving Codex and Antigravity defaults", () => {
    const piLong = harnessCacheLaunch({
      harness: "pi",
      tier: "long",
      operatorEnv: {},
      profileEnv: {},
    });
    expect(piLong.env).toEqual({ PI_CACHE_RETENTION: "long" });

    const piOverridden = harnessCacheLaunch({
      harness: "pi",
      tier: "long",
      operatorEnv: {},
      profileEnv: { PI_CACHE_RETENTION: "short" },
    });
    expect(piOverridden.env).toEqual({});

    const piResolved = resolveEffectiveCacheTtl({
      harness: "pi",
      role: "pm",
      policy: {},
      operatorEnv: { PI_CACHE_RETENTION: "short" },
      profileEnv: {},
      observedTtl: null,
    });
    expect(piResolved.ttl).toEqual(Duration.minutes(5));
    expect(piResolved.source).toBe("config");

    const ocLong = harnessCacheLaunch({
      harness: "opencode",
      tier: "long",
      operatorEnv: {},
      profileEnv: {},
      opencodeSettings: { model: "anthropic/claude-opus-4-6" },
    });
    expect(ocLong.opencodeSettings).toEqual({
      model: "anthropic/claude-opus-4-6",
      provider: {
        anthropic: {
          options: {
            cacheControl: { type: "ephemeral", ttl: "1h" },
          },
        },
      },
    });

    const ocOverridden = harnessCacheLaunch({
      harness: "opencode",
      tier: "long",
      operatorEnv: {},
      profileEnv: {},
      opencodeSettings: {
        provider: {
          anthropic: {
            options: {
              cacheControl: { type: "ephemeral", ttl: "5m" },
            },
          },
        },
      },
    });
    expect(ocOverridden.opencodeSettings).toEqual({
      provider: {
        anthropic: {
          options: {
            cacheControl: { type: "ephemeral", ttl: "5m" },
          },
        },
      },
    });

    expect(
      harnessCacheLaunch({ harness: "codex", tier: "long", operatorEnv: {}, profileEnv: {} }),
    ).toEqual({ env: {}, claudeSettings: {}, opencodeSettings: undefined });
    expect(
      harnessCacheLaunch({ harness: "antigravity", tier: "long", operatorEnv: {}, profileEnv: {} }),
    ).toEqual({ env: {}, claudeSettings: {}, opencodeSettings: undefined });
  });
});

describe("usage ledger ephemeral 1h and 5m cache telemetry", () => {
  test("parses Anthropic cache_creation ephemeral_1h_input_tokens and ephemeral_5m_input_tokens in Claude transcripts", () => {
    const claudeJsonl = Arr.join(
      [
        stringifyJson({
          type: "assistant",
          timestamp: "2026-12-18T10:00:00.000Z",
          sessionId: "sess-1",
          message: {
            id: "msg-5m",
            model: "claude-opus-4-6",
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 5000,
              cache_creation: {
                ephemeral_5m_input_tokens: 5000,
                ephemeral_1h_input_tokens: 0,
              },
              output_tokens: 80,
            },
          },
        }),
        stringifyJson({
          type: "assistant",
          timestamp: "2026-12-18T10:02:00.000Z",
          sessionId: "sess-1",
          message: {
            id: "msg-1h",
            model: "claude-opus-4-6",
            usage: {
              input_tokens: 90,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 12_000,
              cache_creation: {
                ephemeral_5m_input_tokens: 0,
                ephemeral_1h_input_tokens: 12_000,
              },
              output_tokens: 140,
            },
          },
        }),
      ],
      "\n",
    );

    const reading = readSource(
      { path: "/tmp/sess-1.jsonl", format: "claude", parent: null },
      claudeJsonl,
    );
    expect(reading.requests).toHaveLength(2);
    expect(reading.requests[0]?.cacheCreation5m).toBe(5000);
    expect(reading.requests[0]?.cacheCreation1h).toBe(0);
    expect(reading.requests[1]?.cacheCreation5m).toBe(0);
    expect(reading.requests[1]?.cacheCreation1h).toBe(12_000);
    expect(observedCacheTtlOf([reading.requests[0]!])).toEqual(Duration.minutes(5));
    expect(observedCacheTtlOf(reading.requests)).toEqual(Duration.hours(1));
  });

  test("infers 1h observed TTL from a verified cache hit after a >5m idle gap when explicit fields are absent", () => {
    const requests = [
      {
        at: epochMs("2026-12-18T10:00:00.000Z"),
        cacheRead: 0,
        cacheCreation: 10_000,
        cacheCreation5m: null,
        cacheCreation1h: null,
      },
      {
        at: epochMs("2026-12-18T10:12:00.000Z"),
        cacheRead: 9800,
        cacheCreation: 200,
        cacheCreation5m: null,
        cacheCreation1h: null,
      },
    ];
    expect(observedCacheTtlOf(requests)).toEqual(Duration.hours(1));
  });
});

describe("effectiveCacheTtl resolver", () => {
  test("resolves in strict priority order: observed telemetry > configured settings/env > 5m fallback", () => {
    const observedWins = resolveEffectiveCacheTtl({
      harness: "claude",
      role: "pm",
      policy: { roles: { pm: "long" } },
      operatorEnv: { FORCE_PROMPT_CACHING_5M: "1" },
      profileEnv: {},
      observedTtl: Duration.hours(1),
    });
    expect(observedWins).toEqual({
      ttl: Duration.hours(1),
      warmWindow: Duration.millis(Math.round(3_600_000 * 0.85)),
      source: "telemetry",
    });

    const envOverrideWinsOverPolicy = resolveEffectiveCacheTtl({
      harness: "claude",
      role: "pm",
      policy: { roles: { pm: "long" } },
      operatorEnv: { FORCE_PROMPT_CACHING_5M: "1" },
      profileEnv: {},
      observedTtl: null,
    });
    expect(envOverrideWinsOverPolicy).toEqual({
      ttl: Duration.minutes(5),
      warmWindow: warmWindowOf(Duration.minutes(5)),
      source: "config",
    });

    const configuredPolicy = resolveEffectiveCacheTtl({
      harness: "claude",
      role: "pm",
      policy: {},
      operatorEnv: {},
      profileEnv: {},
      observedTtl: null,
    });
    expect(configuredPolicy.ttl).toEqual(Duration.hours(1));
    expect(configuredPolicy.source).toBe("config");

    const helperShort = resolveEffectiveCacheTtl({
      harness: "claude",
      role: "helper",
      policy: {},
      operatorEnv: {},
      profileEnv: {},
      observedTtl: null,
    });
    expect(helperShort.ttl).toEqual(Duration.minutes(5));
    expect(helperShort.source).toBe("config");

    const codexFallback = resolveEffectiveCacheTtl({
      harness: "codex",
      role: "pm",
      policy: {},
      operatorEnv: {},
      profileEnv: {},
      observedTtl: null,
    });
    expect(codexFallback.ttl).toEqual(Duration.minutes(5));
    expect(codexFallback.source).toBe("fallback");
  });

  test("memoizes resolved TTL with Effect Cache and expires deterministically under TestClock", () =>
    runEffect(
      Effect.gen(function* () {
        let lookups = 0;
        const resolver = yield* makeCacheTtlResolver(
          (key) =>
            Effect.sync(() => {
              lookups += 1;
              return {
                harness: key.harness,
                role: key.role,
                policy: {},
                operatorEnv: {},
                profileEnv: {},
                observedTtl: lookups === 1 ? Duration.minutes(5) : Duration.hours(1),
              };
            }),
          { entryTtl: Duration.seconds(30) },
        );
        const first = yield* resolver.resolve({ id: "pm:p1", harness: "claude", role: "pm" });
        const cached = yield* resolver.resolve({ id: "pm:p1", harness: "claude", role: "pm" });
        expect(first.ttl).toEqual(Duration.minutes(5));
        expect(cached.ttl).toEqual(Duration.minutes(5));
        expect(lookups).toBe(1);

        yield* TestClock.adjust(Duration.seconds(31));
        const refreshed = yield* resolver.resolve({ id: "pm:p1", harness: "claude", role: "pm" });
        expect(refreshed.ttl).toEqual(Duration.hours(1));
        expect(lookups).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
    ));
});

describe("dynamic 0.85x warm window for Manager wakes", () => {
  test("uses 0.85 * effectiveCacheTtl by default and honors explicit COLLIE_MANAGER_WARM override", () =>
    runEffect(
      Effect.gen(function* () {
        const fakeEnv = {
          pluginRoot: "/tmp",
          home: "/tmp",
          collieDir: "/tmp",
          userDir: "/tmp/nonexistent-collie-user-dir",
          claudeManagedDir: "/tmp",
          stateDir: "/tmp/nonexistent-collie-state-dir",
          gitlabLogin: null,
          githubLogin: null,
          cwd: "/tmp",
          cwdExplicit: false,
          raw: {},
        };
        const claudePmWarm = yield* managerWarmWindowMs(fakeEnv, "project-claude", {
          terminal: "collie-manager-project-claude",
          project: "project-claude",
          harness: "claude",
          model: "opus",
          effort: "high",
          status: "idle",
        }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))));
        expect(claudePmWarm).toBe(Math.round(60 * 60 * 1000 * 0.85));

        const codexPmWarm = yield* managerWarmWindowMs(fakeEnv, "project-codex", {
          terminal: "collie-manager-project-codex",
          project: "project-codex",
          harness: "codex",
          model: "gpt-5.4",
          effort: "high",
          status: "idle",
        }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))));
        expect(codexPmWarm).toBe(Math.round(5 * 60 * 1000 * 0.85));

        const envOverridden = yield* managerWarmWindowMs(fakeEnv, "project-claude", {
          terminal: "collie-manager-project-claude",
          project: "project-claude",
          harness: "claude",
          model: "opus",
          effort: "high",
          status: "idle",
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_MANAGER_WARM: "2 minutes" })),
          ),
        );
        expect(envOverridden).toBe(2 * 60 * 1000);

        let resolverCalls = 0;
        const fromResolverLayer = cacheTtlResolverLayer((key) =>
          Effect.sync(() => {
            resolverCalls += 1;
            return {
              harness: key.harness,
              role: key.role,
              policy: {},
              operatorEnv: {},
              profileEnv: { FORCE_PROMPT_CACHING_5M: "1" },
              observedTtl: null,
            };
          }),
        );
        const viaResolver = yield* Effect.gen(function* () {
          const first = yield* managerWarmWindowMs(fakeEnv, "project-cached", {
            terminal: "collie-manager-project-cached",
            project: "project-cached",
            harness: "claude",
            model: "opus",
            effort: "high",
            status: "idle",
          });
          const second = yield* managerWarmWindowMs(fakeEnv, "project-cached", {
            terminal: "collie-manager-project-cached",
            project: "project-cached",
            harness: "claude",
            model: "opus",
            effort: "high",
            status: "idle",
          });
          return { first, second };
        }).pipe(
          Effect.provide(
            Layer.merge(fromResolverLayer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          ),
        );
        expect(viaResolver.first).toBe(Math.round(5 * 60 * 1000 * 0.85));
        expect(viaResolver.second).toBe(Math.round(5 * 60 * 1000 * 0.85));
        expect(resolverCalls).toBe(1);
      }),
    ));
});

describe("Pi Task chat transcript discovery", () => {
  test("finds Pi <timestamp>_<uuid>.jsonl session files", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pi-transcript-" });
        const piAgentDir = path.join(tmp, "pi-agent");
        const cwd = "/work/repo";
        const sessionDir = path.join(piAgentDir, "sessions", "--work-repo--");
        yield* fs.makeDirectory(sessionDir, { recursive: true });
        const expected = path.join(sessionDir, "2026-10-19T06-41-08-134Z_sess-uuid-42.jsonl");
        yield* fs.writeFileString(expected, "{}\n");

        const found = yield* taskChatTranscriptFile(
          {
            pluginRoot: tmp,
            home: tmp,
            collieDir: tmp,
            userDir: tmp,
            claudeManagedDir: tmp,
            stateDir: tmp,
            gitlabLogin: null,
            githubLogin: null,
            cwd,
            cwdExplicit: false,
            raw: { PI_CODING_AGENT_DIR: piAgentDir },
          },
          "task-pi",
          {
            harness: "pi",
            model: "claude-opus-4-6",
            session: "sess-uuid-42",
            cwd,
            lastActiveAt: "2026-12-18T10:00:00.000Z",
          },
        );
        expect(found).toEqual({ path: expected, format: "pi" });
      }).pipe(Effect.scoped),
    ));

  test("wires OpenCode usage plugin and points taskChatTranscriptFile at opencode-usage.jsonl", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-transcript-" });
        const userDir = path.join(tmp, "user");
        const stateDir = path.join(tmp, "state");
        yield* fs.makeDirectory(userDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(userDir, "config.json"),
          stringifyJson({ chat_harness: "opencode" }),
        );
        const env = {
          pluginRoot: tmp,
          home: tmp,
          collieDir: tmp,
          userDir,
          claudeManagedDir: tmp,
          stateDir,
          gitlabLogin: null,
          githubLogin: null,
          cwd: tmp,
          cwdExplicit: false,
          raw: {},
        };
        const launched = yield* taskChatLaunch({
          env,
          task: "task-oc",
          context: "OpenCode Task chat context",
          checkout: tmp,
        });
        const expectedUsage = path.join(stateDir, "task-chats", "task-oc", OPENCODE_USAGE);
        const pluginDir = path.join(stateDir, "task-chats", "task-oc", "collie-plugin");
        const pluginIndex = yield* fs
          .readFileString(path.join(pluginDir, "index.js"))
          .pipe(Effect.orElseSucceed(() => ""));
        expect(pluginIndex).toContain(expectedUsage);
        expect(launched.serverEnv.OPENCODE_CONFIG_CONTENT ?? "").toContain(pluginDir);

        const found = yield* taskChatTranscriptFile(env, "task-oc", {
          harness: "opencode",
          model: "anthropic/claude-opus-4-6",
          session: launched.session,
          cwd: tmp,
          lastActiveAt: "2026-12-18T10:00:00.000Z",
        });
        expect(found).toEqual({ path: expectedUsage, format: "opencode" });
      }).pipe(Effect.scoped),
    ));
});

describe("closed Task chat resume vs cold-start decision", () => {
  test("resumes when idle time is within 0.85 * effectiveCacheTtl even if transcript is large", () => {
    const warm1h = Duration.toMillis(warmWindowOf(Duration.hours(1)));
    expect(
      decideTaskChatReopen({
        idleMs: 30 * 60 * 1000,
        warmWindowMs: warm1h,
        transcriptBytes: 250_000,
      }),
    ).toBe("resume");
  });

  test("resumes when past warm window if transcript is small", () => {
    const warm5m = Duration.toMillis(warmWindowOf(Duration.minutes(5)));
    expect(
      decideTaskChatReopen({
        idleMs: 20 * 60 * 1000,
        warmWindowMs: warm5m,
        transcriptBytes: 8000,
      }),
    ).toBe("resume");
  });

  test("cold-starts fresh when past warm window and transcript is large", () => {
    const warm5m = Duration.toMillis(warmWindowOf(Duration.minutes(5)));
    expect(
      decideTaskChatReopen({
        idleMs: 20 * 60 * 1000,
        warmWindowMs: warm5m,
        transcriptBytes: 120_000,
      }),
    ).toBe("cold-start");
  });

  test("cold-starts fresh when transcript is missing even if idle time is within warm window", () => {
    const warm1h = Duration.toMillis(warmWindowOf(Duration.hours(1)));
    expect(
      decideTaskChatReopen({
        idleMs: 1000,
        warmWindowMs: warm1h,
        transcriptBytes: null,
      }),
    ).toBe("cold-start");
  });
});
