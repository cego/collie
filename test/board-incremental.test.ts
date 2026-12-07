import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Clock, Effect, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { buildBoard, earliestDue } from "../src/board";
import { shareBoard } from "../src/board-stream";
import type { KeptCards } from "../src/board";
import { CardRows, writeCards } from "../src/card-rows";
import type { Written } from "../src/card-rows";
import { ageAt, sentenceAt } from "../src/board-model";
import { herdLines } from "../src/toolkit";
import { boardLine } from "../src/commands/board";
import { runEffect } from "./support/effect";
import { madeRun } from "./support/records";
import { epochMs } from "../src/time";
import { atTime, board, launched, marking, scratch, TASK, took } from "./board.test-utils";

test("a card says its ages as times, so every reader renders them at its own now", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const old = "2026-09-14T09:00:00Z";
      const idle = yield* madeRun(dir, { id: "r-idle", task: "task-1", created: old });
      yield* atTime(old, launched(dir, idle.id, ["build"]));

      const [view] = yield* board(env, [idle]);
      expect(view!.sentence).toBe("Building, but silent for 1 hour.");
      expect(view!.age).toBe("1h ago");

      const later = epochMs("2026-09-14T13:05:00Z");
      expect(sentenceAt(view!, later)).toBe("Building, but silent for 4 hours.");
      expect(ageAt(view!, later)).toBe("4h ago");
      expect(boardLine(view!, later)).toEndWith("\tBuilding, but silent for 4 hours.");
      expect(herdLines([view!], later)).toContain("Building, but silent for 4 hours.");
    }),
  ));

test("a Finished Task's card goes at Finished + 24 h and is recorded archived, with nothing else waking the board", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const ended = yield* madeRun(dir, {
        id: "r-ended",
        task: "task-1",
        state: "failed",
        created: "2026-09-14T09:00:00Z",
        finished: "2026-09-14T09:30:00Z",
      });
      const clock = yield* TestClock.make();
      yield* clock.setTime(epochMs("2026-09-14T10:00:00Z"));
      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const written: Written = new Map();
      const shown = yield* Queue.unbounded<ReadonlyArray<string>>();
      const build = board(env, [ended], { now: undefined, cards }).pipe(
        Effect.tap((views) => writeCards(cards, written)(views, 0)),
        Effect.tap((views) =>
          Queue.offer(
            shown,
            Arr.map(views, (view) => view.id),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* shareBoard({
          build,
          changed: Stream.never,
          due: Effect.sync(() => earliestDue(cards)),
        });
        expect(yield* Queue.take(shown)).toEqual(["task-1"]);
        expect(earliestDue(cards)).toBe(epochMs("2026-09-15T09:30:00Z") + 1);
        yield* clock.setTime(epochMs("2026-09-15T09:30:01Z"));
        expect(yield* Queue.take(shown)).toEqual([]);
        const archive = yield* CardRows.use((rows) => rows.archive);
        expect(archive.get("task-1")?.archived).toBe(epochMs("2026-09-15T09:30:01Z"));
      }).pipe(Effect.scoped, Effect.provideService(Clock.Clock, clock));
    }),
  ));

test("a running check under its usual time is due again as it passes it", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* madeRun(dir, { task: "task-1" });
      const before = yield* madeRun(dir, {
        id: "r-before",
        state: "succeeded",
        created: "2026-09-13T10:00:00Z",
      });
      yield* marking(run);
      yield* took(before, 20, "2026-09-13T11:00:00Z");
      let due = Infinity;
      const [view] = yield* board(env, [run, before], {
        dueAt: (at) => {
          due = Math.min(due, at);
        },
      });
      expect(view!.sentence).toBe("Running test on the branch, 4 minutes of a usual 20 min.");
      expect(due).toBe(epochMs("2026-09-14T10:21:00Z") + 1);
    }),
  ));

test("a running check's card counts again when another Run starts a check, though no fact names it", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* madeRun(dir, { task: "task-1" });
      const other = yield* madeRun(dir, { id: "r-other", task: "t-other" });
      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      yield* marking(run);
      yield* board(env, [run, other], { cards, moved: { all: true, names: new Set() } });
      yield* marking(other);
      const views = yield* board(env, [run, other], {
        cards,
        moved: { all: false, names: new Set() },
      });
      const view = Option.getOrUndefined(Arr.findFirst(views, (one) => one.run === run.id));
      expect(view!.sentence).toBe(
        "Running test on the branch, 4 minutes. 1 other check is running.",
      );
    }),
  ));

test("one Task's write neither reads the listing nor looks up another Task's Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, { id: "r-moved", task: "t-moved" }),
        yield* madeRun(dir, { id: "r-still", task: "t-still" }),
        yield* madeRun(dir, { id: "r-also", task: "t-also" }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      const asked = new Set<string>();
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => {
            asked.add(id);
            return byId.get(id);
          },
          children: () => [],
          requested: () => [],
          tasked: (task) => Arr.flatMap(runs, (run) => (run.task === task ? [run.id] : [])),
          live: () => runs,
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      asked.clear();
      let read = 0;
      const listing = new Proxy(runs, {
        get: (target, key) => {
          if (Number.isInteger(Number(String(key)))) {
            read++;
          }
          // WARNING: a Proxy is asked for any key, and this one hands each on as the array has it.
          return target[key as keyof typeof target];
        },
      });
      const views = yield* board(env, listing, {
        cards,
        moved: { all: false, names: new Set(["run:r-moved"]) },
      });
      expect(read).toBe(0);
      expect([...asked].sort()).toEqual(["r-moved"]);
      expect(Arr.map(views, (view) => view.id).sort()).toEqual(["t-also", "t-moved", "t-still"]);
    }),
  ));

test("a routed build neither lists the Live Runs nor looks at a card no move names", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, { id: "r-moved", task: "t-moved" }),
        yield* madeRun(dir, { id: "r-still", task: "t-still" }),
        yield* madeRun(dir, { id: "r-also", task: "t-also" }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      let listed = 0;
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => byId.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) => Arr.flatMap(runs, (run) => (run.task === task ? [run.id] : [])),
          live: () => {
            listed++;
            return runs;
          },
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      listed = 0;
      let looked = 0;
      for (const [id, card] of cards.kept) {
        if (id !== "t-moved") {
          cards.kept.set(
            id,
            new Proxy(card, {
              get: (target, key) => {
                if (key === "due") {
                  looked++;
                }
                // WARNING: a Proxy is asked for any key, and this one hands each on as the card has it.
                return target[key as keyof typeof target];
              },
            }),
          );
        }
      }
      const views = yield* buildBoard({
        env,
        tasks: [TASK],
        registered: [],
        proposals: [],
        mrStates: new Map(),
        now: epochMs("2026-09-14T10:05:00Z"),
        cards,
        moved: { all: false, names: new Set(["run:r-moved"]) },
      });
      expect(listed).toBe(0);
      expect(looked).toBe(0);
      expect(Arr.map(views, (view) => view.id).sort()).toEqual(["t-also", "t-moved", "t-still"]);
    }),
  ));

test("a routed build redraws a card whose time has come, though no move names it", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, {
          id: "r-due",
          task: "t-due",
          state: "succeeded",
          finished: "2026-09-14T10:04:00Z",
        }),
        yield* madeRun(dir, { id: "r-other", task: "t-other" }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => byId.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) => Arr.flatMap(runs, (run) => (run.task === task ? [run.id] : [])),
          live: () => runs,
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      const due = cards.kept.get("t-due")!.due;
      expect(Number.isFinite(due)).toBe(true);
      const before = new Map(cards.kept);
      yield* board(env, runs, {
        cards,
        now: due,
        moved: { all: false, names: new Set() },
      });
      expect(cards.kept.get("t-due")).not.toBe(before.get("t-due"));
    }),
  ));

test("a routed build copies no Run-to-card index", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, { id: "r-moved", task: "t-moved" }),
        yield* madeRun(dir, { id: "r-still", task: "t-still" }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => byId.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) =>
            Arr.flatMap([...byId.values()], (run) => (run.task === task ? [run.id] : [])),
          live: () => [...byId.values()],
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      let walked = 0;
      class Counted extends Map<string, string> {
        override [Symbol.iterator]() {
          walked++;
          return super[Symbol.iterator]();
        }
        override entries() {
          walked++;
          return super.entries();
        }
      }
      cards.cardOfRun = new Counted(cards.cardOfRun);
      walked = 0;
      yield* board(env, runs, { cards, moved: { all: false, names: new Set(["run:r-moved"]) } });
      expect(walked).toBe(0);
      expect(cards.cardOfRun.get("r-still")).toBe("t-still");
    }),
  ));

test("a card whose time came in a build that failed is redrawn by the next one", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, {
          id: "r-due",
          task: "t-due",
          state: "succeeded",
          finished: "2026-09-14T10:04:00Z",
        }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => byId.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) =>
            Arr.flatMap([...byId.values()], (run) => (run.task === task ? [run.id] : [])),
          live: () => [...byId.values()],
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      const due = cards.kept.get("t-due")!.due;
      const before = cards.kept.get("t-due");
      const failed = yield* Effect.exit(
        board(env, runs, {
          cards,
          now: due,
          moved: { all: false, names: new Set() },
          dueAt: () => {
            throw new Error("the build broke");
          },
        }),
      );
      expect(failed._tag).toBe("Failure");
      expect(cards.kept.get("t-due")).toBe(before);
      yield* board(env, runs, { cards, now: due + 1, moved: { all: false, names: new Set() } });
      expect(cards.kept.get("t-due")).not.toBe(before);
    }),
  ));

test("a card that leaves takes its names out of the routing index", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runs = [
        yield* madeRun(dir, { id: "r-gone", task: "t-gone" }),
        yield* madeRun(dir, { id: "r-stays", task: "t-stays" }),
      ];
      const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => byId.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) =>
            Arr.flatMap([...byId.values()], (run) => (run.task === task ? [run.id] : [])),
          live: () => [...byId.values()],
        },
      };
      yield* board(env, runs, { cards, moved: { all: true, names: new Set() } });
      byId.delete("r-gone");
      yield* board(env, [runs[1]!], {
        cards,
        moved: { all: false, names: new Set(["run:r-gone"]) },
      });
      expect(cards.kept.has("t-gone")).toBe(false);
      expect(Arr.filter([...cards.byName!], ([, ids]) => ids.size === 0)).toEqual([]);
      expect(cards.byName!.has("run:r-gone")).toBe(false);
    }),
  ));

test("a note holding the slot characters reads as its own text, and only the real time is a slot", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const old = "2026-09-14T09:00:00Z";
      const note = "kept \u{E000}1\u{E000} as written";
      const run = yield* madeRun(dir, {
        id: "r-noted",
        task: "task-1",
        created: old,
        undriven: true,
        note,
      });
      yield* atTime(old, launched(dir, run.id, ["build"]));

      const [view] = yield* board(env, [run]);

      expect(view!.said).toEqual([
        { text: "Its Driver died " },
        { ago: epochMs(old), text: "1 hour ago" },
        { text: `: ${note}.` },
      ]);
      expect(view!.sentence).toBe(`Its Driver died 1 hour ago: ${note}.`);
    }),
  ));
