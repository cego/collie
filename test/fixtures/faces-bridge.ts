import { BunRuntime } from "@effect/platform-bun";
import * as BunStdio from "@effect/platform-bun/BunStdio";
import * as Arr from "effect/Array";
import { Effect, Layer, Stream } from "effect";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { BRIDGE_READY, FrontDoorRpcs, IdentityRpc, PROTOCOL } from "../../src/board-model";

const served = new Set(["identity", "board", "faces", "toasts"]);
const Rpcs = FrontDoorRpcs.omit(
  // WARNING: omit's parameter is a tuple of the group's tags; the cast admits any list of them.
  ...(Arr.filter([...FrontDoorRpcs.requests.keys()], (tag) => !served.has(tag)) as ["refresh"]),
).add(IdentityRpc);

const snapshot = (build: string) =>
  Stream.make({
    _tag: "Snapshot" as const,
    installation: "i-1",
    build,
    protocol: PROTOCOL,
    herds: [],
    tasks: [],
    seq: 0,
  }).pipe(Stream.concat(Stream.never));

const faces = Bun.argv.includes("--faces");
const identity = {
  build: "1.0.5",
  pid: process.pid,
  dir: "/fixture",
  installation: "i-1",
  protocol: PROTOCOL,
};

const handlers = Rpcs.toLayer(
  // WARNING: the client asks only what `served` names.
  {
    identity: () => Effect.succeed(faces ? { ...identity, faces: true } : identity),
    board: () => snapshot("board"),
    faces: () => snapshot("faces"),
    toasts: () => Stream.never,
  } as never,
);

process.stdout.write(`${BRIDGE_READY}\n`);
RpcServer.layer(Rpcs).pipe(
  Layer.provide(handlers),
  Layer.provide(RpcServer.layerProtocolStdio({ onStdinEnd: "interrupt" })),
  Layer.provide([RpcSerialization.layerNdjson, BunStdio.layer]),
  Layer.launch,
  BunRuntime.runMain,
);
