import { expect, test } from "bun:test";
import {
  Clock,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  PubSub,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { TestClock } from "effect/testing";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import type { Toasted } from "../src/board-model";
import { SlowRpcs, awaitingEvents, slowRpcsLayer, timingFirstValues } from "../src/host";
import { fastForward, runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const Probe = RpcGroup.make(
  Rpc.make("answer", { payload: { ms: Schema.Finite } }),
  Rpc.make("follow", { payload: { ms: Schema.Finite }, success: Schema.Finite, stream: true }),
  Rpc.make("listen", { payload: { ms: Schema.Finite }, success: Schema.Finite, stream: true }),
).middleware(SlowRpcs);

const slowToStart = (ms: number) =>
  Stream.concat(
    Stream.fromEffect(Effect.sleep(ms).pipe(Effect.as(1))),
    Stream.fromEffect(Effect.sleep("5 minutes").pipe(Effect.as(2))),
  );

const warnedAsking = <E>(
  ask: (client: RpcClient.RpcClient<RpcGroup.Rpcs<typeof Probe>>) => Effect.Effect<unknown, E>,
) =>
  Effect.gen(function* () {
    const warned: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warned.push(String(message));
      }
    });
    yield* Effect.scoped(Effect.flatMap(RpcTest.makeClient(Probe), ask)).pipe(
      Effect.provide(
        Layer.mergeAll(
          Probe.toLayer(
            timingFirstValues(
              Probe.of({
                answer: ({ ms }) => Effect.sleep(ms),
                follow: ({ ms }) => slowToStart(ms),
                listen: ({ ms }) => awaitingEvents(slowToStart(ms)),
              }),
            ),
          ),
          slowRpcsLayer,
          Logger.layer([logger]),
        ),
      ),
      (asked) => fastForward(asked, 1000),
    );
    return warned;
  });

test("an RPC that takes over 2 s is logged at warn with its name and how long it took", () =>
  runEffect(
    Effect.gen(function* () {
      const slow = yield* warnedAsking((client) => client.answer({ ms: 3000 }));
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/the answer RPC took \d+ ms/);
    }),
  ));

test("a stream whose first value takes over 2 s is logged at warn with its name and how long it took", () =>
  runEffect(
    Effect.gen(function* () {
      const slow = yield* warnedAsking((client) => Stream.runDrain(client.follow({ ms: 3000 })));
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/the follow stream took (\d+) ms to send its first value/);
      expect(Number(/took (\d+) ms/.exec(slow[0]!)![1])).toBeGreaterThanOrEqual(3000);
    }),
  ));

test("a fast RPC, and a stream that answers in time and stays open for minutes, are not logged", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* warnedAsking((client) => client.answer({ ms: 1000 }))).toEqual([]);
      expect(yield* warnedAsking((client) => Stream.runDrain(client.follow({ ms: 1000 })))).toEqual(
        [],
      );
    }),
  ));

test("a stream that waits for events is not logged however long its first event takes", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* warnedAsking((client) => Stream.runDrain(client.listen({ ms: 3000 })))).toEqual(
        [],
      );
    }),
  ));

test("a Desktop's toasts stream waits past the slow mark for its first toast and is not logged as slow", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      const toast = { runId: "run-late", title: "late", body: "", sound: "done" as const };
      const warned: Array<string> = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn" && Str.includes("toasts")(String(message))) {
          warned.push(String(message));
        }
      });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const toasted = yield* PubSub.unbounded<Toasted>();
          // WARNING: built off the TestClock, so the board's own build timing cannot see its jump.
          const handlers = yield* host.doorHandlersWith(toasted);
          const clock = yield* TestClock.make();
          yield* clock.setTime(yield* Clock.currentTimeMillis);
          yield* Effect.gen(function* () {
            const desktop = yield* host.doorOver(handlers);
            const heard = yield* desktop.toasts().pipe(Stream.runHead, Effect.forkScoped);
            yield* Effect.yieldNow.pipe(
              Effect.repeat({ until: () => toasted.subscribers.size > 0, times: 10_000 }),
            );
            expect(toasted.subscribers.size).toBe(1);
            yield* clock.adjust("2500 millis");
            yield* PubSub.publish(toasted, toast);
            expect(yield* Fiber.join(heard)).toEqual(Option.some(toast));
          }).pipe(Effect.provideService(Clock.Clock, clock));
        }).pipe(Effect.provide(Logger.layer([logger])), Effect.scoped),
      );
      expect(warned).toEqual([]);
    }),
  ));
