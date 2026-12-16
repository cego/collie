import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { AgentChoiceSchema, Agents, agentsLayer } from "../src/agents";
import { makeCatalogue } from "../src/catalogue";
import { configValue, loadDefaults, readConfig, setSetting } from "../src/config";
import type { MachineCatalogue } from "../src/harness-choice";
import { Herdr } from "../src/herdr";
import {
  defaultEffortForRole,
  inspectRoutes,
  planRoute,
  providerOf,
  resolvePoolEntry,
  routingLines,
} from "../src/routing";
import { epochMs } from "../src/time";
import { roomFor } from "../src/usage-model";
import type { UsageReading, UsageWindow } from "../src/usage-model";
import { fakeSources, serveCatalogue } from "./support/catalogue";
import { exec } from "./support/command";
import { forgeHttpLayer } from "../src/forge/http";
import { currentEnv } from "../src/env";
import { runEffect } from "./support/effect";

const NOW = epochMs("2026-10-08T08:00:00Z");

const usageWindow: (usedPercent: number, over?: Partial<UsageWindow>) => UsageWindow = (
  usedPercent,
  over = {},
) => ({
  kind: "session",
  label: "Session",
  model: null,
  usedPercent,
  resetsAt: "2026-10-08T10:00:00Z",
  reached: false,
  ...over,
});

const usageReading: (
  subscription: UsageReading["subscription"],
  windows: Array<UsageWindow>,
) => UsageReading = (subscription, windows) => ({
  subscription,
  account: "acct",
  accountLabel: null,
  plan: null,
  windows,
  at: "2026-10-08T07:59:00Z",
  source:
    subscription === "claude"
      ? "claude-usage"
      : subscription === "antigravity"
        ? "agy-usage"
        : "codex-app-server",
  problem: null,
});

const liveCatalogue: MachineCatalogue = {
  machine: "dev-box",
  harnesses: [
    {
      harness: "claude",
      table: null,
      entries: [
        { model: "opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { model: "sonnet", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    },
    {
      harness: "codex",
      table: null,
      entries: [
        {
          model: "gpt-6.3-astra",
          efforts: ["low", "medium", "high", "xhigh"],
          isDefault: true,
        },
        { model: "gpt-6.1-sol", efforts: ["low", "medium", "high"] },
      ],
    },
    {
      harness: "antigravity",
      table: null,
      entries: [
        { model: "gemini-4-neon-high", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
        {
          model: "gemini-4-neon-medium",
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        },
        {
          model: "claude-opus-5-5-max",
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      ],
    },
    {
      harness: "opencode",
      table: null,
      entries: [{ model: "opencode/deepseek-v4.1-flash", efforts: [] }],
    },
  ],
};

const FULL_POOL = [
  "claude/opus",
  "codex",
  "antigravity/gemini-4-neon",
  "opencode/deepseek-v4.1-flash",
];

describe("routing config persistence", () => {
  test("models pool coexists cleanly with models.<harness> and role_models", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const userDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-routing-cfg-" });
        yield* setSetting(userDir, "models.claude", ["claude-custom"], "2026-10-08T08:00:00Z");
        yield* setSetting(
          userDir,
          "models",
          ["claude/opus", "antigravity/gemini-4-neon"],
          "2026-10-08T08:00:01Z",
        );
        yield* setSetting(
          userDir,
          "role_models",
          '{"reviewer":["codex","claude/opus"]}',
          "2026-10-08T08:00:03Z",
        );
        const raw = yield* readConfig(userDir);
        expect(configValue(raw, "models.claude")).toEqual(["claude-custom"]);
        expect(configValue(raw, "models")).toEqual(["claude/opus", "antigravity/gemini-4-neon"]);
        const defaults = yield* loadDefaults(userDir);
        expect(defaults.models).toEqual({ claude: ["claude-custom"] });
        expect(defaults.modelPool).toEqual(["claude/opus", "antigravity/gemini-4-neon"]);
        expect(defaults.roleModels).toEqual({ reviewer: ["codex", "claude/opus"] });
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    ));

  test("unifies legacy fallbacks into modelPool on read when models is unset", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const userDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-legacy-fb-" });
        yield* setSetting(
          userDir,
          "fallbacks",
          ["codex", "antigravity/gemini-4-neon"],
          "2026-10-08T08:00:00Z",
        );
        const legacy = yield* loadDefaults(userDir);
        expect(legacy.fallbacks).toEqual(["codex", "antigravity/gemini-4-neon"]);
        expect(legacy.modelPool).toEqual(["claude/opus", "codex", "antigravity/gemini-4-neon"]);

        yield* setSetting(userDir, "models", ["claude/opus", "codex"], "2026-10-08T08:00:01Z");
        const explicit = yield* loadDefaults(userDir);
        expect(explicit.modelPool).toEqual(["claude/opus", "codex"]);
        expect(explicit.fallbacks).toEqual(["codex", "antigravity/gemini-4-neon"]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    ));
});

describe("pure capability routing engine", () => {
  test("empty models pool returns default with no auto-routing override", () => {
    expect(
      planRoute({
        role: "architect",
        modelPool: [],
        catalogue: liveCatalogue,
      }),
    ).toMatchObject({ source: "default", primary: null, fallbacks: [] });
  });

  test("resolves tier-specific antigravity models and role effort defaults from live catalogue", () => {
    expect(defaultEffortForRole("planner")).toBe("high");
    expect(defaultEffortForRole("architect")).toBe("high");
    expect(defaultEffortForRole("reviewer")).toBe("high");
    expect(defaultEffortForRole("investigator")).toBe("high");
    expect(defaultEffortForRole("tuner")).toBe("high");
    expect(defaultEffortForRole("retrospective")).toBe("high");
    expect(defaultEffortForRole("implementer")).toBe("medium");
    expect(defaultEffortForRole("renovate")).toBe("medium");
    expect(defaultEffortForRole("release")).toBe("medium");

    const arch = planRoute({
      role: "architect",
      modelPool: FULL_POOL,
      catalogue: liveCatalogue,
    });
    expect(arch.source).toBe("auto");
    expect(arch.primary).toEqual({
      harness: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
    });
    expect(arch.fallbacks[0]).toEqual({ harness: "claude", model: "opus", effort: "high" });

    const implBackend = planRoute({
      role: "implementer",
      domain: "backend",
      modelPool: FULL_POOL,
      catalogue: liveCatalogue,
    });
    expect(implBackend.primary).toEqual({
      harness: "antigravity",
      model: "gemini-4-neon-medium",
      effort: "medium",
    });

    const implFrontend = planRoute({
      role: "implementer",
      domain: "frontend",
      modelPool: FULL_POOL,
      catalogue: liveCatalogue,
    });
    expect(implFrontend.primary).toEqual({
      harness: "claude",
      model: "opus",
      effort: "medium",
    });

    const implDevops = planRoute({
      role: "implementer",
      domain: "devops",
      modelPool: FULL_POOL,
      catalogue: liveCatalogue,
    });
    expect(implDevops.primary).toEqual({
      harness: "antigravity",
      model: "gemini-4-neon-medium",
      effort: "medium",
    });
    expect(implDevops.fallbacks[0]).toEqual({
      harness: "opencode",
      model: "opencode/deepseek-v4.1-flash",
      effort: null,
    });
  });

  test("omits effort on harnesses that do not support effort such as opencode", () => {
    const resolved = resolvePoolEntry("opencode/deepseek-v4.1-flash", "high", {}, liveCatalogue);
    expect(resolved).toEqual({
      harness: "opencode",
      model: "opencode/deepseek-v4.1-flash",
      effort: null,
    });
    const withoutCatalogue = resolvePoolEntry("opencode/deepseek-v4.1-flash", "high");
    expect(withoutCatalogue).toEqual({
      harness: "opencode",
      model: "opencode/deepseek-v4.1-flash",
      effort: null,
    });
  });

  test("reviewer prefers cross-vendor model when avoidProvider is given", () => {
    const reviewAfterClaude = planRoute({
      role: "reviewer",
      modelPool: FULL_POOL,
      avoidProvider: providerOf({ harness: "claude", model: "opus" }),
      catalogue: liveCatalogue,
    });
    expect(reviewAfterClaude.primary?.harness).toBe("codex");
    expect(Arr.map(reviewAfterClaude.fallbacks, ({ harness }) => harness)).toEqual([
      "antigravity",
      "opencode",
      "claude",
    ]);

    const reviewAfterCodex = planRoute({
      role: "reviewer",
      modelPool: FULL_POOL,
      avoidProvider: providerOf({ harness: "codex", model: "gpt-6.3-astra" }),
      catalogue: liveCatalogue,
    });
    expect(reviewAfterCodex.primary).toEqual({
      harness: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
    });
    expect(Arr.map(reviewAfterCodex.fallbacks, ({ harness }) => harness)).toEqual([
      "claude",
      "opencode",
      "codex",
    ]);

    const catalogueWithPi: MachineCatalogue = {
      ...liveCatalogue,
      harnesses: [
        ...liveCatalogue.harnesses,
        {
          harness: "pi",
          table: null,
          entries: [{ model: "openai-codex/gpt-6.3-astra", efforts: ["medium", "high"] }],
        },
      ],
    };
    const piReviewer = planRoute({
      role: "reviewer",
      modelPool: [
        "claude/opus",
        "pi/openai-codex/gpt-6.3-astra",
        "antigravity/gemini-4-neon",
        "opencode/deepseek-v4.1-flash",
      ],
      avoidProvider: providerOf({ harness: "claude", model: "opus" }),
      catalogue: catalogueWithPi,
    });
    expect(piReviewer.primary).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-6.3-astra",
      effort: "high",
    });
    expect(Arr.map(piReviewer.fallbacks, ({ harness }) => harness)).toEqual([
      "antigravity",
      "opencode",
      "claude",
    ]);
  });

  test("ranks full multi-model pool chains for every role and domain", () => {
    const chainOf = (
      role: string,
      domain?: "frontend" | "design" | "backend" | "devops" | "performance" | "general",
    ) => {
      const planned = planRoute({
        role,
        domain,
        modelPool: FULL_POOL,
        catalogue: liveCatalogue,
      });
      return Arr.map([planned.primary!, ...planned.fallbacks], (one) =>
        one.effort === null
          ? `${one.harness}/${one.model}`
          : `${one.harness}/${one.model}:${one.effort}`,
      );
    };

    const frontendGeneralChain = [
      "claude/opus:medium",
      "opencode/opencode/deepseek-v4.1-flash",
      "antigravity/gemini-4-neon-medium:medium",
      "codex/gpt-6.3-astra:medium",
    ];
    expect(chainOf("implementer", "frontend")).toEqual(frontendGeneralChain);
    expect(chainOf("implementer", "design")).toEqual(frontendGeneralChain);
    expect(chainOf("implementer", "general")).toEqual(frontendGeneralChain);
    expect(chainOf("generalist")).toEqual(frontendGeneralChain);

    expect(chainOf("implementer", "backend")).toEqual([
      "antigravity/gemini-4-neon-medium:medium",
      "claude/opus:medium",
      "opencode/opencode/deepseek-v4.1-flash",
      "codex/gpt-6.3-astra:medium",
    ]);

    const devopsChain = [
      "antigravity/gemini-4-neon-medium:medium",
      "opencode/opencode/deepseek-v4.1-flash",
      "claude/opus:medium",
      "codex/gpt-6.3-astra:medium",
    ];
    expect(chainOf("implementer", "devops")).toEqual(devopsChain);
    expect(chainOf("renovate")).toEqual(devopsChain);
    expect(chainOf("release")).toEqual(devopsChain);
    expect(chainOf("healer")).toEqual(devopsChain);

    const highGeminiChain = [
      "antigravity/gemini-4-neon-high:high",
      "claude/opus:high",
      "opencode/opencode/deepseek-v4.1-flash",
      "codex/gpt-6.3-astra:high",
    ];
    expect(chainOf("implementer", "performance")).toEqual(highGeminiChain);
    expect(chainOf("tuner")).toEqual(highGeminiChain);
    expect(chainOf("architect")).toEqual(highGeminiChain);
    expect(chainOf("investigator")).toEqual(highGeminiChain);
    expect(chainOf("retrospective")).toEqual(highGeminiChain);

    expect(chainOf("planner")).toEqual([
      "claude/opus:high",
      "antigravity/gemini-4-neon-high:high",
      "opencode/opencode/deepseek-v4.1-flash",
      "codex/gpt-6.3-astra:high",
    ]);

    expect(chainOf("reviewer")).toEqual([
      "codex/gpt-6.3-astra:high",
      "antigravity/gemini-4-neon-high:high",
      "claude/opus:high",
      "opencode/opencode/deepseek-v4.1-flash",
    ]);
  });

  test("role_models overrides take precedence over auto-routing, with role:domain beating role", () => {
    const byDomain = planRoute({
      role: "implementer",
      domain: "backend",
      modelPool: FULL_POOL,
      roleModels: {
        implementer: ["claude/sonnet"],
        "implementer:backend": ["codex/gpt-6.1-sol", "claude/opus"],
      },
      catalogue: liveCatalogue,
    });
    expect(byDomain.source).toBe("role-override");
    expect(byDomain.primary).toEqual({
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
    });
    expect(byDomain.fallbacks).toEqual([{ harness: "claude", model: "opus", effort: "medium" }]);

    const byRole = planRoute({
      role: "implementer",
      domain: "frontend",
      modelPool: FULL_POOL,
      roleModels: {
        implementer: ["claude/sonnet"],
        "implementer:backend": ["codex/gpt-6.1-sol"],
      },
      catalogue: liveCatalogue,
    });
    expect(byRole.source).toBe("role-override");
    expect(byRole.primary).toEqual({ harness: "claude", model: "sonnet", effort: "medium" });
  });

  test("inspectRoutes falls back through pool models when primary subscription is exhausted", () => {
    const report = inspectRoutes({
      machine: "dev-box",
      modelPool: FULL_POOL,
      roleModels: {},
      fallbacks: [],
      configured: { harness: "claude", model: "opus" },
      extraModels: {},
      catalogue: liveCatalogue,
      room: roomFor([usageReading("antigravity", [usageWindow(100)])], NOW),
      domain: "backend",
    });
    const impl = Option.getOrUndefined(
      Arr.findFirst(report.routes, (route) => route.role === "implementer"),
    )!;
    expect(impl.primary).toEqual({
      harness: "antigravity",
      model: "gemini-4-neon-medium",
      effort: "medium",
    });
    expect(impl.selected).toEqual({ harness: "claude", model: "opus", effort: "medium" });
    expect(impl.from?.harness).toBe("antigravity");
    expect(impl.why).toContain("session 100%");
    expect(routingLines(report)).toContain("active: claude/opus medium");
  });
});

describe("Agents.choose integration with routing and provenance", () => {
  const chooseWith = (
    hostOptions: {
      readonly modelPool?: ReadonlyArray<string>;
      readonly roleModels?: Readonly<Record<string, ReadonlyArray<string>>>;
      readonly readings?: ReadonlyArray<UsageReading>;
      readonly fallbacks?: ReadonlyArray<string>;
    },
    layers: ReadonlyArray<{
      readonly harness?: string;
      readonly model?: string;
      readonly effort?: string;
    }>,
    work: {
      readonly role: string;
      readonly domain?: "frontend" | "design" | "backend" | "devops" | "performance" | "general";
      readonly avoidProvider?: string;
    },
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-choose-" });
      const baseEnv = yield* currentEnv.pipe(Effect.orDie);
      const env = {
        ...baseEnv,
        home: dir,
        userDir: `${dir}/user`,
        stateDir: `${dir}/state`,
        raw: {},
      };
      const layer = agentsLayer({
        dir: env.stateDir,
        env,
        herdr: new Herdr(env),
        harness: "claude",
        model: "opus",
        permissions: "auto",
        compactAtTokens: 150_000,
        modelPool: hostOptions.modelPool,
        roleModels: hostOptions.roleModels,
        fallbacks: Effect.succeed(hostOptions.fallbacks ?? []),
        readings: Effect.succeed(hostOptions.readings ?? []),
        catalogue: Effect.succeed(liveCatalogue),
      });
      const agents = yield* Agents.pipe(Effect.provide(layer));
      return yield* agents.choose(layers, {
        runId: "run-1",
        operation: "op-1",
        ...work,
      });
    }).pipe(Effect.provide(forgeHttpLayer));

  test("preserves Claude-only default when models is empty and records default provenance", () =>
    runEffect(
      Effect.gen(function* () {
        const chosen = yield* chooseWith({ modelPool: [] }, [], {
          role: "architect",
          domain: "backend",
        });
        expect(chosen.harness).toBe("claude");
        expect(chosen.model).toBe("opus");
        expect(chosen.routing).toEqual({
          role: "architect",
          domain: "backend",
          source: "default",
        });
      }),
    ));

  test("routes automatically with models pool, falls back on exhaustion, and lets explicit overrides win", () =>
    runEffect(
      Effect.gen(function* () {
        const autoChoice = yield* chooseWith({ modelPool: FULL_POOL }, [{ effort: "high" }], {
          role: "architect",
          domain: "backend",
        });
        expect(autoChoice).toMatchObject({
          harness: "antigravity",
          model: "gemini-4-neon-high",
          effort: "high",
          routing: { role: "architect", domain: "backend", source: "auto" },
        });

        const exhaustedFallback = yield* chooseWith(
          {
            modelPool: FULL_POOL,
            readings: [usageReading("antigravity", [usageWindow(100, { resetsAt: null })])],
          },
          [],
          { role: "architect", domain: "backend" },
        );
        expect(exhaustedFallback).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "high",
          from: { harness: "antigravity", model: "gemini-4-neon-high", effort: "high" },
          routing: { role: "architect", domain: "backend", source: "auto" },
        });

        const frontendExhausted = yield* chooseWith(
          {
            modelPool: FULL_POOL,
            readings: [usageReading("claude", [usageWindow(100, { resetsAt: null })])],
          },
          [],
          { role: "implementer", domain: "frontend" },
        );
        expect(frontendExhausted).toMatchObject({
          harness: "opencode",
          model: "opencode/deepseek-v4.1-flash",
          effort: null,
          from: { harness: "claude", model: "opus", effort: "medium" },
          routing: { role: "implementer", domain: "frontend", source: "auto" },
        });

        const explicitOverride = yield* chooseWith(
          { modelPool: FULL_POOL },
          [{ harness: "claude", model: "sonnet", effort: "medium" }],
          { role: "architect", domain: "backend" },
        );
        expect(explicitOverride).toMatchObject({
          harness: "claude",
          model: "sonnet",
          effort: "medium",
          routing: { role: "architect", domain: "backend", source: "explicit" },
        });

        const opencodeOnly = yield* chooseWith(
          { modelPool: ["opencode/deepseek-v4.1-flash"] },
          [{ effort: "high" }],
          { role: "architect", domain: "devops" },
        );
        expect(opencodeOnly).toMatchObject({
          harness: "opencode",
          model: "opencode/deepseek-v4.1-flash",
          effort: null,
          routing: { role: "architect", domain: "devops", source: "auto" },
        });
      }),
    ));

  test("AgentChoiceSchema stays backward-compatible with recorded choices lacking routing", () => {
    const decode = flow(Schema.decodeUnknownResult(AgentChoiceSchema), Result.getOrThrow);
    const legacy = decode({ harness: "claude", model: "opus", effort: "high" });
    expect(legacy.routing).toBeUndefined();
    const routed = decode({
      harness: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
      routing: { role: "architect", domain: "general", source: "auto" },
    });
    expect(routed.routing).toEqual({ role: "architect", domain: "general", source: "auto" });
  });
});

const CliRoutingEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Literal(true),
    data: Schema.Struct({
      machine: Schema.Null,
      models: Schema.Array(Schema.String),
      fallbacks: Schema.Array(Schema.String),
      routes: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          domain: Schema.String,
          source: Schema.String,
          primary: Schema.NullOr(
            Schema.Struct({
              harness: Schema.String,
              model: Schema.String,
              effort: Schema.NullOr(Schema.String),
            }),
          ),
          selected: Schema.NullOr(
            Schema.Struct({
              harness: Schema.String,
              model: Schema.String,
              effort: Schema.NullOr(Schema.String),
            }),
          ),
          chain: Schema.Array(
            Schema.Struct({
              harness: Schema.String,
              model: Schema.String,
              effort: Schema.NullOr(Schema.String),
            }),
          ),
          problem: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  }),
);

const root = new URL("../", import.meta.url).pathname;

describe("collie routing CLI", () => {
  test("--json prints resolved primary and fallback chains using live catalogue and usage", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-routing-cli-" });
        const state = `${dir}/state`;
        const userDir = `${dir}/config`;
        yield* fs.makeDirectory(state, { recursive: true });
        yield* setSetting(
          userDir,
          "models",
          ["claude/opus", "codex", "antigravity/gemini-4-neon", "opencode/deepseek-v4.1-flash"],
          "2026-10-08T08:00:00Z",
        );
        yield* serveCatalogue(
          state,
          yield* makeCatalogue(fakeSources(), Effect.succeed({})),
          [],
          [usageReading("antigravity", [usageWindow(100, { resetsAt: null })])],
        );
        const cli = (...args: ReadonlyArray<string>) =>
          exec([process.execPath, `${root}src/main.ts`, "--json", "routing", ...args], {
            cwd: root,
            env: {
              ...process.env,
              COLLIE_ROOT: root,
              COLLIE_STATE_DIR: state,
              COLLIE_USER_DIR: userDir,
              HOME: dir,
            },
          }).pipe(
            Effect.map(
              (ran) =>
                flow(Schema.decodeResult(CliRoutingEnvelope), Result.getOrThrow)(ran.stdout).data,
            ),
          );

        const all = yield* cli();
        expect(all.models).toEqual([
          "claude/opus",
          "codex",
          "antigravity/gemini-4-neon",
          "opencode/deepseek-v4.1-flash",
        ]);
        const arch = Option.getOrUndefined(
          Arr.findFirst(all.routes, (route) => route.role === "architect"),
        )!;
        expect(arch.source).toBe("auto");
        expect(arch.primary).toEqual({
          harness: "antigravity",
          model: "gemini-4-neon-high",
          effort: "high",
        });
        expect(arch.selected).toEqual({ harness: "claude", model: "opus", effort: "high" });
        expect(Arr.map(arch.chain, ({ harness }) => harness)).toEqual([
          "antigravity",
          "claude",
          "opencode",
          "codex",
        ]);

        const frontend = yield* cli("--domain", "frontend");
        expect(Arr.every(frontend.routes, (route) => route.domain === "frontend")).toBe(true);
        const implFrontend = Option.getOrUndefined(
          Arr.findFirst(frontend.routes, (route) => route.role === "implementer"),
        )!;
        expect(implFrontend.primary).toEqual({
          harness: "claude",
          model: "opus",
          effort: "medium",
        });
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    ));
});
