import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { Agents, agentsLayer } from "../src/agents";
import { currentEnv } from "../src/env";
import { forgeHttpLayer } from "../src/forge/http";
import { ceilingIn } from "../src/harness";
import type { MachineCatalogue } from "../src/harness-choice";
import { Herdr } from "../src/herdr";
import { planRoute, providerOf } from "../src/routing";
import type { WorkflowAgentPreferences } from "../src/sdk";
import type { UsageReading, UsageWindow } from "../src/usage-model";
import architecture from "../workflows/architecture.workflow.ts";
import general from "../workflows/general.workflow.ts";
import heal from "../workflows/heal.workflow.ts";
import implement from "../workflows/implement.workflow.ts";
import investigate from "../workflows/investigate.workflow.ts";
import plan from "../workflows/plan.workflow.ts";
import release from "../workflows/release.workflow.ts";
import renovate from "../workflows/renovate.workflow.ts";
import review from "../workflows/review.workflow.ts";
import { IMPLEMENTER, REVIEWER } from "../workflows/reviewing.ts";
import selfImprove from "../workflows/self-improve.workflow.ts";
import sharedBranch from "../workflows/shared-branch.workflow.ts";
import stage from "../workflows/stage.workflow.ts";
import tuneUp from "../workflows/tune-up.workflow.ts";
import { runEffect } from "./support/effect";

const usageWindow: (usedPercent: number, over?: Partial<UsageWindow>) => UsageWindow = (
  usedPercent,
  over = {},
) => ({
  kind: "session",
  label: "Session",
  model: null,
  usedPercent,
  resetsAt: null,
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

const SHIPPED = [
  { id: "architecture", workflow: architecture, role: "architect", highEffort: true },
  {
    id: "general",
    workflow: general,
    role: "generalist",
    highEffort: false,
    defaultEffort: "medium",
  },
  { id: "heal", workflow: heal, role: "healer", highEffort: true },
  { id: "implement", workflow: implement, role: "implementer", highEffort: false },
  { id: "implement:reviewer", workflow: implement, role: "reviewer", highEffort: true },
  { id: "investigate", workflow: investigate, role: "investigator", highEffort: true },
  { id: "plan", workflow: plan, role: "planner", highEffort: true },
  { id: "release", workflow: release, role: "release", highEffort: false },
  { id: "renovate", workflow: renovate, role: "renovate", highEffort: false },
  { id: "review", workflow: review, role: "reviewer", highEffort: true },
  { id: "review:implementer", workflow: review, role: "implementer", highEffort: false },
  { id: "self-improve", workflow: selfImprove, role: "retrospective", highEffort: true },
  { id: "shared-branch", workflow: sharedBranch, role: "implementer", highEffort: false },
  { id: "stage", workflow: stage, role: "implementer", highEffort: false },
  { id: "tune-up", workflow: tuneUp, role: "tuner", highEffort: true },
  { id: "tune-up:reviewer", workflow: tuneUp, role: "reviewer", highEffort: true },
] as const;

const seatFor = (agents: WorkflowAgentPreferences | undefined, role: string) => {
  const given = agents?.roles?.[role];
  if (given === undefined) {
    return undefined;
  }
  return Arr.isArray<typeof given>(given) ? given[0] : given;
};

const layersFor = (agents: WorkflowAgentPreferences | undefined, role: string) => {
  const seat = seatFor(agents, role);
  return seat === undefined ? [agents] : [agents, ceilingIn(seat)];
};

const chooseFor = (options: {
  readonly agents: WorkflowAgentPreferences | undefined;
  readonly role: string;
  readonly domain?: "frontend" | "design" | "backend" | "devops" | "performance" | "general";
  readonly avoidProvider?: string;
  readonly modelPool?: ReadonlyArray<string>;
  readonly readings?: ReadonlyArray<UsageReading>;
  readonly catalogue?: MachineCatalogue;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-wf-routing-" });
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
      modelPool: options.modelPool ?? [],
      fallbacks: Effect.succeed([]),
      readings: Effect.succeed(options.readings ?? []),
      catalogue: Effect.succeed(options.catalogue ?? liveCatalogue),
    });
    const agents = yield* Agents.pipe(Effect.provide(layer));
    return yield* agents.choose(layersFor(options.agents, options.role), {
      runId: "run-1",
      operation: `op-${options.role}`,
      role: options.role,
      domain: options.domain,
      avoidProvider: options.avoidProvider,
    });
  }).pipe(Effect.provide(forgeHttpLayer));

describe("shipped workflow unpinning", () => {
  test("shared seat constants and shipped workflows do not hardcode harness or model", () => {
    expect(REVIEWER).toEqual({ effort: "high" });
    expect(IMPLEMENTER).toEqual({});

    for (const entry of SHIPPED) {
      const prefs = entry.workflow.agents;
      expect(prefs?.harness).toBeUndefined();
      expect(prefs?.model).toBeUndefined();
      const seat = seatFor(prefs, entry.role);
      expect(seat?.harness).toBeUndefined();
      expect(seat?.model).toBeUndefined();
      if (entry.highEffort) {
        expect(seat?.effort ?? prefs?.effort).toBe("high");
      }
    }
  });

  test("with an empty models pool (Claude-only user), every shipped workflow resolves to claude/opus", () =>
    runEffect(
      Effect.gen(function* () {
        for (const entry of SHIPPED) {
          const chosen = yield* chooseFor({
            agents: entry.workflow.agents,
            role: entry.role,
            modelPool: [],
          });
          expect(chosen.harness).toBe("claude");
          expect(chosen.model).toBe("opus");
          expect(chosen.effort).toBe(
            "defaultEffort" in entry ? entry.defaultEffort : entry.highEffort ? "high" : null,
          );
          expect(chosen.routing).toEqual({
            role: entry.role,
            domain: "general",
            source: "default",
          });
        }
      }),
    ));

  test("with a multi-model pool, shipped workflows route each role to its best-fit model", () =>
    runEffect(
      Effect.gen(function* () {
        const expected: ReadonlyArray<{
          readonly workflow: { readonly agents?: WorkflowAgentPreferences };
          readonly role: string;
          readonly harness: string;
          readonly model: string;
          readonly effort: string | null;
        }> = [
          {
            workflow: architecture,
            role: "architect",
            harness: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
          },
          {
            workflow: investigate,
            role: "investigator",
            harness: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
          },
          {
            workflow: selfImprove,
            role: "retrospective",
            harness: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
          },
          {
            workflow: tuneUp,
            role: "tuner",
            harness: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
          },
          {
            workflow: renovate,
            role: "renovate",
            harness: "antigravity",
            model: "gemini-4-neon-medium",
            effort: "medium",
          },
          {
            workflow: release,
            role: "release",
            harness: "antigravity",
            model: "gemini-4-neon-medium",
            effort: "medium",
          },
          {
            workflow: plan,
            role: "planner",
            harness: "claude",
            model: "opus",
            effort: "high",
          },
          {
            workflow: general,
            role: "generalist",
            harness: "claude",
            model: "opus",
            effort: "medium",
          },
          {
            workflow: implement,
            role: "implementer",
            harness: "claude",
            model: "opus",
            effort: "medium",
          },
          {
            workflow: implement,
            role: "reviewer",
            harness: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
          },
          {
            workflow: review,
            role: "reviewer",
            harness: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
          },
          {
            workflow: heal,
            role: "healer",
            harness: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
          },
          {
            workflow: stage,
            role: "implementer",
            harness: "claude",
            model: "opus",
            effort: "medium",
          },
        ];

        for (const item of expected) {
          const chosen = yield* chooseFor({
            agents: item.workflow.agents,
            role: item.role,
            modelPool: FULL_POOL,
          });
          expect(chosen).toMatchObject({
            harness: item.harness,
            model: item.model,
            effort: item.effort,
            routing: { role: item.role, domain: "general", source: "auto" },
          });
        }

        for (const role of ["renovate", "release"] as const) {
          const routed = planRoute({
            role,
            modelPool: FULL_POOL,
            catalogue: liveCatalogue,
          });
          expect(routed.primary).toEqual({
            harness: "antigravity",
            model: "gemini-4-neon-medium",
            effort: "medium",
          });
          expect(routed.fallbacks).toEqual([
            { harness: "opencode", model: "opencode/deepseek-v4.1-flash", effort: null },
            { harness: "claude", model: "opus", effort: "medium" },
            { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
          ]);
        }

        const renovateExhausted = yield* chooseFor({
          agents: renovate.agents,
          role: "renovate",
          modelPool: FULL_POOL,
          readings: [usageReading("antigravity", [usageWindow(100)])],
        });
        expect(renovateExhausted).toMatchObject({
          harness: "opencode",
          model: "opencode/deepseek-v4.1-flash",
          effort: null,
          from: { harness: "antigravity", model: "gemini-4-neon-medium", effort: "medium" },
        });
      }),
    ));

  test("explicit workflow fork overrides still win over auto-routing", () =>
    runEffect(
      Effect.gen(function* () {
        const forked: WorkflowAgentPreferences = {
          ...implement.agents,
          roles: {
            ...implement.agents?.roles,
            reviewer: { harness: "claude", model: "sonnet", effort: "medium" },
          },
        };
        const chosen = yield* chooseFor({
          agents: forked,
          role: "reviewer",
          modelPool: FULL_POOL,
        });
        expect(chosen).toMatchObject({
          harness: "claude",
          model: "sonnet",
          effort: "medium",
          routing: { role: "reviewer", domain: "general", source: "explicit" },
        });
      }),
    ));
});

describe("cross-vendor reviewer selection and exhaustion fallback", () => {
  test("reviewer deprioritizes builder/planner provider and falls back to same provider only when no other has room", () =>
    runEffect(
      Effect.gen(function* () {
        const afterClaude = yield* chooseFor({
          agents: implement.agents,
          role: "reviewer",
          modelPool: FULL_POOL,
          avoidProvider: providerOf({ harness: "claude", model: "opus" }),
        });
        expect(afterClaude).toMatchObject({
          harness: "codex",
          model: "gpt-6.3-astra",
          effort: "high",
          routing: { role: "reviewer", domain: "general", source: "auto" },
        });

        const afterCodex = yield* chooseFor({
          agents: implement.agents,
          role: "reviewer",
          modelPool: FULL_POOL,
          avoidProvider: providerOf({ harness: "codex", model: "gpt-6.3-astra" }),
        });
        expect(afterCodex).toMatchObject({
          harness: "antigravity",
          model: "gemini-4-neon-high",
          effort: "high",
          routing: { role: "reviewer", domain: "general", source: "auto" },
        });

        const afterCodexAntigravityExhausted = yield* chooseFor({
          agents: implement.agents,
          role: "reviewer",
          modelPool: FULL_POOL,
          avoidProvider: providerOf({ harness: "codex", model: "gpt-6.3-astra" }),
          readings: [usageReading("antigravity", [usageWindow(100)])],
        });
        expect(afterCodexAntigravityExhausted).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "high",
          from: { harness: "antigravity", model: "gemini-4-neon-high", effort: "high" },
        });

        const onlySameProviderHasRoom = yield* chooseFor({
          agents: implement.agents,
          role: "reviewer",
          modelPool: ["claude/opus", "codex"],
          avoidProvider: providerOf({ harness: "codex", model: "gpt-6.3-astra" }),
          readings: [usageReading("claude", [usageWindow(100)])],
        });
        expect(onlySameProviderHasRoom).toMatchObject({
          harness: "codex",
          model: "gpt-6.3-astra",
          effort: "high",
          from: { harness: "claude", model: "opus", effort: "high" },
        });
      }),
    ));
});
