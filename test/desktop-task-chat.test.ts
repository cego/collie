import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HostRefused } from "../src/board-model";
import type { ActionResult } from "../src/board-model";
import { taskChatOn } from "../desktop/src/bun/machine";
import type { Door, Reached } from "../desktop/src/bun/machine";
import { runEffect } from "./support/effect";

const OPENED = {
  terminal: "t1-chat",
  harness: "claude",
  model: "opus",
  attach: "hc attach t1-chat",
};

const hostAnswering = (answer: Effect.Effect<ReadonlyArray<ActionResult>, HostRefused>) => {
  const asked: Array<unknown> = [];
  const desktop: Partial<Door> = {
    // WARNING: taskChatOn calls act with a payload alone, and reads only its results.
    act: ((payload: Parameters<Door["act"]>[0]) =>
      Effect.suspend(() => (asked.push(payload), answer))) as Door["act"],
  };
  // WARNING: taskChatOn calls only act.
  const door: Reached = { machine: { profile: "vm", name: "vm-mk" }, desktop: desktop as Door };
  return { door, asked };
};

test("the host's Task chat comes back as the terminal it named, asked once as task_chat", () =>
  runEffect(
    Effect.gen(function* () {
      const { door, asked } = hostAnswering(
        Effect.succeed([{ kind: "task_chat", state: "applied", note: "", chat: OPENED }]),
      );
      expect(yield* taskChatOn(door, "rq-1", "t1")).toEqual({ _tag: "Opened", chat: OPENED });
      expect(asked).toEqual([{ actions: [{ kind: "task_chat", task: "t1" }], request: "rq-1" }]);
    }),
  ));

test("a host that does not take task_chat answers not offered rather than an error", () =>
  runEffect(
    Effect.gen(function* () {
      const { door } = hostAnswering(
        Effect.fail(
          new HostRefused({
            reason:
              'invalid_input: actions[0] has kind "task_chat", which is not a kind Collie takes',
          }),
        ),
      );
      expect(yield* taskChatOn(door, "rq-1", "t1")).toEqual({ _tag: "NotOffered" });
    }),
  ));

test("any other refusal of the Task chat is still said as the host's error", () =>
  runEffect(
    Effect.gen(function* () {
      const reason = 'invalid_input: No Task "t9" here; `collie task list` names them.';
      const { door } = hostAnswering(Effect.fail(new HostRefused({ reason })));
      const failed = yield* Effect.flip(taskChatOn(door, "rq-1", "t9"));
      expect(failed.reason).toBe(reason);
    }),
  ));
