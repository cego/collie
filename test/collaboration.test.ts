import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Deferred, Duration, Effect, Fiber, Layer, Queue, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { runRecordsLayer } from "../src/run-records";
import { migrate, storeLayer } from "../src/store";
import { TaskContext, appendEvent, editSpec, taskContextLayer } from "../src/task-context";
import {
  DeliveryPhase,
  MAX_THREAD_HOPS,
  MAX_THREAD_TURNS,
  deliveryPhaseOf,
} from "../src/collaboration-model";
import {
  Collaboration,
  collaborationLayer,
  threadWaits,
  waitingOnThreadOf,
} from "../src/collaboration";
import type { DeliveryOutcome, ThreadDeliverer } from "../src/collaboration";
import { TaskChatInbox, taskChatInboxLayer } from "../src/task-chat-inbox";
import { runEffect } from "./support/effect";
import { issued } from "./support/records";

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
    readonly inbox?: TaskChatInbox["Service"];
    readonly deliver?: (opts: {
      readonly target: string;
      readonly text: string;
      readonly request: string;
      readonly thread: string;
      readonly requesterMachine?: string | null;
      readonly warmOnly?: boolean;
    }) => Effect.Effect<DeliveryOutcome>;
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
  return collaborationLayer(
    deliverer,
    options?.inbox === undefined ? undefined : { inbox: options.inbox },
  ).pipe(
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

        const beforeTimeout = (yield* collab.taskRoom({ task: "task-idle" })).lastSeq;
        yield* collab.onAgentIdle("peer-idle-agent");
        const peerState = yield* collab.threads({ thread: peerAsk.thread });
        expect(peerState.threads[0]!.thread.status).toBe("timed_out");
        expect(peerState.threads[0]!.thread.deliveryState).toBe("timed_out");
        expect(yield* waitingOnThreadOf("run-p", "p1")).toBeNull();
        const moved = yield* collab.taskRoom({ task: "task-idle", lastSeq: beforeTimeout });
        const last = moved.entries.at(-1);
        expect(last?._tag === "ThreadMessage" && [last.thread.id, last.thread.status]).toEqual([
          peerAsk.thread,
          "timed_out",
        ]);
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

test("reply with decision atomically records a durable Task Decision and links it on the Thread message", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const base = Layer.mergeAll(runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            return { delivered: true, resolvedTarget: opts.target };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const taskContext = yield* TaskContext;

        const opened = yield* collab.ask(
          {
            to: "run:run-pm",
            question: "Should we use ROWID tables for events?",
            task: "task-dec-1",
            waitSeconds: 0,
          },
          {
            request: "dec-ask-1",
            actor: { origin: "agent", name: "builder", run: "run-b", agent: "builder" },
          },
        );

        const replied = yield* collab.reply(
          {
            thread: opened.thread,
            answer: "Yes, use standard ROWID tables.",
            decision: "Use standard ROWID tables for all multi-KB event tables.",
          },
          {
            request: "dec-reply-1",
            actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
          },
        );
        expect(replied.decision).toBeString();
        expect(Str.startsWith("post-")(replied.decision!)).toBe(true);

        const posts = yield* taskContext.posts("task-dec-1", 50, null);
        expect(posts).toHaveLength(1);
        expect(posts[0]!.id).toBe(replied.decision!);
        expect(posts[0]!.kind).toBe("decision");
        expect(posts[0]!.text).toBe("Use standard ROWID tables for all multi-KB event tables.");
        expect(posts[0]!.source?.ref).toBe(opened.thread);

        const listed = yield* collab.threads({ thread: opened.thread });
        const replyMsg = listed.threads[0]!.messages[1]!;
        expect(replyMsg.kind).toBe("reply");
        expect(replyMsg.decision).toBe(replied.decision!);

        const retry = yield* collab.reply(
          {
            thread: opened.thread,
            answer: "Yes, use standard ROWID tables.",
            decision: "Use standard ROWID tables for all multi-KB event tables.",
          },
          {
            request: "dec-reply-1",
            actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
          },
        );
        expect(retry.decision).toBe(replied.decision);
        expect((yield* taskContext.posts("task-dec-1", 50, null)).length).toBe(1);

        const conflict = yield* collab
          .reply(
            {
              thread: opened.thread,
              answer: "Second conflicting reply",
              decision: "Should never be committed",
            },
            {
              request: "dec-reply-conflict",
              actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
            },
          )
          .pipe(Effect.flip);
        expect(conflict._tag).toBe("ThreadConflict");
        expect((yield* taskContext.posts("task-dec-1", 50, null)).length).toBe(1);

        const noTask = yield* collab.ask(
          { to: "run:run-pm", question: "No task thread", waitSeconds: 0 },
          {
            request: "dec-ask-notask",
            actor: { origin: "agent", name: "builder", run: "run-b", agent: "builder" },
          },
        );
        const refused = yield* collab
          .reply(
            {
              thread: noTask.thread,
              answer: "Trying decision without task",
              decision: "Impossible without task",
            },
            {
              request: "dec-reply-notask",
              actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
            },
          )
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ThreadInvalidInput");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("reply with spec_revision persists revision, embeds compareSpecs diff, and syncs upcoming tickets", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const synced: Array<{ readonly task: string; readonly revision: number }> = [];
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const base = Layer.mergeAll(runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
            });
            return { delivered: true, resolvedTarget: opts.target };
          }),
      };
      const layer = collaborationLayer(deliverer, {
        syncTaskSpec: (task, spec) =>
          Effect.sync(() => {
            synced.push({ task, revision: spec.revision });
          }),
      }).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const taskContext = yield* TaskContext;

        const specV1 = Arr.join(
          [
            "# Feature Plan",
            "",
            "## Objective",
            "Build widgets.",
            "",
            "## Tickets",
            "",
            "### 01: Core widget",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Build core widget",
            "",
            "### 02: Widget API",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Expose GET /widgets",
            "",
            "### 03: Legacy XML export",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Export XML",
          ],
          "\n",
        );

        const seeded = yield* editSpec({
          task: "task-spec-1",
          text: specV1,
          actor: "planner",
          expected: 0,
        });
        expect(seeded.applied).toBe(true);

        const opened = yield* collab.ask(
          {
            to: "run:run-pm",
            question: "Should we drop XML export and add CSV?",
            task: "task-spec-1",
            waitSeconds: 0,
          },
          {
            request: "spec-ask-1",
            actor: { origin: "agent", name: "builder", run: "run-b", agent: "builder" },
          },
        );

        const specV2 = Arr.join(
          [
            "# Feature Plan",
            "",
            "## Objective",
            "Build widgets with CSV export.",
            "",
            "## Tickets",
            "",
            "### 01: Core widget",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Build core widget (amended)",
            "",
            "### 02: Widget API",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Expose GET /widgets with pagination",
            "",
            "### 04: CSV export",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Export CSV",
          ],
          "\n",
        );

        const replied = yield* collab.reply(
          {
            thread: opened.thread,
            answer: "Yes, drop XML and add CSV export.",
            spec_revision: {
              text: specV2,
              expected: 1,
              rationale: "Drop XML in favor of CSV and paginate API",
            },
          },
          {
            request: "spec-reply-1",
            actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
          },
        );

        expect(replied.specRevision).toBe(2);
        expect(replied.specDiff?.from).toBe(1);
        expect(replied.specDiff?.to).toBe(2);
        expect(replied.specDiff?.addedTickets).toEqual(["04"]);
        expect(replied.specDiff?.removedTickets).toEqual(["03"]);
        expect(replied.specDiff?.changedTickets).toContain("02");

        const revisions = yield* taskContext.revisions("task-spec-1");
        expect(revisions).toHaveLength(2);
        expect(revisions[1]!.revision).toBe(2);
        expect(revisions[1]!.rationale).toBe("Drop XML in favor of CSV and paginate API");

        const wakeDelivery = Option.getOrUndefined(
          Arr.findFirst(deliveries, (d) => Str.includes("spec-reply-1:wake:")(d.request)),
        );
        expect(wakeDelivery).toBeDefined();
        expect(wakeDelivery!.text).toContain("Spec amended r1 -> r2");
        expect(wakeDelivery!.text).toContain("04");
        expect(wakeDelivery!.text).toContain("03");

        const listed = yield* collab.threads({ thread: opened.thread });
        expect(listed.threads[0]!.messages[1]!.specRevision).toBe(2);
        expect(listed.threads[0]!.messages[1]!.body).toContain("Spec amended r1 -> r2");

        expect(synced).toEqual([{ task: "task-spec-1", revision: 2 }]);

        const turn2 = yield* collab.ask(
          {
            thread: opened.thread,
            to: "run:run-pm",
            question: "Another change?",
            task: "task-spec-1",
            waitSeconds: 0,
          },
          {
            request: "spec-ask-2",
            actor: { origin: "agent", name: "builder", run: "run-b", agent: "builder" },
          },
        );
        const stale = yield* collab
          .reply(
            {
              thread: turn2.thread,
              answer: "Stale edit",
              spec_revision: { text: specV2, expected: 1 },
            },
            {
              request: "spec-reply-stale",
              actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
            },
          )
          .pipe(Effect.flip);
        expect(stale._tag).toBe("ThreadConflict");
        expect((yield* taskContext.revisions("task-spec-1")).length).toBe(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("notify appends non-blocking notification, preserves open Thread state, and warm-batches on an Effect Queue without cold wake", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery & { readonly warmOnly?: boolean }> = [];
      let targetWarm = true;
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const base = Layer.mergeAll(runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const deliverer: ThreadDeliverer = {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
              warmOnly: opts.warmOnly,
            });
            return {
              delivered: targetWarm,
              resolvedTarget: opts.target,
              ...(!targetWarm && { why: "target sleeping" }),
            };
          }),
      };
      const layer = collaborationLayer(deliverer).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;

        const opened = yield* collab.ask(
          { to: "run:run-2", question: "Open question", task: "task-n1", waitSeconds: 0 },
          {
            request: "notify-open-ask",
            actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" },
          },
        );
        expect(opened.status).toBe("waiting");

        const n1 = yield* collab.notify(
          {
            to: "run:run-2",
            message: "First FYI note",
            thread: opened.thread,
            task: "task-n1",
          },
          {
            request: "notify-req-1",
            actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" },
          },
        );
        const n2 = yield* collab.notify(
          {
            to: "run:run-2",
            message: "Second FYI note",
            thread: opened.thread,
            task: "task-n1",
          },
          {
            request: "notify-req-2",
            actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" },
          },
        );
        expect(n1.status).toBe("notified");
        expect(n1.queued).toBe(true);
        expect(n2.status).toBe("notified");
        expect(n2.thread).toBe(opened.thread);

        yield* collab.flushNotifications;

        const warmBatches = Arr.filter(deliveries, (d) => d.warmOnly === true);
        expect(warmBatches.length).toBeGreaterThanOrEqual(1);
        const combinedText = Arr.join(
          Arr.map(warmBatches, (d) => d.text),
          "\n",
        );
        expect(combinedText).toContain("First FYI note");
        expect(combinedText).toContain("Second FYI note");

        const afterOpen = yield* collab.threads({ thread: opened.thread });
        expect(afterOpen.threads[0]!.thread.status).toBe("waiting");
        expect(afterOpen.threads[0]!.thread.turnCount).toBe(1);
        expect(afterOpen.threads[0]!.thread.waitingRun).toBe("run-1");
        expect(Arr.map(afterOpen.threads[0]!.messages, (m) => m.kind)).toEqual([
          "ask",
          "notify",
          "notify",
        ]);

        const retry = yield* collab.notify(
          {
            to: "run:run-2",
            message: "First FYI note",
            thread: opened.thread,
            task: "task-n1",
          },
          {
            request: "notify-req-1",
            actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" },
          },
        );
        expect(retry.seq).toBe(n1.seq);
        expect(retry.queued).toBe(false);

        targetWarm = false;
        const sleeping = yield* collab.notify(
          { to: "pm", message: "FYI while PM sleeps", task: "task-n1" },
          {
            request: "notify-sleep-1",
            actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" },
          },
        );
        expect(sleeping.status).toBe("notified");
        expect(sleeping.queued).toBe(true);
        yield* collab.flushNotifications;

        const sleepThread = yield* collab.threads({ thread: sleeping.thread });
        expect(sleepThread.threads[0]!.thread.status).toBe("closed");
        expect(sleepThread.threads[0]!.messages[0]!.kind).toBe("notify");
        expect(sleepThread.threads[0]!.messages[0]!.body).toBe("FYI while PM sleeps");
        const pmAttempt = Option.getOrUndefined(
          Arr.findFirst(deliveries, (d) => d.target === "pm"),
        );
        expect(pmAttempt?.warmOnly).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("taskRoom merges incremental seq > lastSeq deltas across Threads, Decisions, Spec revisions, and Run milestones", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const base = Layer.mergeAll(runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const deliverer: ThreadDeliverer = {
        deliver: (opts) => Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const layer = collaborationLayer(deliverer).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const task = "task-room-1";

        yield* appendEvent({
          task,
          id: "run:run-impl-1",
          kind: "run_started",
          text: "Run run-impl-1 started",
          source: { kind: "run", run: "run-impl-1" },
        });
        yield* editSpec({
          task,
          text: "# Plan\n\n## Tickets\n\n### 01: Init\n**Repo:** .\n**Domain:** backend\n- [ ] Init",
          actor: "planner",
          expected: 0,
        });
        const asked = yield* collab.ask(
          { to: "run:run-pm", question: "Confirm retry policy?", task, waitSeconds: 0 },
          {
            request: "tr-ask-1",
            actor: { origin: "agent", name: "builder", run: "run-impl-1", agent: "builder" },
          },
        );

        const page1 = yield* collab.taskRoom({ task, lastSeq: 0 });
        expect(Arr.map(page1.entries, (e) => e._tag)).toEqual([
          "RunMilestone",
          "SpecRevision",
          "ThreadMessage",
        ]);
        expect(page1.lastSeq).toBeGreaterThan(0);
        const seqs1 = Arr.map(page1.entries, (e) => e.seq);
        expect(seqs1).toEqual([...seqs1].sort((a, b) => a - b));

        yield* collab.reply(
          {
            thread: asked.thread,
            answer: "Use exponential backoff.",
            decision: "Retry transient errors with exponential backoff.",
            spec_revision: {
              text: "# Plan\n\n## Tickets\n\n### 01: Init\n**Repo:** .\n**Domain:** backend\n- [ ] Init with backoff",
              expected: 1,
              rationale: "Add retry policy",
            },
          },
          {
            request: "tr-reply-1",
            actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
          },
        );
        yield* collab.notify(
          { to: "run:run-impl-1", message: "Heads up: spec r2 live", task },
          {
            request: "tr-notify-1",
            actor: { origin: "agent", name: "pm", run: "run-pm", agent: "pm" },
          },
        );
        yield* appendEvent({
          task,
          id: "run-end:run-impl-1",
          kind: "run_ended",
          text: "Run run-impl-1 finished",
          source: { kind: "run", run: "run-impl-1" },
        });

        const page2 = yield* collab.taskRoom({ task, lastSeq: page1.lastSeq });
        const tags2 = Arr.map(page2.entries, (e) => e._tag);
        expect(tags2).toContain("SpecRevision");
        expect(tags2).toContain("Decision");
        expect(tags2).toContain("ThreadMessage");
        expect(tags2).toContain("RunMilestone");
        for (const entry of page2.entries) {
          expect(entry.seq).toBeGreaterThan(page1.lastSeq);
        }
        const seqs2 = Arr.map(page2.entries, (e) => e.seq);
        expect(seqs2).toEqual([...seqs2].sort((a, b) => a - b));

        const page3 = yield* collab.taskRoom({ task, lastSeq: page2.lastSeq });
        expect(page3.entries).toHaveLength(0);
        expect(page3.lastSeq).toBe(page2.lastSeq);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("notify with existing thread refuses cross-Project writes and deliveries", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const opened = yield* collab.ask(
          {
            to: "task",
            question: "Project B question",
            task: "task-proj-b",
            project: "project-b",
            waitSeconds: 0,
          },
          {
            request: "xp-ask-b",
            actor: { origin: "agent", name: "agent-b", run: "run-b", agent: "agent-b" },
          },
        );
        const beforeCount = deliveries.length;
        const refused = yield* collab
          .notify(
            {
              to: "task",
              message: "Unauthorized cross-project note",
              thread: opened.thread,
              project: "project-a",
            },
            {
              request: "xp-notify-a-to-b",
              actor: { origin: "agent", name: "agent-a", run: "run-a", agent: "agent-a" },
            },
          )
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ThreadCrossProject");
        yield* collab.flushNotifications;
        expect(deliveries.length).toBe(beforeCount);
        const roomB = yield* collab.taskRoom({ task: "task-proj-b", lastSeq: 0 });
        expect(
          Arr.some(
            roomB.entries,
            (e) =>
              e._tag === "ThreadMessage" &&
              Str.includes("Unauthorized cross-project note")(e.message.body),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("reply idempotency rejects changed answer prefix, decision, or spec_revision and does not leak human Decision id", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) =>
          Effect.succeed({
            delivered: true,
            resolvedTarget: opts.target,
            decision: "human-dec-99",
          }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const task = "task-idem-reply";
        const ask1 = yield* collab.ask(
          {
            to: "human",
            question: "Should we proceed?",
            task,
            waitSeconds: 0,
          },
          {
            request: "idem-ask-1",
            actor: { origin: "agent", name: "builder", run: "run-1", agent: "builder" },
          },
        );
        const first = yield* collab.reply(
          {
            thread: ask1.thread,
            answer: "Yes\n\nbecause tests are green",
          },
          {
            request: "idem-reply-1",
            actor: { origin: "cli", name: "human", run: null, agent: null },
          },
        );
        expect(first.decision).toBeUndefined();

        const exactRetry = yield* collab.reply(
          {
            thread: ask1.thread,
            answer: "Yes\n\nbecause tests are green",
          },
          {
            request: "idem-reply-1",
            actor: { origin: "cli", name: "human", run: null, agent: null },
          },
        );
        expect(exactRetry.decision).toBeUndefined();

        const prefixConflict = yield* collab
          .reply(
            {
              thread: ask1.thread,
              answer: "Yes",
            },
            {
              request: "idem-reply-1",
              actor: { origin: "cli", name: "human", run: null, agent: null },
            },
          )
          .pipe(Effect.flip);
        expect(prefixConflict._tag).toBe("ThreadConflict");

        const addedDecisionConflict = yield* collab
          .reply(
            {
              thread: ask1.thread,
              answer: "Yes\n\nbecause tests are green",
              decision: "Added decision on retry",
            },
            {
              request: "idem-reply-1",
              actor: { origin: "cli", name: "human", run: null, agent: null },
            },
          )
          .pipe(Effect.flip);
        expect(addedDecisionConflict._tag).toBe("ThreadConflict");

        const addedSpecConflict = yield* collab
          .reply(
            {
              thread: ask1.thread,
              answer: "Yes\n\nbecause tests are green",
              spec_revision: {
                text: "# Spec\n\n### 01: One\n- [ ] Do it",
                rationale: "Retry spec",
              },
            },
            {
              request: "idem-reply-1",
              actor: { origin: "cli", name: "human", run: null, agent: null },
            },
          )
          .pipe(Effect.flip);
        expect(addedSpecConflict._tag).toBe("ThreadConflict");

        const ask2 = yield* collab.ask(
          {
            to: "task",
            question: "Amend spec?",
            task,
            waitSeconds: 0,
          },
          {
            request: "idem-ask-2",
            actor: { origin: "agent", name: "builder", run: "run-1", agent: "builder" },
          },
        );
        const specReply = yield* collab.reply(
          {
            thread: ask2.thread,
            answer: "Amended",
            decision: "Use spec v1",
            spec_revision: {
              text: "# Spec\n\n### 01: One\n- [ ] Do it",
              expected: 0,
              rationale: "Initial",
            },
          },
          {
            request: "idem-reply-2",
            actor: { origin: "cli", name: "human", run: null, agent: null },
          },
        );
        expect(specReply.decision).toBeString();
        expect(specReply.specRevision).toBe(1);

        const changedDecisionConflict = yield* collab
          .reply(
            {
              thread: ask2.thread,
              answer: "Amended",
              decision: "Different decision text",
              spec_revision: {
                text: "# Spec\n\n### 01: One\n- [ ] Do it",
                expected: 0,
                rationale: "Initial",
              },
            },
            {
              request: "idem-reply-2",
              actor: { origin: "cli", name: "human", run: null, agent: null },
            },
          )
          .pipe(Effect.flip);
        expect(changedDecisionConflict._tag).toBe("ThreadConflict");

        const changedSpecConflict = yield* collab
          .reply(
            {
              thread: ask2.thread,
              answer: "Amended",
              decision: "Use spec v1",
              spec_revision: {
                text: "# Spec\n\n### 01: Changed\n- [ ] Do something else",
                expected: 0,
                rationale: "Initial",
              },
            },
            {
              request: "idem-reply-2",
              actor: { origin: "cli", name: "human", run: null, agent: null },
            },
          )
          .pipe(Effect.flip);
        expect(changedSpecConflict._tag).toBe("ThreadConflict");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("migration 70_collaboration_task_room backfills pre-existing Decisions, Spec revisions, Run milestones, and Thread messages", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const base = Layer.mergeAll(storeLayer(undefined), runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const deliverer: ThreadDeliverer = {
        deliver: (opts) => Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const layer = collaborationLayer(deliverer).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const collab = yield* Collaboration;
        const task = "task-backfill";
        const seededSpec = yield* editSpec({
          task,
          text: "# Spec\n\n## Tickets\n\n### 01: One\n**Repo:** .\n**Domain:** backend\n- [ ] Do it",
          expected: 0,
          rationale: "Seed",
          actor: "human",
          at: "2026-12-18T10:00:00.000Z",
        });
        expect(seededSpec).not.toBeNull();
        yield* sql`DELETE FROM collie_task_room_events`;
        yield* sql`
          INSERT INTO collie_task_posts (task, seq, id, at, record)
          VALUES (
            ${task},
            1,
            ${"post-dec-1"},
            ${"2026-12-18T10:01:00.000Z"},
            ${'{"task":"task-backfill","seq":1,"id":"post-dec-1","kind":"decision","at":"2026-12-18T10:01:00.000Z","actor":{"by":"human","kind":"human"},"text":"Pre-migration decision","source":{"kind":"decision","run":null,"agent":null,"machine":null,"revision":1,"decision":"post-dec-1","report":null,"ref":null},"about":[],"question":false}'}
          )
        `;
        yield* sql`
          INSERT INTO collie_task_posts (task, seq, id, at, record)
          VALUES (
            ${task},
            2,
            ${"post-run-1"},
            ${"2026-12-18T10:02:00.000Z"},
            ${'{"task":"task-backfill","seq":2,"id":"post-run-1","kind":"run_started","at":"2026-12-18T10:02:00.000Z","actor":{"by":"host","kind":"host"},"text":"Run run-old started","source":{"kind":"run","run":"run-old","agent":null,"machine":null,"revision":null,"decision":null,"report":null,"ref":null},"about":[],"question":false}'}
          )
        `;
        yield* sql`
          INSERT INTO collie_task_posts (task, seq, id, at, record)
          VALUES (
            ${task},
            3,
            ${"post-note-1"},
            ${"2026-12-18T10:03:00.000Z"},
            ${'{"task":"task-backfill","seq":3,"id":"post-note-1","kind":"note","at":"2026-12-18T10:03:00.000Z","actor":{"by":"human","kind":"human"},"text":"Plain note","source":{"kind":"note","run":null,"agent":null,"machine":null,"revision":null,"decision":null,"report":null,"ref":null},"about":[],"question":false}'}
          )
        `;
        yield* sql`
          INSERT INTO collie_threads (
            id, task, project, subject, status, delivery_state, owner,
            owner_rung, owner_agent, reminded_turn, decision, grant_kind,
            requester_origin, requester_name, requester_run, requester_agent,
            waiting_run, waiting_agent, turn_count, hop_count, last_seq,
            created_at, updated_at
          ) VALUES (
            ${"thr-pre-1"}, ${task}, ${"proj-1"}, ${"Old question"}, ${"open"}, ${"delivered"},
            ${"task"}, ${"task"}, ${null}, ${0}, ${null}, ${null},
            ${"agent"}, ${"builder"}, ${"run-old"}, ${"builder"},
            ${null}, ${null}, ${1}, ${0}, ${1},
            ${"2026-12-18T10:04:00.000Z"}, ${"2026-12-18T10:04:00.000Z"}
          )
        `;
        yield* sql`
          INSERT INTO collie_thread_messages (
            seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
            to_target, body, request, decision, spec_revision, at
          ) VALUES (
            1, ${"thr-pre-1"}, 1, ${"ask"}, ${"agent"}, ${"builder"}, ${"run-old"}, ${"builder"},
            ${"task"}, ${"Pre-migration question"}, ${"pre-req-1"}, ${null}, ${null}, ${"2026-12-18T10:04:00.000Z"}
          )
        `;

        yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 70`;
        yield* migrate(undefined);

        const room = yield* collab.taskRoom({ task, lastSeq: 0 });
        expect(Arr.map(room.entries, (e) => e._tag)).toEqual([
          "SpecRevision",
          "Decision",
          "RunMilestone",
          "ThreadMessage",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("remote asker preserves requester machine, respects preferredThread idempotently, and propagates requesterMachine on reply wake", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<
        RecordedDelivery & { readonly requesterMachine?: string | null | undefined }
      > = [];
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) =>
          Effect.sync(() => {
            deliveries.push({
              target: opts.target,
              text: opts.text,
              request: opts.request,
              thread: opts.thread,
              requesterMachine: opts.requesterMachine,
            });
            return { delivered: true, resolvedTarget: opts.target };
          }),
      });

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const remoteActor = {
          origin: "agent",
          name: "remote-builder",
          run: "run-remote-1",
          agent: "remote-builder",
          machine: "inst-remote-a",
        };
        const first = yield* collab.ask(
          {
            to: "run:run-owner-1",
            question: "Can we deploy?",
            task: "task-owner-1",
            waitSeconds: 0,
          },
          {
            request: "req-remote-ask-1",
            actor: remoteActor,
            preferredThread: "thr-preferred-remote-1",
          },
        );
        expect(first.status).toBe("waiting");
        expect(first.thread).toBe("thr-preferred-remote-1");

        const replayed = yield* collab.ask(
          {
            to: "run:run-owner-1",
            question: "Can we deploy?",
            task: "task-owner-1",
            waitSeconds: 0,
          },
          {
            request: "req-remote-ask-1",
            actor: remoteActor,
            preferredThread: "thr-preferred-remote-1",
          },
        );
        expect(replayed.thread).toBe("thr-preferred-remote-1");
        expect(replayed.seq).toBe(first.seq);

        const listed = yield* collab.threads({ thread: "thr-preferred-remote-1" });
        expect(listed.threads).toHaveLength(1);
        expect(listed.threads[0]?.thread.requester.machine).toBe("inst-remote-a");
        expect(listed.threads[0]?.thread.waitingMachine).toBe("inst-remote-a");

        const localWait = yield* waitingOnThreadOf("run-remote-1", "remote-builder");
        expect(localWait).toBeNull();

        const replied = yield* collab.reply(
          { thread: "thr-preferred-remote-1", answer: "Yes, deploy now." },
          {
            request: "req-owner-reply-1",
            actor: {
              origin: "agent",
              name: "owner-agent",
              run: "run-owner-1",
              agent: "owner-agent",
            },
          },
        );
        expect(replied.woke).toBe(true);
        const wake = deliveries.at(-1);
        expect(wake?.target).toBe("run:run-remote-1:remote-builder");
        expect(wake?.requesterMachine).toBe("inst-remote-a");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("a human reply settles an agent-owned Thread, wakes the asker and tells the displaced owner the human answered", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const askedGate = yield* Deferred.make<void>();
      const layer = makeTestLayer(deliveries, {
        deliveredGate: askedGate,
        deliver: (opts) =>
          Effect.succeed(
            opts.target === "task"
              ? {
                  delivered: true,
                  resolvedTarget: "task:task-7",
                  ownerRung: "task" as const,
                  ownerAgent: "task-chat-7",
                }
              : { delivered: true, resolvedTarget: opts.target },
          ),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const askFiber = yield* Effect.forkChild(
          collab.ask(
            {
              to: "task",
              question: "Is the cache key per tenant?",
              task: "task-7",
              waitSeconds: 5,
            },
            {
              request: "req-ask-displaced",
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
        yield* TestClock.adjust(Duration.seconds(6));
        const asked = yield* Fiber.join(askFiber);
        expect(asked.status).toBe("waiting");

        const settled = yield* collab.reply(
          { thread: asked.thread, answer: "Per tenant, yes." },
          {
            request: "req-human-reply",
            actor: { origin: "desktop", name: "desktop", run: null, agent: null },
          },
        );
        expect(settled.status).toBe("answered");
        expect(settled.woke).toBe(true);
        expect(Arr.map(deliveries, (one) => one.target)).toEqual([
          "task",
          "run:run-a:run-a-build-r1",
          "task:task-7",
        ]);
        expect(deliveries[1]!.text).toContain("Per tenant, yes.");
        expect(deliveries[2]!.text).toContain(asked.thread);
        expect(deliveries[2]!.text).toContain("The human answered");
        expect(deliveries[2]!.request).toBe("req-human-reply:answered:task:task-7");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("threadWaits labels Tasks waiting on an agent and leaves a Task with a human-owned Thread to Needs You", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const owners = new Map<string, DeliveryOutcome>([
        [
          "task",
          { delivered: true, resolvedTarget: "task:t", ownerRung: "task", ownerAgent: "chat" },
        ],
        ["pm", { delivered: true, resolvedTarget: "pm:p", ownerRung: "pm", ownerAgent: "pm" }],
        [
          "human",
          { delivered: true, resolvedTarget: "human", ownerRung: "human", ownerAgent: null },
        ],
      ]);
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) =>
          Effect.succeed(
            owners.get(opts.target) ?? { delivered: true, resolvedTarget: opts.target },
          ),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asking = (task: string, to: string, request: string) =>
          collab.ask(
            { to, question: `${task} asks ${to}`, task, waitSeconds: 0 },
            {
              request,
              actor: {
                origin: "agent",
                name: "run-a-build-r1",
                run: "run-a",
                agent: "run-a-build-r1",
              },
            },
          );
        yield* asking("task-chat", "task", "r1");
        yield* asking("task-pm", "pm", "r2");
        yield* asking("task-pm", "run:run-z", "r2b");
        yield* asking("task-human", "task", "r3");
        yield* asking("task-human", "human", "r4");
        yield* asking("task-peer", "run:run-z", "r5");
        const answered = yield* asking("task-done", "task", "r6");
        yield* collab.reply(
          { thread: answered.thread, answer: "done" },
          { request: "r7", actor: { origin: "agent", name: "chat", run: null, agent: "chat" } },
        );
        const waits = yield* threadWaits;
        expect(new Map(waits)).toEqual(
          new Map([
            ["task-chat", "Waiting on Task chat"],
            ["task-pm", "Waiting on Project Manager"],
            ["task-peer", "Waiting on run-z"],
          ]),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("taskRoomFeed emits the Task Room, then only seq > lastSeq deltas as its Threads move", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const layer = makeTestLayer(deliveries);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          { to: "run:run-b", question: "Which queue?", task: "task-feed", waitSeconds: 0 },
          {
            request: "feed-ask",
            actor: {
              origin: "agent",
              name: "run-a-build-r1",
              run: "run-a",
              agent: "run-a-build-r1",
            },
          },
        );
        const oneRead = yield* issued(collab.taskRoom({ task: "task-feed" }));
        const opened = yield* issued(
          Effect.gen(function* () {
            const seen = yield* Deferred.make<void>();
            const following = yield* Effect.forkChild(
              collab.taskRoomFeed({ task: "task-feed" }).pipe(
                Stream.tap(() => Deferred.succeed(seen, undefined)),
                Stream.runDrain,
              ),
            );
            yield* Deferred.await(seen);
            yield* Effect.repeat(Effect.yieldNow, { times: 50 });
            yield* Fiber.interrupt(following);
          }),
        );
        expect(opened.statements).toBe(oneRead.statements);
        const firstSeen = yield* Deferred.make<void>();
        const feed = yield* Effect.forkChild(
          collab.taskRoomFeed({ task: "task-feed" }).pipe(
            Stream.tap(() => Deferred.succeed(firstSeen, undefined)),
            Stream.take(2),
            Stream.runCollect,
          ),
        );
        yield* Deferred.await(firstSeen);
        yield* collab.reply(
          { thread: asked.thread, answer: "The bounded one." },
          {
            request: "feed-reply",
            actor: { origin: "desktop", name: "desktop", run: null, agent: null },
          },
        );
        const [first, second] = yield* Fiber.join(feed);
        expect(Arr.map(first!.entries, (entry) => entry._tag)).toEqual(["ThreadMessage"]);
        expect(second!.entries).toHaveLength(1);
        const reply = second!.entries[0]!;
        expect(reply.seq).toBeGreaterThan(first!.lastSeq);
        expect(reply._tag === "ThreadMessage" && reply.message.body).toBe("The bounded one.");
        expect(reply._tag === "ThreadMessage" && reply.thread.status).toBe("answered");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("a question held for a focused Task chat stays queued without idle reminders until the focus ends, and a reply drops it unseen", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* Effect.provide(Effect.service(TaskChatInbox), taskChatInboxLayer);
      const deliveries: Array<RecordedDelivery> = [];
      const typed: Array<string> = [];
      const layer = makeTestLayer(deliveries, {
        inbox,
        deliver: (opts) =>
          opts.target === "task"
            ? Effect.map(
                inbox.deliver(
                  "task-h",
                  { text: opts.text, from: "a1", at: 0, thread: opts.thread },
                  Effect.sync(() => typed.push(opts.text)),
                ),
                (sent) => ({
                  delivered: true,
                  held: sent === "held",
                  resolvedTarget: "task:task-h",
                  ownerRung: "task" as const,
                  ownerAgent: "chat-h",
                }),
              )
            : Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const focused = yield* Deferred.make<void>();
        const focus = yield* Effect.forkChild(
          collab.taskChatFocus("task-h").pipe(
            Stream.tap(() => Deferred.succeed(focused, undefined)),
            Stream.runDrain,
          ),
        );
        yield* Deferred.await(focused);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        const asking = (question: string, request: string) =>
          collab.ask(
            { to: "task", question, task: "task-h", waitSeconds: 0 },
            { request, actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" } },
          );
        const first = yield* asking("Which tenant key?", "held-1");
        const second = yield* asking("Which region?", "held-2");
        const stateOf = (thread: string) =>
          Effect.map(collab.threads({ thread }), (read) => read.threads[0]!.thread.deliveryState);
        expect(yield* stateOf(first.thread)).toBe("queued");
        expect(typed).toEqual([]);

        yield* collab.onAgentIdle("chat-h");
        yield* collab.onAgentIdle("chat-h");
        expect(deliveries).toHaveLength(2);
        expect(yield* stateOf(first.thread)).toBe("queued");

        yield* collab.reply(
          { thread: second.thread, answer: "eu-west" },
          {
            request: "held-reply",
            actor: { origin: "desktop", name: "desktop", run: null, agent: null },
          },
        );
        expect([...(yield* inbox.held)]).toEqual([["task-h", 1]]);
        expect(Arr.map(deliveries, (one) => one.target)).toEqual(["task", "task", "run:run-a:a1"]);

        yield* Fiber.interrupt(focus);
        expect(typed).toHaveLength(1);
        expect(typed[0]).toContain("Which tenant key?");
        expect(yield* stateOf(first.thread)).toBe("delivered");

        yield* collab.onAgentIdle("chat-h");
        expect(deliveries.at(-1)!.text).toContain(first.thread);
        expect(deliveries.at(-1)!.text).toContain("collie_reply");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("a reminder held for a focused Task chat does not count toward escalation, and escalating drops it unseen", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* Effect.provide(Effect.service(TaskChatInbox), taskChatInboxLayer);
      const deliveries: Array<RecordedDelivery> = [];
      const typed: Array<string> = [];
      const layer = makeTestLayer(deliveries, {
        inbox,
        deliver: (opts) =>
          opts.target === "task" || opts.target === "task:task-r"
            ? Effect.map(
                inbox.deliver(
                  "task-r",
                  { text: opts.text, from: "a1", at: 0, thread: opts.thread },
                  Effect.sync(() => typed.push(opts.text)),
                ),
                (sent) => ({
                  delivered: true,
                  held: sent === "held",
                  resolvedTarget: "task:task-r",
                  ownerRung: "task" as const,
                  ownerAgent: "chat-r",
                }),
              )
            : Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          { to: "task", question: "Which tenant key?", task: "task-r", waitSeconds: 0 },
          {
            request: "rem-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        expect(typed).toHaveLength(1);
        const focused = yield* Deferred.make<void>();
        const focus = yield* Effect.forkChild(
          collab.taskChatFocus("task-r").pipe(
            Stream.tap(() => Deferred.succeed(focused, undefined)),
            Stream.runDrain,
          ),
        );
        yield* Deferred.await(focused);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        const threadOf = Effect.map(
          collab.threads({ thread: asked.thread }),
          (read) => read.threads[0]!.thread,
        );

        yield* collab.onAgentIdle("chat-r");
        yield* collab.onAgentIdle("chat-r");
        expect(deliveries).toHaveLength(2);
        expect((yield* threadOf).ownerRung).toBe("task");
        expect((yield* threadOf).deliveryState).toBe("queued");

        yield* collab.escalate(
          { thread: asked.thread, to: "pm", reason: "Needs policy" },
          {
            request: "rem-esc",
            actor: { origin: "agent", name: "chat-r", run: null, agent: "chat-r" },
          },
        );
        expect([...(yield* inbox.held)]).toEqual([]);
        yield* Fiber.interrupt(focus);
        expect(typed).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("a peer Thread escalated to a focused Task chat stays held until the human stops typing", () =>
  runEffect(
    Effect.gen(function* () {
      const inbox = yield* Effect.provide(Effect.service(TaskChatInbox), taskChatInboxLayer);
      const deliveries: Array<RecordedDelivery> = [];
      const typed: Array<string> = [];
      const layer = makeTestLayer(deliveries, {
        inbox,
        deliver: (opts) =>
          opts.target === "task" || opts.target === "task:task-p"
            ? Effect.map(
                inbox.deliver(
                  "task-p",
                  { text: opts.text, from: "a1", at: 0, thread: opts.thread },
                  Effect.sync(() => typed.push(opts.text)),
                ),
                (sent) => ({
                  delivered: true,
                  held: sent === "held",
                  resolvedTarget: "task:task-p",
                  ownerRung: "task" as const,
                  ownerAgent: "chat-p",
                }),
              )
            : Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          { to: "run:run-b", question: "Which tenant key?", task: "task-p", waitSeconds: 0 },
          {
            request: "peer-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        const focused = yield* Deferred.make<void>();
        const focus = yield* Effect.forkChild(
          collab.taskChatFocus("task-p").pipe(
            Stream.tap(() => Deferred.succeed(focused, undefined)),
            Stream.runDrain,
          ),
        );
        yield* Deferred.await(focused);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        yield* collab.escalate(
          { thread: asked.thread, to: "task", reason: "Ask the Task chat" },
          {
            request: "peer-esc",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );
        expect([...(yield* inbox.held)]).toEqual([["task-p", 1]]);
        expect(typed).toEqual([]);

        yield* Fiber.interrupt(focus);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        expect(typed).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("taskRoomFeed reads a whole Room whatever limit it is given", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = makeTestLayer([]);
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        yield* collab.ask(
          { to: "run:run-b", question: "Which queue?", task: "task-lim", waitSeconds: 0 },
          {
            request: "lim-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        for (const limit of [0, -3]) {
          const first = yield* Stream.runHead(
            collab.taskRoomFeed({ task: "task-lim", limit }),
          ).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.isSome(first)).toBe(true);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("a human reply tells a run-owned Thread's displaced agent itself, only while it is warm", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const warm: Array<boolean | undefined> = [];
      const layer = makeTestLayer(deliveries, {
        deliver: (opts) =>
          Effect.sync(() => {
            warm.push(opts.warmOnly);
            return {
              delivered: true,
              resolvedTarget: "run:run-b",
              ownerRung: "peer" as const,
              ownerAgent: "worker-2",
            };
          }),
      });
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const asked = yield* collab.ask(
          { to: "run:run-b:worker-2", question: "Is the schema frozen?", waitSeconds: 0 },
          {
            request: "disp-ask",
            actor: { origin: "agent", name: "a1", run: "run-a", agent: "a1" },
          },
        );
        yield* collab.reply(
          { thread: asked.thread, answer: "Frozen." },
          {
            request: "disp-reply",
            actor: { origin: "desktop", name: "desktop", run: null, agent: null },
          },
        );
        expect(deliveries.at(-1)!.target).toBe("run:run-b:worker-2");
        expect(deliveries.at(-1)!.text).toContain("The human answered");
        expect(warm.at(-1)).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));

test("taskRoomFeed still follows the Task Room when the host has no Reactivity", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer: ThreadDeliverer = {
        deliver: (opts) => Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(
          runRecordsLayer.pipe(
            Layer.provideMerge(storeLayer()),
            Layer.provideMerge(sqlite),
            Layer.provide(Reactivity.layer),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const actor = { origin: "agent", name: "a1", run: "run-a", agent: "a1" };
        const asked = yield* collab.ask(
          { to: "run:run-b", question: "Which queue?", task: "task-bus", waitSeconds: 0 },
          { request: "bus-ask", actor },
        );
        const firstSeen = yield* Deferred.make<void>();
        const feed = yield* Effect.forkChild(
          collab.taskRoomFeed({ task: "task-bus" }).pipe(
            Stream.tap(() => Deferred.succeed(firstSeen, undefined)),
            Stream.take(2),
            Stream.runCollect,
          ),
        );
        yield* Deferred.await(firstSeen);
        yield* collab.reply(
          { thread: asked.thread, answer: "The bounded one." },
          { request: "bus-reply", actor },
        );
        const [, second] = yield* Fiber.join(feed);
        expect(Arr.map(second!.entries, (entry) => entry._tag)).toEqual(["ThreadMessage"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  ));
