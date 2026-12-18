import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, Fiber, FileSystem, Layer, Schedule, Schema } from "effect";
import { Herdr, HerdrError } from "../src/herdr";
import { isString } from "../src/schema";
import { foundationLayer, PARKED } from "../src/engine";
import { RunRecords } from "../src/run-records";
import {
  agentWork,
  agentsLayer,
  isTransientProviderStop,
  transientStopBackoffMs,
} from "../src/agents";
import type { AgentHost } from "../src/agents";
import { writeConfigValue } from "../src/config";
import { Rig } from "./support/recorder";
import { asRun, enveloped } from "./support/enveloped";
import { runEffect as runLive } from "./support/effect";
import { overHost } from "./support/records";

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  note: Schema.String,
});

let rig: Rig;
let dir: string;
const runEffect = <A, E>(effect: Parameters<typeof runLive<A, E>>[0]) =>
  runLive(effect.pipe(overHost(() => dir)));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
      const fs = yield* FileSystem.FileSystem;
      dir = `${rig.root}/host`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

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
    collectMs: 5000,
    stopMs: 200,
    patience: { firstMs: 10, maxMs: 20, forMs: 200 },
    ...over,
  }) satisfies AgentHost;

test("isTransientProviderStop matches 5xx/overload errors and excludes 403/auth errors", () => {
  for (const msg of [
    "API Error: 529 overloaded_error",
    "503 Service Unavailable",
    "HTTP 500 Internal Server Error",
    "502 Bad Gateway",
    "504 Gateway Timeout",
    "Overloaded: please try again later",
    "temporarily unavailable due to capacity",
  ]) {
    expect(isTransientProviderStop(msg)).toBe(true);
  }
  for (const msg of [
    "403 Forbidden",
    "HTTP 403: authentication_error",
    "unauthorized: invalid_api_key",
    "401 Unauthorized — login required",
    "400 Invalid prompt: flagged by policy",
    "syntax error on line 500",
  ]) {
    expect(isTransientProviderStop(msg)).toBe(false);
  }
});

test("transientStopBackoffMs scales with pollMs and attempt and caps at 10_000ms", () => {
  expect(transientStopBackoffMs(50, 1, 0)).toBe(100);
  expect(transientStopBackoffMs(50, 2, 0)).toBe(200);
  expect(transientStopBackoffMs(50, 1, 500)).toBe(500);
  expect(transientStopBackoffMs(10_000, 1, 0)).toBe(10_000);
  expect(transientStopBackoffMs(50, 1, 50_000)).toBe(10_000);
});

test("transient reminder delivery failure is retried before parking output-absent", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([null, { verdict: "clean", note: "recovered after retry" }]);
      let reminderAttempts = 0;
      class FlakyReminderHerdr extends Herdr {
        override agentPrompt(
          target: string,
          text: string,
          handing?: Parameters<Herdr["agentPrompt"]>[2],
        ) {
          if (Str.includes("Your turn ended without writing")(text)) {
            reminderAttempts += 1;
            if (reminderAttempts === 1) {
              return Effect.fail(
                new HerdrError({
                  message: "transient refusal",
                  detail: "terminal momentarily busy",
                  answered: true,
                }),
              );
            }
          }
          return super.agentPrompt(target, text, handing);
        }
      }
      const wf = enveloped({ name: "retry-reminder", input: {}, success: Verdict });
      const body = wf.toLayer((payload) =>
        agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the diff.",
          output: Verdict,
        }).pipe(asRun(payload)),
      );
      const layer = body.pipe(
        Layer.provideMerge(agentsLayer(hostOf({ herdr: new FlakyReminderHerdr(rig.pluginEnv()) }))),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      const result = yield* wf
        .execute({ runId: "r-remind-retry", input: {} })
        .pipe(Effect.provide(layer), Effect.scoped);

      expect(reminderAttempts).toBe(2);
      expect(result).toEqual({ verdict: "clean", note: "recovered after retry" });
      const parked = yield* RunRecords.use((records) =>
        records.control(PARKED, "r-remind-retry"),
      ).pipe(Effect.provide(foundationLayer({ dir, userDir: rig.userDir })), Effect.scoped);
      expect(parked).toBeNull();
    }),
  ));

test("consecutive transient 5xx/overload stops apply bounded backoff and rotate to fallback model", () =>
  runEffect(
    Effect.gen(function* () {
      yield* writeConfigValue(rig.userDir, "fallbacks", ["claude/sonnet"]);
      yield* rig.queueOutputs([null, null, null, { verdict: "clean", note: "fallback succeeded" }]);
      let stopCalls = 0;
      const stopReasons = [
        "529 overloaded_error",
        "503 Service Unavailable",
        "529 overloaded_error",
      ];
      let claudeTurns = 0;
      const seenStops: Array<{ readonly why: string; readonly at: number }> = [];
      const stopEmittedAt: Array<number> = [];
      const carryOnSentAt: Array<number> = [];
      class CountingClaudeHerdr extends Herdr {
        override agentPrompt(
          target: string,
          text: string,
          handing?: Parameters<Herdr["agentPrompt"]>[2],
        ) {
          return super.agentPrompt(target, text, handing).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                claudeTurns += 1;
              }),
            ),
          );
        }
      }
      const baseAgents = agentsLayer(
        hostOf({
          harness: "claude",
          model: "opus",
          pollMs: 60,
          herdr: new CountingClaudeHerdr(rig.pluginEnv()),
        }),
      );
      const wrappedAgents = Layer.effect(
        (yield* Effect.promise(() => import("../src/agents"))).Agents,
        Effect.gen(function* () {
          const { Agents } = yield* Effect.promise(() => import("../src/agents"));
          const real = yield* Agents;
          return {
            ...real,
            carryOn: (launched, why, collection, hint, attempt) =>
              Effect.gen(function* () {
                carryOnSentAt.push(yield* Clock.currentTimeMillis);
                return yield* real.carryOn(launched, why, collection, hint, attempt);
              }),
            stopped: (launched, since = 0, skip = 0) =>
              Effect.gen(function* () {
                if (launched.model !== "opus") {
                  return yield* real.stopped(launched, since, skip);
                }
                const now = yield* Clock.currentTimeMillis;
                while (seenStops.length < claudeTurns && seenStops.length < stopReasons.length) {
                  seenStops.push({
                    why: stopReasons[seenStops.length]!,
                    at: Math.max(now, since + 1),
                  });
                  stopEmittedAt.push(now);
                  stopCalls += 1;
                }
                const matching = Arr.filter(seenStops, (e) => e.at >= since);
                return matching[skip] ?? null;
              }),
          };
        }),
      ).pipe(Layer.provide(baseAgents));

      const wf = enveloped({ name: "transient-rotate", input: {}, success: Verdict });
      const body = wf.toLayer((payload) =>
        agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the diff.",
          output: Verdict,
        }).pipe(asRun(payload)),
      );
      const layer = body.pipe(
        Layer.provideMerge(wrappedAgents),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      const result = yield* wf
        .execute({ runId: "r-5xx-rotate", input: {} })
        .pipe(Effect.provide(layer), Effect.scoped);

      expect(stopCalls).toBeGreaterThanOrEqual(3);
      expect(result).toEqual({ verdict: "clean", note: "fallback succeeded" });
      expect(carryOnSentAt.length).toBeGreaterThanOrEqual(2);
      const firstDelay = carryOnSentAt[0]! - stopEmittedAt[0]!;
      const secondDelay = carryOnSentAt[1]! - stopEmittedAt[1]!;
      expect(firstDelay).toBeGreaterThanOrEqual(100);
      expect(secondDelay).toBeGreaterThanOrEqual(200);
      const sends = Arr.filter(yield* rig.calls(), (c) => c.cmd === "terminal.send");
      const carryOnSends = Arr.filter(
        sends,
        (c) =>
          isString(c.params?.text) && Str.includes("Your turn ended on an error")(c.params.text),
      );
      expect(carryOnSends.length).toBeGreaterThanOrEqual(2);
      const launches = Arr.filter(yield* rig.calls(), (c) => c.cmd === "terminal.run");
      expect(launches.length).toBe(2);
    }),
  ));

test("403/auth stop classification stays untouched and does not rotate to fallback", () =>
  runEffect(
    Effect.gen(function* () {
      yield* writeConfigValue(rig.userDir, "fallbacks", ["claude/sonnet"]);
      yield* rig.queueOutputs([null, null]);
      const stopReasons = ["403 Forbidden", "403 Forbidden"];
      let emitted = 0;
      const seenStops: Array<{ readonly why: string; readonly at: number }> = [];
      const baseAgents = agentsLayer(hostOf({ harness: "claude", model: "opus", pollMs: 15 }));
      const wrappedAgents = Layer.effect(
        (yield* Effect.promise(() => import("../src/agents"))).Agents,
        Effect.gen(function* () {
          const { Agents } = yield* Effect.promise(() => import("../src/agents"));
          const real = yield* Agents;
          return {
            ...real,
            stopped: (_launched, since = 0, skip = 0) =>
              Effect.gen(function* () {
                const matching = Arr.filter(seenStops, (e) => e.at >= since);
                const existing = matching[skip];
                if (existing !== undefined) {
                  return existing;
                }
                if (emitted < stopReasons.length) {
                  const now = yield* Clock.currentTimeMillis;
                  const next = {
                    why: stopReasons[emitted]!,
                    at: Math.max(now, since + 1),
                  };
                  emitted += 1;
                  seenStops.push(next);
                  return next;
                }
                return null;
              }),
          };
        }),
      ).pipe(Layer.provide(baseAgents));

      const wf = enveloped({ name: "auth-stop-untouched", input: {}, success: Verdict });
      const body = wf.toLayer((payload) =>
        agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the diff.",
          output: Verdict,
        }).pipe(asRun(payload)),
      );
      const layer = body.pipe(
        Layer.provideMerge(wrappedAgents),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(wf.execute({ runId: "r-403-stay", input: {} }));
        yield* RunRecords.use((records) => records.control(PARKED, "r-403-stay")).pipe(
          Effect.repeat({
            until: (parked) => parked !== null,
            schedule: Schedule.spaced("20 millis"),
          }),
        );
        const parked = yield* RunRecords.use((records) => records.control(PARKED, "r-403-stay"));
        expect(parked).toContain("403 Forbidden");
        const launches = Arr.filter(yield* rig.calls(), (c) => c.cmd === "terminal.run");
        expect(launches.length).toBe(1);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ));
