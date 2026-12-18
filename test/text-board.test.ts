import * as Arr from "effect/Array";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import { BoardMessage, FrontDoorRpcs } from "../src/board-model";
import type { ConnectionAlert } from "../src/connection-model";
import { readEnv } from "../src/env";
import { boardSnapshot, boardSnapshotFrom } from "../src/lifecycle";
import { stringifyJson } from "../src/json";
import { textBoard } from "../src/text-board";
import { collie, collieAtTerminal, proves } from "./support/world";

const brokenDocker: ConnectionAlert = {
  id: "docker",
  state: "broken",
  detail: "registry.cego.dk JWT expired at 2026-12-18T00:00:00Z",
  fix: "docker login registry.cego.dk",
  since: "2026-12-18T08:00:00Z",
};

const LINE = "Active\timplement\tdemo\tTask\tBuilding";

test("active Connection alerts sit in a prominent strip above the board naming the Connection, cause and fix", () => {
  const shown = textBoard([LINE], [brokenDocker]);
  const rows = Str.split(shown, "\n");
  const strip = Option.getOrElse(
    Arr.findFirst(rows, (row) => Str.includes("Docker")(row)),
    () => "",
  );
  expect(strip).toContain("Docker");
  expect(strip).toContain("registry.cego.dk JWT expired");
  expect(strip).toContain("docker login registry.cego.dk");
  expect(rows).toContain(LINE);
  const at = Option.getOrElse(Str.indexOf(strip)(shown), () => -1);
  const lineAt = Option.getOrElse(Str.indexOf(LINE)(shown), () => -1);
  expect(at).toBeGreaterThanOrEqual(0);
  expect(at).toBeLessThan(lineAt);
});

test("an empty board with no alerts still says nothing on the board", () => {
  expect(textBoard([], [])).toBe("nothing on the board");
});

test("boardSnapshot falls back to no alerts from an older host without connectionAlerts", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const Older = RpcGroup.make(Rpc.make("board", { success: BoardMessage, stream: true }));
        type Rpcs = RpcGroup.Rpcs<typeof FrontDoorRpcs>;
        let toClient: (message: RpcMessage.FromServer<Rpcs>) => Effect.Effect<void> = () =>
          Effect.void;
        const server = yield* RpcServer.makeNoSerialization(Older, {
          // WARNING: the older server's responses use the same RPC envelopes.
          onFromServer: (message) => toClient(message),
        }).pipe(
          Effect.provide(
            Older.toLayer({
              board: () =>
                Stream.make({
                  _tag: "Snapshot",
                  build: "0.105.0",
                  protocol: 4,
                  installation: "i-vm",
                  herds: [],
                  tasks: [],
                  seq: 0,
                }).pipe(Stream.concat(Stream.never)),
            }),
          ),
        );
        const client = yield* RpcClient.makeNoSerialization(FrontDoorRpcs, {
          supportsAck: true,
          // WARNING: a newer client can send a tag the older server does not know.
          onFromClient: ({ message }) => server.write(0, message as never),
        });
        toClient = client.write;
        const read = yield* boardSnapshotFrom(client.client);
        expect(read.ok).toBe(true);
        if (!read.ok) {
          return;
        }
        expect(read.alerts).toEqual([]);
        expect(read.value._tag).toBe("Snapshot");
      }),
    ),
  ));

const makeJwt = (payload: { readonly sub: string; readonly exp: number }) =>
  `${Base64Url.encode(stringifyJson({ alg: "HS256", typ: "JWT" }))}.${Base64Url.encode(stringifyJson(payload))}.${Base64Url.encode("sig-secret-material")}`;

const makeAuth = (user: string, password: string) =>
  Buffer.from(`${user}:${password}`, "utf8").toString("base64");

test("collie board shows a Connection alert strip while active and clears it once the Connection recovers", () =>
  proves(
    "collie-board-alerts-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dockerDir = `${world.home}/.docker`;
        yield* fs.makeDirectory(dockerDir, { recursive: true });
        const expiredJwt = makeJwt({ sub: "mk", exp: 1_700_000_000 });
        const expiredAuth = makeAuth("mk", expiredJwt);
        yield* fs.writeFileString(
          `${dockerDir}/config.json`,
          stringifyJson({ auths: { "registry.cego.dk": { auth: expiredAuth } } }),
        );
        yield* fs.writeFileString(
          `${world.state}/connection-health.json`,
          stringifyJson({
            docker: {
              seenOk: true,
              state: "broken",
              since: "2026-12-18T08:00:00Z",
              detail: "registry.cego.dk JWT expired at 2026-12-15T10:00:00.000Z",
              fix: "docker login registry.cego.dk",
              consecutiveTransient: 0,
              notifiedSince: null,
            },
          }),
        );
        const env = readEnv({
          COLLIE_ROOT: world.install,
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          HOME: world.home,
          COLLIE_CWD: world.project,
        });
        const active = yield* collieAtTerminal(world, ["board"]);
        expect(active.exit).toBe(0);
        expect(active.output).toContain("Docker connection broken:");
        expect(active.output).toContain("registry.cego.dk");
        expect(active.output).toContain("Fix: docker login registry.cego.dk");
        expect(active.output).toContain("nothing on the board");
        const snapshot = yield* boardSnapshot(env);
        expect(snapshot.ok).toBe(true);
        if (!snapshot.ok) {
          return;
        }
        expect(Arr.some(snapshot.alerts, (alert) => alert.id === "docker")).toBe(true);
        yield* fs.writeFileString(
          `${dockerDir}/config.json`,
          stringifyJson({ credsStore: "desktop" }),
        );
        const connections = yield* collie(world, ["connections"]);
        expect(connections.envelope.ok).toBe(true);
        const cleared = yield* collieAtTerminal(world, ["board"]);
        expect(cleared.exit).toBe(0);
        expect(cleared.output).toContain("nothing on the board");
        expect(cleared.output).not.toContain("Docker connection");
        const empty = yield* boardSnapshot(env);
        expect(empty.ok).toBe(true);
        if (!empty.ok) {
          return;
        }
        expect(Arr.some(empty.alerts, (alert) => alert.id === "docker")).toBe(false);
      }),
    [],
  ));
