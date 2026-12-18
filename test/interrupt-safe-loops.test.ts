import { expect, test } from "bun:test";
import * as Reactivity from "effect/reactivity/Reactivity";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Queue,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { Artefacts } from "../src/artefacts";
import type { BranchReader } from "../src/branches";
import { Agents } from "../src/agents";
import type { AgentsApi } from "../src/agents";
import { ConnectionRows } from "../src/connection-rows";
import type { ConnectionRowsApi } from "../src/connection-rows";
import { Registry } from "../src/engine";
import type { HostServices, RegistryApi } from "../src/engine";
import { forgeHttpLayer, forgeHttpTest } from "../src/forge/http";
import { Herdr } from "../src/herdr";
import type { ManagerTerminal } from "../src/herdr";
import { socketOf } from "../src/host";
import { managerTerminal } from "../src/manager";
import { managerTurns, wakeManagerDetailed } from "../src/manager-wake";
import { appendMetric } from "../src/metrics";
import { ModuleRevisions } from "../src/module-revisions";
import type { ModuleRevisionsApi } from "../src/module-revisions";
import { newsPath } from "../src/news";
import { healParks, recoverParks } from "../src/park-recovery";
import { startPeers } from "../src/peers";
import type { Link } from "../src/peers";
import type { Peer } from "../src/peers-model";
import { Projects } from "../src/project";
import type { ProjectRecord, ProjectsApi } from "../src/project";
import { reportsLayer } from "../src/reports";
import { requestedOver, startRequested } from "../src/review-requests";
import type { Intake } from "../src/review-requests";
import type { RunFacts } from "../src/runs";
import type { HostApi } from "../src/sdk";
import {
  autoReleaseOver,
  boardLookup,
  gitSync,
  keepTerminals,
  mergeWatch,
  sideJobs,
} from "../src/side-jobs";
import { Store } from "../src/store";
import type { ReleaseClaimRow, StoreApi } from "../src/store";
import { machineHerd } from "../src/steering";
import { everyOnForge } from "../src/syncers/forge";
import { everyOnGit } from "../src/syncers/git";
import { everyOnModules } from "../src/syncers/modules";
import { Tasks } from "../src/task";
import type { TasksApi } from "../src/task";
import { sendsTo } from "./manager.test-utils";
import { fastForward, runEffect } from "./support/effect";
import { serveFakeHc } from "./support/fake-hc";
import { Rig } from "./support/recorder";

// WARNING: only unreachable service methods are stubbed; these tests never invoke them.
const unused = <T>() => new Proxy({}, {}) as T;

// WARNING: only services actually read by the test path are present in this Context.
const hostServicesOf = (ctx: Context.Context<never>) => ctx as Context.Context<HostServices>;

const captureWarnings = () => {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn" || logLevel === "Error") {
      warnings.push(String(message));
    }
  });
  return { warnings, layer: Logger.layer([logger]) };
};

for (const [name, loop, expectedWarning] of [
  ["everyOnForge", everyOnForge, "a forge round failed"],
  ["everyOnGit", everyOnGit, "a Git round failed"],
  ["everyOnModules", everyOnModules, "a workflow modules' round failed"],
] as const) {
  test(`${name} propagates interrupts without logging a failure or repeating, while still handling non-interrupt failures`, () =>
    runEffect(
      Effect.gen(function* () {
        const { warnings, layer } = captureWarnings();

        let nonInterruptAttempts = 0;
        const secondAttempt = yield* Deferred.make<void>();
        const failingFiber = yield* loop(
          "5 millis",
          Effect.suspend(() => {
            nonInterruptAttempts++;
            if (nonInterruptAttempts === 1) {
              return Effect.fail("boom");
            }
            return Deferred.succeed(secondAttempt, undefined).pipe(Effect.andThen(Effect.never));
          }),
        ).pipe(Effect.provide(layer), Effect.forkChild);

        yield* Deferred.await(secondAttempt);
        yield* Fiber.interrupt(failingFiber);
        const failingExit = yield* Fiber.await(failingFiber);
        expect(Exit.hasInterrupts(failingExit)).toBe(true);
        expect(nonInterruptAttempts).toBe(2);
        expect(warnings).toContain(expectedWarning);

        warnings.length = 0;
        let interruptAttempts = 0;
        const interruptedFiber = yield* loop(
          "5 millis",
          Effect.suspend(() => {
            interruptAttempts++;
            return Effect.interrupt;
          }),
        ).pipe(Effect.provide(layer), Effect.forkChild);

        const maybeExit = yield* Fiber.await(interruptedFiber).pipe(
          Effect.timeoutOption("250 millis"),
        );
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(interruptedFiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(interruptAttempts).toBe(1);
        expect(warnings).toEqual([]);
      }),
    ));
}

test("keepTerminals / keepRound propagates interrupts without retry backoff or warning, while non-interrupt failures still retry", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();

      yield* fastForward(
        Effect.gen(function* () {
          const { warnings, layer } = captureWarnings();
          let calls = 0;
          const retried = yield* Deferred.make<void>();
          const ended = yield* Queue.unbounded<void>();
          class RetryingHerdr extends Herdr {
            override terminalsEnded() {
              return Stream.fromQueue(ended);
            }
            override terminalLive() {
              return Effect.suspend(() => {
                calls++;
                if (calls === 1) {
                  return Effect.die("core hiccup");
                }
                return Deferred.succeed(retried, undefined).pipe(Effect.as(true));
              });
            }
          }
          yield* Queue.offer(ended, undefined);
          const fiber = yield* keepTerminals(env, new RetryingHerdr(env)).pipe(
            Effect.provide(layer),
            Effect.forkChild,
          );
          yield* Deferred.await(retried);
          yield* Fiber.interrupt(fiber);
          expect(calls).toBe(2);
          expect(warnings).toContain("could not keep the chat terminal");
        }),
        250,
      );

      {
        const { warnings, layer } = captureWarnings();
        let calls = 0;
        const ended = yield* Queue.unbounded<void>();
        class InterruptedHerdr extends Herdr {
          override terminalsEnded() {
            return Stream.fromQueue(ended);
          }
          override terminalLive() {
            return Effect.suspend(() => {
              calls++;
              return Effect.interrupt;
            });
          }
        }
        yield* Queue.offer(ended, undefined);
        const fiber = yield* keepTerminals(env, new InterruptedHerdr(env)).pipe(
          Effect.provide(layer),
          Effect.forkChild,
        );
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(calls).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("gitSync propagates interrupts without warning while continuing after non-interrupt failures", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = [
        {
          id: "run-1",
          cwd: "/project-1",
          dir: "/runs/run-1",
          branch: "feature-1",
          state: "running",
        },
      ];
      const boardAt = (seq: number) => ({
        ...boardLookup(runs),
        views: [{ id: "task-1", revision: { epoch: "e", seq }, runs: ["run-1"] }],
      });

      {
        const { warnings, layer } = captureWarnings();
        const boards = yield* Queue.unbounded<ReturnType<typeof boardAt>>();
        const firstFailed = yield* Deferred.make<void>();
        const recovered = yield* Deferred.make<void>();
        let attempts = 0;
        const reader: BranchReader = {
          fingerprint: () =>
            Effect.suspend(() => {
              attempts++;
              if (attempts === 1) {
                return Deferred.succeed(firstFailed, undefined).pipe(
                  Effect.andThen(Effect.die("git crashed")),
                );
              }
              return Effect.succeed("head-2");
            }),
          read: () => Effect.succeed({ head: "head-2", project: null, movement: null }),
        };
        const fiber = yield* gitSync(
          Stream.fromQueue(boards),
          () => Deferred.succeed(recovered, undefined).pipe(Effect.asVoid),
          reader,
        ).pipe(Effect.provide(layer), Effect.forkChild);
        yield* Queue.offer(boards, boardAt(1));
        yield* Deferred.await(firstFailed);
        yield* Queue.offer(boards, boardAt(2));
        yield* Deferred.await(recovered);
        yield* Fiber.interrupt(fiber);
        expect(warnings).toContain("a Git sync round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        const boards = yield* Queue.unbounded<ReturnType<typeof boardAt>>();
        const reader: BranchReader = {
          fingerprint: () => Effect.interrupt,
          read: () => Effect.succeed({ head: null, project: null, movement: null }),
        };
        const fiber = yield* gitSync(Stream.fromQueue(boards), () => Effect.void, reader).pipe(
          Effect.provide(layer),
          Effect.forkChild,
        );
        yield* Queue.offer(boards, boardAt(1));
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("mergeWatch propagates interrupts without warning while continuing after non-interrupt failures", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const baseOpts = {
        env,
        panels: new Map(),
        record: () => Effect.void,
        stop: () => Effect.void,
        watches: {
          outstanding: Effect.succeed([]),
          still: () => Effect.succeed(true),
          observe: () => Effect.void,
          wake: () => Effect.succeed(true),
          unavailable: () => Effect.void,
        },
        requested: { claimed: () => Effect.succeed(true), start: () => Effect.void },
        intake: unused<Intake>(),
        asking: Effect.succeed(new Set<string>()),
      };
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_HOST_MERGES_EVERY: "5 millis" }),
      );

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const second = yield* Deferred.make<void>();
        const fiber = yield* mergeWatch({
          ...baseOpts,
          board: Effect.suspend(() => {
            attempts++;
            if (attempts === 1) {
              return Effect.fail("board read failed");
            }
            return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
          }),
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(attempts).toBe(2);
        expect(warnings).toContain("a side job's round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const fiber = yield* mergeWatch({
          ...baseOpts,
          board: Effect.suspend(() => {
            attempts++;
            return Effect.interrupt;
          }),
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(attempts).toBe(1);
        expect(warnings).toEqual([]);
      }
    }).pipe(Effect.provide(forgeHttpLayer)),
  ));

test("recoverParks propagates interrupts without logging a failure or repeating, while non-interrupt failures still repeat", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "5 millis" }),
      );

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const second = yield* Deferred.make<void>();
        const fiber = yield* recoverParks({
          env,
          herdr: new Herdr(env),
          reconnects: Effect.succeed(0),
          panels: new Map(),
          views: Effect.suspend(() => {
            attempts++;
            if (attempts === 1) {
              return Effect.fail("views failed");
            }
            return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
          }),
          resume: () => Effect.succeed({ applied: false }),
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(attempts).toBe(2);
        expect(warnings).toContain("recovery round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const fiber = yield* recoverParks({
          env,
          herdr: new Herdr(env),
          reconnects: Effect.succeed(0),
          panels: new Map(),
          views: Effect.suspend(() => {
            attempts++;
            return Effect.interrupt;
          }),
          resume: () => Effect.succeed({ applied: false }),
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(attempts).toBe(1);
        expect(warnings).toEqual([]);
      }
    }).pipe(Effect.provide(forgeHttpLayer)),
  ));

test("healParks propagates interrupts without logging a failure or repeating, while non-interrupt failures still repeat", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const host = unused<HostApi>();
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "5 millis" }),
      );

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const second = yield* Deferred.make<void>();
        const fiber = yield* healParks({
          env,
          host,
          herdr: new Herdr(env),
          views: Effect.suspend(() => {
            attempts++;
            if (attempts === 1) {
              return Effect.fail("heal views failed");
            }
            return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
          }),
          start: () => Effect.succeed("heal-1"),
          notify: () => Effect.void,
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(attempts).toBe(2);
        expect(warnings).toContain("heal round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const fiber = yield* healParks({
          env,
          host,
          herdr: new Herdr(env),
          views: Effect.suspend(() => {
            attempts++;
            return Effect.interrupt;
          }),
          start: () => Effect.succeed("heal-1"),
          notify: () => Effect.void,
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(attempts).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("peers userDirMoved propagates interrupts without warning while continuing after non-interrupt failures", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const realFs = yield* FileSystem.FileSystem;
      yield* realFs.makeDirectory(env.stateDir, { recursive: true });
      yield* realFs.makeDirectory(env.userDir, { recursive: true });

      const makeLink = () =>
        ({
          reconnected: Effect.void,
          dir: env.stateDir,
          userDir: env.userDir,
          build: "test",
          connect: () => Effect.die("unused"),
          installation: "inst-test",
          stamp: "stamp-test",
          socket: socketOf(env.stateDir),
          tell: () => Effect.void,
          machines: Effect.succeed(null),
          linked: () => Effect.void,
        }) satisfies Link;

      const workflowsDir = `${env.userDir}/workflows`;

      {
        const { warnings, layer } = captureWarnings();
        let mode: "ok" | "fail" = "ok";
        let attempts = 0;
        const initialDone = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const wrappedFs = FileSystem.makeNoop({
          ...realFs,
          exists: (path) => {
            if (path === workflowsDir && mode === "ok") {
              return Deferred.succeed(initialDone, undefined).pipe(
                Effect.andThen(realFs.exists(path)),
              );
            }
            if (path === workflowsDir && mode === "fail") {
              attempts++;
              if (attempts === 1) {
                return Effect.die("userDir stat failed");
              }
              return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
            }
            return realFs.exists(path);
          },
        });
        const peersScope = yield* Scope.make();
        const peers = yield* startPeers(makeLink()).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
          Effect.provide(layer),
          Scope.provide(peersScope),
        );
        yield* Deferred.await(initialDone);
        mode = "fail";
        const fiber = yield* peers.userDirMoved.pipe(
          Effect.repeat(Schedule.spaced("5 millis")),
          Effect.forkChild,
        );
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        yield* Scope.close(peersScope, Exit.void);
        expect(attempts).toBe(2);
        expect(warnings).toContain("could not offer shared settings and definitions");
      }

      {
        const { warnings, layer } = captureWarnings();
        let mode: "ok" | "interrupt" = "ok";
        let attempts = 0;
        const initialDone = yield* Deferred.make<void>();
        const wrappedFs = FileSystem.makeNoop({
          ...realFs,
          exists: (path) => {
            if (path === workflowsDir && mode === "ok") {
              return Deferred.succeed(initialDone, undefined).pipe(
                Effect.andThen(realFs.exists(path)),
              );
            }
            if (path === workflowsDir && mode === "interrupt") {
              attempts++;
              return Effect.interrupt;
            }
            return realFs.exists(path);
          },
        });
        const peersScope = yield* Scope.make();
        const peers = yield* startPeers(makeLink()).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
          Effect.provide(layer),
          Scope.provide(peersScope),
        );
        yield* Deferred.await(initialDone);
        mode = "interrupt";
        const fiber = yield* peers.userDirMoved.pipe(
          Effect.repeat(Schedule.spaced("5 millis")),
          Effect.forkChild,
        );
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        yield* Scope.close(peersScope, Exit.void);
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(attempts).toBe(1);
        expect(warnings).toEqual([]);
      }
    }).pipe(Effect.provide(Reactivity.layer)),
  ));

test("reports sweep loop propagates interrupts without warning while continuing after non-interrupt failures", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const realFs = yield* FileSystem.FileSystem;
      yield* realFs.makeDirectory(env.stateDir, { recursive: true });
      const sock = socketOf(env.stateDir);
      const fakeServices = Layer.mergeAll(
        Layer.succeed(Registry, unused<RegistryApi>()),
        Layer.succeed(Agents, unused<AgentsApi>()),
        Layer.succeed(Store, unused<StoreApi>()),
        Layer.succeed(Artefacts, unused<typeof Artefacts.Service>()),
      );

      {
        const { warnings, layer } = captureWarnings();
        const linked = yield* Queue.unbounded<Peer>();
        const moved = yield* Queue.unbounded<void>();
        const secondSweep = yield* Deferred.make<void>();
        let sweeps = 0;
        const wrappedFs = FileSystem.makeNoop({
          ...realFs,
          exists: (path) => {
            if (path === sock) {
              sweeps++;
              if (sweeps === 1) {
                return Effect.die("socket check failed");
              }
              return Deferred.succeed(secondSweep, undefined).pipe(Effect.as(false));
            }
            return realFs.exists(path);
          },
        });
        const reportScope = yield* Scope.make();
        yield* Layer.buildWithScope(
          reportsLayer({
            env,
            installation: "inst-test",
            stamp: "stamp-test",
            linked,
            live: () => Effect.succeed(false),
            moved: Stream.fromQueue(moved),
            coreMoved: Stream.never,
          }),
          reportScope,
        ).pipe(
          Effect.provide(Layer.merge(fakeServices, layer)),
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        yield* Queue.offer(moved, undefined);
        yield* Deferred.await(secondSweep);
        yield* Scope.close(reportScope, Exit.void);
        expect(sweeps).toBe(2);
        expect(warnings).toContain("a reports sweep failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        const linked = yield* Queue.unbounded<Peer>();
        const moved = yield* Queue.unbounded<void>();
        const firstSweep = yield* Deferred.make<void>();
        let sweeps = 0;
        const wrappedFs = FileSystem.makeNoop({
          ...realFs,
          exists: (path) => {
            if (path === sock) {
              sweeps++;
              return Deferred.succeed(firstSweep, undefined).pipe(Effect.andThen(Effect.interrupt));
            }
            return realFs.exists(path);
          },
        });
        const reportScope = yield* Scope.make();
        yield* Layer.buildWithScope(
          reportsLayer({
            env,
            installation: "inst-test",
            stamp: "stamp-test",
            linked,
            live: () => Effect.succeed(false),
            moved: Stream.fromQueue(moved),
            coreMoved: Stream.never,
          }),
          reportScope,
        ).pipe(
          Effect.provide(Layer.merge(fakeServices, layer)),
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        yield* Deferred.await(firstSweep);
        yield* Queue.offer(moved, undefined);
        yield* Effect.sleep("50 millis");
        yield* Scope.close(reportScope, Exit.void);
        expect(sweeps).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("wakeManagerDetailed / managerTurns propagates interrupts without warning while non-interrupt failures still return held", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();

      {
        const { warnings, layer } = captureWarnings();
        const failingProjects = Layer.succeed(Projects, {
          ...unused<ProjectsApi>(),
          get: () => Effect.die("project store failed"),
        });
        const outcome = yield* wakeManagerDetailed(env, "project-fail", "turn").pipe(
          Effect.provide(Layer.merge(layer, failingProjects)),
        );
        expect(outcome).toBe("held");
        expect(warnings).toContain("a Manager's wake failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        const events = yield* Queue.unbounded<ReadonlyArray<ManagerTerminal>>();
        let wakes = 0;
        const interruptingProjects = Layer.succeed(Projects, {
          ...unused<ProjectsApi>(),
          get: () =>
            Effect.suspend(() => {
              wakes++;
              return Effect.interrupt;
            }),
        });
        class TurnsHerdr extends Herdr {
          override managers() {
            return Stream.fromQueue(events);
          }
        }
        const fiber = yield* managerTurns(env, new TurnsHerdr(env)).pipe(
          Effect.provide(Layer.merge(layer, interruptingProjects)),
          Effect.forkChild,
        );
        const baseManager = {
          project: "project-int",
          terminal: "term-1",
          session: "s-1",
          pane: "p-1",
          harness: "claude",
          model: "sonnet",
          effort: "medium",
        };
        yield* Queue.offer(events, [{ ...baseManager, status: "working" }]);
        yield* Queue.offer(events, [{ ...baseManager, status: "idle" }]);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(wakes).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("wakeManagerDetailed rotation handover propagates interrupts without delivering a prompt while non-interrupt failures still fall back", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* realFs.makeDirectory(env.stateDir, { recursive: true });
      yield* realFs.makeDirectory(env.userDir, { recursive: true });
      const hcScope = yield* Scope.make();
      const core = yield* serveFakeHc(
        path.join(env.stateDir, "hc.sock"),
        path.join(env.stateDir, "hc.log"),
        hcScope,
      );
      const wakeEnv = { ...env, raw: { ...env.raw, HC_SOCKET: core.socketPath } };
      const hostDb = `${env.stateDir}/host.db`;

      const projectRecord = (id: string) =>
        ({
          id,
          name: "Payments",
          created_at: "2026-01-01T00:00:00.000Z",
        }) satisfies ProjectRecord;

      const runCase = (projectId: string, onHostDb: () => Effect.Effect<boolean, never, never>) => {
        const projects = Layer.succeed(Projects, {
          ...unused<ProjectsApi>(),
          get: (id) => Effect.succeed(id === projectId ? projectRecord(projectId) : null),
        });
        const wrappedFs = FileSystem.makeNoop({
          ...realFs,
          exists: (file) => (file === hostDb ? onHostDb() : realFs.exists(file)),
        });
        return { projects, wrappedFs };
      };

      try {
        {
          const { warnings, layer } = captureWarnings();
          const projectId = "project-handover-fail";
          let checks = 0;
          const { projects, wrappedFs } = runCase(projectId, () => {
            checks++;
            return Effect.die("handover db stat failed");
          });
          const outcome = yield* wakeManagerDetailed(wakeEnv, projectId, "tell", "hello").pipe(
            Effect.provide(Layer.merge(layer, projects)),
            Effect.provideService(FileSystem.FileSystem, wrappedFs),
          );
          expect(outcome).toBe("woke");
          expect(checks).toBe(1);
          const sent = yield* sendsTo(core, managerTerminal(projectId));
          expect(sent.length).toBe(1);
          expect(sent[0]).toContain("It could not be read now; ask collie_handover.");
          expect(warnings).toEqual([]);
        }

        {
          const { warnings, layer } = captureWarnings();
          const projectId = "project-handover-int";
          let checks = 0;
          const { projects, wrappedFs } = runCase(projectId, () => {
            checks++;
            return Effect.interrupt;
          });
          const exit = yield* wakeManagerDetailed(wakeEnv, projectId, "tell", "hello").pipe(
            Effect.provide(Layer.merge(layer, projects)),
            Effect.provideService(FileSystem.FileSystem, wrappedFs),
            Effect.exit,
          );
          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(checks).toBe(1);
          const sent = yield* sendsTo(core, managerTerminal(projectId));
          expect(sent).toEqual([]);
          expect(warnings).toEqual([]);
        }
      } finally {
        yield* Scope.close(hcScope, Exit.void);
      }
    }),
  ));

test("requestedOver.start propagates interrupts without warning while non-interrupt failures still log", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const hosted = hostServicesOf(Context.empty());

      {
        const { warnings, layer } = captureWarnings();
        const requested = requestedOver(
          () => Effect.succeed(false),
          {
            ...unused<RegistryApi>(),
            resolve: () => Effect.die("resolve boom"),
          },
          env,
          hosted,
        );
        yield* requested
          .start(env.cwd, "review", "https://gitlab.example.com/team/repo/-/merge_requests/1", "MR")
          .pipe(Effect.provide(layer));
        expect(warnings).toContain(
          "could not start a review of https://gitlab.example.com/team/repo/-/merge_requests/1",
        );
      }

      {
        const { warnings, layer } = captureWarnings();
        const requested = requestedOver(
          () => Effect.succeed(false),
          {
            ...unused<RegistryApi>(),
            resolve: () => Effect.interrupt,
          },
          env,
          hosted,
        );
        const exit = yield* requested
          .start(env.cwd, "review", "https://gitlab.example.com/team/repo/-/merge_requests/1", "MR")
          .pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("startRequested / askLive propagates interrupts without warning while non-interrupt failures still log", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(env.userDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(env.userDir, "config.json"),
        '{"review":{"follow_through":true}}',
      );
      const peer = { installation: "inst-peer", name: "peer-box", state: "live" as const };
      const baseOpts = {
        env,
        gitlabHost: "gitlab.example.com",
        logins: new Map<string, string>(),
        requested: { claimed: () => Effect.succeed(true), start: () => Effect.void },
      };

      {
        const { warnings, layer } = captureWarnings();
        yield* startRequested({
          ...baseOpts,
          intake: {
            me: { installation: "inst-me", host: "zzz-me" },
            peers: Effect.succeed([peer]),
            ask: () => Effect.die("peer ask failed"),
          },
        }).pipe(Effect.provide(layer));
        expect(warnings).toContain("could not ask peer-box about review intake");
      }

      {
        const { warnings, layer } = captureWarnings();
        const exit = yield* startRequested({
          ...baseOpts,
          intake: {
            me: { installation: "inst-me", host: "zzz-me" },
            peers: Effect.succeed([peer]),
            ask: () => Effect.interrupt,
          },
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(warnings).toEqual([]);
      }
    }).pipe(Effect.provide(forgeHttpLayer)),
  ));

test("healParks reporting loop propagates interrupts without warning while non-interrupt failures still repeat", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const path = yield* Path.Path;
      const runId = "run-heal-report";
      const metricsDir = path.join(env.stateDir, "evidence", runId);
      yield* appendMetric(metricsDir, {
        at: "2026-01-01T00:00:00.000Z",
        kind: "recovery",
        subject: "park-1",
        action: "healed",
        outcome: "recovered",
        cause: "unknown",
        heal: "heal-1",
        build: "0.0.0-test",
        value: 1,
        note: "recovered",
        finding: {
          key: "sample-defect",
          root_cause: "Sample root cause",
          fix: "Sample fix",
          regression: "Sample regression",
          collie_defect: true,
        },
      });
      type HealView = Effect.Success<Parameters<typeof healParks>[0]["views"]>[number];
      const views = Effect.succeed<ReadonlyArray<HealView>>([
        {
          ...unused<HealView>(),
          runId,
          workflow: "implement",
          project: env.cwd,
          status: { status: "pending" },
          parked: null,
          controls: [],
        },
      ]);
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "5 millis" }),
      );

      {
        const { warnings, layer } = captureWarnings();
        let calls = 0;
        const second = yield* Deferred.make<void>();
        const host = {
          ...unused<HostApi>(),
          issues: () =>
            Effect.suspend(() => {
              calls++;
              if (calls === 1) {
                return Effect.die("issue list exploded");
              }
              return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
            }),
        };
        const fiber = yield* healParks({
          env,
          host,
          herdr: new Herdr(env),
          views,
          start: () => Effect.succeed("heal-2"),
          notify: () => Effect.void,
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(calls).toBe(2);
        expect(warnings).toContain("heal report round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        let calls = 0;
        const host = {
          ...unused<HostApi>(),
          issues: () =>
            Effect.suspend(() => {
              calls++;
              return Effect.interrupt;
            }),
        };
        const fiber = yield* healParks({
          env,
          host,
          herdr: new Herdr(env),
          views,
          start: () => Effect.succeed("heal-2"),
          notify: () => Effect.void,
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(calls).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("autoReleaseOver propagates interrupts on both outer and pending-claim recovery paths while non-interrupt failures still log", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const hosted = hostServicesOf(Context.empty());

      {
        const { warnings, layer } = captureWarnings();
        const autoRelease = autoReleaseOver(
          unused<Pick<RegistryApi, "resolve" | "start" | "releaseStartInFlight">>(),
          {
            ...unused<StoreApi>(),
            pendingReleaseClaims: Effect.die("claims query failed"),
          },
          env,
          hosted,
        );
        yield* autoRelease([]).pipe(Effect.provide(layer));
        expect(warnings).toContain("could not start automatic release");
      }

      {
        const { warnings, layer } = captureWarnings();
        const autoRelease = autoReleaseOver(
          unused<Pick<RegistryApi, "resolve" | "start" | "releaseStartInFlight">>(),
          {
            ...unused<StoreApi>(),
            pendingReleaseClaims: Effect.interrupt,
          },
          env,
          hosted,
        );
        const exit = yield* autoRelease([]).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(warnings).toEqual([]);
      }

      const projectRecord = {
        id: "project-auto",
        name: "auto",
        created_at: "2026-01-01T00:00:00.000Z",
        release: "automatic" as const,
      } satisfies ProjectRecord;
      const claimRow: ReleaseClaimRow = {
        request: "auto-release:task-1:gitlab.example.com/team/repo!1",
        task: "task-1",
        project: "project-auto",
        mr: "gitlab.example.com/team/repo!1",
        policy: "automatic",
        run_id: null,
        created_at: "2026-01-01T00:00:00.000Z",
      };
      const recoveryProjects = Layer.succeed(Projects, {
        ...unused<ProjectsApi>(),
        get: () => Effect.succeed(projectRecord),
      });
      const recoveryStore: StoreApi = {
        ...unused<StoreApi>(),
        pendingReleaseClaims: Effect.succeed([claimRow]),
        requested: () => Effect.succeed(null),
        inTask: () =>
          Effect.succeed([
            {
              ...unused<Effect.Success<ReturnType<StoreApi["inTask"]>>[number]>(),
              run: "run-1",
              project: env.cwd,
              workflow: "implement",
              task: "task-1",
            },
          ]),
      };

      {
        const { warnings, layer } = captureWarnings();
        const recoveryHosted = hostServicesOf(
          yield* Effect.context<never>().pipe(Effect.provide(Layer.merge(layer, recoveryProjects))),
        );
        const autoRelease = autoReleaseOver(
          {
            releaseStartInFlight: () => false,
            resolve: () => Effect.die("recovery resolve failed"),
            start: () => Effect.die("unreachable"),
          },
          recoveryStore,
          { ...env, pluginRoot: process.cwd() },
          recoveryHosted,
        );
        yield* autoRelease([]).pipe(Effect.provide(Layer.merge(layer, recoveryProjects)));
        expect(warnings).toContain("could not recover pending automatic release");
      }

      {
        const { warnings, layer } = captureWarnings();
        const recoveryHosted = hostServicesOf(
          yield* Effect.context<never>().pipe(Effect.provide(Layer.merge(layer, recoveryProjects))),
        );
        const autoRelease = autoReleaseOver(
          {
            releaseStartInFlight: () => false,
            resolve: () => Effect.interrupt,
            start: () => Effect.die("unreachable"),
          },
          recoveryStore,
          { ...env, pluginRoot: process.cwd() },
          recoveryHosted,
        );
        const exit = yield* autoRelease([]).pipe(
          Effect.provide(Layer.merge(layer, recoveryProjects)),
          Effect.exit,
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("mergeWatch judged callback propagates interrupts without warning while non-interrupt failures still log", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const mr = "gitlab.example.com/team/repo!1";
      const watchRow = {
        run: "run-watch",
        name: "watch-1",
        mr,
        for: "merged" as const,
        at: "2026-01-01T00:00:00.000Z",
        woke: null,
        observed: null,
        cursor: { head: "", seen: [], pipeline: "" },
      };
      const offlineForge = forgeHttpTest(() =>
        Effect.succeed({ code: 1, stdout: "", stderr: "no auth" }),
      );
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_HOST_MERGES_EVERY: "5 millis" }),
      );
      const baseOpts = {
        env,
        board: Effect.succeed({ runs: [], views: [] }),
        panels: new Map(),
        record: () => Effect.void,
        stop: () => Effect.void,
        requested: { claimed: () => Effect.succeed(true), start: () => Effect.void },
        intake: unused<Intake>(),
        asking: Effect.succeed(new Set(["run-watch"])),
      };

      {
        const { warnings, layer } = captureWarnings();
        const judgedOnce = yield* Deferred.make<void>();
        let calls = 0;
        const fiber = yield* mergeWatch({
          ...baseOpts,
          watches: {
            outstanding: Effect.succeed([watchRow]),
            still: () =>
              Effect.suspend(() => {
                calls++;
                return Deferred.succeed(judgedOnce, undefined).pipe(
                  Effect.andThen(Effect.die("still check exploded")),
                );
              }),
            observe: () => Effect.void,
            wake: () => Effect.succeed(true),
            unavailable: () => Effect.void,
          },
        }).pipe(Effect.provide(Layer.mergeAll(layer, fastConfig, offlineForge)), Effect.forkChild);
        yield* Deferred.await(judgedOnce);
        yield* Effect.sleep("25 millis");
        yield* Fiber.interrupt(fiber);
        expect(calls).toBeGreaterThanOrEqual(1);
        expect(warnings).toContain("could not judge a Watch");
      }

      {
        const { warnings, layer } = captureWarnings();
        let calls = 0;
        const interruptWatchRow = {
          ...watchRow,
          mr: "gitlab.example.com/team/repo!2",
        };
        const fiber = yield* mergeWatch({
          ...baseOpts,
          watches: {
            outstanding: Effect.succeed([interruptWatchRow]),
            still: () =>
              Effect.suspend(() => {
                calls++;
                return Effect.interrupt;
              }),
            observe: () => Effect.void,
            wake: () => Effect.succeed(true),
            unavailable: () => Effect.void,
          },
        }).pipe(Effect.provide(Layer.mergeAll(layer, fastConfig, offlineForge)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(calls).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));

test("mergeWatch startRequested path propagates interrupts without warning while non-interrupt failures still log", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(env.userDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(env.userDir, "config.json"),
        '{"review":{"follow_through":true}}',
      );
      const fastConfig = ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ COLLIE_HOST_MERGES_EVERY: "5 millis" }),
      );
      const baseOpts = {
        env,
        board: Effect.succeed({ runs: [], views: [] }),
        panels: new Map(),
        record: () => Effect.void,
        stop: () => Effect.void,
        watches: {
          outstanding: Effect.succeed([]),
          still: () => Effect.succeed(true),
          observe: () => Effect.void,
          wake: () => Effect.succeed(true),
          unavailable: () => Effect.void,
        },
        requested: { claimed: () => Effect.succeed(true), start: () => Effect.void },
        asking: Effect.succeed(new Set<string>()),
      };

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const second = yield* Deferred.make<void>();
        const fiber = yield* mergeWatch({
          ...baseOpts,
          intake: {
            me: { installation: "inst-me", host: "me" },
            peers: Effect.suspend(() => {
              attempts++;
              if (attempts === 1) {
                return Effect.die("peers exploded");
              }
              return Deferred.succeed(second, undefined).pipe(Effect.andThen(Effect.never));
            }),
            ask: () => Effect.succeed({ claimed: false, host: "peer" }),
          },
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(attempts).toBe(2);
        expect(warnings).toContain("could not list review requests");
      }

      {
        const { warnings, layer } = captureWarnings();
        let attempts = 0;
        const fiber = yield* mergeWatch({
          ...baseOpts,
          intake: {
            me: { installation: "inst-me", host: "me" },
            peers: Effect.suspend(() => {
              attempts++;
              return Effect.interrupt;
            }),
            ask: () => Effect.succeed({ claimed: false, host: "peer" }),
          },
        }).pipe(Effect.provide(Layer.merge(layer, fastConfig)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(attempts).toBe(1);
        expect(warnings).toEqual([]);
      }
    }).pipe(Effect.provide(forgeHttpLayer)),
  ));

test("sideJobs board stream and news append propagate interrupts without warning while non-interrupt failures continue", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* realFs.makeDirectory(env.userDir, { recursive: true });
      yield* realFs.writeFileString(path.join(env.userDir, "config.json"), '{"proactive":true}');
      class QuietHerdr extends Herdr {
        override terminalsEnded() {
          return Stream.never;
        }
        override managers() {
          return Stream.never;
        }
        override terminalLive() {
          return Effect.succeed(true);
        }
      }
      const staticLayers = Layer.mergeAll(
        forgeHttpLayer,
        Layer.succeed(ConnectionRows, {
          ...unused<ConnectionRowsApi>(),
          wanted: Effect.succeed([]),
          put: () => Effect.void,
        }),
        Layer.succeed(ModuleRevisions, {
          ...unused<ModuleRevisionsApi>(),
          all: Effect.succeed(new Map()),
          put: () => Effect.void,
        }),
        Layer.succeed(Tasks, {
          ...unused<TasksApi>(),
          listLive: Effect.succeed([]),
        }),
        Layer.succeed(Projects, {
          ...unused<ProjectsApi>(),
          get: () => Effect.succeed(null),
        }),
        ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_HOST_MERGES_EVERY: "1 hour" })),
      );
      type ArtefactsService = Effect.Success<typeof Artefacts>;
      const boardOf = (runs: ReadonlyArray<RunFacts>) => ({
        ...boardLookup(runs),
        runs,
        views: [],
      });
      const emptyBoard = boardOf([]);
      const makeSideJobs = (boards: Stream.Stream<ReturnType<typeof boardOf>>) =>
        sideJobs({
          env,
          herdr: new QuietHerdr(env),
          board: Effect.succeed(emptyBoard),
          boards,
          rows: Effect.succeed(emptyBoard),
          panels: new Map(),
          record: () => Effect.void,
          stop: () => Effect.void,
          watches: {
            outstanding: Effect.succeed([]),
            still: () => Effect.succeed(true),
            observe: () => Effect.void,
            wake: () => Effect.succeed(true),
            unavailable: () => Effect.void,
          },
          requested: { claimed: () => Effect.succeed(true), start: () => Effect.void },
          intake: unused<Intake>(),
          asking: Effect.succeed(new Set<string>()),
          sweepers: Effect.succeed([]),
        });

      {
        const { warnings, layer } = captureWarnings();
        const second = yield* Deferred.make<void>();
        let passes = 0;
        const artefacts = Layer.succeed(Artefacts, {
          ...unused<ArtefactsService>(),
          pass: () =>
            Effect.suspend(() => {
              passes++;
              if (passes === 1) {
                return Effect.die("artefacts pass exploded");
              }
              return Deferred.succeed(second, undefined).pipe(Effect.asVoid);
            }),
        });
        const fiber = yield* makeSideJobs(
          Stream.concat(Stream.make(emptyBoard, emptyBoard), Stream.never),
        ).pipe(Effect.provide(Layer.mergeAll(staticLayers, layer, artefacts)), Effect.forkChild);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(fiber);
        expect(passes).toBe(2);
        expect(warnings).toContain("a side job's round failed");
      }

      {
        const { warnings, layer } = captureWarnings();
        let passes = 0;
        const artefacts = Layer.succeed(Artefacts, {
          ...unused<ArtefactsService>(),
          pass: () =>
            Effect.suspend(() => {
              passes++;
              return Effect.interrupt;
            }),
        });
        const fiber = yield* makeSideJobs(
          Stream.concat(Stream.make(emptyBoard), Stream.never),
        ).pipe(Effect.provide(Layer.mergeAll(staticLayers, layer, artefacts)), Effect.forkChild);
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(passes).toBe(1);
        expect(warnings).toEqual([]);
      }

      {
        const { warnings, layer } = captureWarnings();
        const targetNews = yield* newsPath(env.stateDir, yield* machineHerd(env));
        let writes = 0;
        const interruptingFs = FileSystem.makeNoop({
          ...realFs,
          writeFileString: (file, data, options) => {
            if (file === targetNews) {
              writes++;
              return Effect.interrupt;
            }
            return realFs.writeFileString(file, data, options);
          },
        });
        const askingRun: RunFacts = {
          ...unused<RunFacts>(),
          id: "run-asking",
          dir: path.join(env.stateDir, "runs", "run-asking"),
          evidence: path.join(env.stateDir, "evidence", "run-asking"),
          project: env.cwd,
          cwd: env.cwd,
          workflow: "implement",
          state: "waiting",
          settled: { inputs: {} },
          task: null,
          parent: null,
          outcome: "feature",
          created: "2026-01-01T00:00:00.000Z",
          finished: null,
          branch: null,
          mr: null,
          landing: null,
          workspace: null,
          worktree: null,
          asking: [{ name: "q-1", prompt: "Proceed?", options: [{ id: "yes", title: "Yes" }] }],
          answered: [],
          held: false,
        };
        const boardWithEvent = boardOf([askingRun]);
        const artefacts = Layer.succeed(Artefacts, {
          ...unused<ArtefactsService>(),
          pass: () => Effect.void,
        });
        const fiber = yield* makeSideJobs(
          Stream.concat(Stream.make(boardWithEvent), Stream.never),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              staticLayers,
              layer,
              artefacts,
              Layer.succeed(FileSystem.FileSystem, interruptingFs),
            ),
          ),
          Effect.forkChild,
        );
        const maybeExit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"));
        if (Option.isNone(maybeExit)) {
          yield* Fiber.interrupt(fiber);
        }
        expect(Option.isSome(maybeExit)).toBe(true);
        if (Option.isSome(maybeExit)) {
          expect(Exit.hasInterrupts(maybeExit.value)).toBe(true);
        }
        expect(writes).toBe(1);
        expect(warnings).toEqual([]);
      }
    }),
  ));
