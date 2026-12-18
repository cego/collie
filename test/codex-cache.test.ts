import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Clock, Effect, Option, Queue, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  askedQuestions,
  boundThread,
  cachedBoundThread,
  CodexError,
  invalidateBoundThread,
  withBoundThread,
} from "../src/codex";
import type { CodexClient, CodexParams } from "../src/codex";
import { runEffect } from "./support/effect";

const decodeThreadParam = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }));
const threadIdOf = (params: CodexParams) =>
  Option.getOrElse(
    Option.map(decodeThreadParam(params), (p) => p.threadId),
    () => "",
  );

const makeClient = (
  url: string,
  handler: (method: string, params: CodexParams) => Effect.Effect<unknown, CodexError>,
) =>
  Effect.map(
    Queue.unbounded<{ method: string; params: unknown }>(),
    (notifications) =>
      ({
        url,
        call: (method, params) => handler(method, params),
        notifications,
      }) satisfies CodexClient,
  );

test("boundThread caches per (url, cwd), skips null/errors, and invalidates on demand", () =>
  runEffect(
    Effect.gen(function* () {
      const url = "ws://127.0.0.1:41001";
      const cwd = "/tmp/codex-cache-1";
      invalidateBoundThread(url);

      let threads: Array<string> = [];
      let calls = 0;
      const client = yield* makeClient(url, (method, params) =>
        Effect.sync(() => {
          calls += 1;
          if (method === "thread/loaded/list") {
            return { data: threads };
          }
          if (method === "thread/read") {
            return {
              thread: {
                id: threadIdOf(params),
                cwd,
                ephemeral: false,
              },
            };
          }
          return {};
        }),
      );

      expect(yield* boundThread(client, cwd)).toBeNull();
      expect(cachedBoundThread(url, cwd)).toBeNull();
      expect(calls).toBe(1);

      threads = ["thread-a"];
      expect(yield* boundThread(client, cwd)).toBe("thread-a");
      expect(cachedBoundThread(url, cwd)).toBe("thread-a");
      const callsAfterResolve = calls;

      expect(yield* boundThread(client, cwd)).toBe("thread-a");
      expect(yield* boundThread(client, cwd)).toBe("thread-a");
      expect(calls).toBe(callsAfterResolve);

      threads = ["thread-b"];
      invalidateBoundThread(url, cwd);
      expect(cachedBoundThread(url, cwd)).toBeNull();
      expect(yield* boundThread(client, cwd)).toBe("thread-b");
      expect(calls).toBeGreaterThan(callsAfterResolve);
      invalidateBoundThread(url);
    }),
  ));

test("withBoundThread invalidates and re-resolves once when a cached thread fails with CodexError", () =>
  runEffect(
    Effect.gen(function* () {
      const url = "ws://127.0.0.1:41002";
      const cwd = "/tmp/codex-cache-2";
      invalidateBoundThread(url);

      let activeThread = "thread-old";
      let listCalls = 0;
      const client = yield* makeClient(url, (method, params) =>
        Effect.sync(() => {
          if (method === "thread/loaded/list") {
            listCalls += 1;
            return { data: [activeThread] };
          }
          if (method === "thread/read") {
            return {
              thread: {
                id: threadIdOf(params),
                cwd,
                ephemeral: false,
              },
            };
          }
          return {};
        }),
      );

      expect(yield* boundThread(client, cwd)).toBe("thread-old");
      expect(listCalls).toBe(1);

      activeThread = "thread-new";
      const seen: Array<string> = [];
      const result = yield* withBoundThread(client, cwd, (threadId) =>
        Effect.suspend(() => {
          seen.push(threadId);
          if (threadId === "thread-old") {
            return Effect.fail(new CodexError({ message: "thread not found" }));
          }
          return Effect.succeed(`ok:${threadId}`);
        }),
      );

      expect(result).toBe("ok:thread-new");
      expect(seen).toEqual(["thread-old", "thread-new"]);
      expect(listCalls).toBe(2);
      expect(cachedBoundThread(url, cwd)).toBe("thread-new");
      invalidateBoundThread(url);
    }),
  ));

test("askedQuestions caches within TTL and refreshes after TTL or invalidation", () =>
  runEffect(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const url = "ws://127.0.0.1:41003";
      invalidateBoundThread(url);

      let itemCalls = 0;
      let items = [
        {
          turnId: "t1",
          item: { id: "q1", type: "agentMessage", questions: [{ title: "First?" }] },
        },
      ];
      const client = yield* makeClient(url, (method) =>
        Effect.sync(() => {
          if (method === "thread/items/list") {
            itemCalls += 1;
            return { data: items };
          }
          return {};
        }),
      );

      yield* Effect.gen(function* () {
        const first = yield* askedQuestions(client, "thread-1");
        expect(Arr.map(first, (q) => q.id)).toEqual(["q1"]);
        expect(itemCalls).toBe(1);

        items = [
          {
            turnId: "t2",
            item: { id: "q2", type: "agentMessage", questions: [{ title: "Second?" }] },
          },
          ...items,
        ];
        const second = yield* askedQuestions(client, "thread-1");
        expect(Arr.map(second, (q) => q.id)).toEqual(["q1"]);
        expect(itemCalls).toBe(1);

        yield* clock.adjust("1500 millis");
        const third = yield* askedQuestions(client, "thread-1");
        expect(Arr.map(third, (q) => q.id)).toEqual(["q1", "q2"]);
        expect(itemCalls).toBe(2);
      }).pipe(Effect.provideService(Clock.Clock, clock));

      invalidateBoundThread(url);
    }),
  ));

test("boundThreadCache evicts only the least-recently-used entry at capacity", () =>
  runEffect(
    Effect.gen(function* () {
      const url = "ws://127.0.0.1:41004";
      invalidateBoundThread(url);

      let activeCwd = "";
      let activeThread = "";
      const client = yield* makeClient(url, (method, params) =>
        Effect.sync(() => {
          if (method === "thread/loaded/list") {
            return { data: [activeThread] };
          }
          if (method === "thread/read") {
            return {
              thread: {
                id: threadIdOf(params),
                cwd: activeCwd,
                ephemeral: false,
              },
            };
          }
          return {};
        }),
      );

      for (let i = 0; i < 512; i += 1) {
        activeCwd = `/tmp/codex-lru-${i}`;
        activeThread = `thread-${i}`;
        expect(yield* boundThread(client, activeCwd)).toBe(activeThread);
      }

      expect(yield* boundThread(client, "/tmp/codex-lru-0")).toBe("thread-0");

      activeCwd = "/tmp/codex-lru-512";
      activeThread = "thread-512";
      expect(yield* boundThread(client, activeCwd)).toBe("thread-512");

      expect(cachedBoundThread(url, "/tmp/codex-lru-1")).toBeNull();
      expect(cachedBoundThread(url, "/tmp/codex-lru-0")).toBe("thread-0");
      expect(cachedBoundThread(url, "/tmp/codex-lru-2")).toBe("thread-2");
      expect(cachedBoundThread(url, "/tmp/codex-lru-512")).toBe("thread-512");
      invalidateBoundThread(url);
    }),
  ));

test("askedQuestionsCache evicts only the least-recently-used entry at capacity", () =>
  runEffect(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const url = "ws://127.0.0.1:41005";
      invalidateBoundThread(url);

      let itemCalls = 0;
      const client = yield* makeClient(url, (method, params) =>
        Effect.sync(() => {
          if (method === "thread/items/list") {
            itemCalls += 1;
            const threadId = threadIdOf(params);
            return {
              data: [
                {
                  turnId: "t1",
                  item: {
                    id: `q-${threadId}`,
                    type: "agentMessage",
                    questions: [{ title: `Question for ${threadId}` }],
                  },
                },
              ],
            };
          }
          return {};
        }),
      );

      yield* Effect.gen(function* () {
        for (let i = 0; i < 512; i += 1) {
          yield* askedQuestions(client, `thread-${i}`);
        }
        expect(itemCalls).toBe(512);

        yield* askedQuestions(client, "thread-0");
        expect(itemCalls).toBe(512);

        yield* askedQuestions(client, "thread-512");
        expect(itemCalls).toBe(513);

        yield* askedQuestions(client, "thread-0");
        yield* askedQuestions(client, "thread-2");
        yield* askedQuestions(client, "thread-512");
        expect(itemCalls).toBe(513);

        yield* askedQuestions(client, "thread-1");
        expect(itemCalls).toBe(514);
      }).pipe(Effect.provideService(Clock.Clock, clock));

      invalidateBoundThread(url);
    }),
  ));

test("askedQuestions stamps freshness after async completion and refuses stale hits after backward clock jump", () =>
  runEffect(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const url = "ws://127.0.0.1:41006";
      invalidateBoundThread(url);

      let itemCalls = 0;
      let delayMs = 900;
      const client = yield* makeClient(url, (method) =>
        Effect.gen(function* () {
          if (method === "thread/items/list") {
            itemCalls += 1;
            if (delayMs > 0) {
              yield* clock.adjust(`${delayMs} millis`);
            }
            return {
              data: [
                {
                  turnId: `t-${itemCalls}`,
                  item: {
                    id: `q-${itemCalls}`,
                    type: "agentMessage",
                    questions: [{ title: `Q ${itemCalls}` }],
                  },
                },
              ],
            };
          }
          return {};
        }),
      );

      yield* Effect.gen(function* () {
        yield* clock.setTime(10_000);
        const first = yield* askedQuestions(client, "thread-time");
        expect(Arr.map(first, (q) => q.id)).toEqual(["q-1"]);
        expect(itemCalls).toBe(1);

        delayMs = 0;
        yield* clock.adjust("500 millis");
        const second = yield* askedQuestions(client, "thread-time");
        expect(Arr.map(second, (q) => q.id)).toEqual(["q-1"]);
        expect(itemCalls).toBe(1);

        yield* clock.setTime(5000);
        const third = yield* askedQuestions(client, "thread-time");
        expect(Arr.map(third, (q) => q.id)).toEqual(["q-2"]);
        expect(itemCalls).toBe(2);
      }).pipe(Effect.provideService(Clock.Clock, clock));

      invalidateBoundThread(url);
    }),
  ));
