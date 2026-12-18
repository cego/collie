import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { agentsLayer } from "../src/agents";
import { attentionFor } from "../src/attention";
import { PARKED, PARK_CAUSE, Registry, USAGE, foundationLayer, registryLayer } from "../src/engine";
import type { RunView } from "../src/engine";
import { laneWaitOf } from "../src/flow";
import { healerFor } from "../src/heal";
import { Herdr } from "../src/herdr";
import { appendMetric, readMetrics } from "../src/metrics";
import type { Metric } from "../src/metrics";
import { parkWithRecovery } from "../src/park-cause";
import { recheckPark, rememberUsageReset } from "../src/park-recheck";
import { healParks, recoverParks } from "../src/park-recovery";
import { RunRecords } from "../src/run-records";
import { runWaits } from "../src/run-waits";
import { Host } from "../src/sdk";
import type { HostApi } from "../src/sdk";
import { takeUp } from "../src/take-up";
import { epochMs, isoAt } from "../src/time";
import type { UsageReading, UsageWindow } from "../src/usage-model";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { fixtures, until } from "./support/host";
import { Rig } from "./support/recorder";
import { runFacts } from "./support/records";

const makeWindow = (usedPercent: number, resetsAt: string, reached = usedPercent >= 100) =>
  ({
    kind: "session",
    label: "Session",
    model: null,
    usedPercent,
    resetsAt,
    reached,
  }) satisfies UsageWindow;

const makeReading = (
  subscription: UsageReading["subscription"],
  windows: ReadonlyArray<UsageWindow>,
  at: string,
) =>
  ({
    subscription,
    account: "acct-1",
    accountLabel: null,
    plan: null,
    windows: [...windows],
    at,
    source: subscription === "claude" ? "claude-usage" : "codex-app-server",
    problem: null,
  }) satisfies UsageReading;

const makeView = (runId: string, cwd: string, since: string, parkId = "usage-reset-1") =>
  ({
    runId,
    workflow: "implement",
    project: cwd,
    task: null,
    parent: null,
    registration: "implement@1",
    entry: "implement.workflow.ts",
    input: {},
    provenance: {},
    strategies: {},
    options: {},
    cwd,
    branch: "work",
    workspace: null,
    worktree: null,
    outcome: "feature",
    created: since,
    status: { status: "suspended" },
    waiting: [],
    controls: [],
    diagnostic: null,
    parked: "waiting for usage reset",
    park: {
      id: parkId,
      since,
      cause: "usage-reset",
      kind: "rechecks",
    },
    awaiting: null,
    mr: null,
    landing: null,
  }) satisfies RunView;

describe("usage-reset park-recheck and recovery", () => {
  test("recheckPark returns error: false while waiting, sets nextAt to earliest resetsAt, and clears on early room or when resetsAt passes", () =>
    runEffect(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const env = rig.pluginEnv();
        const t0 = epochMs("2026-10-08T08:00:00.000Z");
        yield* TestClock.setTime(t0);
        const resetsAt = isoAt(t0 + 25 * 60_000);
        const view = makeView("r-recheck", rig.projectDir, isoAt(t0));

        yield* Effect.gen(function* () {
          yield* rememberUsageReset(`${env.stateDir}/runs/r-recheck`, {
            resetsAt,
            account: "chatgpt",
            candidates: [
              { harness: "claude", model: "opus" },
              { harness: "codex", model: "default" },
            ],
          });

          const exhaustedReadings: ReadonlyArray<UsageReading> = [
            makeReading("claude", [makeWindow(100, isoAt(t0 + 60 * 60_000))], isoAt(t0)),
            makeReading("chatgpt", [makeWindow(100, resetsAt)], isoAt(t0)),
          ];

          const waiting = yield* recheckPark(
            view,
            env.stateDir,
            new Herdr(env),
            undefined,
            undefined,
            undefined,
            Effect.succeed(exhaustedReadings),
          );
          expect(waiting.cleared).toBe(false);
          expect(waiting.error).toBe(false);
          expect(waiting.nextAt).toBe(epochMs(resetsAt));

          const earlyRoomReadings: ReadonlyArray<UsageReading> = [
            makeReading("claude", [makeWindow(100, isoAt(t0 + 60 * 60_000))], isoAt(t0)),
            makeReading("chatgpt", [makeWindow(15, resetsAt, false)], isoAt(t0)),
          ];
          const early = yield* recheckPark(
            view,
            env.stateDir,
            new Herdr(env),
            undefined,
            undefined,
            undefined,
            Effect.succeed(earlyRoomReadings),
          );
          expect(early.cleared).toBe(true);
          expect(early.error).toBe(false);

          yield* TestClock.setTime(epochMs(resetsAt));
          const passed = yield* recheckPark(
            view,
            env.stateDir,
            new Herdr(env),
            undefined,
            undefined,
            undefined,
            Effect.succeed(exhaustedReadings),
          );
          expect(passed.cleared).toBe(true);
          expect(passed.error).toBe(false);
        }).pipe(Effect.provide(foundationLayer({ dir: env.stateDir })));
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  test("recoverParks aligns wake with earliest resetsAt without overshooting backoff and resumes cleanly", () =>
    runEffect(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const env = rig.pluginEnv();
        const t0 = epochMs("2026-10-08T08:00:00.000Z");
        yield* TestClock.setTime(t0);
        const resetsAt = isoAt(t0 + 25 * 60_000);
        const view = makeView("r-wake", rig.projectDir, isoAt(t0));

        const exhaustedReadings: ReadonlyArray<UsageReading> = [
          makeReading("claude", [makeWindow(100, resetsAt)], isoAt(t0)),
        ];

        const resumedAt: Array<number> = [];
        let parked = true;

        yield* Effect.gen(function* () {
          const records = yield* RunRecords;
          const host = yield* Host;
          yield* host.parked("r-wake", "waiting for usage reset", "usage-reset");
          yield* host.usageWait("r-wake", { account: "claude", resetsAt });
          yield* rememberUsageReset(`${env.stateDir}/runs/r-wake`, {
            resetsAt,
            account: "claude",
            candidates: [{ harness: "claude", model: "opus" }],
          });

          yield* Effect.forkScoped(
            recoverParks({
              env,
              herdr: new Herdr(env),
              reconnects: Effect.succeed(0),
              panels: new Map(),
              readings: Effect.succeed(exhaustedReadings),
              views: Effect.sync(() => (parked ? [view] : [])),
              resume: () =>
                Effect.gen(function* () {
                  resumedAt.push(yield* Clock.currentTimeMillis);
                  parked = false;
                  yield* host.parked("r-wake", null);
                  return { applied: true };
                }),
            }).pipe(
              Effect.provide(
                ConfigProvider.layerAdd(
                  ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "1 minute" }),
                ),
              ),
            ),
          );

          const settle = Effect.gen(function* () {
            for (let i = 0; i < 15; i++) {
              yield* TestClock.withLive(Effect.sleep("5 millis"));
            }
          });
          yield* settle;

          for (let m = 0; m < 24; m++) {
            yield* TestClock.adjust("1 minute");
            yield* settle;
          }
          expect(resumedAt).toHaveLength(0);
          const beforeMetrics = yield* readMetrics(`${env.stateDir}/evidence/r-wake`);
          const rechecks = Arr.filter(beforeMetrics, (line) => line.action === "rechecked");
          expect(rechecks.length).toBeGreaterThanOrEqual(4);
          expect(Arr.every(rechecks, (line) => line.outcome === "uncleared")).toBe(true);

          yield* TestClock.adjust("1 minute");
          for (let i = 0; i < 200 && resumedAt.length === 0; i++) {
            yield* TestClock.withLive(Effect.sleep("10 millis"));
          }
          expect(resumedAt).toHaveLength(1);
          expect(resumedAt[0]).toBe(t0 + 25 * 60_000);
          expect(yield* records.control(PARKED, "r-wake")).toBeNull();
          expect(yield* records.control(USAGE, "r-wake")).toBeNull();
        }).pipe(Effect.provide(foundationLayer({ dir: env.stateDir })));
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  test("resuming a usage-reset parked Run through Registry and takeUp clears both PARKED and USAGE via clearParked", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const root = new URL("../", import.meta.url).pathname;
          const env = rig.pluginEnv({ COLLIE_ROOT: root });
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(rig.projectDir, { recursive: true });
          yield* installFakeSkills(rig.root);

          const layer = registryLayer(env.stateDir, {
            placing: { herdr: new Herdr(env), env },
          }).pipe(
            Layer.provideMerge(
              agentsLayer({
                dir: env.stateDir,
                env,
                herdr: new Herdr(env),
                harness: "claude",
                model: "opus",
                permissions: "auto",
                compactAtTokens: 0,
                pollMs: 20,
                collectMs: 60_000,
              }),
            ),
            Layer.provideMerge(foundationLayer({ dir: env.stateDir, userDir: rig.userDir })),
          );

          yield* Effect.gen(function* () {
            const registry = yield* Registry;
            const host = yield* Host;
            const records = yield* RunRecords;
            const parksFor = yield* registry.load(`${fixtures}/parks-for.workflow.ts`);
            const { runId } = yield* registry.start({
              generation: parksFor,
              request: "usage-resume-1",
              project: rig.projectDir,
              input: { causes: "usage-reset", entries: `${rig.root}/entries` },
              text: {},
              task: null,
            });
            yield* until(
              () => registry.view(runId),
              (view) => view?.status.status === "suspended" && view.park?.cause === "usage-reset",
            );
            const resetsAt = "2026-10-08T10:30:00.000Z";
            yield* host.usageWait(runId, { account: "claude", resetsAt });
            expect(yield* records.control(PARK_CAUSE, runId)).toBe("usage-reset");
            expect(yield* records.control(PARKED, runId)).not.toBeNull();
            expect(yield* records.control(USAGE, runId)).toContain(resetsAt);

            const parkedView = yield* registry.view(runId);
            expect(parkedView?.park?.cause).toBe("usage-reset");
            const taken = yield* takeUp({ registry, stateDir: env.stateDir }, parkedView!);
            expect(taken.applied).toBe(true);
            expect(yield* records.control(PARKED, runId)).toBeNull();
            expect(yield* records.control(USAGE, runId)).toBeNull();
          }).pipe(Effect.provide(layer), Effect.scoped);
        }),
      ),
    ));

  test("usage-reset is not capped after three distinct reset windows", () => {
    const priorResumes: ReadonlyArray<Metric> = Arr.map([1, 2, 3], (n) => ({
      at: `2026-10-0${n}T08:00:00.000Z`,
      kind: "recovery",
      subject: "r-multi",
      note: "usage reset passed",
      value: 1000,
      cause: "usage-reset",
      build: "1.0.0",
      action: "resumed",
      outcome: "resumed",
      park: `usage-reset-window-${n}`,
    }));
    const fourth = parkWithRecovery(
      {
        cause: "usage-reset",
        kind: "rechecks",
        id: "usage-reset-window-4",
        since: "2026-10-04T08:00:00.000Z",
      },
      priorResumes,
    );
    expect(fourth.kind).toBe("rechecks");
  });

  test("attentionFor and runWaits/laneWaitOf report usage-reset as non-interrupting usage wait with reset timestamp", () =>
    runEffect(
      Effect.gen(function* () {
        const resetsAt = "2026-10-08T10:30:00.000Z";
        const facts = runFacts({
          id: "r-wait",
          dir: "/nowhere/r-wait",
          state: "waiting",
          parked: `waiting for reset at ${resetsAt}`,
          park: { cause: "usage-reset", kind: "rechecks" },
          usage: { account: "claude", resetsAt },
        });

        const attention = yield* attentionFor(facts);
        expect(attention.category).toBe("none");
        expect(attention.explanation).toContain(resetsAt);

        const waits = yield* runWaits(facts, [], [], epochMs("2026-10-08T08:00:00.000Z"));
        expect(waits.parked).toBeNull();
        expect(waits.usage).toEqual({ account: "claude", resetsAt });

        const lane = laneWaitOf({
          proposals: waits.proposals.length,
          blocked: waits.blocked !== null,
          parked: waits.parked,
          heldBy: null,
          memory: waits.memory,
          usage: waits.usage,
          check: null,
          awaiting: waits.awaiting !== null,
          machine: "vm",
          sleeping: false,
          now: epochMs("2026-10-08T08:00:00.000Z"),
        });
        expect(lane?.wait).toBe("usage");
        expect(lane?.needsYou).toBe(false);
      }),
    ));

  test("healParks defers starting Heals for unrelated parks while healer chain has zero usage room, then starts when room returns", () =>
    runEffect(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const env = rig.pluginEnv();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${env.pluginRoot}/workflows`, { recursive: true });
        yield* fs.makeDirectory(rig.projectDir, { recursive: true });
        yield* fs.makeDirectory(env.userDir, { recursive: true });
        yield* fs.copy(
          `${import.meta.dir}/fixtures/workflows/mender.workflow.ts`,
          `${env.pluginRoot}/workflows/mender.workflow.ts`,
        );
        expect(yield* healerFor(env, rig.projectDir)).not.toBeNull();
        const t0 = epochMs("2026-10-08T08:00:00.000Z");
        yield* TestClock.setTime(t0);
        const resetsAt = isoAt(t0 + 60 * 60_000);

        const unrelated: RunView = {
          ...makeView("r-other", rig.projectDir, isoAt(t0), "output-absent-1"),
          parked: "agent ended without writing Output",
          park: {
            id: "output-absent-1",
            since: isoAt(t0),
            cause: "output-absent",
            kind: "needs-you",
          },
        };

        yield* appendMetric(`${env.stateDir}/evidence/r-other`, {
          at: isoAt(t0),
          kind: "recovery",
          subject: "r-other",
          value: 0,
          note: "agent ended without writing Output",
          cause: "output-absent",
          build: "1.0.0",
          action: "healed",
          outcome: "claimed",
          recoveryId: "heal:r-other:output-absent-1",
          park: "output-absent-1",
          since: isoAt(t0),
        });

        let readings: ReadonlyArray<UsageReading> = [
          makeReading("claude", [makeWindow(100, resetsAt)], isoAt(t0)),
        ];
        const started: Array<string> = [];
        const notified: Array<string> = [];

        yield* Effect.forkScoped(
          healParks({
            env,
            herdr: new Herdr(env),
            views: Effect.succeed([unrelated]),
            readings: Effect.sync(() => readings),
            start: (view) =>
              Effect.sync(() => {
                started.push(view.runId);
                return "heal-run-1";
              }),
            notify: (_runId, kind) =>
              Effect.sync(() => {
                notified.push(kind);
              }),
            // WARNING: healParks does not invoke host when start is stubbed
            host: {} as HostApi,
          }).pipe(
            Effect.provide(
              ConfigProvider.layerAdd(
                ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "1 minute" }),
              ),
            ),
          ),
        );

        const settle = Effect.gen(function* () {
          for (let j = 0; j < 20; j++) {
            yield* TestClock.withLive(Effect.sleep("5 millis"));
          }
        });
        yield* settle;

        for (let i = 0; i < 2; i++) {
          yield* TestClock.adjust("1 minute");
          yield* settle;
        }
        expect(started).toHaveLength(0);
        expect(notified).toHaveLength(0);

        readings = [makeReading("claude", [makeWindow(20, resetsAt, false)], isoAt(t0))];
        yield* TestClock.adjust("1 minute");
        for (let j = 0; j < 200 && started.length === 0; j++) {
          yield* TestClock.withLive(Effect.sleep("10 millis"));
        }
        expect(started).toEqual(["r-other"]);
      }).pipe(Effect.provide(TestClock.layer())),
    ));
});
