import { expect, test } from "bun:test";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TaskChatInbox, taskChatInboxLayer } from "../src/task-chat-inbox";
import { runEffect } from "./support/effect";

const inquiry = (text: string, thread = `thread-${text}`) => ({
  text,
  from: "run-a-build-r1",
  at: 0,
  thread,
});

test("a Task chat the human has focused holds agent inquiries, counts them, and lets them in once in order on release or flush", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* TaskChatInbox;
      const typed: Array<string> = [];
      const send = (text: string) => Effect.sync(() => typed.push(text));

      expect(yield* inbox.deliver("task-1", inquiry("unfocused"), send("unfocused"))).toBe("sent");
      expect(typed).toEqual(["unfocused"]);

      yield* inbox.focus("task-1", true);
      expect(yield* inbox.deliver("task-1", inquiry("first"), send("first"))).toBe("held");
      expect(yield* inbox.deliver("task-1", inquiry("second"), send("second"))).toBe("held");
      expect(yield* inbox.deliver("task-2", inquiry("other chat"), send("other chat"))).toBe(
        "sent",
      );
      expect(typed).toEqual(["unfocused", "other chat"]);
      expect([...(yield* inbox.held)]).toEqual([["task-1", 2]]);

      expect(yield* inbox.focus("task-1", false)).toEqual([inquiry("first"), inquiry("second")]);
      expect(typed).toEqual(["unfocused", "other chat", "first", "second"]);
      expect((yield* inbox.held).size).toBe(0);

      yield* inbox.focus("task-1", true);
      yield* inbox.deliver("task-1", inquiry("third"), send("third"));
      expect(yield* inbox.flush("task-1")).toEqual([inquiry("third")]);
      expect(typed).toEqual(["unfocused", "other chat", "first", "second", "third"]);
      expect(yield* inbox.flush("task-1")).toEqual([]);
      expect(yield* inbox.deliver("task-1", inquiry("still focused"), send("still focused"))).toBe(
        "held",
      );
    }).pipe(Effect.provide(taskChatInboxLayer)),
  ));

test("a Task chat stays held until every focus on it is released, and a settled Thread's held question is dropped", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* TaskChatInbox;
      const typed: Array<string> = [];
      const send = (text: string) => Effect.sync(() => typed.push(text));

      yield* inbox.focus("task-1", true);
      yield* inbox.focus("task-1", true);
      yield* inbox.deliver("task-1", inquiry("kept"), send("kept"));
      yield* inbox.deliver("task-1", inquiry("answered", "thread-done"), send("answered"));
      yield* inbox.drop("thread-done");
      expect([...(yield* inbox.held)]).toEqual([["task-1", 1]]);

      expect(yield* inbox.focus("task-1", false)).toEqual([]);
      expect(typed).toEqual([]);
      expect(yield* inbox.focus("task-1", false)).toEqual([inquiry("kept")]);
      expect(typed).toEqual(["kept"]);
    }).pipe(Effect.provide(taskChatInboxLayer)),
  ));

test("a Task chat still being typed into does not hold up another Task's chat", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* TaskChatInbox;
      const stuck = yield* Deferred.make<void>();
      const slow = yield* Effect.forkChild(
        inbox.deliver("task-1", inquiry("slow"), Deferred.await(stuck)),
      );
      yield* Effect.yieldNow;
      const other = yield* inbox
        .deliver("task-2", inquiry("other"), Effect.void)
        .pipe(Effect.timeoutOption(Duration.seconds(1)));
      expect(other._tag).toBe("Some");
      yield* Deferred.succeed(stuck, undefined);
      expect(yield* Fiber.join(slow)).toBe("sent");
    }).pipe(Effect.provide(taskChatInboxLayer)),
  ));
