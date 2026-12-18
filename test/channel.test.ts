import { expect, test } from "bun:test";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { Deferred, Effect, Exit, FileSystem, Result, Schema, flow } from "effect";
import { channelInto } from "../src/channel";
import type { Declaration } from "../src/board-model";
import { runEffect } from "./support/effect";

const encodeJson = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const DECLARATION: Declaration = {
  frontDoor: "cli",
  from: { client: "test-client" },
  stamp: "test-stamp",
};

const listenUnix = (path: string, onConnection: (conn: Socket) => void) =>
  Effect.acquireRelease(
    Effect.callback<{ server: Server; conns: Set<Socket> }>((resume) => {
      const conns = new Set<Socket>();
      const server = createServer((conn) => {
        conns.add(conn);
        conn.once("close", () => conns.delete(conn));
        onConnection(conn);
      });
      server.listen(path, () => resume(Effect.succeed({ server, conns })));
    }),
    ({ server, conns }) =>
      Effect.callback<void>((resume) => {
        for (const conn of conns) {
          conn.destroy();
        }
        server.close(() => resume(Effect.void));
      }),
  );

const connectUnix = (path: string) =>
  Effect.callback<Socket>((resume) => {
    const conn = createConnection(path, () => resume(Effect.succeed(conn)));
  });

const noopFar = {
  write: () => {},
  end: (done: () => void) => done(),
  read: () => {},
};

test("channelInto destroys conn immediately on refusal and never double-settles", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-channel-refuse-" });
      const sock = `${dir}/host.sock`;
      const serverSawClose = yield* Deferred.make<void>();
      const reply = "not-json\n";

      yield* listenUnix(sock, (serverConn) => {
        serverConn.on("close", () => {
          Deferred.doneUnsafe(serverSawClose, Exit.void);
        });
        serverConn.once("data", () => {
          serverConn.write(reply);
        });
      });

      const conn1 = yield* connectUnix(sock);
      const exit1 = yield* Effect.exit(channelInto(conn1, DECLARATION, noopFar));
      expect(Exit.isFailure(exit1)).toBe(true);
      expect(conn1.destroyed).toBe(true);
      yield* Deferred.await(serverSawClose).pipe(Effect.timeout("1 second"));

      const serverSawClose2 = yield* Deferred.make<void>();
      const sock2 = `${dir}/host2.sock`;
      const refusedReply = `${encodeJson({
        _tag: "Exit",
        requestId: "bridge",
        exit: { _tag: "Failure" },
      })}\n`;
      yield* listenUnix(sock2, (serverConn) => {
        serverConn.on("close", () => {
          Deferred.doneUnsafe(serverSawClose2, Exit.void);
        });
        serverConn.once("data", () => {
          serverConn.write(refusedReply);
        });
      });
      const conn2 = yield* connectUnix(sock2);
      const exit2 = yield* Effect.exit(channelInto(conn2, DECLARATION, noopFar));
      expect(Exit.isFailure(exit2)).toBe(true);
      expect(conn2.destroyed).toBe(true);
      yield* Deferred.await(serverSawClose2).pipe(Effect.timeout("1 second"));
    }),
  ));

test("channelInto preserves multi-byte UTF-8 split across chunks in handshake line", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-channel-utf8-" });
      const sock = `${dir}/host.sock`;

      const refusalLine = encodeJson({
        _tag: "Exit",
        requestId: "bridge",
        exit: { _tag: "Failure", cause: "café 🚀" },
      });
      const wire = Buffer.from(`${refusalLine}\n`, "utf8");
      const emojiStart = wire.indexOf(Buffer.from("🚀", "utf8"));
      expect(emojiStart).toBeGreaterThan(0);
      const part1 = wire.subarray(0, emojiStart + 2);
      const part2 = wire.subarray(emojiStart + 2);
      const firstPartSent = yield* Deferred.make<Socket>();

      yield* listenUnix(sock, (serverConn) => {
        serverConn.once("data", () => {
          serverConn.write(part1, () => {
            Deferred.doneUnsafe(firstPartSent, Exit.succeed(serverConn));
          });
        });
      });

      yield* Effect.forkChild(
        Effect.gen(function* () {
          const serverConn = yield* Deferred.await(firstPartSent);
          yield* Effect.sleep("10 millis");
          serverConn.write(part2);
        }),
      );

      const result = yield* Effect.result(channelInto(sock, DECLARATION, noopFar));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toContain("café 🚀");
        expect(result.failure.reason).not.toContain("\uFFFD");
      }
    }),
  ));

test("channelInto rejects oversized handshake headers above 64 KiB and destroys conn", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-channel-cap-" });
      const sock = `${dir}/host.sock`;

      yield* listenUnix(sock, (serverConn) => {
        serverConn.once("data", () => {
          serverConn.write(Buffer.alloc(70 * 1024, 0x61));
        });
      });

      const conn = yield* connectUnix(sock);
      const result = yield* Effect.result(channelInto(conn, DECLARATION, noopFar)).pipe(
        Effect.timeout("2 seconds"),
      );
      expect(result._tag).toBe("Failure");
      expect(conn.destroyed).toBe(true);
    }),
  ));

test("channelInto forwards trailing post-newline binary payload bytes verbatim", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-channel-tail-" });
      const sock = `${dir}/host.sock`;

      const okLine = `${encodeJson({ _tag: "Exit", requestId: "bridge", exit: { _tag: "Success" } })}\n`;
      const tailBytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0xf0, 0x9f]);

      yield* listenUnix(sock, (serverConn) => {
        serverConn.once("data", () => {
          serverConn.write(Buffer.concat([Buffer.from(okLine, "utf8"), tailBytes]), () => {
            serverConn.end();
          });
        });
      });

      const received: Array<Uint8Array> = [];
      yield* channelInto(sock, DECLARATION, {
        write: (chunk) => {
          received.push(new Uint8Array(chunk));
        },
        end: (done) => done(),
        read: () => {},
      });

      const combined = Buffer.concat(received);
      expect(Buffer.compare(combined, tailBytes)).toBe(0);
    }),
  ));
