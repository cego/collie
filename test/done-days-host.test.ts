import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Result, Schema, Stream, flow } from "effect";
import { TestClock } from "effect/testing";
import { BoardMessage, sectionOf } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { Registry } from "../src/engine";
import { Wired } from "../src/publication";
import { newTask, writeTask } from "../src/task";
import { nowIso } from "../src/time";
import { installFakeSkills } from "./support/defs";
import { runEffect as runLive } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import { ROOT, until, watching } from "./support/watching";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const messageOf = flow(
  Schema.decodeUnknownResult(Wired),
  Result.getOrThrow,
  (wired) => wired.wire,
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

let rig: Rig;
let host: ReturnType<typeof watching>;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig, undefined, {}, true);
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

type Session = Parameters<typeof host.session>[1];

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
  return { door, shown, drawn: () => Effect.sync(() => snapshots > 0) };
});

const doneDays = (door: Effect.Success<typeof host.door>, value: number, request: string) =>
  Effect.flatMap(nowIso, (at) =>
    door.setSettings({ settings: [{ key: "board.done_days", value, at }], request }),
  );

// WARNING: the Run is worked by a host whose clock is set back, and judged by a later one; moving one host's clock through days walks every timer it holds.
const finishedAgo = <A, E>(
  agedMs: number,
  days: number | undefined,
  then: (
    task: string,
  ) => Effect.Effect<A, E, Session extends Effect.Effect<unknown, unknown, infer R> ? R : never>,
) =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      const present = yield* Clock.currentTimeMillis;
      yield* TestClock.setTime(present - agedMs);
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
            generation: yield* registry.load(`${ROOT}test/fixtures/workflows/plain.workflow.ts`),
            request: "done-days",
            project: rig.projectDir,
            input: { note: "hi" },
            text: {},
            task: made.id,
          });
          yield* until(
            () => Effect.sync(() => shown.get(made.id)),
            (card) => card !== undefined && sectionOf(card) === "finished",
          );
          return made.id;
        }),
      );
      yield* TestClock.setTime(present);
      return yield* host.session(forge, then(task));
    }),
  );

const judged = (task: string) =>
  Effect.gen(function* () {
    const { door, shown, drawn } = yield* following;
    const onBoard = () => Effect.sync(() => shown.has(task));
    yield* until(drawn, (yes) => yes);
    return {
      door,
      onBoard,
      archived: Effect.map(door.finishedTasks({}), (read) =>
        Arr.map(read.tasks, (one) => one.task),
      ),
    };
  });

test("under board.done_days 3 a Finished Task older than two days stays Finished, and is archived once three have passed", () =>
  finishedAgo(3 * DAY_MS - 30 * MINUTE_MS, 3, (task) =>
    Effect.gen(function* () {
      const board = yield* judged(task);
      expect(yield* board.onBoard()).toBe(true);
      expect(yield* board.archived).toEqual([]);
      yield* TestClock.adjust("30 minutes");
      yield* until(board.onBoard, (on) => !on);
      expect(yield* board.archived).toEqual([task]);
    }),
  ));

test("lowering board.done_days archives a two-day-old Finished Task with no clock move", () =>
  finishedAgo(2 * DAY_MS, 3, (task) =>
    Effect.gen(function* () {
      const board = yield* judged(task);
      expect(yield* board.onBoard()).toBe(true);
      yield* doneDays(board.door, 1, "done-days-lowered");
      yield* until(board.onBoard, (on) => !on);
      expect(yield* board.archived).toEqual([task]);
    }),
  ));

test("raising board.done_days brings no archived Task back", () =>
  finishedAgo(2 * DAY_MS, undefined, (task) =>
    Effect.gen(function* () {
      const board = yield* judged(task);
      yield* until(
        () => board.archived,
        (archived) => archived.includes(task),
      );
      yield* doneDays(board.door, 3, "done-days-raised");
      yield* Effect.sleep("1 minute");
      expect(yield* board.onBoard()).toBe(false);
      expect(yield* board.archived).toEqual([task]);
    }),
  ));
