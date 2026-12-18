import * as Arr from "effect/Array";
import { isString } from "effect/Predicate";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type { PlatformServices } from "../src/platform";
import { agentWork, agentsLayer } from "../src/agents";
import type { AgentHost, Agents } from "../src/agents";
import { COMPACTION_PORTS } from "../src/compactors";
import { PARKED, PARK_CAUSE, USAGE, evidenceDir, foundationLayer, runDir } from "../src/engine";
import { readMetrics, recoveriesIn } from "../src/metrics";
import { resolveWithRoom } from "../src/harness";
import type { Preferences } from "../src/harness";
import { Herdr } from "../src/herdr";
import { lastUsageReset } from "../src/park-recheck";
import { RunRecords } from "../src/run-records";
import { Host } from "../src/sdk";
import { Store } from "../src/store";
import { epochMs, isoAt } from "../src/time";
import { roomFor } from "../src/usage-model";
import type { UsageReading, UsageWindow } from "../src/usage-model";
import { fastForward, runEffect as runLive } from "./support/effect";
import { asRun, enveloped } from "./support/enveloped";
import { Rig } from "./support/recorder";
import { harnessArgv, overHost } from "./support/records";

const NOW = epochMs("2026-10-08T08:00:00Z");

const makeWindow = (usedPercent: number, over: Partial<UsageWindow> = {}) =>
  ({
    kind: "session",
    label: "Session",
    model: null,
    usedPercent,
    resetsAt: "2026-10-08T10:00:00Z",
    reached: false,
    ...over,
  }) satisfies UsageWindow;

const makeReading = (
  subscription: UsageReading["subscription"],
  windows: ReadonlyArray<UsageWindow>,
  problem: string | null = null,
) =>
  ({
    subscription,
    account: "acct-1",
    accountLabel: null,
    plan: null,
    windows: [...windows],
    at: "2026-10-08T07:59:00Z",
    source: subscription === "claude" ? "claude-usage" : "codex-app-server",
    problem,
  }) satisfies UsageReading;

describe("resolveWithRoom genuine exhaustion semantics", () => {
  const opus: Preferences = { harness: "claude", model: "opus", effort: "high" };

  test("reports earliest resetsAt and candidate chain when every candidate is genuinely exhausted with a future resetsAt", () => {
    const claudeExhausted = makeReading("claude", [
      makeWindow(100, { resetsAt: "2026-10-08T12:00:00Z", reached: true }),
    ]);
    const chatgptExhausted = makeReading("chatgpt", [
      makeWindow(100, { resetsAt: "2026-10-08T09:30:00Z", reached: true }),
    ]);

    const result = resolveWithRoom(
      [opus],
      ["codex"],
      roomFor([claudeExhausted, chatgptExhausted], NOW),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.chosen.exhausted).toEqual({
      resetsAt: "2026-10-08T09:30:00Z",
      account: "chatgpt",
      candidates: [
        { harness: "claude", model: "opus" },
        { harness: "codex", model: "default" },
      ],
    });
  });

  test("does not report exhaustion when a candidate subscription is unreadable", () => {
    const claudeExhausted = makeReading("claude", [
      makeWindow(100, { resetsAt: "2026-10-08T12:00:00Z", reached: true }),
    ]);
    const chatgptUnreadable = makeReading("chatgpt", [], "codex app-server timed out");

    const result = resolveWithRoom(
      [opus],
      ["codex"],
      roomFor([claudeExhausted, chatgptUnreadable], NOW),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.chosen.choice.harness).toBe("codex");
    expect(result.chosen.exhausted).toBeUndefined();
  });

  test("does not report exhaustion when preferred choice is only over a soft upTo ceiling", () => {
    const claudeSoftCeiling = makeReading("claude", [
      makeWindow(85, { resetsAt: "2026-10-08T12:00:00Z", reached: false }),
    ]);
    const chatgptExhausted = makeReading("chatgpt", [
      makeWindow(100, { resetsAt: "2026-10-08T09:30:00Z", reached: true }),
    ]);

    const result = resolveWithRoom(
      [{ ...opus, upTo: 80 }],
      ["codex"],
      roomFor([claudeSoftCeiling, chatgptExhausted], NOW),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.chosen.choice.harness).toBe("claude");
    expect(result.chosen.exhausted).toBeUndefined();
  });

  test("does not report exhaustion when an exhausted candidate has no known resetsAt", () => {
    const claudeUnknownReset = makeReading("claude", [
      makeWindow(100, { resetsAt: null, reached: true }),
    ]);

    const result = resolveWithRoom([opus], [], roomFor([claudeUnknownReset], NOW));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.chosen.exhausted).toBeUndefined();
  });
});

describe("hosted pre-launch usage-reset park", () => {
  const Verdict = Schema.Struct({ note: Schema.String });
  const CLAUDE_HELP = "  --autocompact <auto|tokens>           Auto-compact window size";
  const CODEX_HELP = "  --dangerously-bypass-hook-trust";

  let rig: Rig;
  let dir: string;

  const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices | RunRecords>) =>
    runLive(
      fastForward(Effect.suspend(() => rig.startCore()).pipe(Effect.andThen(effect))).pipe(
        overHost(() => dir),
        Effect.provide(
          ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_TEST_FAST_SQLITE: "true" })),
        ),
      ),
    );

  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        dir = rig.pluginEnv().stateDir;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(rig.projectDir, { recursive: true });
        yield* fs.makeDirectory(rig.userDir, { recursive: true });
        yield* fs.writeFileString(
          `${rig.userDir}/config.json`,
          '{ "compact_at_tokens": 0, "trust": "never" }',
        );
      }),
    ),
  );

  afterEach(() => runLive(rig.close()));

  const hostOf = (over: Partial<AgentHost> = {}) =>
    ({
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
      help: (kind) => Effect.succeed(kind === "codex" ? CODEX_HELP : CLAUDE_HELP),
      version: () => Effect.succeed("2.1.309 (Claude Code)"),
      ports: Struct.omit(COMPACTION_PORTS, ["codex"]),
      ...over,
    }) satisfies AgentHost;

  const oneStep = (workOver: { upTo?: number } = {}) => {
    const workflow = enveloped({
      name: "usage-reset-prelaunch",
      input: {},
      success: Verdict,
    });
    const body = workflow.toLayer((payload) =>
      agentWork({
        operation: "review",
        role: "reviewer",
        instructions: "Review it.",
        input: {},
        output: Verdict,
        ...workOver,
      }).pipe(asRun(payload, "usage-reset-prelaunch")),
    );
    return { workflow, body };
  };

  const runSession = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      WorkflowEngine.WorkflowEngine | Agents | Host | Store | RunRecords | PlatformServices
    >,
    over: Partial<AgentHost> = {},
  ) => {
    const foundation = foundationLayer({ dir });
    const agents = agentsLayer(hostOf(over)).pipe(Layer.provideMerge(foundation));
    return effect.pipe(Effect.provide(agents), Effect.scoped);
  };

  const waitUntil = <E>(
    check: Effect.Effect<boolean, E, RunRecords | PlatformServices>,
    step: "10 millis" | "1 second" = "10 millis",
  ) =>
    Effect.gen(function* () {
      for (let i = 0; i < 600; i++) {
        if (yield* check) {
          return;
        }
        yield* Effect.sleep(step);
      }
      throw new Error("timed out waiting for condition");
    });

  test("parks with usage-reset before spawning or memoizing when every candidate is exhausted, then re-evaluates fresh readings on resume", () =>
    runEffect(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const resetsAt = isoAt(now + 60 * 60_000);
        const laterResetsAt = isoAt(now + 2 * 60 * 60_000);
        let currentReadings: ReadonlyArray<UsageReading> = [
          makeReading("claude", [makeWindow(100, { resetsAt: laterResetsAt, reached: true })]),
          makeReading("chatgpt", [makeWindow(100, { resetsAt, reached: true })]),
        ];

        const { workflow, body } = oneStep();
        yield* rig.queueOutputs([{ note: "after-reset" }]);

        yield* runSession(
          Effect.gen(function* () {
            const store = yield* Store;
            yield* store.admit({
              run: "r-pre",
              request: "req-pre",
              workflow: "usage-reset-prelaunch",
              generation: "g1",
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              execution: "exec-pre",
              task: null,
              parent: null,
            });
            const fiber = yield* Effect.forkChild(
              workflow.execute({ runId: "r-pre", input: {} }).pipe(Effect.provide(body)),
            );
            yield* waitUntil(
              RunRecords.use((r) => r.control(PARK_CAUSE, "r-pre")).pipe(
                Effect.map((cause) => cause === "usage-reset"),
              ),
            );
            yield* Fiber.interrupt(fiber);
          }),
          {
            fallbacks: Effect.succeed(["codex"]),
            readings: Effect.sync(() => currentReadings),
          },
        );

        const records = yield* RunRecords;
        expect(yield* records.control(PARK_CAUSE, "r-pre")).toBe("usage-reset");
        expect(yield* records.control(PARKED, "r-pre")).not.toBeNull();
        expect(yield* records.control(USAGE, "r-pre")).toContain(resetsAt);
        const callsBefore = yield* rig.calls();
        expect(Arr.filter(callsBefore, (c) => c.cmd === "terminal.run")).toHaveLength(0);
        const recorded = yield* lastUsageReset(runDir(dir, "r-pre"));
        expect(recorded).toEqual({
          resetsAt,
          account: "chatgpt",
          candidates: [
            { harness: "claude", model: "opus" },
            { harness: "codex", model: "default" },
          ],
        });

        currentReadings = [
          makeReading("claude", [makeWindow(100, { resetsAt: laterResetsAt, reached: true })]),
          makeReading("chatgpt", [makeWindow(10, { resetsAt, reached: false })]),
        ];

        const result = yield* runSession(
          Effect.gen(function* () {
            const host = yield* Host;
            yield* host.parked("r-pre", null);
            const engine = yield* WorkflowEngine.WorkflowEngine;
            const payload = { runId: "r-pre", input: {} };
            yield* engine.resume(workflow, yield* workflow.executionId(payload));
            return yield* workflow.execute(payload).pipe(Effect.provide(body));
          }),
          {
            fallbacks: Effect.succeed(["codex"]),
            readings: Effect.sync(() => currentReadings),
          },
        );
        expect(yield* records.control(PARKED, "r-pre")).toBeNull();
        expect(yield* records.control(USAGE, "r-pre")).toBeNull();
        expect(result).toEqual({ note: "after-reset" });
        const callsAfter = yield* rig.calls();
        const harnesses = Arr.filterMap(callsAfter, (call) => {
          const argv = call.params?.argv;
          return call.cmd === "terminal.run" && Arr.isArray(argv)
            ? Result.succeed(harnessArgv(Arr.filter(argv, isString))[0])
            : Result.failVoid;
        });
        expect(harnesses).toEqual(["codex"]);
      }),
    ));

  test("proceeds without parking when preferred choice is only over a soft upTo ceiling", () =>
    runEffect(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const resetsAt = isoAt(now + 60 * 60_000);
        const readings: ReadonlyArray<UsageReading> = [
          makeReading("claude", [makeWindow(85, { resetsAt, reached: false })]),
        ];
        const { workflow, body } = oneStep({ upTo: 80 });
        yield* rig.queueOutputs([{ note: "soft-ceiling-ran" }]);

        const result = yield* runSession(
          Effect.gen(function* () {
            const store = yield* Store;
            yield* store.admit({
              run: "r-soft",
              request: "req-soft",
              workflow: "usage-reset-prelaunch",
              generation: "g1",
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              execution: "exec-soft",
              task: null,
              parent: null,
            });
            return yield* workflow
              .execute({ runId: "r-soft", input: {} })
              .pipe(Effect.provide(body));
          }),
          {
            fallbacks: Effect.succeed([]),
            readings: Effect.succeed(readings),
          },
        );
        expect(result).toEqual({ note: "soft-ceiling-ran" });
        const records = yield* RunRecords;
        expect(yield* records.control(PARK_CAUSE, "r-soft")).toBeNull();
      }),
    ));

  test("running agent hitting RanOut with no fallback room transitions immediately to usage-reset park with .usage-wait and never escalates to idle-budget or Heal", () =>
    runEffect(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const resetsAt = isoAt(now + 60 * 60_000);
        let currentReadings: ReadonlyArray<UsageReading> = [
          makeReading("claude", [makeWindow(10, { resetsAt, reached: false })]),
        ];

        const { workflow, body } = oneStep();
        yield* rig.queueOutputs([null, { note: "resumed-after-mid-work-reset" }]);

        yield* runSession(
          Effect.gen(function* () {
            const store = yield* Store;
            yield* store.admit({
              run: "r-mid",
              request: "req-mid",
              workflow: "usage-reset-prelaunch",
              generation: "g1",
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              execution: "exec-mid",
              task: null,
              parent: null,
            });
            const fiber = yield* Effect.forkChild(
              workflow.execute({ runId: "r-mid", input: {} }).pipe(Effect.provide(body)),
            );
            yield* waitUntil(
              rig
                .calls()
                .pipe(Effect.map((calls) => Arr.some(calls, (c) => c.cmd === "terminal.run"))),
            );
            currentReadings = [
              makeReading("claude", [makeWindow(100, { resetsAt, reached: true })]),
            ];
            yield* waitUntil(
              RunRecords.use((r) => r.control(PARKED, "r-mid")).pipe(
                Effect.map((parked) => parked !== null),
              ),
              "1 second",
            );
            yield* Fiber.interrupt(fiber);
          }),
          {
            fallbacks: Effect.succeed([]),
            readings: Effect.sync(() => currentReadings),
            collectMs: 20 * 60_000,
          },
        );

        const records = yield* RunRecords;
        expect(yield* records.control(PARK_CAUSE, "r-mid")).toBe("usage-reset");
        expect(yield* records.control(USAGE, "r-mid")).toContain(resetsAt);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${dir}/agents/r-mid/review.usage-wait`)).toBe(true);
        expect(yield* lastUsageReset(runDir(dir, "r-mid"))).toEqual({
          resetsAt,
          account: "claude",
          candidates: [{ harness: "claude", model: "opus" }],
        });
        const metrics = yield* readMetrics(evidenceDir(dir, "r-mid"));
        expect(Arr.filter(recoveriesIn(metrics), (line) => line.action === "healed")).toHaveLength(
          0,
        );
      }),
    ));
});
