import { expect, test } from "bun:test";
import { Effect } from "effect";
import { TaskChatInbox, taskChatInboxLayer } from "../src/task-chat-inbox";
import { runEffect } from "./support/effect";

const inquiry = (text: string) => ({ text, from: "run-a-build-r1", at: 0 });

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

      yield* inbox.focus("task-1", false);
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
