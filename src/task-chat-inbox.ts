import * as Arr from "effect/Array";
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { THREADS } from "./collaboration-model";
import type { QueuedInquiry } from "./collaboration-model";

interface Held {
  readonly inquiry: QueuedInquiry;
  readonly send: Effect.Effect<void>;
}

interface Chat {
  focused: number;
  held: Array<Held>;
  readonly lock: Semaphore.Semaphore;
}

export interface TaskChatInboxApi {
  readonly deliver: <E, R>(
    task: string,
    inquiry: QueuedInquiry,
    send: Effect.Effect<void, E, R>,
  ) => Effect.Effect<"held" | "sent", E, R>;
  readonly focus: (task: string, focused: boolean) => Effect.Effect<ReadonlyArray<QueuedInquiry>>;
  readonly flush: (task: string) => Effect.Effect<ReadonlyArray<QueuedInquiry>>;
  readonly drop: (thread: string) => Effect.Effect<void>;
  readonly held: Effect.Effect<ReadonlyMap<string, number>>;
}

export class TaskChatInbox extends Context.Service<TaskChatInbox, TaskChatInboxApi>()(
  "collie/TaskChatInbox",
) {}

export const taskChatInboxLayer = Layer.effect(TaskChatInbox)(
  Effect.gen(function* () {
    const reactivity = Option.getOrUndefined(yield* Effect.serviceOption(Reactivity.Reactivity));
    const moved = reactivity === undefined ? Effect.void : reactivity.invalidate([THREADS]);
    const chats = new Map<string, Chat>();
    const chatOf = (task: string) => {
      const had = chats.get(task);
      if (had !== undefined) {
        return had;
      }
      const chat: Chat = { focused: 0, held: [], lock: Semaphore.makeUnsafe(1) };
      chats.set(task, chat);
      return chat;
    };
    const locked = <A, E, R>(task: string, work: (chat: Chat) => Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const chat = chatOf(task);
        return Semaphore.withPermits(chat.lock, 1)(work(chat));
      });
    const drain = Effect.fnUntraced(function* (chat: Chat) {
      const held = chat.held;
      chat.held = [];
      for (const one of held) {
        yield* one.send;
      }
      if (held.length > 0) {
        yield* moved;
      }
      return Arr.map(held, (one) => one.inquiry);
    });
    const api: TaskChatInboxApi = {
      deliver: <E, R>(task: string, inquiry: QueuedInquiry, send: Effect.Effect<void, E, R>) =>
        locked(task, (chat) =>
          Effect.gen(function* () {
            if (chat.focused === 0) {
              yield* send;
              return "sent" as const;
            }
            const context = yield* Effect.context<R>();
            chat.held.push({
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
        locked(task, (chat) => {
          chat.focused = Math.max(0, chat.focused + (focused ? 1 : -1));
          return chat.focused === 0 ? drain(chat) : Effect.succeed([]);
        }),
      flush: (task) => locked(task, drain),
      drop: (thread) =>
        Effect.suspend(() => {
          let dropped = 0;
          for (const chat of chats.values()) {
            const kept = Arr.filter(chat.held, (one) => one.inquiry.thread !== thread);
            dropped += chat.held.length - kept.length;
            chat.held = kept;
          }
          return dropped > 0 ? moved : Effect.void;
        }),
      held: Effect.sync(() => {
        const counts = new Map<string, number>();
        for (const [task, chat] of chats) {
          if (chat.held.length > 0) {
            counts.set(task, chat.held.length);
          }
        }
        const returned: ReadonlyMap<string, number> = counts;
        return returned;
      }),
    };
    return api;
  }),
);
