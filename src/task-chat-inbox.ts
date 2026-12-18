import { Context, Effect, Layer, Option, Queue, Schema, Semaphore } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { THREADS } from "./collaboration-model";

export const QueuedInquiry = Schema.Struct({
  text: Schema.String,
  from: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});
export type QueuedInquiry = typeof QueuedInquiry.Type;

interface Held {
  readonly inquiry: QueuedInquiry;
  readonly send: Effect.Effect<void>;
}

interface Chat {
  focused: boolean;
  readonly queue: Queue.Queue<Held>;
}

export interface TaskChatInboxApi {
  readonly deliver: <E, R>(
    task: string,
    inquiry: QueuedInquiry,
    send: Effect.Effect<void, E, R>,
  ) => Effect.Effect<"held" | "sent", E, R>;
  readonly focus: (task: string, focused: boolean) => Effect.Effect<void>;
  readonly flush: (task: string) => Effect.Effect<number>;
  readonly held: Effect.Effect<ReadonlyMap<string, number>>;
}

export class TaskChatInbox extends Context.Service<TaskChatInbox, TaskChatInboxApi>()(
  "collie/TaskChatInbox",
) {}

export const taskChatInboxLayer = Layer.effect(TaskChatInbox)(
  Effect.gen(function* () {
    const reactivity = Option.getOrUndefined(yield* Effect.serviceOption(Reactivity.Reactivity));
    const moved = reactivity === undefined ? Effect.void : reactivity.invalidate([THREADS]);
    const lock = yield* Semaphore.make(1);
    const chats = new Map<string, Chat>();
    const chatOf = Effect.fnUntraced(function* (task: string) {
      const had = chats.get(task);
      if (had !== undefined) {
        return had;
      }
      const chat: Chat = { focused: false, queue: yield* Queue.unbounded<Held>() };
      chats.set(task, chat);
      return chat;
    });
    const drain = Effect.fnUntraced(function* (chat: Chat) {
      const held = yield* Queue.clear(chat.queue);
      for (const one of held) {
        yield* one.send;
      }
      if (held.length > 0) {
        yield* moved;
      }
      return held.length;
    });
    const api: TaskChatInboxApi = {
      deliver: <E, R>(task: string, inquiry: QueuedInquiry, send: Effect.Effect<void, E, R>) =>
        Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            const chat = yield* chatOf(task);
            if (!chat.focused) {
              yield* send;
              return "sent" as const;
            }
            const context = yield* Effect.context<R>();
            yield* Queue.offer(chat.queue, {
              inquiry,
              send: send.pipe(
                Effect.provideContext(context),
                Effect.catchCause((cause) =>
                  Effect.logWarning("a held Task chat inquiry was not delivered", cause),
                ),
              ),
            });
            yield* moved;
            return "held" as const;
          }),
        ),
      focus: (task, focused) =>
        Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            const chat = yield* chatOf(task);
            chat.focused = focused;
            if (!focused) {
              yield* drain(chat);
            }
          }),
        ),
      flush: (task) => Semaphore.withPermits(lock, 1)(Effect.flatMap(chatOf(task), drain)),
      held: Effect.gen(function* () {
        const counts = new Map<string, number>();
        for (const [task, chat] of chats) {
          const size = yield* Queue.size(chat.queue);
          if (size > 0) {
            counts.set(task, size);
          }
        }
        const returned: ReadonlyMap<string, number> = counts;
        return returned;
      }),
    };
    return api;
  }),
);
