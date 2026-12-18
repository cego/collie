import { expect, test } from "bun:test";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import * as Str from "effect/String";
import { Deferred, Effect, Exit, Fiber, FileSystem, Result, Schema, flow } from "effect";
import { firstLine, listenRelay, openRelayServer, relayConnection } from "../src/peers";
import type { Far } from "../src/peers";
import { runEffect } from "./support/effect";

const encodeJson = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const closeAll = (relays: Map<string, Server>) =>
  Effect.forEach(
    [...relays.values()],
    (server) =>
      Effect.callback<void>((resume) => {
        if (!server.listening) {
          resume(Effect.void);
          return;
        }
        server.close(() => resume(Effect.void));
      }),
    { discard: true },
  );

const makeSocketPair = (sock: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const serverSide = yield* Deferred.make<Socket>();
      const server = yield* Effect.callback<Server>((resume) => {
        const s = createServer((conn) => {
          Deferred.doneUnsafe(serverSide, Exit.succeed(conn));
        });
        s.listen(sock, () => resume(Effect.succeed(s)));
      });
      const client = yield* Effect.callback<Socket>((resume) => {
        const c = createConnection(sock, () => resume(Effect.succeed(c)));
      });
      const accepted = yield* Deferred.await(serverSide);
      return { server, client, accepted };
    }),
    ({ server, client, accepted }) =>
      Effect.callback<void>((resume) => {
        client.destroy();
        accepted.destroy();
        server.close(() => resume(Effect.void));
      }),
  );

test("openRelayServer fails cleanly without storing a broken server on listen error", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-relay-err-" });
      const relays = new Map<string, Server>();
      yield* Effect.addFinalizer(() => closeAll(relays));

      const tooLong = `${dir}/${Str.repeat(200)("a")}.sock`;
      const exit = yield* Effect.exit(openRelayServer(relays, "peer-1", tooLong, () => {}));

      expect(Exit.isFailure(exit)).toBe(true);
      expect(relays.has("peer-1")).toBe(false);
    }),
  ));

test("openRelayServer closes any prior relay server when overwritten", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-relay-replace-" });
      const relays = new Map<string, Server>();
      yield* Effect.addFinalizer(() => closeAll(relays));

      const first = yield* openRelayServer(relays, "peer-1", `${dir}/first.sock`, () => {});
      expect(first.listening).toBe(true);

      const second = yield* openRelayServer(relays, "peer-1", `${dir}/second.sock`, () => {});
      expect(first.listening).toBe(false);
      expect(second.listening).toBe(true);
      expect(relays.get("peer-1")).toBe(second);
    }),
  ));

test("listenRelay closes the server and stops accepting connections when interrupted while opening", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-relay-open-int-" });
      const sock = `${dir}/int.sock`;
      const server = createServer(() => {});
      yield* Effect.addFinalizer(() =>
        Effect.callback<void>((resume) => {
          if (!server.listening) {
            resume(Effect.void);
            return;
          }
          server.close(() => resume(Effect.void));
        }),
      );

      const fiber = yield* Effect.forkChild(listenRelay(server, sock), {
        startImmediately: true,
      });
      expect(server.listening).toBe(true);
      yield* Fiber.interrupt(fiber);

      expect(server.listening).toBe(false);
      const accepted = yield* Effect.callback<boolean>((resume) => {
        const client = createConnection(sock);
        client.once("connect", () => {
          client.destroy();
          resume(Effect.succeed(true));
        });
        client.once("error", () => {
          client.destroy();
          resume(Effect.succeed(false));
        });
      });
      expect(accepted).toBe(false);
    }),
  ));

test("relayConnection tears down socket and far end cleanly on fiber interruption", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-relay-interrupt-" });
      const header = encodeJson({ as: "cli", client: "test-client" });

      const pair1 = yield* makeSocketPair(`${dir}/one.sock`);
      const reaching = yield* Deferred.make<void>();
      const fiber1 = yield* Effect.forkChild(
        relayConnection(pair1.accepted, header, new Uint8Array(), "stamp-1", () =>
          Deferred.succeed(reaching, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(reaching);
      yield* Fiber.interrupt(fiber1);
      expect(pair1.accepted.destroyed).toBe(true);

      const pair2 = yield* makeSocketPair(`${dir}/two.sock`);
      const relaying = yield* Deferred.make<void>();
      let farClosed = false;
      const far: Far = {
        send: () => {},
        close: () => {
          farClosed = true;
        },
        listen: () => {
          Deferred.doneUnsafe(relaying, Exit.void);
        },
      };
      const fiber2 = yield* Effect.forkChild(
        relayConnection(pair2.accepted, header, new Uint8Array(), "stamp-1", () =>
          Effect.succeed(far),
        ),
      );
      yield* Deferred.await(relaying);
      yield* Fiber.interrupt(fiber2);
      expect(farClosed).toBe(true);
      expect(pair2.accepted.destroyed).toBe(true);
    }),
  ));

test("firstLine handles early socket errors without unhandled error events", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-firstline-err-" });
      const pair = yield* makeSocketPair(`${dir}/err.sock`);

      let called = false;
      firstLine(pair.accepted, () => {
        called = true;
      });

      expect(() => {
        pair.accepted.emit("error", new Error("ECONNRESET"));
      }).not.toThrow();
      expect(called).toBe(false);
      expect(pair.accepted.destroyed).toBe(true);
    }),
  ));
