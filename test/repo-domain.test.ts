import * as Rec from "effect/Record";
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { Agents, agentWork, agentsLayer } from "../src/agents";
import { foundationLayer } from "../src/engine";
import { currentEnv } from "../src/env";
import { forgeHttpLayer } from "../src/forge/http";
import type { MachineCatalogue } from "../src/harness-choice";
import { Herdr } from "../src/herdr";
import { stringifyJson } from "../src/json";
import { readLaunches } from "../src/launches";
import { Store } from "../src/store";
import { movedFactsLayer } from "../src/store-writes";
import { hostDatabase } from "../src/records";
import {
  PROJECT_CONFIG_FILE,
  ProjectConfigError,
  classifyRepoDomain,
  detectRepoDomain,
  readProjectDomain,
} from "../src/repo-domain";
import type { WorkDomain } from "../src/routing";
import type { UsageReading, UsageWindow } from "../src/usage-model";
import { runEffect } from "./support/effect";
import { asRun, enveloped } from "./support/enveloped";
import { Rig } from "./support/recorder";
import { sharedMoves } from "./support/records";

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

const writeFixture = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-repo-domain-" });
    for (const [rel, content] of Rec.toEntries(files)) {
      const full = path.join(dir, rel);
      yield* fs.makeDirectory(path.dirname(full), { recursive: true });
      yield* fs.writeFileString(full, content);
    }
    return dir;
  });

const detectFixture = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const dir = yield* writeFixture(files);
    return yield* detectRepoDomain(dir);
  });

describe("pure classifyRepoDomain", () => {
  test("classifies frontend configs and package dependencies", () => {
    expect(
      classifyRepoDomain({ entries: ["nuxt.config.ts", "Dockerfile", ".gitlab-ci.yml"] }),
    ).toBe("frontend");
    expect(classifyRepoDomain({ entries: ["vite.config.ts", "tailwind.config.js"] })).toBe(
      "frontend",
    );
    expect(classifyRepoDomain({ entries: ["next.config.mjs"] })).toBe("frontend");
    expect(classifyRepoDomain({ entries: ["astro.config.mjs"] })).toBe("frontend");
    expect(classifyRepoDomain({ entries: ["svelte.config.js"] })).toBe("frontend");
    expect(
      classifyRepoDomain({
        entries: ["package.json"],
        packageJson: { dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" } },
      }),
    ).toBe("frontend");
    expect(
      classifyRepoDomain({
        entries: ["package.json"],
        packageJson: { dependencies: { vue: "^3.5.0" } },
      }),
    ).toBe("frontend");
  });

  test("classifies devops and CI/Docker-only repositories", () => {
    expect(classifyRepoDomain({ entries: ["main.tf", "variables.tf", "README.md"] })).toBe(
      "devops",
    );
    expect(classifyRepoDomain({ entries: ["Chart.yaml", "values.yaml"] })).toBe("devops");
    expect(classifyRepoDomain({ entries: ["kustomization.yaml"] })).toBe("devops");
    expect(classifyRepoDomain({ entries: ["ansible.cfg", "playbook.yml"] })).toBe("devops");
    expect(classifyRepoDomain({ entries: ["Dockerfile", ".gitlab-ci.yml"] })).toBe("devops");
    expect(
      classifyRepoDomain({ entries: [".github", "README.md"], hasGithubWorkflows: true }),
    ).toBe("devops");
  });

  test("classifies backend service repositories without frontend markers", () => {
    expect(classifyRepoDomain({ entries: ["go.mod", "Dockerfile", ".gitlab-ci.yml"] })).toBe(
      "backend",
    );
    expect(classifyRepoDomain({ entries: ["Cargo.toml", "src"] })).toBe("backend");
    expect(classifyRepoDomain({ entries: ["composer.json", "artisan"] })).toBe("backend");
    expect(classifyRepoDomain({ entries: ["pyproject.toml", "Dockerfile"] })).toBe("backend");
    expect(classifyRepoDomain({ entries: ["pom.xml"] })).toBe("backend");
    expect(
      classifyRepoDomain({
        entries: ["package.json"],
        packageJson: { dependencies: { fastify: "^5.0.0" } },
      }),
    ).toBe("backend");
  });

  test("classifies mixed, monorepo, and unrecognized repositories as general", () => {
    expect(classifyRepoDomain({ entries: ["go.mod", "vite.config.ts"] })).toBe("general");
    expect(classifyRepoDomain({ entries: ["composer.json", "nuxt.config.ts"] })).toBe("general");
    expect(classifyRepoDomain({ entries: ["go.mod", "main.tf"] })).toBe("general");
    expect(
      classifyRepoDomain({
        entries: ["pyproject.toml", "package.json"],
        packageJson: { dependencies: { react: "^19.0.0" } },
      }),
    ).toBe("general");
    expect(classifyRepoDomain({ entries: ["pnpm-workspace.yaml", "nuxt.config.ts"] })).toBe(
      "general",
    );
    expect(
      classifyRepoDomain({
        entries: ["package.json", "vite.config.ts"],
        packageJson: { workspaces: ["packages/*"], dependencies: { react: "^19.0.0" } },
      }),
    ).toBe("general");
    expect(classifyRepoDomain({ entries: ["README.md", "LICENSE"] })).toBe("general");
    expect(
      classifyRepoDomain({
        entries: ["package.json"],
        packageJson: { dependencies: { effect: "^4.0.0" } },
      }),
    ).toBe("general");
  });
});

describe("temp-directory detectRepoDomain and .collie/project.json override", () => {
  test("detects frontend, backend, devops, mixed, and monorepo fixtures on disk", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* detectFixture({
            "nuxt.config.ts": "export default defineNuxtConfig({})",
            "package.json": '{"dependencies":{"nuxt":"^4.0.0"}}',
            Dockerfile: "FROM oven/bun:1",
          }),
        ).toBe("frontend");

        expect(
          yield* detectFixture({
            "package.json": '{"dependencies":{"react":"^19.0.0","tailwindcss":"^4.0.0"}}',
          }),
        ).toBe("frontend");

        expect(
          yield* detectFixture({
            "go.mod": "module example.com/api\n",
            ".gitlab-ci.yml": "stages: [test]\n",
          }),
        ).toBe("backend");

        expect(
          yield* detectFixture({
            "composer.json": '{"name":"acme/api"}',
            artisan: "#!/usr/bin/env php\n",
          }),
        ).toBe("backend");

        expect(
          yield* detectFixture({
            "main.tf": 'terraform { required_version = ">= 1.9" }\n',
            "variables.tf": "",
          }),
        ).toBe("devops");

        expect(
          yield* detectFixture({
            "Chart.yaml": "apiVersion: v2\nname: web\n",
          }),
        ).toBe("devops");

        expect(
          yield* detectFixture({
            ".github/workflows/ci.yml": "name: ci\n",
          }),
        ).toBe("devops");

        expect(
          yield* detectFixture({
            "go.mod": "module example.com/fullstack\n",
            "vite.config.ts": "export default {}",
          }),
        ).toBe("general");

        expect(
          yield* detectFixture({
            "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
            "apps/web/nuxt.config.ts": "export default {}",
          }),
        ).toBe("general");
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    ));

  test("honors .collie/project.json domain override and rejects invalid values", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const overridden = yield* writeFixture({
          "go.mod": "module example.com/service\n",
          [PROJECT_CONFIG_FILE]: '{"domain":"performance"}',
        });
        expect(yield* readProjectDomain(overridden)).toBe("performance");
        expect(yield* detectRepoDomain(overridden)).toBe("performance");

        const noDomainKey = yield* writeFixture({
          "go.mod": "module example.com/service\n",
          [PROJECT_CONFIG_FILE]: '{"name":"service"}',
        });
        expect(yield* readProjectDomain(noDomainKey)).toBeNull();
        expect(yield* detectRepoDomain(noDomainKey)).toBe("backend");

        const invalidDomain = yield* writeFixture({
          "go.mod": "module example.com/service\n",
          [PROJECT_CONFIG_FILE]: '{"domain":"mobile"}',
        });
        const badDomain = yield* detectRepoDomain(invalidDomain).pipe(Effect.result);
        expect(badDomain._tag).toBe("Failure");
        if (badDomain._tag === "Failure") {
          expect(badDomain.failure).toBeInstanceOf(ProjectConfigError);
          expect(badDomain.failure.message).toContain(PROJECT_CONFIG_FILE);
          expect(badDomain.failure.message).toContain('invalid domain "mobile"');
          expect(badDomain.failure.message).toContain("frontend");
        }

        const malformedJson = yield* writeFixture({
          [PROJECT_CONFIG_FILE]: "{not json",
        });
        const badJson = yield* detectRepoDomain(malformedJson).pipe(Effect.result);
        expect(badJson._tag).toBe("Failure");
        if (badJson._tag === "Failure") {
          expect(badJson.failure).toBeInstanceOf(ProjectConfigError);
          expect(badJson.failure.message).toContain(PROJECT_CONFIG_FILE);
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    ));
});

describe("Agents.choose and agentWork repository domain routing", () => {
  const chooseInRepo = (
    files: Readonly<Record<string, string>>,
    work: {
      readonly role: string;
      readonly domain?: WorkDomain;
    },
    readings: ReadonlyArray<UsageReading> = [],
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repoDir = yield* writeFixture(files);
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-repo-choose-" });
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
        routing: "auto",
        modelPool: FULL_POOL,
        fallbacks: Effect.succeed([]),
        readings: Effect.succeed(readings),
        catalogue: Effect.succeed(liveCatalogue),
      });
      const agents = yield* Agents.pipe(Effect.provide(layer));
      return yield* agents.choose([], {
        runId: "run-1",
        operation: "build",
        cwd: repoDir,
        ...work,
      });
    }).pipe(Effect.provide(forgeHttpLayer));

  test("routes implementer by repository stack and enforces explicit > project > inferred precedence", () =>
    runEffect(
      Effect.gen(function* () {
        const frontend = yield* chooseInRepo(
          { "nuxt.config.ts": "export default defineNuxtConfig({})" },
          { role: "implementer" },
        );
        expect(frontend).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
          routing: { role: "implementer", domain: "frontend", source: "auto" },
        });

        const backend = yield* chooseInRepo(
          { "go.mod": "module example.com/api\n" },
          { role: "implementer" },
        );
        expect(backend).toMatchObject({
          harness: "antigravity",
          model: "gemini-4-neon-medium",
          effort: "medium",
          routing: { role: "implementer", domain: "backend", source: "auto" },
        });

        const devopsFallback = yield* chooseInRepo(
          { "main.tf": 'terraform { required_version = ">= 1.9" }\n' },
          { role: "implementer" },
          [usageReading("antigravity", [usageWindow(100, { resetsAt: null })])],
        );
        expect(devopsFallback).toMatchObject({
          harness: "opencode",
          model: "opencode/deepseek-v4.1-flash",
          effort: null,
          from: { harness: "antigravity", model: "gemini-4-neon-medium", effort: "medium" },
          routing: { role: "implementer", domain: "devops", source: "auto" },
        });

        const projectOverride = yield* chooseInRepo(
          {
            "go.mod": "module example.com/api\n",
            [PROJECT_CONFIG_FILE]: '{"domain":"frontend"}',
          },
          { role: "implementer" },
        );
        expect(projectOverride).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
          routing: { role: "implementer", domain: "frontend", source: "auto" },
        });

        const explicitWins = yield* chooseInRepo(
          {
            "go.mod": "module example.com/api\n",
            [PROJECT_CONFIG_FILE]: '{"domain":"devops"}',
          },
          { role: "implementer", domain: "frontend" },
        );
        expect(explicitWins).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
          routing: { role: "implementer", domain: "frontend", source: "auto" },
        });

        const invalidProject = yield* chooseInRepo(
          { [PROJECT_CONFIG_FILE]: '{"domain":"bogus"}' },
          { role: "implementer" },
        ).pipe(Effect.result);
        expect(invalidProject._tag).toBe("Failure");
        if (invalidProject._tag === "Failure") {
          expect(invalidProject.failure.reason).toContain('invalid domain "bogus"');
        }
      }),
    ));

  const scenarios: ReadonlyArray<{
    readonly name: string;
    readonly files: Readonly<Record<string, string>>;
    readonly expectedHarness: string;
    readonly expectedModel: string;
  }> = [
    {
      name: "frontend",
      files: { "nuxt.config.ts": "export default defineNuxtConfig({})" },
      expectedHarness: "claude",
      expectedModel: "opus",
    },
    {
      name: "backend",
      files: { "go.mod": "module example.com/api\n" },
      expectedHarness: "antigravity",
      expectedModel: "gemini-4-neon-medium",
    },
    {
      name: "devops",
      files: { "main.tf": 'terraform { required_version = ">= 1.9" }\n' },
      expectedHarness: "antigravity",
      expectedModel: "gemini-4-neon-medium",
    },
  ];

  test.each(scenarios)(
    "agentWork routes end-to-end from checkout markers in $name repos",
    (scenario) =>
      runEffect(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          yield* rig.startCore();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (const [rel, content] of Rec.toEntries(scenario.files)) {
            const full = path.join(rig.projectDir, rel);
            yield* fs.makeDirectory(path.dirname(full), { recursive: true });
            yield* fs.writeFileString(full, content);
          }
          const dir = rig.stateDir;
          yield* rig.queueOutputs(["ok"]);

          const buildWorkflow = enveloped({
            name: `repo-domain-${scenario.name}`,
            input: {},
            success: Schema.String,
          });
          const body = buildWorkflow.toLayer((payload) =>
            agentWork({
              operation: "build",
              role: "implementer",
              instructions: "Implement the change.",
            }).pipe(asRun(payload, `repo-domain-${scenario.name}`)),
          );
          const writer = yield* Layer.build(
            hostDatabase(dir).pipe(Layer.orDie, Layer.provideMerge(sharedMoves(dir))),
          );
          const runId = `run-${scenario.name}`;
          const launched = yield* Effect.gen(function* () {
            const store = yield* Store;
            yield* store.admit({
              request: `req-${runId}`,
              run: runId,
              workflow: `repo-domain-${scenario.name}`,
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              generation: "g",
              execution: `exec-${runId}`,
              task: null,
              parent: null,
              placing: stringifyJson({ from: rig.projectDir, taskLabel: null }),
            });
            yield* store.place(runId, {
              checkout: stringifyJson({
                cwd: rig.projectDir,
                branch: null,
                workspace: null,
                worktree: null,
              }),
              task: null,
            });
            const output = yield* buildWorkflow.execute({ runId, input: {} });
            expect(output).toBe("ok");
            return yield* readLaunches(runId);
          }).pipe(
            Effect.provide(
              body.pipe(
                Layer.provideMerge(
                  agentsLayer({
                    dir,
                    env: rig.pluginEnv(),
                    herdr: new Herdr(rig.pluginEnv()),
                    harness: "claude",
                    model: "opus",
                    permissions: "auto",
                    compactAtTokens: 0,
                    pollMs: 20,
                    collectMs: 400,
                    readyMs: 1000,
                    routing: "auto",
                    modelPool: FULL_POOL,
                    fallbacks: Effect.succeed([]),
                    readings: Effect.succeed([]),
                    catalogue: Effect.succeed(liveCatalogue),
                    help: () => Effect.succeed(""),
                    version: () => Effect.succeed("2.1.309 (Claude Code)"),
                  }).pipe(Layer.provide(forgeHttpLayer)),
                ),
                Layer.provideMerge(foundationLayer({ dir, writer })),
                Layer.provideMerge(movedFactsLayer),
                Layer.provideMerge(
                  ConfigProvider.layerAdd(
                    ConfigProvider.fromUnknown({ COLLIE_TEST_FAST_SQLITE: "true" }),
                  ),
                ),
              ),
            ),
            Effect.scoped,
          );

          expect(launched).toHaveLength(1);
          expect(launched[0]?.harness).toBe(scenario.expectedHarness);
          expect(launched[0]?.model).toBe(scenario.expectedModel);
        }),
      ),
  );
});
