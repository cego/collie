import * as Rec from "effect/Record";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import { Agents, agentsLayer } from "../src/agents";
import { setSetting } from "../src/config";
import {
  DEFAULT_DECISION_ENDPOINT,
  DEFAULT_DECISION_MODEL,
  DecisionTransportError,
  buildDecisionRequest,
  classifyDomain,
  parseDecisionResponse,
} from "../src/decision-classifier";
import type { DecisionTransport, DecisionTransportRequest } from "../src/decision-classifier";
import { currentEnv } from "../src/env";
import { forgeHttpLayer } from "../src/forge/http";
import type { MachineCatalogue } from "../src/harness-choice";
import { Herdr } from "../src/herdr";
import { WORK_DOMAINS } from "../src/settings";
import type { WorkDomain } from "../src/settings";
import { runEffect } from "./support/effect";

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

describe("decision-classifier request shape and response parsing", () => {
  test("builds POST request to Gemini Decisions API with WORK_DOMAINS choices", () => {
    const req = buildDecisionRequest({
      promptSummary: "Optimize PostgreSQL query latency and connection pooling",
      apiKey: "  test-gemini-key  ",
    });
    expect(req.url).toBe(DEFAULT_DECISION_ENDPOINT);
    expect(req.method).toBe("POST");
    expect(req.headers).toEqual({
      "content-type": "application/json",
      "x-goog-api-key": "test-gemini-key",
    });
    expect(req.body.model).toBe(DEFAULT_DECISION_MODEL);
    expect(req.body.choices).toEqual(WORK_DOMAINS);
    expect(req.body.prompt).toContain("Optimize PostgreSQL query latency");
  });

  test("parses valid decision responses and enforces confidence threshold", () => {
    expect(parseDecisionResponse('{"decision":"backend","confidence":0.92}')).toBe("backend");
    expect(parseDecisionResponse('{"choice":"Frontend","confidence":0.6}')).toBe("frontend");
    expect(parseDecisionResponse('{"label":"devops","score":0.85}')).toBe("devops");
    expect(
      parseDecisionResponse('{"candidates":[{"decision":"performance","confidence":0.78}]}'),
    ).toBe("performance");
    expect(parseDecisionResponse('{"decision":"design"}')).toBe("design");

    expect(parseDecisionResponse('{"decision":"backend","confidence":0.59}')).toBe("general");
    expect(parseDecisionResponse('{"decision":"backend","confidence":0.59}', 0.5)).toBe("backend");
    expect(parseDecisionResponse('{"decision":"mobile","confidence":0.99}')).toBe("general");
    expect(parseDecisionResponse("not json")).toBe("general");
    expect(parseDecisionResponse("{}")).toBe("general");
  });
});

describe("classifyDomain transport handling and fail-open behavior", () => {
  test("sends expected request and returns classified domain", () =>
    runEffect(
      Effect.gen(function* () {
        const seen: Array<DecisionTransportRequest> = [];
        const transport: DecisionTransport = (req) => {
          seen.push(req);
          return Effect.succeed({
            status: 200,
            body: '{"decision":"devops","confidence":0.88}',
          });
        };
        const domain = yield* classifyDomain({
          promptSummary: "Update Kubernetes Helm chart and GitLab CI deploy job",
          apiKey: "gem-key-123",
          transport,
        });
        expect(domain).toBe("devops");
        expect(seen).toHaveLength(1);
        expect(seen[0]?.url).toBe(DEFAULT_DECISION_ENDPOINT);
        expect(seen[0]?.headers["x-goog-api-key"]).toBe("gem-key-123");
        expect(seen[0]?.body.model).toBe("gemini-decision-2");
        expect(seen[0]?.body.choices).toEqual(WORK_DOMAINS);
      }),
    ));

  test("skips transport and returns general when apiKey or promptSummary is empty", () =>
    runEffect(
      Effect.gen(function* () {
        let calls = 0;
        const transport: DecisionTransport = () => {
          calls++;
          return Effect.succeed({ status: 200, body: '{"decision":"backend","confidence":0.99}' });
        };
        expect(
          yield* classifyDomain({ promptSummary: "Build API", apiKey: "   ", transport }),
        ).toBe("general");
        expect(yield* classifyDomain({ promptSummary: "   ", apiKey: "gem-key", transport })).toBe(
          "general",
        );
        expect(calls).toBe(0);
      }),
    ));

  test("fails open to general on transport errors, HTTP errors, low confidence, and timeouts", () =>
    runEffect(
      Effect.gen(function* () {
        const networkError: DecisionTransport = () =>
          Effect.fail(new DecisionTransportError({ reason: "ECONNREFUSED" }));
        expect(
          yield* classifyDomain({
            promptSummary: "Build GraphQL resolver",
            apiKey: "gem-key",
            transport: networkError,
          }),
        ).toBe("general");

        const http500: DecisionTransport = () =>
          Effect.succeed({ status: 500, body: '{"error":"internal"}' });
        expect(
          yield* classifyDomain({
            promptSummary: "Build GraphQL resolver",
            apiKey: "gem-key",
            transport: http500,
          }),
        ).toBe("general");

        const lowConfidence: DecisionTransport = () =>
          Effect.succeed({ status: 200, body: '{"decision":"frontend","confidence":0.35}' });
        expect(
          yield* classifyDomain({
            promptSummary: "Tweak button layout",
            apiKey: "gem-key",
            transport: lowConfidence,
          }),
        ).toBe("general");

        const hanging: DecisionTransport = () => Effect.never;
        expect(
          yield* classifyDomain({
            promptSummary: "Build API",
            apiKey: "gem-key",
            timeoutMs: 25,
            transport: hanging,
          }),
        ).toBe("general");
      }),
    ));
});

describe("Agents.choose integration with Gemini Decision 2 fallback classifier", () => {
  const writeFixture = (files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-decision-repo-" });
      for (const [rel, content] of Rec.toEntries(files)) {
        const full = path.join(dir, rel);
        yield* fs.makeDirectory(path.dirname(full), { recursive: true });
        yield* fs.writeFileString(full, content);
      }
      return dir;
    });

  const chooseWithClassifier = (options: {
    readonly files: Readonly<Record<string, string>>;
    readonly envKey?: string;
    readonly configKey?: string;
    readonly configModel?: string;
    readonly domain?: WorkDomain;
    readonly promptSummary?: string;
    readonly transport: DecisionTransport;
    readonly timeoutMs?: number;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repoDir = yield* writeFixture(options.files);
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-decision-choose-" });
      const baseEnv = yield* currentEnv.pipe(Effect.orDie);
      const userDir = `${dir}/user`;
      if (options.configKey !== undefined) {
        yield* setSetting(userDir, "decision_api_key", options.configKey, "2026-10-08T08:00:00Z");
      }
      if (options.configModel !== undefined) {
        yield* setSetting(userDir, "decision_model", options.configModel, "2026-10-08T08:00:01Z");
      }
      const raw: Record<string, string> =
        options.envKey === undefined ? {} : { GEMINI_API_KEY: options.envKey };
      const env = {
        ...baseEnv,
        home: dir,
        userDir,
        stateDir: `${dir}/state`,
        raw,
      };
      const layer = agentsLayer({
        dir: env.stateDir,
        env,
        herdr: new Herdr(env),
        harness: "claude",
        model: "opus",
        permissions: "auto",
        compactAtTokens: 150_000,
        modelPool: FULL_POOL,
        fallbacks: Effect.succeed([]),
        readings: Effect.succeed([]),
        catalogue: Effect.succeed(liveCatalogue),
        decisionTransport: options.transport,
        decisionTimeoutMs: options.timeoutMs,
      });
      const agents = yield* Agents.pipe(Effect.provide(layer));
      return yield* agents.choose([], {
        runId: "run-1",
        operation: "build",
        role: "implementer",
        cwd: repoDir,
        domain: options.domain,
        promptSummary: options.promptSummary,
      });
    }).pipe(Effect.provide(forgeHttpLayer));

  test("classifies ambiguous monorepo work when GEMINI_API_KEY and promptSummary are present", () =>
    runEffect(
      Effect.gen(function* () {
        const seen: Array<DecisionTransportRequest> = [];
        const transport: DecisionTransport = (req) => {
          seen.push(req);
          return Effect.succeed({
            status: 200,
            body: '{"decision":"backend","confidence":0.91}',
          });
        };
        const chosen = yield* chooseWithClassifier({
          files: { "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
          envKey: "env-gemini-key",
          promptSummary: "Add rate limiting middleware to the gRPC server",
          transport,
        });
        expect(seen).toHaveLength(1);
        expect(chosen).toMatchObject({
          harness: "antigravity",
          model: "gemini-4-neon-medium",
          effort: "medium",
          routing: { role: "implementer", domain: "backend", source: "auto" },
        });
      }),
    ));

  test("uses decision_api_key and decision_model from config when env var is unset", () =>
    runEffect(
      Effect.gen(function* () {
        const seen: Array<DecisionTransportRequest> = [];
        const transport: DecisionTransport = (req) => {
          seen.push(req);
          return Effect.succeed({
            status: 200,
            body: '{"decision":"frontend","confidence":0.95}',
          });
        };
        const chosen = yield* chooseWithClassifier({
          files: { "README.md": "# mono\n" },
          configKey: "cfg-gemini-key",
          configModel: "gemini-decision-2-fast",
          promptSummary: "Redesign the Nuxt checkout drawer animations",
          transport,
        });
        expect(seen).toHaveLength(1);
        expect(seen[0]?.headers["x-goog-api-key"]).toBe("cfg-gemini-key");
        expect(seen[0]?.body.model).toBe("gemini-decision-2-fast");
        expect(chosen).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
          routing: { role: "implementer", domain: "frontend", source: "auto" },
        });
      }),
    ));

  test("does not invoke classifier when explicit domain, non-general repo, missing key, or missing summary", () =>
    runEffect(
      Effect.gen(function* () {
        let calls = 0;
        const transport: DecisionTransport = () => {
          calls++;
          return Effect.succeed({ status: 200, body: '{"decision":"devops","confidence":0.99}' });
        };

        const explicit = yield* chooseWithClassifier({
          files: { "README.md": "# empty\n" },
          envKey: "gem-key",
          domain: "frontend",
          promptSummary: "Add terraform module",
          transport,
        });
        expect(explicit.routing?.domain).toBe("frontend");

        const detectedRepo = yield* chooseWithClassifier({
          files: { "go.mod": "module example.com/api\n" },
          envKey: "gem-key",
          promptSummary: "Add terraform module",
          transport,
        });
        expect(detectedRepo.routing?.domain).toBe("backend");

        const noKey = yield* chooseWithClassifier({
          files: { "README.md": "# empty\n" },
          promptSummary: "Add terraform module",
          transport,
        });
        expect(noKey.routing?.domain).toBe("general");

        const noSummary = yield* chooseWithClassifier({
          files: { "README.md": "# empty\n" },
          envKey: "gem-key",
          transport,
        });
        expect(noSummary.routing?.domain).toBe("general");

        expect(calls).toBe(0);
      }),
    ));

  test("fails open to general inside Agents.choose when transport errors or times out", () =>
    runEffect(
      Effect.gen(function* () {
        const chosen = yield* chooseWithClassifier({
          files: { "README.md": "# empty\n" },
          envKey: "gem-key",
          promptSummary: "Migrate Kubernetes ingress",
          transport: () => Effect.fail(new DecisionTransportError({ reason: "offline" })),
        });
        expect(chosen).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
          routing: { role: "implementer", domain: "general", source: "auto" },
        });
      }),
    ));
});
