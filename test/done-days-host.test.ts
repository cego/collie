import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Result, Schema, Stream, flow } from "effect";
import { TestClock } from "effect/testing";
import { BoardMessage, sectionOf } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { Registry } from "../src/engine";
import { Wired } from "../src/publication";
import { newTask, writeTask } from "../src/task";
import { epochMs, isoAt, nowIso } from "../src/time";
import { installFakeSkills } from "./support/defs";
import { runEffect as runLive } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
const WORKED = epochMs("2026-09-14T10:00:00Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const REST_MS = 6000;
const LIVE = Clock.Clock.defaultValue();
const messageOf = flow(
  Schema.decodeUnknownResult(Wired),
  Result.getOrThrow,
  (wired) => wired.wire,
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

let rig: Rig;
let host: ReturnType<typeof watching>;
let ticking = false;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig, undefined, {}, true);
      ticking = false;
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

type Session = Parameters<typeof host.session>[1];
type Needs = Session extends Effect.Effect<unknown, unknown, infer R> ? R : never;

const settled = <A, E, R>(read: () => Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 2400; tries++) {
      const value = yield* read();
      if (done(value)) {
        return value;
      }
      yield* Effect.sleep(50).pipe(Effect.provideService(Clock.Clock, LIVE));
    }
    return yield* Effect.die(new Error("it never came"));
  });

const following = Effect.gen(function* () {
  const door = yield* host.door;
  const shown = new Map<string, TaskView>();
  let snapshots = 0;
  yield* door.board().pipe(
    Stream.runForEach((one) =>
      Effect.sync(() => {
        const message = messageOf(one);
        if (message._tag === "Snapshot") {
          snapshots++;
          shown.clear();
          for (const task of message.tasks) {
            shown.set(task.id, task);
          }
        } else if (message._tag === "Upsert") {
          shown.set(message.task.id, message.task);
        } else if (message._tag === "Remove") {
          shown.delete(message.id);
        }
      }),
    ),
    Effect.forkScoped,
  );
  yield* settled(
    () => Effect.sync(() => snapshots),
    (drawn) => drawn > 0,
  );
  return { door, shown };
});

const doneDays = (door: Effect.Success<typeof host.door>, value: number, request: string) =>
  Effect.flatMap(nowIso, (at) =>
    door.setSettings({ settings: [{ key: "board.done_days", value, at }], request }),
  );

const judged = (task: string) =>
  Effect.gen(function* () {
    const { door, shown } = yield* following;
    const fresh = Effect.map(door.boardFresh(), (wired) => {
      const message = messageOf(wired);
      return message._tag === "Snapshot" ? Arr.map(message.tasks, (one) => one.id) : [];
    });
    const archived = Effect.map(door.finishedTasks({}), (read) => read.tasks);
    return {
      door,
      card: () => Effect.sync(() => shown.get(task)),
      fresh,
      archived,
      archivedIds: Effect.map(
        archived,
        Arr.map((one) => one.task),
      ),
      // WARNING: a build's rest is slept on the test clock, so one under way has to end before it is held.
      hold: Effect.andThen(
        Effect.sleep(REST_MS),
        Effect.sync(() => {
          ticking = false;
        }),
      ),
    };
  });

// WARNING: each host is started with its clock ticking and judged after; a clock moved through days under one host walks every timer it holds.
const workedThen = <E>(
  days: number | undefined,
  checkpoints: ReadonlyArray<{
    readonly at: number;
    readonly check: (task: string) => Effect.Effect<unknown, E, Needs>;
  }>,
) =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* TestClock.setTime(WORKED);
      const task = yield* host.session(
        forge,
        Effect.gen(function* () {
          const { door, shown } = yield* following;
          if (days !== undefined) {
            yield* doneDays(door, days, "done-days-first");
          }
          const made = yield* newTask({
            cwd: rig.projectDir,
            label: "Tidy",
            workspace: null,
            herd: null,
          });
          yield* writeTask(made);
          const registry = yield* Registry;
          yield* registry.start({
            generation: yield* registry.load(`${fixtures}/plain.workflow.ts`),
            request: "done-days",
            project: rig.projectDir,
            input: { note: "hi" },
            text: {},
            task: made.id,
          });
          yield* settled(
            () => Effect.sync(() => shown.get(made.id)),
            (card) => card !== undefined && sectionOf(card) === "finished",
          );
          expect(yield* Clock.currentTimeMillis).toBe(WORKED);
          return made.id;
        }),
      );
      for (const checkpoint of checkpoints) {
        ticking = false;
        yield* TestClock.setTime(checkpoint.at);
        ticking = true;
        yield* host.session(forge, checkpoint.check(task));
      }
    }),
    true,
    () => ticking,
  );

test("under board.done_days 3 a Finished Task stays Finished at one and two days, and its host archives it the instant three have passed", () =>
  workedThen(3, [
    ...Arr.map([1, 2], (day) => ({
      at: WORKED + day * DAY_MS + HOUR_MS,
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          const card = yield* board.card();
          expect(card === undefined ? null : sectionOf(card)).toBe("finished");
          expect(card?.landed).toBe(true);
          expect(card?.unseen).not.toBe(true);
          expect(yield* board.archivedIds).toEqual([]);
        }),
    })),
    {
      at: WORKED + 3 * DAY_MS - HOUR_MS,
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          yield* board.hold;
          yield* TestClock.setTime(epochMs("2026-09-17T10:00:00.000Z"));
          expect(yield* board.fresh).toContain(task);
          expect(yield* board.archivedIds).toEqual([]);
          yield* TestClock.setTime(epochMs("2026-09-17T10:00:00.001Z"));
          yield* settled(board.card, (card) => card === undefined);
          const archived = yield* board.archived;
          expect(Arr.map(archived, (one) => [one.task, one.archivedAt])).toEqual([
            [task, epochMs("2026-09-17T10:00:00.001Z")],
          ]);
          expect(isoAt(yield* Clock.currentTimeMillis)).toBe("2026-09-17T10:00:00.001Z");
        }),
    },
  ]));

test("lowering board.done_days archives a two-day-old Finished Task with the clock held still", () =>
  workedThen(3, [
    {
      at: WORKED + 2 * DAY_MS,
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          yield* board.hold;
          expect(yield* board.fresh).toContain(task);
          expect(yield* board.card()).toBeDefined();
          expect(yield* board.archivedIds).toEqual([]);
          const held = yield* Clock.currentTimeMillis;
          yield* doneDays(board.door, 1, "done-days-lowered");
          yield* settled(board.card, (card) => card === undefined);
          expect(yield* board.fresh).not.toContain(task);
          expect(yield* board.archivedIds).toEqual([task]);
          expect(yield* Clock.currentTimeMillis).toBe(held);
        }),
    },
  ]));

test("raising board.done_days brings no archived Task back", () =>
  workedThen(undefined, [
    {
      at: WORKED + 2 * DAY_MS,
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          yield* settled(
            () => board.archivedIds,
            (archived) => archived.includes(task),
          );
          yield* board.hold;
          const held = yield* Clock.currentTimeMillis;
          yield* doneDays(board.door, 3, "done-days-raised");
          expect(yield* board.fresh).not.toContain(task);
          expect(yield* board.archivedIds).toEqual([task]);
          expect(yield* Clock.currentTimeMillis).toBe(held);
        }),
    },
  ]));

test("a Task archived by hand and restored stays in Done board.done_days from the restore, past its old deadline, and is archived once they pass", () => {
  let restoredAt = WORKED;
  return workedThen(2, [
    {
      at: WORKED + HOUR_MS,
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          yield* board.door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
          yield* settled(board.card, (card) => card !== undefined && card.confirmed !== false);
          const [archived] = yield* board.door.act({
            actions: [{ kind: "task_archive", task }],
            request: "archive-by-hand",
          });
          expect(archived?.state).toBe("applied");
          yield* settled(board.card, (card) => card === undefined);
          expect(yield* board.archivedIds).toEqual([task]);
          const [restored] = yield* board.door.act({
            actions: [{ kind: "task_restore", task }],
            request: "restore-by-hand",
          });
          restoredAt = yield* Clock.currentTimeMillis;
          expect(restored?.state).toBe("applied");
          yield* settled(
            board.card,
            (card) => card !== undefined && sectionOf(card) === "finished",
          );
          expect(yield* board.archivedIds).toEqual([]);
        }),
    },
    {
      get at() {
        return restoredAt + 2 * DAY_MS - 30 * 60_000;
      },
      check: (task: string) =>
        Effect.gen(function* () {
          const board = yield* judged(task);
          expect(restoredAt + 2 * DAY_MS - 30 * 60_000).toBeGreaterThan(WORKED + 2 * DAY_MS);
          const card = yield* board.card();
          expect(card === undefined ? null : sectionOf(card)).toBe("finished");
          expect(yield* board.archivedIds).toEqual([]);
          yield* board.hold;
          yield* TestClock.setTime(restoredAt + 2 * DAY_MS + 60_000);
          yield* settled(board.card, (shown) => shown === undefined);
          expect(yield* board.archivedIds).toEqual([task]);
        }),
    },
  ]);
});
