import * as Arr from "effect/Array";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { Effect, Layer, Option, Result, Schema, flow } from "effect";
import { BoardMessage, FrontDoorRpcs, IdentityRpc } from "../../src/board-model";
import { Registry, RunView, runDir } from "../../src/engine";
import { BUILD, socketOf } from "../../src/host";
import { Launched, readLaunches } from "../../src/launches";
import { Wired } from "../../src/publication";
import { RunsAsked } from "../../src/run-list";
import { root } from "./host";
import type { watching } from "./watching";

const RunRpc = Rpc.make("run", {
  payload: { runId: Schema.String },
  success: Schema.NullOr(RunView),
});
const RunsRpc = Rpc.make("runs", {
  payload: RunsAsked,
  success: Schema.Array(RunView),
});
const LaunchesRpc = Rpc.make("launches", {
  payload: { run: Schema.String },
  success: Schema.Array(Launched),
});
const ShownRpc = Rpc.make("shown", {
  payload: { runId: Schema.String },
  success: Schema.Null,
});

export const messageOf = flow(
  Schema.decodeUnknownResult(Wired),
  Result.getOrThrow,
  (wired) => wired.wire,
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

export const serveFrontDoor = (
  host: ReturnType<typeof watching>,
  workflows: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    for (const id of workflows) {
      yield* registry.load(`${root}workflows/${id}.workflow.ts`);
    }
    const env = host.env();
    const socket = socketOf(env.stateDir);
    const extras = RpcGroup.make(IdentityRpc, RunRpc, RunsRpc, LaunchesRpc, ShownRpc);
    const group = FrontDoorRpcs.omit("board", "faces", "boardFresh").merge(extras);
    const handlers = yield* host.doorHandlers;
    yield* Layer.build(
      RpcServer.layer(group).pipe(
        Layer.provide(Layer.succeedContext(handlers)),
        Layer.provide(
          extras.toLayer({
            identity: () => Effect.succeed({ build: BUILD, pid: process.pid, dir: env.stateDir }),
            run: ({ runId }) => registry.view(runId).pipe(Effect.orDie),
            runs: (asked) => registry.scoped(asked).pipe(Effect.orDie),
            launches: ({ run }) => readLaunches(runDir(env.stateDir, run)).pipe(Effect.orDie),
            shown: () => Effect.succeed(null),
          }),
        ),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(BunSocketServer.layer({ path: socket })),
      ),
    );
    const client = yield* host.doorOver(handlers);
    yield* client.declare({ frontDoor: "board" });
    const cardFor = (run: string) =>
      Effect.map(client.boardFresh(), (wired) => {
        const first = messageOf(wired);
        return first._tag === "Snapshot"
          ? Option.getOrUndefined(
              Arr.findFirst(
                first.tasks,
                (card) => card.run === run || Arr.some(card.children, (one) => one.run === run),
              ),
            )
          : undefined;
      });
    return { client, env, cardFor };
  });
