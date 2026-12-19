import { expect, test } from "bun:test";
import { Clock, Duration, Effect, Layer, Queue, Ref, Result } from "effect";
import { TestClock } from "effect/testing";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { migrate } from "../src/store";
import { ThreadOutbox, threadOutboxLayer } from "../src/thread-outbox";
import { epochMs } from "../src/time";
import { runEffect } from "./support/effect";

const settleFibers = Effect.repeat(Effect.yieldNow, { times: 30 });

const sqliteWithMigrations = Layer.effectDiscard(migrate(undefined)).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

test("ThreadOutbox enqueues idempotently by request id, rejects conflicting reuse, and replays automatically with Schedule backoff on TestClock", () =>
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
        const startMs = yield* Clock.currentTimeMillis;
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

        const conflict = yield* outbox
          .enqueue({
            request: "req-outbox-1",
            peerInstallation: "inst-b",
            peerName: "second",
            operation: "ask",
            thread: "thr-1",
            task: "task-b",
            senderOrigin: "agent",
            senderRun: "run-a",
            senderAgent: "agent-a",
            payload: '{"to":"pm","question":"Different question!","task":"task-b"}',
          })
          .pipe(Effect.result);
        expect(Result.isFailure(conflict)).toBe(true);
        if (Result.isFailure(conflict)) {
          expect(conflict.failure._tag).toBe("OutboxRequestConflict");
        }

        yield* TestClock.adjust(Duration.zero);
        yield* settleFibers;
        expect((yield* Ref.get(attempts)).length).toBe(1);
        const afterFirst = (yield* outbox.listPending("inst-b"))[0]!;
        expect(afterFirst.attempts).toBe(1);
        expect(epochMs(afterFirst.nextAttemptAt) - startMs).toBe(100);

        yield* TestClock.adjust(Duration.millis(50));
        yield* settleFibers;
        expect((yield* Ref.get(attempts)).length).toBe(1);

        yield* TestClock.adjust(Duration.millis(60));
        yield* settleFibers;
        expect((yield* Ref.get(attempts)).length).toBe(2);
        const afterSecond = (yield* outbox.listPending("inst-b"))[0]!;
        expect(afterSecond.attempts).toBe(2);
        expect(epochMs(afterSecond.nextAttemptAt) - startMs).toBe(300);

        yield* Ref.set(online, true);
        yield* TestClock.adjust(Duration.millis(180));
        yield* settleFibers;
        expect(yield* outbox.pendingCount("inst-b")).toBe(1);
        expect((yield* Ref.get(attempts)).length).toBe(2);

        yield* TestClock.adjust(Duration.millis(20));
        yield* settleFibers;
        expect(yield* outbox.pendingCount("inst-b")).toBe(0);
        expect(yield* outbox.listPending("inst-b")).toEqual([]);
        expect((yield* Ref.get(attempts)).length).toBe(3);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("ThreadOutbox replays pending peer entries immediately on peer reconnect and stops on permanent refusal", () =>
  runEffect(
    Effect.gen(function* () {
      const delivered = yield* Ref.make<Array<string>>([]);
      const failed = yield* Ref.make<Array<{ readonly request: string; readonly reason: string }>>(
        [],
      );
      const online = yield* Ref.make(false);
      const linkedQueue = yield* Queue.unbounded<{
        readonly installation: string;
        readonly name: string;
      }>();

      const layer = threadOutboxLayer({
        linked: linkedQueue,
        baseBackoff: Duration.seconds(30),
        maxBackoff: Duration.seconds(60),
        onPermanentFailure: (entry, reason) =>
          Ref.update(failed, (list) => [...list, { request: entry.request, reason }]),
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

        yield* TestClock.adjust(Duration.zero);
        yield* settleFibers;
        expect(yield* outbox.pendingCount("inst-b")).toBe(3);

        yield* Ref.set(online, true);
        yield* Queue.offer(linkedQueue, { installation: "inst-b", name: "second" });
        yield* TestClock.adjust(Duration.zero);
        yield* settleFibers;
        expect(yield* outbox.pendingCount("inst-b")).toBe(0);
        expect(yield* Ref.get(delivered)).toEqual(["req-1", "req-2"]);
        expect(yield* Ref.get(failed)).toEqual([
          { request: "req-permanent", reason: "cross-project refused" },
        ]);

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
