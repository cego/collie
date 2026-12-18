import { expect, test } from "bun:test";
import * as Reactivity from "effect/reactivity/Reactivity";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Queue,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { Artefacts } from "../src/artefacts";
import type { BranchReader } from "../src/branches";
import { Agents } from "../src/agents";
import type { AgentsApi } from "../src/agents";
import { Registry } from "../src/engine";
import type { RegistryApi } from "../src/engine";
import { forgeHttpLayer } from "../src/forge/http";
import { Herdr } from "../src/herdr";
import { socketOf } from "../src/host";
import { healParks, recoverParks } from "../src/park-recovery";
import { startPeers } from "../src/peers";
import type { Link } from "../src/peers";
import type { Peer } from "../src/peers-model";
import { reportsLayer } from "../src/reports";
import type { Intake } from "../src/review-requests";
import type { HostApi } from "../src/sdk";
import { boardLookup, gitSync, keepTerminals, mergeWatch } from "../src/side-jobs";
import { Store } from "../src/store";
import type { StoreApi } from "../src/store";
import { everyOnForge } from "../src/syncers/forge";
import { everyOnGit } from "../src/syncers/git";
import { everyOnModules } from "../src/syncers/modules";
import { fastForward, runEffect } from "./support/effect";
import { Rig } from "./support/recorder";

// WARNING: only unreachable service methods are stubbed; these tests never invoke them.
const unused = <T>() => new Proxy({}, {}) as T;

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
