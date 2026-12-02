import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Clock, Effect, Fiber, Queue, Result, Schema, Stream, String as Str, flow } from "effect";
import { TestClock } from "effect/testing";
import { BoardMessage, PROTOCOL } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { makeForeground } from "../src/foreground";
import { encodeBoardMessage, keptByRevision, publishBoard } from "../src/publication";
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
