import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Deferred, Duration, Effect, Fiber, Layer, Queue, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { runRecordsLayer } from "../src/run-records";
import { storeLayer } from "../src/store";
import {
  DeliveryPhase,
  MAX_THREAD_HOPS,
  MAX_THREAD_TURNS,
  deliveryPhaseOf,
} from "../src/collaboration-model";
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
  options?: {
    readonly deliveredGate?: Deferred.Deferred<void>;
    readonly deliver?: (opts: {
      readonly target: string;
      readonly text: string;
      readonly request: string;
      readonly thread: string;
    }) => Effect.Effect<{ readonly delivered: boolean; readonly resolvedTarget: string }>;
  },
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
        if (options?.deliveredGate !== undefined) {
          yield* Deferred.succeed(options.deliveredGate, undefined);
        }
        if (options?.deliver !== undefined) {
          return yield* options.deliver(opts);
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
      const layer = makeTestLayer(deliveries, { deliveredGate: askedGate });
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
      const layer = makeTestLayer(deliveries, { deliveredGate: askedGate });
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

test("ask to an undeliverable target fails with ThreadTargetUnavailable without waiting or setting waiting_on_thread", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) => Effect.succeed({ delivered: false, resolvedTarget: opts.target }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const failure = yield* collab
          .ask(
            {
              to: "agent:missing-agent",
              question: "Are you there?",
              waitSeconds: 60,
            },
            {
              request: "req-undeliverable",
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          )
          .pipe(Effect.flip);
        expect(failure._tag).toBe("ThreadTargetUnavailable");
        expect(yield* waitingOnThreadOf("run-a", "a1")).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("retrying an opening ask with the same request_id reuses the first Thread without creating a duplicate or re-delivering", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const first = yield* collab.ask(
          {
            to: "run:run-b",
            question: "Should we reuse this Thread?",
            task: "task-idemp",
            waitSeconds: 0,
          },
          {
            request: "req-open-once",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        const retry = yield* collab.ask(
          {
            to: "run:run-b",
            question: "Should we reuse this Thread?",
            task: "task-idemp",
            waitSeconds: 0,
          },
          {
            request: "req-open-once",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(retry.thread).toBe(first.thread);
        expect(deliveries).toHaveLength(1);
        const listed = yield* collab.threads({ task: "task-idemp" });
        expect(listed.threads).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("reply on an already answered Thread with a new request_id fails with ThreadConflict", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          {
            to: "run:run-b",
            question: "Single reply only?",
            waitSeconds: 0,
          },
          {
            request: "req-conflict-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        const firstReply = yield* collab.reply(
          { thread: asked.thread, answer: "First answer." },
          {
            request: "req-conflict-reply-1",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );
        expect(firstReply.status).toBe("answered");

        const duplicateSameReq = yield* collab.reply(
          { thread: asked.thread, answer: "First answer." },
          {
            request: "req-conflict-reply-1",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );
        expect(duplicateSameReq.seq).toBe(firstReply.seq);

        const secondReply = yield* collab
          .reply(
            { thread: asked.thread, answer: "Stale second answer." },
            {
              request: "req-conflict-reply-2",
              actor: { origin: "agent", name: "b2", run: "run-b", agent: "b2" },
            },
          )
          .pipe(Effect.flip);
        expect(secondReply._tag).toBe("ThreadConflict");
        expect(deliveries).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("status transitions without a new message advance last_seq so delta reads observe them", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const askedGate = yield* Deferred.make<void>();
      const layer = makeTestLayer(deliveries, { deliveredGate: askedGate });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const askFiber = yield* Effect.forkChild(
          collab.ask(
            {
              to: "run:run-b",
              question: "Observe open to waiting transition?",
              task: "task-delta",
              waitSeconds: 30,
            },
            {
              request: "req-delta-1",
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          ),
        );
        yield* Deferred.await(askedGate);
        const beforeTimeout = yield* collab.threads({ task: "task-delta" });
        expect(beforeTimeout.threads).toHaveLength(1);
        expect(beforeTimeout.threads[0]!.thread.status).toBe("open");
        const openCursor = beforeTimeout.lastSeq;

        yield* TestClock.adjust(Duration.seconds(31));
        const waitingRes = yield* Fiber.join(askFiber);
        expect(waitingRes.status).toBe("waiting");

        const waitingDelta = yield* collab.threads({ lastSeq: openCursor });
        expect(waitingDelta.threads).toHaveLength(1);
        expect(waitingDelta.threads[0]!.thread.id).toBe(waitingRes.thread);
        expect(waitingDelta.threads[0]!.thread.status).toBe("waiting");
        expect(waitingDelta.lastSeq).toBeGreaterThan(openCursor);

        const second = yield* collab.ask(
          {
            to: "run:run-c",
            question: "Second thread after status bump",
            task: "task-delta",
            waitSeconds: 0,
          },
          {
            request: "req-delta-2",
            actor: { origin: "agent", name: "a2", run: "run-d", agent: "a2" },
          },
        );
        const secondDelta = yield* collab.threads({ lastSeq: waitingDelta.lastSeq });
        expect(Arr.map(secondDelta.threads, (t) => t.thread.id)).toEqual([second.thread]);
        expect(secondDelta.threads[0]!.messages).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("opening-ask request idempotency is scoped to the requester and rejects changed arguments", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const fromA = yield* collab.ask(
          { to: "run:run-b", question: "Question from A", task: "task-scope", waitSeconds: 0 },
          { request: "ask-1", actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" } },
        );
        const fromC = yield* collab.ask(
          { to: "run:run-x", question: "Question from C", task: "task-scope", waitSeconds: 0 },
          { request: "ask-1", actor: { origin: "agent", name: "c1", run: "run-c", agent: "c1" } },
        );

        expect(fromC.thread).not.toBe(fromA.thread);
        expect(deliveries).toHaveLength(2);
        expect(yield* waitingOnThreadOf("run-a", "a1")).not.toBeNull();
        expect(yield* waitingOnThreadOf("run-c", "c1")).not.toBeNull();

        const conflict = yield* collab
          .ask(
            {
              to: "run:run-b",
              question: "Different question with same request id",
              task: "task-scope",
              waitSeconds: 0,
            },
            { request: "ask-1", actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" } },
          )
          .pipe(Effect.flip);
        expect(conflict._tag).toBe("ThreadConflict");

        const targetConflict = yield* collab
          .ask(
            {
              to: "run:run-z",
              question: "Question from A",
              task: "task-scope",
              waitSeconds: 0,
            },
            { request: "ask-1", actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" } },
          )
          .pipe(Effect.flip);
        expect(targetConflict._tag).toBe("ThreadConflict");

        yield* collab.reply(
          { thread: fromA.thread, answer: "Answer for A" },
          {
            request: "reply-1",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );
        const replyConflict = yield* collab
          .reply(
            { thread: fromA.thread, answer: "Changed answer with same request id" },
            {
              request: "reply-1",
              actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
            },
          )
          .pipe(Effect.flip);
        expect(replyConflict._tag).toBe("ThreadConflict");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("retrying an ask after delivery failure re-attempts delivery and never parks on an undelivered Thread", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      let available = false;
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) => Effect.succeed({ delivered: available, resolvedTarget: opts.target }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const firstFailure = yield* collab
          .ask(
            { to: "agent:flaky", question: "Are you up?", waitSeconds: 0 },
            {
              request: "req-flaky",
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          )
          .pipe(Effect.flip);
        expect(firstFailure._tag).toBe("ThreadTargetUnavailable");
        expect(yield* waitingOnThreadOf("run-a", "a1")).toBeNull();

        const retryWhileDown = yield* collab
          .ask(
            { to: "agent:flaky", question: "Are you up?", waitSeconds: 0 },
            {
              request: "req-flaky",
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          )
          .pipe(Effect.flip);
        expect(retryWhileDown._tag).toBe("ThreadTargetUnavailable");
        expect(yield* waitingOnThreadOf("run-a", "a1")).toBeNull();
        expect(deliveries).toHaveLength(2);

        available = true;
        const retryWhenUp = yield* collab.ask(
          { to: "agent:flaky", question: "Are you up?", waitSeconds: 0 },
          {
            request: "req-flaky",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(retryWhenUp.status).toBe("waiting");
        expect(deliveries).toHaveLength(3);
        const listed = yield* collab.threads({ thread: retryWhenUp.thread });
        expect(listed.threads[0]!.thread.deliveryState).toBe("delivered");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("status-filtered delta reads paginate ascending by last_seq without skipping Threads", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const t1 = yield* collab.ask(
          { to: "run:r1", question: "Q1", task: "task-page", project: "proj-page", waitSeconds: 0 },
          { request: "p-1", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );
        const t2 = yield* collab.ask(
          { to: "run:r2", question: "Q2", task: "task-page", project: "proj-page", waitSeconds: 0 },
          { request: "p-2", actor: { origin: "agent", name: "a2", run: "run-2", agent: "a2" } },
        );
        const t3 = yield* collab.ask(
          { to: "run:r3", question: "Q3", task: "task-page", project: "proj-page", waitSeconds: 0 },
          { request: "p-3", actor: { origin: "agent", name: "a3", run: "run-3", agent: "a3" } },
        );

        const expected = [t1.thread, t2.thread, t3.thread];

        for (const filter of [
          { task: "task-page", status: ["waiting"] as const },
          { project: "proj-page", status: ["waiting"] as const },
          { status: ["waiting"] as const },
        ]) {
          const page1 = yield* collab.threads({ ...filter, limit: 2 });
          expect(page1.threads).toHaveLength(2);
          const page2 = yield* collab.threads({ ...filter, lastSeq: page1.lastSeq, limit: 2 });
          expect(page2.threads).toHaveLength(1);
          const seen = Arr.map([...page1.threads, ...page2.threads], (entry) => entry.thread.id);
          expect(seen).toEqual(expected);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("escalate transfers ownership up task -> pm -> human, enforces maxHops = 2, and opens a human Decision", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const decisions: Array<{
        readonly thread: string;
        readonly prompt: string;
        readonly grant?: string;
      }> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            if (opts.target === "human") {
              decisions.push({
                thread: opts.thread,
                prompt: opts.text,
                grant: opts.grant ?? undefined,
              });
              return {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human" as const,
                ownerAgent: null,
                decision: `thread:${opts.thread}`,
              };
            }
            if (opts.target === "pm") {
              return {
                delivered: true,
                resolvedTarget: "pm:project-1",
                ownerRung: "pm" as const,
                ownerAgent: "collie-manager-project-1",
              };
            }
            if (opts.target === "task") {
              return {
                delivered: true,
                resolvedTarget: "task:task-1",
                ownerRung: "task" as const,
                ownerAgent: "task-1-chat",
              };
            }
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: "peer" as const,
              ownerAgent: "peer-agent",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        expect(MAX_THREAD_HOPS).toBe(2);
        expect(MAX_THREAD_TURNS).toBe(6);

        const asked = yield* collab.ask(
          {
            to: "task",
            question: "Should we keep the legacy column?",
            task: "task-1",
            project: "project-1",
            waitSeconds: 0,
          },
          {
            request: "esc-ask-1",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(asked.status).toBe("waiting");

        const toPm = yield* collab.escalate(
          { thread: asked.thread, to: "pm", reason: "Needs project-wide policy" },
          {
            request: "esc-1",
            actor: { origin: "agent", name: "task-1-chat", run: null, agent: "task-1-chat" },
          },
        );
        expect(toPm.status).toBe("escalated");
        expect(toPm.hopCount).toBe(1);
        expect(toPm.owner).toBe("pm:project-1");
        expect(toPm.decision).toBeNull();

        const downward = yield* collab
          .escalate(
            { thread: asked.thread, to: "task", reason: "Bounce back down" },
            {
              request: "esc-down",
              actor: { origin: "agent", name: "pm", run: null, agent: "collie-manager-project-1" },
            },
          )
          .pipe(Effect.flip);
        expect(downward._tag).toBe("ThreadInvalidInput");

        const toHuman = yield* collab.escalate(
          { thread: asked.thread, to: "human", reason: "Needs operator call" },
          {
            request: "esc-2",
            actor: { origin: "agent", name: "pm", run: null, agent: "collie-manager-project-1" },
          },
        );
        expect(toHuman.status).toBe("escalated");
        expect(toHuman.hopCount).toBe(2);
        expect(toHuman.owner).toBe("human");
        expect(toHuman.decision).toBe(`thread:${asked.thread}`);
        expect(decisions).toHaveLength(1);
        expect(decisions[0]!.prompt).toContain("Should we keep the legacy column?");
        expect(decisions[0]!.prompt).toContain("Needs operator call");

        const listed = yield* collab.threads({ thread: asked.thread });
        expect(deliveryPhaseOf(listed.threads[0]!.thread)).toEqual(
          DeliveryPhase.Escalated({
            to: "human",
            hopCount: 2,
          }),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("maxTurns = 6 auto-escalates the 7th turn to human with full Thread context and serializes concurrent writes", () =>
  runEffect(
    Effect.gen(function* () {
      const decisions: Array<{ readonly thread: string; readonly prompt: string }> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            if (opts.target === "human") {
              decisions.push({ thread: opts.thread, prompt: opts.text });
              return {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human" as const,
                ownerAgent: null,
                decision: `thread:${opts.thread}:human`,
              };
            }
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: "peer" as const,
              ownerAgent: "b1",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        let threadId: string | undefined;
        for (let turn = 1; turn <= MAX_THREAD_TURNS; turn++) {
          const asked = yield* collab.ask(
            {
              to: "run:run-b",
              ...(threadId !== undefined && { thread: threadId }),
              question: `Question turn ${turn}`,
              task: "task-cap",
              project: "project-cap",
              waitSeconds: 0,
            },
            {
              request: `cap-ask-${turn}`,
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          );
          expect(asked.status).toBe("waiting");
          expect(asked.turn).toBe(turn);
          threadId = asked.thread;
          yield* collab.reply(
            { thread: threadId, answer: `Answer turn ${turn}` },
            {
              request: `cap-reply-${turn}`,
              actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
            },
          );
        }

        const seventh = yield* collab.ask(
          {
            to: "run:run-b",
            thread: threadId!,
            question: "Question turn 7 should breach cap",
            waitSeconds: 0,
          },
          {
            request: "cap-ask-7",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(seventh.status).toBe("waiting");
        if (seventh.status === "waiting") {
          expect(seventh.waitingOn).toBe("human");
          expect(seventh.decision).toBe(`thread:${threadId!}:human`);
        }
        expect(decisions).toHaveLength(1);
        expect(decisions[0]!.prompt).toContain("Question turn 1");
        expect(decisions[0]!.prompt).toContain("Answer turn 6");
        expect(decisions[0]!.prompt).toContain("Question turn 7 should breach cap");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("onAgentIdle sends exactly one reminder then escalates task -> pm -> human or times out peers", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            if (opts.target === "task") {
              return {
                delivered: true,
                resolvedTarget: "task:task-idle",
                ownerRung: "task" as const,
                ownerAgent: "task-idle-chat",
              };
            }
            if (opts.target === "pm") {
              return {
                delivered: true,
                resolvedTarget: "pm:project-idle",
                ownerRung: "pm" as const,
                ownerAgent: "collie-manager-project-idle",
              };
            }
            if (opts.target === "human") {
              return {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human" as const,
                ownerAgent: null,
                decision: `thread:${opts.thread}:idle`,
              };
            }
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: "peer" as const,
              ownerAgent: "peer-idle-agent",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;

        const taskAsk = yield* collab.ask(
          {
            to: "task",
            question: "Which fixture should we reuse?",
            task: "task-idle",
            project: "project-idle",
            waitSeconds: 0,
          },
          {
            request: "idle-ask-task",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(deliveries).toHaveLength(1);

        yield* collab.onAgentIdle("task-idle-chat");
        expect(deliveries).toHaveLength(2);
        expect(deliveries[1]!.text).toContain(taskAsk.thread);
        expect(deliveries[1]!.text).toContain("collie_reply");

        yield* collab.onAgentIdle("task-idle-chat");
        expect(deliveries).toHaveLength(3);
        expect(deliveries[2]!.target).toBe("pm");
        const afterTaskTimeout = yield* collab.threads({ thread: taskAsk.thread });
        expect(afterTaskTimeout.threads[0]!.thread.owner).toBe("pm:project-idle");
        expect(afterTaskTimeout.threads[0]!.thread.hopCount).toBe(1);

        yield* collab.onAgentIdle("collie-manager-project-idle");
        expect(deliveries).toHaveLength(4);
        expect(deliveries[3]!.text).toContain(taskAsk.thread);

        yield* collab.onAgentIdle("collie-manager-project-idle");
        expect(deliveries).toHaveLength(5);
        expect(deliveries[4]!.target).toBe("human");
        const afterPmTimeout = yield* collab.threads({ thread: taskAsk.thread });
        expect(afterPmTimeout.threads[0]!.thread.owner).toBe("human");
        expect(afterPmTimeout.threads[0]!.thread.hopCount).toBe(2);

        const peerAsk = yield* collab.ask(
          {
            to: "run:run-peer",
            question: "Did you finish the migration?",
            task: "task-idle",
            project: "project-idle",
            waitSeconds: 0,
          },
          {
            request: "idle-ask-peer",
            actor: { origin: "agent", name: "p1", run: "run-p", agent: "p1" },
          },
        );
        const beforePeerIdle = deliveries.length;
        yield* collab.onAgentIdle("peer-idle-agent");
        expect(deliveries).toHaveLength(beforePeerIdle + 1);
        expect(deliveries.at(-1)!.text).toContain(peerAsk.thread);

        yield* collab.onAgentIdle("peer-idle-agent");
        const peerState = yield* collab.threads({ thread: peerAsk.thread });
        expect(peerState.threads[0]!.thread.status).toBe("timed_out");
        expect(peerState.threads[0]!.thread.deliveryState).toBe("timed_out");
        expect(yield* waitingOnThreadOf("run-p", "p1")).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("locked human-only grants (merge_default, release, stage) route to human and reject agent replies", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: opts.target === "human" ? ("human" as const) : ("pm" as const),
              ownerAgent: opts.target === "human" ? null : "collie-manager-project-1",
              ...(opts.target === "human" && { decision: `thread:${opts.thread}:grant` }),
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const humanOrigins = {
          merge_default: "cli-tty",
          release: "board",
          stage: "desktop",
        } as const;
        for (const grant of ["merge_default", "release", "stage"] as const) {
          const asked = yield* collab.ask(
            {
              to: "pm",
              question: `Approve ${grant}?`,
              grant,
              task: "task-grant",
              project: "project-1",
              waitSeconds: 0,
            },
            {
              request: `grant-ask-${grant}`,
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          );
          expect(asked.status).toBe("waiting");
          if (asked.status === "waiting") {
            expect(asked.waitingOn).toBe("human");
          }
          expect(deliveries.at(-1)!.target).toBe("human");

          const denied = yield* collab
            .reply(
              { thread: asked.thread, answer: "Approved by PM" },
              {
                request: `grant-reply-agent-${grant}`,
                actor: {
                  origin: "agent",
                  name: "pm",
                  run: null,
                  agent: "collie-manager-project-1",
                },
              },
            )
            .pipe(Effect.flip);
          expect(denied._tag).toBe("ThreadGrantLocked");

          const deniedChat = yield* collab
            .reply(
              { thread: asked.thread, answer: "Approved by chat" },
              {
                request: `grant-reply-chat-${grant}`,
                actor: {
                  origin: "chat",
                  name: "chat",
                  run: null,
                  agent: null,
                },
              },
            )
            .pipe(Effect.flip);
          expect(deniedChat._tag).toBe("ThreadGrantLocked");

          const deniedNonTtyCli = yield* collab
            .reply(
              { thread: asked.thread, answer: "Approved by non-TTY cli" },
              {
                request: `grant-reply-cli-${grant}`,
                actor: {
                  origin: "cli",
                  name: "cli",
                  run: null,
                  agent: null,
                },
              },
            )
            .pipe(Effect.flip);
          expect(deniedNonTtyCli._tag).toBe("ThreadGrantLocked");

          const allowed = yield* collab.reply(
            { thread: asked.thread, answer: "Approved by human" },
            {
              request: `grant-reply-human-${grant}`,
              actor: { origin: humanOrigins[grant], name: "human", run: null, agent: null },
            },
          );
          expect(allowed.status).toBe("answered");

          const continued = yield* collab.ask(
            {
              thread: asked.thread,
              to: "pm",
              question: `Follow-up on ${grant} without repeating grant`,
              waitSeconds: 0,
            },
            {
              request: `grant-ask-continue-${grant}`,
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          );
          expect(continued.status).toBe("waiting");
          if (continued.status === "waiting") {
            expect(continued.waitingOn).toBe("human");
          }
          expect(deliveries.at(-1)?.target).toBe("human");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("maxHops = 2 auto-escalates peer -> task -> pm directly to human without exceeding hopCount 2", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            if (opts.target === "task") {
              return {
                delivered: true,
                resolvedTarget: "task:task-hops",
                ownerRung: "task" as const,
                ownerAgent: "task-hops-chat",
              };
            }
            if (opts.target === "pm") {
              return {
                delivered: true,
                resolvedTarget: "pm:project-hops",
                ownerRung: "pm" as const,
                ownerAgent: "collie-manager-project-hops",
              };
            }
            if (opts.target === "human") {
              return {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human" as const,
                ownerAgent: null,
                decision: `thread:${opts.thread}:t${opts.turn ?? 1}:h${opts.hopCount ?? 2}`,
              };
            }
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: "peer" as const,
              ownerAgent: "peer-1",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          {
            to: "run:run-peer",
            question: "Can we change the wire protocol?",
            task: "task-hops",
            project: "project-hops",
            waitSeconds: 0,
          },
          {
            request: "hop-ask-1",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(asked.status).toBe("waiting");

        const hop1 = yield* collab.escalate(
          { thread: asked.thread, to: "task", reason: "Needs task planner review" },
          {
            request: "hop-esc-1",
            actor: { origin: "agent", name: "peer-1", run: "run-peer", agent: "peer-1" },
          },
        );
        expect(hop1.hopCount).toBe(1);
        expect(hop1.owner).toBe("task:task-hops");

        const hop2 = yield* collab.escalate(
          { thread: asked.thread, to: "pm", reason: "Needs broader policy" },
          {
            request: "hop-esc-2",
            actor: { origin: "agent", name: "task-hops-chat", run: null, agent: "task-hops-chat" },
          },
        );
        expect(hop2.hopCount).toBe(MAX_THREAD_HOPS);
        expect(hop2.owner).toBe("human");
        expect(hop2.decision).not.toBeNull();
        expect(deliveries.at(-1)?.target).toBe("human");
        expect(deliveries.at(-1)?.text).toContain("maxHops");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("concurrent 7th-turn asks serialize under the Thread lock and escalate to human exactly once", () =>
  runEffect(
    Effect.gen(function* () {
      let humanDeliveries = 0;
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            if (opts.target === "human") {
              humanDeliveries += 1;
              return {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human" as const,
                ownerAgent: null,
                decision: `thread:${opts.thread}:human-${humanDeliveries}`,
              };
            }
            return {
              delivered: true,
              resolvedTarget: opts.target,
              ownerRung: "peer" as const,
              ownerAgent: "b1",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        let threadId: string | undefined;
        for (let turn = 1; turn <= MAX_THREAD_TURNS; turn++) {
          const asked = yield* collab.ask(
            {
              to: "run:run-b",
              ...(threadId !== undefined && { thread: threadId }),
              question: `Turn ${turn}`,
              waitSeconds: 0,
            },
            {
              request: `conc-ask-${turn}`,
              actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
            },
          );
          threadId = asked.thread;
          yield* collab.reply(
            { thread: threadId, answer: `Reply ${turn}` },
            {
              request: `conc-reply-${turn}`,
              actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
            },
          );
        }

        const [first, second] = yield* Effect.all(
          [
            collab.ask(
              { thread: threadId!, to: "run:run-b", question: "Concurrent 7a", waitSeconds: 0 },
              {
                request: "conc-ask-7a",
                actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
              },
            ),
            collab.ask(
              { thread: threadId!, to: "run:run-b", question: "Concurrent 7b", waitSeconds: 0 },
              {
                request: "conc-ask-7b",
                actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
              },
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(first.status).toBe("waiting");
        expect(second.status).toBe("waiting");
        expect(humanDeliveries).toBe(1);

        const listed = yield* collab.threads({ thread: threadId! });
        const escalates = Arr.filter(listed.threads[0]!.messages, (m) => m.kind === "escalate");
        expect(escalates).toHaveLength(1);
        expect(listed.threads[0]!.thread.hopCount).toBe(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("idle reply reminder on a run-owned Thread preserves ownerAgent in the delivery target", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            return {
              delivered: true,
              resolvedTarget: "run:run-multi",
              ownerRung: "peer" as const,
              ownerAgent: "worker-2",
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          { to: "run:run-multi:worker-2", question: "Need worker-2 status", waitSeconds: 0 },
          {
            request: "rem-agent-ask-1",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(asked.status).toBe("waiting");

        yield* collab.onAgentIdle("worker-2");
        expect(deliveries).toHaveLength(2);
        expect(deliveries[1]!.target).toBe("run:run-multi:worker-2");
        expect(deliveries[1]!.text).toContain(asked.thread);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("stale expectedTurn or expectedDecision cannot settle a later turn", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.succeed({
            delivered: true,
            resolvedTarget: opts.target,
            ownerRung: opts.target === "human" ? ("human" as const) : ("peer" as const),
            ownerAgent: opts.target === "human" ? null : "peer-agent",
            ...(opts.target === "human" && {
              decision: `thread:${opts.thread}:t${opts.turn ?? 0}:h${opts.hopCount ?? 0}`,
            }),
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const turn1 = yield* collab.ask(
          { to: "human", question: "Approve turn 1?", waitSeconds: 0 },
          {
            request: "stale-t1-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(turn1.status).toBe("waiting");
        const t1Decision = turn1.status === "waiting" ? turn1.decision : undefined;
        expect(t1Decision).toBe(`thread:${turn1.thread}:t1:h0`);

        yield* collab.reply(
          { thread: turn1.thread, answer: "Turn 1 answered via reply" },
          {
            request: "stale-t1-reply",
            actor: { origin: "cli-tty", name: "human", run: null, agent: null },
          },
        );

        const turn2 = yield* collab.ask(
          {
            thread: turn1.thread,
            to: "run:run-peer",
            question: "Turn 2 peer question",
            waitSeconds: 0,
          },
          {
            request: "stale-t2-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(turn2.status).toBe("waiting");

        const staleByTurn = yield* collab
          .reply(
            { thread: turn1.thread, answer: "Stale turn 1 answer" },
            {
              request: "stale-t1-late-turn",
              actor: { origin: "cli-tty", name: "human", run: null, agent: null },
              expectedTurn: 1,
            },
          )
          .pipe(Effect.flip);
        expect(staleByTurn._tag).toBe("ThreadConflict");

        const staleByDecision = yield* collab
          .reply(
            { thread: turn1.thread, answer: "Stale turn 1 answer" },
            {
              request: "stale-t1-late-decision",
              actor: { origin: "cli-tty", name: "human", run: null, agent: null },
              expectedDecision: t1Decision!,
            },
          )
          .pipe(Effect.flip);
        expect(staleByDecision._tag).toBe("ThreadConflict");

        const listed = yield* collab.threads({ thread: turn1.thread });
        expect(listed.threads[0]!.thread.status).toBe("waiting");
        expect(listed.threads[0]!.thread.turnCount).toBe(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));
