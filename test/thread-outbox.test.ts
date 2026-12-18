import { expect, test } from "bun:test";
import { Duration, Effect, Layer, Queue, Ref } from "effect";
import { TestClock } from "effect/testing";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { migrate } from "../src/store";
import { ThreadOutbox, threadOutboxLayer } from "../src/thread-outbox";
import { runEffect } from "./support/effect";

const sqliteWithMigrations = Layer.effectDiscard(migrate(undefined)).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

test("ThreadOutbox enqueues idempotently by request id and replays automatically with Schedule backoff on TestClock", () =>
  runEffect(
    Effect.gen(function* () {
      const attempts = yield* Ref.make<
        Array<{ readonly request: string; readonly attempt: number }>
      >([]);
      const online = yield* Ref.make(false);
      const linkedQueue = yield* Queue.unbounded<{
        readonly installation: string;
        readonly name: string;
      }>();

      const layer = threadOutboxLayer({
        linked: linkedQueue,
        baseBackoff: Duration.millis(100),
        maxBackoff: Duration.millis(800),
        send: (entry) =>
          Effect.gen(function* () {
            const isOnline = yield* Ref.get(online);
            const count = yield* Ref.updateAndGet(attempts, (list) => [
              ...list,
              { request: entry.request, attempt: entry.attempts + 1 },
            ]);
            if (!isOnline) {
              return {
                _tag: "transient" as const,
                reason: `peer ${entry.peerName} away (#${count.length})`,
              };
            }
            return { _tag: "delivered" as const };
          }),
      }).pipe(Layer.provideMerge(sqliteWithMigrations));

      yield* Effect.gen(function* () {
        const outbox = yield* ThreadOutbox;
        const first = yield* outbox.enqueue({
          request: "req-outbox-1",
          peerInstallation: "inst-b",
          peerName: "second",
          operation: "ask",
          thread: "thr-1",
          task: "task-b",
          senderOrigin: "agent",
          senderRun: "run-a",
          senderAgent: "agent-a",
          payload: '{"to":"pm","question":"Need review?","task":"task-b"}',
        });
        const duplicate = yield* outbox.enqueue({
          request: "req-outbox-1",
          peerInstallation: "inst-b",
          peerName: "second",
          operation: "ask",
          thread: "thr-1",
          task: "task-b",
          senderOrigin: "agent",
          senderRun: "run-a",
          senderAgent: "agent-a",
          payload: '{"to":"pm","question":"Need review?","task":"task-b"}',
        });
        expect(duplicate.seq).toBe(first.seq);
        expect(yield* outbox.pendingCount("inst-b")).toBe(1);

        yield* outbox.flushDue;
        expect(yield* outbox.pendingCount("inst-b")).toBe(1);
        expect((yield* Ref.get(attempts)).length).toBeGreaterThanOrEqual(1);

        yield* Ref.set(online, true);
        yield* TestClock.adjust(Duration.millis(250));
        yield* outbox.flushDue;

        expect(yield* outbox.pendingCount("inst-b")).toBe(0);
        expect(yield* outbox.listPending("inst-b")).toEqual([]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("ThreadOutbox replays pending peer entries immediately on peer reconnect and stops on permanent refusal", () =>
  runEffect(
    Effect.gen(function* () {
      const delivered = yield* Ref.make<Array<string>>([]);
      const online = yield* Ref.make(false);
      const linkedQueue = yield* Queue.unbounded<{
        readonly installation: string;
        readonly name: string;
      }>();

      const layer = threadOutboxLayer({
        linked: linkedQueue,
        baseBackoff: Duration.seconds(30),
        maxBackoff: Duration.seconds(60),
        send: (entry) =>
          Effect.gen(function* () {
            if (entry.request === "req-permanent") {
              return { _tag: "permanent" as const, reason: "cross-project refused" };
            }
            if (!(yield* Ref.get(online))) {
              return { _tag: "transient" as const, reason: "disconnected" };
            }
            yield* Ref.update(delivered, (list) => [...list, entry.request]);
            return { _tag: "delivered" as const };
          }),
      }).pipe(Layer.provideMerge(sqliteWithMigrations));

      yield* Effect.gen(function* () {
        const outbox = yield* ThreadOutbox;
        yield* outbox.enqueue({
          request: "req-1",
          peerInstallation: "inst-b",
          peerName: "second",
          operation: "notify",
          thread: "thr-1",
          task: "task-b",
          senderOrigin: "agent",
          senderRun: "run-a",
          senderAgent: "agent-a",
          payload: '{"to":"pm","message":"first"}',
        });
        yield* outbox.enqueue({
          request: "req-2",
          peerInstallation: "inst-b",
          peerName: "second",
          operation: "reply",
          thread: "thr-1",
          task: "task-b",
          senderOrigin: "agent",
          senderRun: "run-a",
          senderAgent: "agent-a",
          payload: '{"thread":"thr-1","answer":"second"}',
        });
        yield* outbox.enqueue({
          request: "req-permanent",
          peerInstallation: "inst-b",
          peerName: "second",
          operation: "escalate",
          thread: "thr-1",
          task: "task-b",
          senderOrigin: "agent",
          senderRun: "run-a",
          senderAgent: "agent-a",
          payload: '{"thread":"thr-1","to":"human","reason":"bad"}',
        });

        yield* outbox.flushDue;
        expect(yield* outbox.pendingCount("inst-b")).toBe(3);

        yield* Ref.set(online, true);
        yield* outbox.flushPeer("inst-b");
        expect(yield* outbox.pendingCount("inst-b")).toBe(0);
        expect(yield* Ref.get(delivered)).toEqual(["req-1", "req-2"]);

        yield* outbox.rememberRoute("task", "task-b", "inst-b", "second");
        yield* outbox.rememberRoute("thread", "thr-1", "inst-b", "second");
        expect(yield* outbox.routeOf("task", "task-b")).toEqual({
          peerInstallation: "inst-b",
          peerName: "second",
        });
        expect(yield* outbox.routeOf("thread", "thr-1")).toEqual({
          peerInstallation: "inst-b",
          peerName: "second",
        });
        expect(yield* outbox.routeOf("task", "task-missing")).toBeNull();
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
