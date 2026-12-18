import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { Data, Effect, Option, Schema, flow, Result } from "effect";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import type { Declaration } from "./board-model";
import { isString } from "./schema";

const DECLARE_REQUEST = "bridge";
const MAX_HANDSHAKE_BYTES = 64 * 1024;

const encodeFrame = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.TaggedStruct("Exit", {
      requestId: Schema.Union([Schema.String, Schema.Finite]),
      exit: Schema.Struct({ _tag: Schema.String }),
    }),
  ),
);

export class ChannelRefused extends Data.TaggedError("ChannelRefused")<{
  readonly reason: string;
}> {}

export interface FarEnd {
  readonly write: (chunk: Uint8Array) => void;
  readonly end: (done: () => void) => void;
  readonly read: (deliver: (chunk: Uint8Array) => void, done: () => void) => void;
  // WARNING: called once the host takes the declaration, before any of its bytes.
  readonly ready?: () => void;
}

const frameOf = (payload: Declaration) => {
  const declare: RpcMessage.RequestEncoded = {
    _tag: "Request",
    id: DECLARE_REQUEST,
    tag: "declare",
    payload,
    headers: [],
  };
  return `${encodeFrame(declare)}\n`;
};

// WARNING: the declaration is made here from this end's knowledge, so the far end cannot change it.
export const channelInto = (socket: string | Socket, declaration: Declaration, far: FarEnd) =>
  Effect.callback<void, ChannelRefused>((resume) => {
    const conn = isString(socket) ? createConnection(socket) : socket;
    let seen = Buffer.alloc(0);
    let ready = false;
    let settled = false;
    const refuse = (reason: string) => {
      if (settled) {
        return;
      }
      settled = true;
      conn.destroy();
      resume(Effect.fail(new ChannelRefused({ reason })));
    };
    const handshake = (chunk: Buffer) => {
      if (settled) {
        return;
      }
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf(0x0a);
      if (end === -1) {
        if (seen.length > MAX_HANDSHAKE_BYTES) {
          conn.off("data", handshake);
          return refuse(`the host declaration reply exceeded ${MAX_HANDSHAKE_BYTES} bytes`);
        }
        return;
      }
      conn.off("data", handshake);
      if (end > MAX_HANDSHAKE_BYTES) {
        return refuse(`the host declaration reply exceeded ${MAX_HANDSHAKE_BYTES} bytes`);
      }
      const line = seen.subarray(0, end).toString("utf8");
      const rest = Buffer.from(seen.subarray(end + 1));
      seen = Buffer.alloc(0);
      const answer = decodeReply(line);
      if (Option.isNone(answer) || answer.value.requestId !== DECLARE_REQUEST) {
        return refuse(`the host answered the declaration with ${line}`);
      }
      if (answer.value.exit._tag !== "Success") {
        return refuse(`the host refused the declaration: ${line}`);
      }
      ready = true;
      far.ready?.();
      if (rest.length > 0) {
        far.write(rest);
      }
      conn.on("data", (more: Buffer) => far.write(more));
      far.read(
        (chunk) => conn.write(chunk),
        () => conn.end(),
      );
    };
    conn.on("data", handshake);
    if (conn.connecting) {
      conn.once("connect", () => conn.write(frameOf(declaration)));
    } else {
      conn.write(frameOf(declaration));
    }
    conn.on("error", (cause) => refuse(String(cause)));
    conn.on("close", () => {
      if (settled) {
        return;
      }
      if (!ready) {
        return refuse("the host hung up before it answered the declaration");
      }
      settled = true;
      far.end(() => resume(Effect.void));
    });
    conn.resume();
    return Effect.sync(() => {
      settled = true;
      conn.destroy();
    });
  });
