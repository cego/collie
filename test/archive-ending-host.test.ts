import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Effect,
  FileSystem,
  Order,
  Schedule,
  Result,
  Schema,
  Stream,
  SubscriptionRef,
  flow,
} from "effect";
import { TestClock } from "effect/testing";
import { BoardMessage, sectionOf } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { CardRows } from "../src/card-rows";
import { Registry } from "../src/engine";
import { Wired } from "../src/publication";
import { newTask, writeTask } from "../src/task";
import { epochMs, nowIso } from "../src/time";
import { runEffect as runLive } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { taskMr } from "./support/task";
import { watching } from "./support/watching";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
const WORKED = epochMs("2026-09-14T10:00:00Z");
const DAY_MS = 24 * 60 * 60_000;
const REST_MS = 6000;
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
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const released = taskMr("payments/api", 41, { state: "in-prod" });
const mergedMr = taskMr("payments/api", 42, { state: "merged" });
const superseded = taskMr("payments/api", 43, { state: "closed", settled: "superseded" });
const abandoned = taskMr("payments/api", 44, { state: "closed", settled: "abandoned" });
const checkoutStep = taskMr("payments/api", 45, { state: "merged" });
const summaryStep = taskMr("payments/api", 46, { state: "merged" });
const CHECKOUT_V2 = { branch: "feature/checkout-v2", shared: "Checkout v2" };

// WARNING: each Task's last card is drawn with these facts just before it is archived.
const BY_HAND: ReadonlyArray<readonly [string, Partial<TaskView>]> = [
  ["Ship the refunds", { mr: released.mr, mrState: "in-prod", mrs: [released] }],
  ["Merge the ledger", { state: "stopped", mr: mergedMr.mr, mrState: "merged", mrs: [mergedMr] }],
  [
    "Replace the importer",
    { mr: superseded.mr, mrState: "closed", mrs: [superseded], disposition: "superseded api!43" },
  ],
  [
    "Land the checkout step",
    { mr: checkoutStep.mr, mrState: "merged", mrs: [checkoutStep], target: CHECKOUT_V2 },
  ],
];
const BY_AGE: ReadonlyArray<readonly [string, Partial<TaskView>]> = [
  ["Drop the exporter", { mr: abandoned.mr, mrState: "closed", mrs: [abandoned] }],
  ["Stop the sweep", { state: "stopped" }],
  ["Review the docs", {}],
  [
    "Land the summary step",
    { mr: summaryStep.mr, mrState: "merged", mrs: [summaryStep], target: CHECKOUT_V2 },
  ],
];

const following = Effect.gen(function* () {
  const door = yield* host.door;
  const drawn = yield* SubscriptionRef.make<ReadonlyMap<string, TaskView> | null>(null);
  yield* door.board().pipe(
    Stream.runForEach((one) =>
      SubscriptionRef.update(drawn, (cards) => {
        const message = messageOf(one);
        const next = new Map(message._tag === "Snapshot" ? [] : (cards ?? []));
        if (message._tag === "Snapshot") {
          for (const task of message.tasks) {
            next.set(task.id, task);
          }
        } else if (message._tag === "Upsert") {
          next.set(message.task.id, message.task);
        } else if (message._tag === "Remove") {
          next.delete(message.id);
        }
        return next;
      }),
    ),
    Effect.forkScoped,
  );
  const until = (done: (cards: ReadonlyMap<string, TaskView>) => boolean) =>
    SubscriptionRef.changes(drawn).pipe(
      Stream.filter((cards) => cards !== null && done(cards)),
      Stream.runHead,
    );
  yield* until(() => true);
  return { door, until };
});

const finishedAll = (tasks: ReadonlyArray<string>) => (cards: ReadonlyMap<string, TaskView>) =>
  Arr.every(tasks, (task) => {
    const card = cards.get(task);
    return card !== undefined && sectionOf(card) === "finished" && card.confirmed !== false;
  });

const startTasks = (labels: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    return yield* Effect.forEach(labels, (label) =>
      Effect.gen(function* () {
        const made = yield* newTask({ cwd: rig.projectDir, label, workspace: null, herd: null });
        yield* writeTask(made);
        yield* registry.start({
          generation: yield* registry.load(`${fixtures}/plain.workflow.ts`),
          request: `plain-${made.id}`,
          project: rig.projectDir,
          input: { note: label },
          text: {},
          task: made.id,
        });
        return made.id;
      }),
    );
  });

const lastCardIs = (task: string, facts: Partial<TaskView>) =>
  Effect.gen(function* () {
    const rows = yield* CardRows;
    // WARNING: the board shows a card before its row is written, so the row is waited for.
    const row = yield* rows.all.pipe(
      Effect.flatMap((all) => Effect.fromOption(Arr.findFirst(all, (one) => one.task === task))),
      Effect.retry(Schedule.spaced("1 second")),
    );
    yield* rows.write([{ ...row, view: { ...row.view, ...facts } }], []);
  });

const archivedAs = (door: Effect.Success<typeof host.door>) =>
  Effect.map(door.finishedTasks({}), (read) => {
    const rows = Arr.map(
      read.tasks,
      (one) =>
        [one.label, one.ending, one.mr ?? null, one.archivedBy, one.mergedInto ?? null] as const,
    );
    return Arr.sortWith(rows, (row) => row[0], Order.String);
  });

// WARNING: a hand archive is refused while the board has not yet drawn the Task's last move, and asked again as its refusal says.
const archiveByHand = (door: Effect.Success<typeof host.door>, task: string, request: string) => {
  let attempt = 0;
  return Effect.suspend(() =>
    door.act({ actions: [{ kind: "task_archive", task }], request: `${request}-${attempt++}` }),
  ).pipe(
    Effect.retry({
      while: (refused) => Str.includes("since the board last drew")(refused.reason),
      schedule: Schedule.spaced("50 millis"),
    }),
    Effect.map((done) => {
      expect(done[0]?.state).toBe("applied");
    }),
  );
};

const byHand = (cards: ReadonlyArray<readonly [string, Partial<TaskView>]>) =>
  Effect.gen(function* () {
    const { door, until } = yield* following;
    yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
    const tasks = yield* startTasks(Arr.map(cards, ([label]) => label));
    yield* until(finishedAll(tasks));
    for (const [at, task] of tasks.entries()) {
      yield* lastCardIs(task, cards[at]![1]);
      yield* archiveByHand(door, task, `archive-${task}`);
    }
    return { door, until, tasks };
  });

test("a Task archived by hand records how it ended from its last card, its merge request, and that a hand archived it", () =>
  host.runEffect(
    Effect.gen(function* () {
      yield* host.session(
        yield* host.gitlab(NO_FORGE),
        Effect.gen(function* () {
          const { door } = yield* byHand(BY_HAND);

          expect(yield* archivedAs(door)).toEqual([
            ["Land the checkout step", "merged", "api!45", "hand", CHECKOUT_V2],
            ["Merge the ledger", "merged", "api!42", "hand", null],
            ["Replace the importer", "superseded", "api!43", "hand", null],
            ["Ship the refunds", "released", "api!41", "hand", null],
          ]);
        }),
      );
    }),
  ));

test("a Task archived, restored and archived again by hand reads its latest Ending, by hand", () =>
  host.runEffect(
    Effect.gen(function* () {
      yield* host.session(
        yield* host.gitlab(NO_FORGE),
        Effect.gen(function* () {
          const { door, until, tasks } = yield* byHand([BY_HAND[0]!]);
          const task = tasks[0]!;
          yield* until((cards) => !cards.has(task));
          const [restored] = yield* door.act({
            actions: [{ kind: "task_restore", task }],
            request: "restore-refunds",
          });
          expect(restored?.state).toBe("applied");
          yield* until(finishedAll([task]));
          yield* lastCardIs(task, { state: "stopped" });
          yield* archiveByHand(door, task, "archive-refunds-again");

          expect(yield* archivedAs(door)).toEqual([
            ["Ship the refunds", "stopped", null, "hand", null],
          ]);
        }),
      );
    }),
  ));

const doneDays = (door: Effect.Success<typeof host.door>, value: number, request: string) =>
  Effect.flatMap(nowIso, (at) =>
    door.setSettings({ settings: [{ key: "board.done_days", value, at }], request }),
  );

test("the age rule records how each Task ended from its last card, and that its age archived it", () =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* TestClock.setTime(WORKED);
      const tasks = yield* host.session(
        forge,
        Effect.gen(function* () {
          const { door, until } = yield* following;
          yield* doneDays(door, 3, "done-days-3");
          const made = yield* startTasks(Arr.map(BY_AGE, ([label]) => label));
          yield* until(finishedAll(made));
          return made;
        }),
      );
      ticking = false;
      yield* TestClock.setTime(WORKED + 2 * DAY_MS);
      ticking = true;
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const { door, until } = yield* following;
          yield* until(finishedAll(tasks));
          yield* Effect.sleep(REST_MS);
          ticking = false;
          for (const [at, task] of tasks.entries()) {
            yield* lastCardIs(task, BY_AGE[at]![1]);
          }
          yield* doneDays(door, 1, "done-days-1");
          yield* until((cards) => Arr.every(tasks, (task) => !cards.has(task)));

          expect(yield* archivedAs(door)).toEqual([
            ["Drop the exporter", "abandoned", "api!44", "age", null],
            ["Land the summary step", "merged", "api!46", "age", CHECKOUT_V2],
            ["Review the docs", "finished", null, "age", null],
            ["Stop the sweep", "stopped", null, "age", null],
          ]);
        }),
      );
    }),
    true,
    () => ticking,
  ));
