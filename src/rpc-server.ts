import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";

// WARNING: a defect ends only the call it happened in; Effect's default fails every open call with it.
export const rpcServer = <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>) =>
  RpcServer.layer(group, { disableFatalDefects: true });
