import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Layer, Logger, Schema, Stream } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import { SlowRpcs, awaitingEvents, connect, slowRpcsLayer, timingFirstValues } from "../src/host";
import { fastForward, runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { hosted } from "./support/hosted";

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
  hosted("collie-toasts-slow-", ({ world }) =>
    Effect.gen(function* () {
      const client = yield* connect(world.state);
      const desktop = yield* client.toasts().pipe(Stream.runHead, Effect.forkScoped);
      yield* Effect.sleep("2500 millis");
      const { runId } = yield* client.start({
        project: world.project,
        id: "hello",
        request: "late-toast",
        input: { name: "late" },
      });
      const toast = yield* Fiber.join(desktop).pipe(Effect.timeout("20 seconds"));
      expect(toast._tag === "Some" && toast.value.runId).toBe(runId);
      yield* stopHost(world.state);
      const log = yield* (yield* FileSystem.FileSystem).readFileString(`${world.state}/host.log`);
      expect(log).not.toContain("the toasts stream took");
    }).pipe(Effect.orDie),
  ));
