import { Effect, Layer, Queue, Schema } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import type * as RpcSerialization from "effect/rpc/RpcSerialization";
import { rpcServer } from "../../../src/rpc-server";

export interface Channel<Out, In> {
  readonly send: (frame: Out) => void;
  readonly listen: (receive: (frame: In) => void) => void;
}

// WARNING: a Hello ends what a view left running before a reload, and keeps its request ids apart.
export interface Hello {
  readonly _tag: "Hello";
}
const HELLO: Hello = { _tag: "Hello" };

export type ToMain = RpcMessage.FromClientEncoded | Hello;
export type ToView = RpcMessage.FromServerEncoded;

export const heldUntilListened = <In>() => {
  const held: Array<In> = [];
  let receive: (frame: In) => void = (frame) => void held.push(frame);
  return {
    receive: (frame: In) => receive(frame),
    listen: (listener: (frame: In) => void) => {
      receive = listener;
      for (const frame of held.splice(0)) {
        listener(frame);
      }
    },
  };
};

export type FrameSchema = { requests: Record<never, never>; messages: { frame: ToMain | ToView } };

// WARNING: the transport JSON-encodes its messages already, so a frame goes as a value and the codec only has to make the protocol's `unknown` holes JSON-safe, as Effect's worker protocol does.
const codecFor = Schema.toCodecJson as RpcSerialization.CodecFor;

export const clientProtocol = (channel: Channel<ToMain, ToView>) =>
  RpcClient.Protocol.make(
    Effect.fnUntraced(function* (writeResponse, clientIds) {
      const inbox = yield* Queue.unbounded<ToView>();
      channel.listen((frame) => Queue.offerUnsafe(inbox, frame));
      // WARNING: every response goes to every client; a second view client would need its request ids kept apart.
      yield* Queue.take(inbox).pipe(
        Effect.flatMap((response) =>
          Effect.forEach(clientIds, (id) => writeResponse(id, response), { discard: true }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      channel.send(HELLO);
      return {
        send: (_clientId: number, request: RpcMessage.FromClientEncoded) =>
          Effect.sync(() => channel.send(request)),
        supportsAck: true,
        supportsTransferables: false,
        codecFor,
      };
    }),
  );

export const serverProtocol = (channel: Channel<ToView, ToMain>) =>
  RpcServer.Protocol.make(
    Effect.fnUntraced(function* (writeRequest) {
      const inbox = yield* Queue.unbounded<ToMain>();
      const disconnects = yield* Queue.unbounded<number>();
      // WARNING: one view at a time; a Desktop with several windows keys clients by window.
      let clientId = 0;
      channel.listen((frame) => Queue.offerUnsafe(inbox, frame));
      yield* Queue.take(inbox).pipe(
        Effect.flatMap((message) => {
          if (message._tag !== "Hello") {
            return writeRequest(clientId, message);
          }
          Queue.offerUnsafe(disconnects, clientId++);
          return Effect.void;
        }),
        Effect.forever,
        Effect.forkScoped,
      );
      return {
        disconnects,
        send: (id: number, response: ToView) =>
          Effect.sync(() => {
            if (id === clientId) {
              channel.send(response);
            }
          }),
        end: () => Effect.void,
        clientIds: Effect.sync(() => new Set([clientId])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: true,
        supportsNotifications: true,
        codecFor,
      };
    }),
  );

export const servedOver = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
  channel: Channel<ToView, ToMain>,
) =>
  rpcServer(group).pipe(Layer.provide(Layer.effect(RpcServer.Protocol, serverProtocol(channel))));
