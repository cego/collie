import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Queue,
  Result,
  Schema,
  Stream,
  String as Str,
  flow,
} from "effect";
import { TestClock } from "effect/testing";
import { BoardMessage, PROTOCOL } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { makeForeground } from "../src/foreground";
import {
  encodeBoardMessage,
  keptByRevision,
  keptWhileSame,
  publishBoard,
} from "../src/publication";
import { runEffect } from "./support/effect";
import { task } from "./support/task";

const HEAD = { installation: "i", build: "b", protocol: PROTOCOL, herds: [] };
const decoded = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

const published = (bound: number) =>
  Effect.gen(function* () {
    const boards = yield* Queue.unbounded<ReadonlyArray<TaskView>>();
    let encodes = 0;
    const { subscribe } = yield* publishBoard({
      head: Effect.succeed(HEAD),
      boards: Stream.fromQueue(boards).pipe(
        Stream.map((tasks) => ({ covers: 0, board: { tasks, projects: [] } })),
      ),
      noted: () => 0,
      bound,
      encode: (message) => {
        encodes++;
        return encodeBoardMessage(message);
      },
    });
    const reader = Effect.gen(function* () {
      const read = yield* Queue.unbounded<string>();
      yield* subscribe.pipe(
        Stream.runForEach((one) => Queue.offer(read, one.wire)),
        Effect.forkScoped,
      );
      return read;
    });
    return { boards, reader, subscribe, encodes: () => encodes, pull: Stream.toPull(subscribe) };
  });

test("subscribers of one publication share one encoding of it, byte for byte", () =>
  runEffect(
    Effect.gen(function* () {
      const { boards, reader, encodes } = yield* published(1 << 20);
      yield* Queue.offer(boards, [task({ id: "a", name: "First" })]);
      const readers = yield* Effect.all([reader, reader, reader]);
      const snapshots = yield* Effect.forEach(readers, Queue.take);
      expect(decoded(snapshots[0])._tag).toBe("Snapshot");
      expect(new Set(snapshots).size).toBe(1);
      const before = encodes();

      yield* Queue.offer(boards, [task({ id: "a", name: "Renamed" })]);
      const upserts = yield* Effect.forEach(readers, Queue.take);

      expect(encodes() - before).toBe(1);
      expect(new Set(upserts).size).toBe(1);
      const upsert = decoded(upserts[0]);
      expect(upsert._tag === "Upsert" && upsert.task.name).toBe("Renamed");
    }),
  ));

test("a subscriber past its byte bound is resynced with a Snapshot, and a fast one reads on", () =>
  runEffect(
    Effect.gen(function* () {
      const { boards, reader, pull } = yield* published(
        new TextEncoder().encode(
          encodeBoardMessage({ _tag: "Upsert", seq: 1, task: task({ id: "a", name: "Name 1" }) }),
        ).byteLength * 2,
      );
      yield* Queue.offer(boards, [task({ id: "a", name: "Name 0" })]);
      const fast = yield* reader;
      const slow = yield* pull;
      expect(Arr.map(yield* slow, (one) => decoded(one.wire)._tag)).toEqual(["Snapshot"]);
      yield* Queue.take(fast);

      for (const n of [1, 2, 3, 4, 5]) {
        yield* Queue.offer(boards, [task({ id: "a", name: `Name ${n}` })]);
      }
      const read = Arr.map(yield* Effect.forEach([1, 2, 3, 4, 5], () => Queue.take(fast)), (wire) =>
        decoded(wire),
      );
      expect(Arr.map(read, (one) => (one._tag === "Upsert" ? one.task.name : one._tag))).toEqual([
        "Name 1",
        "Name 2",
        "Name 3",
        "Name 4",
        "Name 5",
      ]);
      const last = read[4]!;

      const caught = Arr.map(yield* slow, (one) => decoded(one.wire));
      expect(caught.length).toBe(1);
      const resync = caught[0];
      expect(resync._tag === "Snapshot" ? [resync.seq, resync.tasks[0]?.name] : null).toEqual([
        last._tag === "Upsert" ? last.seq : -1,
        "Name 5",
      ]);
    }),
  ));

test("a subscriber resynced mid-build is not sent that build's updates again", () =>
  runEffect(
    Effect.gen(function* () {
      const { boards, reader } = yield* published(1024);
      yield* Queue.offer(boards, [task({ id: "a", name: "A" }), task({ id: "b", name: "B" })]);
      const read = yield* reader;
      yield* Queue.take(read);

      const big = task({ id: "a", name: Str.repeat(4096)("x") });
      yield* Queue.offer(boards, [big, task({ id: "b", name: "B2" })]);
      const resync = decoded(yield* Queue.take(read));
      yield* Queue.offer(boards, [big, task({ id: "b", name: "B3" })]);
      const after = decoded(yield* Queue.take(read));

      expect(resync._tag).toBe("Snapshot");
      expect(after._tag === "Upsert" ? after.task.name : after._tag).toBe("B3");
      expect(after.seq ?? -1).toBeGreaterThan(resync.seq ?? Infinity);
    }),
  ));

test("a publication no reader follows prepares only the board a reader then subscribes to", () =>
  runEffect(
    Effect.gen(function* () {
      const boards = yield* Queue.unbounded<ReadonlyArray<TaskView>>();
      const prepared: Array<string> = [];
      const { subscribe } = yield* publishBoard({
        head: Effect.succeed(HEAD),
        boards: Stream.fromQueue(boards).pipe(
          Stream.map((tasks) => ({ covers: 0, board: { tasks, projects: [] } })),
        ),
        noted: () => 0,
        bound: 1 << 20,
        prepare: (board) =>
          Effect.sync(() => {
            prepared.push(...Arr.map(board.tasks, (one) => one.name));
            return {
              ...board,
              tasks: Arr.map(board.tasks, (one) => ({ ...one, sentence: `Prepared ${one.name}.` })),
            };
          }),
      });
      for (const name of ["One", "Two", "Three"]) {
        yield* Queue.offer(boards, [task({ id: "a", name })]);
      }
      while ((yield* Queue.size(boards)) > 0) {
        yield* Effect.yieldNow;
      }
      yield* Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true });
      expect(prepared).toEqual([]);

      const pull = yield* Stream.toPull(subscribe);
      const snapshot = decoded((yield* pull)[0].wire);
      expect(snapshot._tag === "Snapshot" ? snapshot.tasks[0]?.sentence : null).toBe(
        "Prepared Three.",
      );
      yield* Queue.offer(boards, [task({ id: "a", name: "Four" })]);
      const upsert = decoded((yield* pull)[0].wire);
      expect(upsert._tag === "Upsert" ? upsert.task.sentence : null).toBe("Prepared Four.");
      expect(prepared).toEqual(["Three", "Four"]);
    }),
  ));

test("a new subscriber gets the last publication while the next one is still being prepared", () =>
  runEffect(
    Effect.gen(function* () {
      const boards = yield* Queue.unbounded<ReadonlyArray<TaskView>>();
      const preparing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { subscribe } = yield* publishBoard({
        head: Effect.succeed(HEAD),
        boards: Stream.fromQueue(boards).pipe(
          Stream.map((tasks) => ({ covers: 0, board: { tasks, projects: [] } })),
        ),
        noted: () => 0,
        bound: 1 << 20,
        prepare: (board) =>
          board.tasks[0]?.name === "Two"
            ? Deferred.succeed(preparing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(board),
              )
            : Effect.succeed(board),
      });
      yield* Queue.offer(boards, [task({ id: "a", name: "One" })]);
      const first = yield* Stream.toPull(subscribe);
      const before = (yield* first)[0].wire;
      yield* Queue.offer(boards, [task({ id: "a", name: "Two" })]);
      yield* Deferred.await(preparing);

      const later = yield* Stream.toPull(subscribe);
      const sent = yield* later.pipe(Effect.timeout("100 millis"));
      expect(sent[0].wire).toBe(before);

      yield* Deferred.succeed(release, undefined);
      const next = decoded((yield* later)[0].wire);
      expect(next._tag === "Upsert" ? next.task.name : next._tag).toBe("Two");
    }),
  ));

test("a reader waiting for its first board does not hold back the build it waits for", () =>
  runEffect(
    Effect.gen(function* () {
      const foreground = yield* makeForeground;
      const { boards, subscribe } = yield* published(1 << 20);
      const read = yield* foreground.serve(Stream.runHead(subscribe)).pipe(Effect.forkScoped);
      const settle = Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, {
        discard: true,
      });
      yield* settle;

      const building = yield* foreground.boundary.pipe(
        Effect.provideService(Clock.Clock, yield* TestClock.make()),
        Effect.forkScoped,
      );
      yield* settle;
      expect(building.pollUnsafe()).toBeDefined();

      yield* Queue.offer(boards, [task({ id: "a", name: "First" })]);
      const first = yield* Fiber.join(read);
      expect(first._tag === "Some" ? decoded(first.value.wire)._tag : null).toBe("Snapshot");
    }),
  ));

test("a reply is encoded once while its revision holds, and again once it moves", () =>
  runEffect(
    Effect.gen(function* () {
      let encodes = 0;
      const Named = Schema.Struct({ name: Schema.String });
      const encode = Schema.encodeResult(Schema.fromJsonString(Named));
      const kept = keptByRevision(Named, 8, (value) => {
        encodes++;
        return Result.getOrThrow(encode(value));
      });
      const reply = (name: string) => Effect.succeed({ name });

      const first = yield* kept("run-1", "r1", reply("one"));
      const again = yield* kept("run-1", "r1", reply("ignored"));
      const moved = yield* kept("run-1", "r2", reply("two"));
      const unrevised = yield* kept("run-1", null, reply("three"));

      expect(again.wire).toBe(first.wire);
      expect([first.wire, moved.wire, unrevised.wire]).toEqual([
        '{"name":"one"}',
        '{"name":"two"}',
        '{"name":"three"}',
      ]);
      expect(encodes).toBe(3);
    }),
  ));

const Named = Schema.Struct({ name: Schema.String });
const countedEncode = () => {
  const encode = Schema.encodeResult(Schema.fromJsonString(Named));
  let encodes = 0;
  return {
    encode: (value: typeof Named.Type) => {
      encodes++;
      return Result.getOrThrow(encode(value));
    },
    encodes: () => encodes,
  };
};

test("overlapping requests for one revision share one encoding", () =>
  runEffect(
    Effect.gen(function* () {
      const counted = countedEncode();
      const kept = keptByRevision(Named, 8, counted.encode);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const reply = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.as({ name: "one" }),
      );
      const opened = Deferred.await(started).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(Deferred.succeed(gate, undefined)),
      );

      const [first, second] = yield* Effect.all(
        [kept("page", "r1", reply), kept("page", "r1", reply), opened],
        { concurrency: "unbounded" },
      );

      expect(second.wire).toBe(first.wire);
      expect(counted.encodes()).toBe(1);
    }),
  ));

test("a page read while others fill the cache still shares its one encoding", () =>
  runEffect(
    Effect.gen(function* () {
      const counted = countedEncode();
      const kept = keptByRevision(Named, 2, counted.encode);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const held = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.as({ name: "held" }),
      );

      const first = yield* Effect.forkChild(kept("held", "r1", held));
      yield* Deferred.await(started);
      yield* kept("other-1", "r1", Effect.succeed({ name: "other-1" }));
      yield* kept("other-2", "r1", Effect.succeed({ name: "other-2" }));
      const second = yield* Effect.forkChild(kept("held", "r1", held));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      expect((yield* Fiber.join(second)).wire).toBe((yield* Fiber.join(first)).wire);
      expect(counted.encodes()).toBe(3);
    }),
  ));

test("an older read finishing late does not replace the newer reply", () =>
  runEffect(
    Effect.gen(function* () {
      const counted = countedEncode();
      const kept = keptByRevision(Named, 8, counted.encode);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const older = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.as({ name: "older" }),
      );

      const late = yield* Effect.forkChild(kept("page", "r1", older));
      yield* Deferred.await(started);
      const newer = yield* kept("page", "r2", Effect.succeed({ name: "newer" }));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(late);
      const again = yield* kept("page", "r2", Effect.succeed({ name: "ignored" }));

      expect(again.wire).toBe(newer.wire);
      expect(counted.encodes()).toBe(2);
    }),
  ));

test("a reply that failed is read again by the next request for its revision", () =>
  runEffect(
    Effect.gen(function* () {
      const kept = keptByRevision(Named, 8);
      const failed = yield* Effect.flip(kept("page", "r1", Effect.fail("unread")));
      const next = yield* kept("page", "r1", Effect.succeed({ name: "one" }));

      expect([failed, next.wire]).toEqual(["unread", '{"name":"one"}']);
    }),
  ));

test("a reply read afresh is encoded again only once what it read has changed", () =>
  runEffect(
    Effect.sync(() => {
      const counted = countedEncode();
      const kept = keptWhileSame(Named, 8, counted.encode);

      const first = kept("run-1", { name: "one" });
      const again = kept("run-1", { name: "one" });
      const moved = kept("run-1", { name: "two" });

      expect(again.wire).toBe(first.wire);
      expect(moved.wire).toBe('{"name":"two"}');
      expect(counted.encodes()).toBe(2);
    }),
  ));

test("interrupting the leader on keptByRevision does not abort or re-run the shared read for a concurrent waiter", () =>
  runEffect(
    Effect.gen(function* () {
      const counted = countedEncode();
      const kept = keptByRevision(Named, 8, counted.encode);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let reads = 0;
      let aborted = false;
      const reply = Effect.sync(() => {
        reads += 1;
      }).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(gate)),
        Effect.as({ name: "one" }),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            aborted = true;
          }),
        ),
      );

      const leader = yield* Effect.forkChild(kept("page", "r1", reply));
      yield* Deferred.await(started);

      const waiter = yield* Effect.forkChild(kept("page", "r1", reply));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(leader).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);
      expect(aborted).toBe(false);

      yield* Deferred.succeed(gate, undefined);
      expect((yield* Fiber.join(waiter)).wire).toBe('{"name":"one"}');
      expect(reads).toBe(1);
      expect(counted.encodes()).toBe(1);
    }),
  ));

test("interrupting a waiter on keptByRevision exits promptly while leader completes, and interrupting all waiters aborts the shared read", () =>
  runEffect(
    Effect.gen(function* () {
      const counted = countedEncode();
      const kept = keptByRevision(Named, 8, counted.encode);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let reads = 0;
      const reply = Effect.sync(() => {
        reads += 1;
      }).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(gate)),
        Effect.as({ name: "one" }),
      );

      const leader = yield* Effect.forkChild(kept("page", "r1", reply));
      yield* Deferred.await(started);

      const waiter = yield* Effect.forkChild(kept("page", "r1", reply));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(waiter).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);

      yield* Deferred.succeed(gate, undefined);
      expect((yield* Fiber.join(leader)).wire).toBe('{"name":"one"}');
      expect(reads).toBe(1);
      expect(counted.encodes()).toBe(1);

      const started2 = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      let abortedFlag = false;
      const reply2 = Deferred.succeed(started2, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            abortedFlag = true;
          }).pipe(Effect.andThen(Deferred.succeed(aborted, undefined))),
        ),
        Effect.as({ name: "never" }),
      );

      const leader2 = yield* Effect.forkChild(kept("page", "r2", reply2));
      yield* Deferred.await(started2);

      const waiter2 = yield* Effect.forkChild(kept("page", "r2", reply2));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(leader2).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(leader2))).toBe(true);
      expect(abortedFlag).toBe(false);

      yield* Fiber.interrupt(waiter2).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(waiter2))).toBe(true);
      yield* Deferred.await(aborted).pipe(Effect.timeout("500 millis"));
      expect(abortedFlag).toBe(true);
    }),
  ));
