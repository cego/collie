import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, Layer, Queue, Scheduler, Schema, Stream } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import { engineEnd } from "../src/door";
import type { FromDoor, ToDoor } from "../src/door";
import { runEffect } from "./support/effect";

const Ping = Rpc.make("ping", { success: Schema.String });
const Ticks = Rpc.make("ticks", { success: Schema.Finite, stream: true });
const Group = RpcGroup.make(Ping, Ticks);

type Response = Extract<ToDoor, { _tag: "Response" }>;

const served = Effect.fnUntraced(function* (ticks: Stream.Stream<number> = Stream.never) {
  const replies = yield* Queue.unbounded<Response>();
  let receive: (message: FromDoor) => void = () => {};
  const engine = yield* engineEnd(
    {
      post: (message) => {
        if (message._tag === "Response") {
          Queue.offerUnsafe(replies, message);
        }
      },
      listen: (deliver) => {
        receive = deliver;
      },
    },
    Group,
  );
  yield* Layer.build(
    RpcServer.layer(Group).pipe(
      Layer.provide(Group.toLayer({ ping: () => Effect.succeed("pong"), ticks: () => ticks })),
      Layer.provide(engine.protocol),
    ),
  ).pipe(Effect.forkScoped);
  receive({ _tag: "Listening" });
  const frame = (conn: number, frame: RpcMessage.FromClientEncoded) =>
    receive({ _tag: "Request", conn, frame });
  const request = (conn: number, id: string, tag: string) =>
    frame(conn, { _tag: "Request", id, tag, payload: null, headers: [] });
  const waitFor = (matches: (reply: Response) => boolean) =>
    Queue.take(replies).pipe(Effect.repeat({ until: matches }));
  const answer = (conn: number, id: string) =>
    waitFor(
      (one) => one.conn === conn && one.frame._tag === "Exit" && String(one.frame.requestId) === id,
    );
  const chunk = (conn: number, id: string, value: number) =>
    waitFor(
      (one) =>
        one.conn === conn &&
        one.frame._tag === "Chunk" &&
        String(one.frame.requestId) === id &&
        one.frame.values.includes(value),
    );
  return { frame, request, answer, chunk, replies };
});

test("a client that half-closed and still writes leaves every other client answered", () =>
  runEffect(
    Effect.gen(function* () {
      const { frame, request, answer } = yield* served();

      request(1, "a", "ping");
      yield* answer(1, "a");

      // WARNING: One client's frame must not end the shared loop: a half-closed connection's late frame is refused for that connection alone.
      request(2, "s", "ticks");
      frame(2, { _tag: "Eof" });
      frame(2, { _tag: "Ack", requestId: "gone" });

      request(3, "b", "ping");
      expect((yield* answer(3, "b")).frame).toMatchObject({
        _tag: "Exit",
        exit: { _tag: "Success", value: "pong" },
      });
    }),
  ));

test("the engine answers a request while background continuations wait for a turn", () =>
  runEffect(
    Effect.gen(function* () {
      const background: Array<() => void> = [];
      let held = false;
      const scheduler = new Scheduler.MixedScheduler("async", (task) => {
        if (held) {
          background.push(task);
        } else {
          queueMicrotask(task);
        }
        return () => {};
      });
      const { request, answer, replies } = yield* served().pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      request(1, "ready", "ping");
      yield* answer(1, "ready");
      yield* Effect.yieldNow;

      const dispatcher = scheduler.makeDispatcher();
      held = true;
      let ran = false;
      dispatcher.scheduleTask(() => {
        ran = true;
      }, 0);
      request(1, "during", "ping");
      yield* Effect.yieldNow;
      expect(Queue.takeUnsafe(replies)).toMatchObject({
        _tag: "Success",
        value: { conn: 1, frame: { _tag: "Exit", requestId: "during" } },
      });
      expect(ran).toBe(false);
    }),
  ));

test("an RPC stream gives the host a turn after its first chunk", () =>
  runEffect(
    Effect.gen(function* () {
      const scheduler = new Scheduler.MixedScheduler();
      const order: Array<string> = [];
      const later = Effect.forEach(Arr.range(1, 20), () => Effect.yieldNow, { discard: true }).pipe(
        Effect.andThen(Effect.sync(() => order.push("stream"))),
        Effect.as(2),
      );
      const { frame, request, chunk } = yield* served(
        Stream.concat(Stream.succeed(1), Stream.fromEffect(later)),
      ).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      request(1, "s", "ticks");
      yield* chunk(1, "s", 1);

      scheduler.makeDispatcher().scheduleTask(() => order.push("host"), 0);
      frame(1, { _tag: "Ack", requestId: "s" });
      yield* chunk(1, "s", 2);
      expect(order).toEqual(["host", "stream"]);
    }),
  ));
