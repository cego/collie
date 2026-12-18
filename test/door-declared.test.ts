import { expect, test } from "bun:test";
import { Context, Deferred, Effect, Fiber, Schedule } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { engineEnd } from "../src/door";
import type { FromDoor, Port, ToDoor } from "../src/door";
import { bindDeclaredDisconnects, connect, declareChannel, frontDoor, socketOf } from "../src/host";
import type { Declared } from "../src/host";
import type { PlatformServices } from "../src/platform";
import { Registered } from "../src/registry";
import type { AgentEntry } from "../src/registry";
import { runEffect } from "./support/effect";
import { proves } from "./support/world";

const EmptyGroup = RpcGroup.make(Rpc.make("noop"));

test("connecting, declaring, and disconnecting N clients on the shipped host clears its declared Map", () =>
  proves(
    "collie-door-decl-",
    (world) =>
      Effect.gen(function* () {
        const host = yield* connect(world.state);
        const baseline = yield* host.declaredCount();
        expect(baseline).toBe(0);

        const N = 15;
        for (let i = 0; i < N; i++) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const door = yield* frontDoor(socketOf(world.state));
              yield* door.declare({ frontDoor: "cli-tty" });
              if (i === 0) {
                expect(yield* host.declaredCount()).toBe(1);
              }
            }),
          );
        }

        const settled = yield* host.declaredCount().pipe(
          Effect.repeat({
            until: (count) => count === 0,
            schedule: Schedule.spaced("20 millis"),
            times: 200,
          }),
        );
        expect(settled).toBe(0);
      }),
    [],
  ));

test("disconnect arriving while declare is suspended in registeredNamed leaves no stale declared entry", () =>
  runEffect(
    Effect.gen(function* () {
      const bun = yield* Effect.context<PlatformServices>();
      let toEngine: (msg: FromDoor) => void = () => {};
      const enginePort: Port<ToDoor, FromDoor> = {
        post: () => {},
        listen: (receive) => {
          toEngine = receive;
        },
      };

      const engine = yield* engineEnd(enginePort, EmptyGroup);
      const declared: Declared = new Map();
      yield* bindDeclaredDisconnects(engine, declared);

      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<ReadonlyArray<AgentEntry>>();
      const registeredStub = Registered.of({
        all: Effect.succeed([]),
        ofRuns: () => Effect.succeed([]),
        named: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Deferred.await(release);
          }),
        register: () => Effect.succeed([]),
      });

      const conn = 42;
      toEngine({
        _tag: "Request",
        conn,
        frame: { _tag: "Ping" },
      });

      const declare = declareChannel(
        declared,
        "inst-1",
        "stamp-1",
        Context.add(bun, Registered, registeredStub),
        engine.isConnected,
      );
      const fiber = yield* Effect.forkChild(
        declare(
          { frontDoor: "agent", from: { agent: "agent-a", run: "run-1" } },
          { client: { id: conn } },
        ),
      );

      yield* Deferred.await(started);
      toEngine({ _tag: "Gone", conn });
      yield* Deferred.succeed(release, [
        {
          agent: "agent-a",
          runId: "run-1",
          workflow: "implement",
          role: "builder",
          paneId: "pane-1",
          workspaceId: null,
          at: "2026-10-01T09:00:00Z",
        },
      ]);

      yield* Fiber.join(fiber);
      expect(declared.size).toBe(0);
    }).pipe(Effect.scoped),
  ));
