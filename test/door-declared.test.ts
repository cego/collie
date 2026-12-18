import { expect, test } from "bun:test";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Effect, FileSystem, Layer, Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { door, engineEnd } from "../src/door";
import type { FromDoor, Port, ToDoor } from "../src/door";
import { readEnv } from "../src/env";
import { bindDeclaredDisconnects } from "../src/host";
import { rpcServer } from "../src/rpc-server";
import { runEffect } from "./support/effect";

const DeclareOnlyRpc = Rpc.make("declare", {
  payload: { frontDoor: Schema.String },
});
const DeclareGroup = RpcGroup.make(DeclareOnlyRpc);

test("connecting, declaring, and disconnecting N clients on the door leaves zero stale declared entries", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-door-decl-" });
      const socket = `${dir}/host.sock`;

      let toEngine: (msg: FromDoor) => void = () => {};
      let toDoor: (msg: ToDoor) => void = () => {};
      const goneSeen = new Set<number>();

      const doorPort: Port<FromDoor, ToDoor> = {
        post: (msg) => {
          if (msg._tag === "Gone") {
            goneSeen.add(msg.conn);
          }
          queueMicrotask(() => toEngine(msg));
        },
        listen: (receive) => {
          toDoor = receive;
        },
      };
      const enginePort: Port<ToDoor, FromDoor> = {
        post: (msg) => queueMicrotask(() => toDoor(msg)),
        listen: (receive) => {
          toEngine = receive;
        },
      };

      const engine = yield* engineEnd(enginePort, DeclareGroup);
      const declared = new Map<number, { readonly frontDoor: string }>();
      yield* bindDeclaredDisconnects(engine, declared);

      yield* Effect.forkScoped(door(doorPort));
      yield* Effect.yieldNow;

      engine.open({
        socket,
        env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: dir }),
        identity: { build: "test", pid: 1, dir, protocol: 1, installation: "i" },
        model: undefined,
      });

      yield* Layer.build(
        rpcServer(DeclareGroup).pipe(
          Layer.provide(
            DeclareGroup.toLayer({
              declare: ({ frontDoor }, { client }) =>
                Effect.sync(() => {
                  declared.set(client.id, { frontDoor });
                }),
            }),
          ),
          Layer.provide(engine.protocol),
        ),
      );

      const N = 15;
      for (let i = 0; i < N; i++) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* RpcClient.make(DeclareGroup).pipe(
              Effect.provideContext(
                yield* Layer.build(
                  RpcClient.layerProtocolSocket().pipe(
                    Layer.provide(BunSocket.layerNet({ path: socket })),
                    Layer.provide(RpcSerialization.layerNdjson),
                  ),
                ),
              ),
            );
            yield* client.declare({ frontDoor: "cli" }).pipe(Effect.timeout("5 seconds"));
          }),
        );
      }

      yield* Effect.gen(function* () {
        while (goneSeen.size < N) {
          yield* Effect.sleep("10 millis");
        }
      }).pipe(Effect.timeout("4 seconds"));
      yield* Effect.sleep("20 millis");

      expect(goneSeen.size).toBe(N);
      expect(declared.size).toBe(0);
    }).pipe(Effect.scoped),
  ));
