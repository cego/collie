import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Deferred, Duration, Effect, Fiber, Layer, Queue, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { runRecordsLayer } from "../src/run-records";
import { storeLayer } from "../src/store";
import { Collaboration, collaborationLayer, waitingOnThreadOf } from "../src/collaboration";
import type { ThreadDeliverer } from "../src/collaboration";
import { runEffect } from "./support/effect";

interface RecordedDelivery {
  readonly target: string;
  readonly text: string;
  readonly request: string;
  readonly thread: string;
}

const makeTestLayer = (
  deliveries: Array<RecordedDelivery>,
  deliveredGate?: Deferred.Deferred<void>,
) => {
  const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
  const deliverer: ThreadDeliverer = {
    deliver: (opts) =>
      Effect.gen(function* () {
        deliveries.push({
          target: opts.target,
          text: opts.text,
          request: opts.request,
          thread: opts.thread,
        });
        if (deliveredGate !== undefined) {
          yield* Deferred.succeed(deliveredGate, undefined);
        }
        return { delivered: true, resolvedTarget: opts.target };
      }),
  };
  return collaborationLayer(deliverer).pipe(
    Layer.provideMerge(runRecordsLayer),
    Layer.provideMerge(storeLayer()),
    Layer.provideMerge(sqlite),
    Layer.provideMerge(Reactivity.layer),
  );
};

test("ask blocks inline and returns reply directly when answered before timeout, and continues multi-turn threads", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const askedGate = yield* Deferred.make<void>();
      const layer = makeTestLayer(deliveries, askedGate);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const askFiber = yield* Effect.forkChild(
          collab.ask(
            {
              to: "run:run-b",
              question: "Which schema owns this table?",
              task: "task-1",
              project: "project-1",
              waitSeconds: 60,
            },
            {
              request: "req-ask-1",
              actor: {
                origin: "agent",
                name: "run-a-build-r1",
                run: "run-a",
                agent: "run-a-build-r1",
              },
            },
          ),
        );
        yield* Deferred.await(askedGate);
        expect(deliveries).toHaveLength(1);
        const threadId = deliveries[0]!.thread;
        expect(deliveries[0]!.target).toBe("run:run-b");
        expect(deliveries[0]!.text).toContain(threadId);
        expect(deliveries[0]!.text).toContain("Which schema owns this table?");

        const replied = yield* collab.reply(
          {
            thread: threadId,
            answer: "store.ts owns collie_threads.",
          },
          {
            request: "req-reply-1",
            actor: { origin: "agent", name: "run-b-plan-r1", run: "run-b", agent: "run-b-plan-r1" },
          },
        );
        expect(replied.status).toBe("answered");
        expect(replied.thread).toBe(threadId);
        expect(replied.turn).toBe(1);
        expect(replied.woke).toBe(true);

        const asked = yield* Fiber.join(askFiber);
        expect(asked.status).toBe("answered");
        if (asked.status === "answered") {
          expect(asked.thread).toBe(threadId);
          expect(asked.turn).toBe(1);
          expect(asked.reply.body).toBe("store.ts owns collie_threads.");
          expect(asked.reply.from.run).toBe("run-b");
        }

        const followUpFiber = yield* Effect.forkChild(
          collab.ask(
            {
              to: "run:run-b",
              thread: threadId,
              question: "Should it use ROWID?",
              waitSeconds: 60,
            },
            {
              request: "req-ask-2",
              actor: {
                origin: "agent",
                name: "run-a-build-r1",
                run: "run-a",
                agent: "run-a-build-r1",
              },
            },
          ),
        );
        yield* Effect.yieldNow;
        yield* collab.reply(
          { thread: threadId, answer: "Yes, standard ROWID." },
          {
            request: "req-reply-2",
            actor: { origin: "agent", name: "run-b-plan-r1", run: "run-b", agent: "run-b-plan-r1" },
          },
        );
        const turn2 = yield* Fiber.join(followUpFiber);
        expect(turn2.status).toBe("answered");
        expect(turn2.thread).toBe(threadId);
        expect(turn2.turn).toBe(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("ask exceeding inline wait returns waiting, records waiting_on_thread, and reply wakes asker via delivery", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const askedGate = yield* Deferred.make<void>();
      const layer = makeTestLayer(deliveries, askedGate);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const askFiber = yield* Effect.forkChild(
          collab.ask(
            {
              to: "run:run-b",
              question: "Can we change the public API?",
              task: "task-2",
              waitSeconds: 30,
            },
            {
              request: "req-ask-wait",
              actor: {
                origin: "agent",
                name: "run-a-build-r1",
                run: "run-a",
                agent: "run-a-build-r1",
              },
            },
          ),
        );
        yield* Deferred.await(askedGate);
        yield* TestClock.adjust(Duration.seconds(31));
        const result = yield* Fiber.join(askFiber);
        expect(result.status).toBe("waiting");
        if (result.status === "waiting") {
          expect(result.waitingOn).toBe("run:run-b");
        }
        const waiting = yield* waitingOnThreadOf("run-a", "run-a-build-r1");
        expect(waiting).not.toBeNull();
        expect(waiting?.thread).toBe(result.thread);

        const settled = yield* collab.reply(
          { thread: result.thread, answer: "Yes, keep backward compatibility." },
          {
            request: "req-reply-late",
            actor: { origin: "agent", name: "run-b-plan-r1", run: "run-b", agent: "run-b-plan-r1" },
          },
        );
        expect(settled.status).toBe("answered");
        expect(settled.woke).toBe(true);
        expect(yield* waitingOnThreadOf("run-a", "run-a-build-r1")).toBeNull();
        expect(deliveries).toHaveLength(2);
        expect(deliveries[1]!.target).toBe("run:run-a:run-a-build-r1");
        expect(deliveries[1]!.text).toContain("Yes, keep backward compatibility.");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("threads supports scope/status filters, incremental seq > lastSeq deltas, PubSub events, and typed errors", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const received = yield* Queue.unbounded<string>();
        yield* Effect.forkScoped(
          Stream.runForEach(collab.events, (event) =>
            Queue.offer(received, event._tag).pipe(Effect.asVoid),
          ),
        );
        yield* Effect.yieldNow;

        const first = yield* collab.ask(
          {
            to: "run:run-b",
            question: "Q1",
            task: "task-1",
            project: "proj-1",
            waitSeconds: 0,
          },
          {
            request: "r1",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        const second = yield* collab.ask(
          {
            to: "run:run-c",
            question: "Q2",
            task: "task-2",
            project: "proj-2",
            waitSeconds: 0,
          },
          {
            request: "r2",
            actor: { origin: "agent", name: "a2", run: "run-d", agent: "a2" },
          },
        );

        const task1Only = yield* collab.threads({ task: "task-1" });
        expect(Arr.map(task1Only.threads, (t) => t.thread.id)).toEqual([first.thread]);
        expect(task1Only.threads[0]!.messages).toHaveLength(1);

        const waitingOnly = yield* collab.threads({ status: ["waiting"] });
        expect(waitingOnly.threads).toHaveLength(2);
        const cursor = waitingOnly.lastSeq;
        expect(cursor).toBeGreaterThan(0);

        yield* collab.reply(
          { thread: first.thread, answer: "A1" },
          {
            request: "r3",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );

        const delta = yield* collab.threads({ lastSeq: cursor });
        expect(delta.threads).toHaveLength(1);
        expect(delta.threads[0]!.thread.id).toBe(first.thread);
        expect(Arr.map(delta.threads[0]!.messages, (m) => m.body)).toEqual(["A1"]);
        expect(delta.lastSeq).toBeGreaterThan(cursor);

        const missing = yield* collab
          .reply(
            { thread: "thread-missing", answer: "nope" },
            { request: "r4", actor: { origin: "cli", name: "human", run: null, agent: null } },
          )
          .pipe(Effect.flip);
        expect(missing._tag).toBe("ThreadNotFound");

        const invalid = yield* collab
          .ask(
            { to: "run:run-b", question: "   " },
            { request: "r5", actor: { origin: "cli", name: "human", run: null, agent: null } },
          )
          .pipe(Effect.flip);
        expect(invalid._tag).toBe("ThreadInvalidInput");

        const eventTags = yield* Queue.takeAll(received);
        expect(eventTags.length).toBeGreaterThanOrEqual(2);
        expect(second.status).toBe("waiting");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));
