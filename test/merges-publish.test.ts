import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { DateTime, Effect, FileSystem } from "effect";
import type { TaskView } from "../src/board-model";
import { readForge, settleMerges, writeMrStates } from "../src/merges";
import { task, taskMr } from "./support/task";
import { epochMs } from "../src/time";
import { storedAnswers } from "./support/forge";
import {
  GITLAB,
  MR,
  forge,
  gitlab,
  latest,
  mr65,
  mrUrl,
  runWithForge,
  seeded,
} from "./merges.test-utils";

test("a publish's nudge waits for the card that shows its merge request, then has it read at once", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const id = `${GITLAB}!65`;
      const now = epochMs("2026-09-17T10:00:00Z");
      const asked = DateTime.formatIso(DateTime.makeUnsafe(now));
      yield* writeMrStates(
        stateDir,
        new Map([[id, "open"]]),
        new Map([[id, { checks: { state: "passed" }, head: "h", read: asked, asked }]]),
      );
      const [card] = yield* board({ now });
      const round = (views: ReadonlyArray<TaskView>, at: number, nudged: Map<string, number>) =>
        settleMerges({
          stateDir,
          cwd: stateDir,
          runs: views.length === 0 ? [] : [run],
          views,
          run: gitlab("open"),
          record: () => Effect.void,
          stop: () => Effect.void,
          now: at,
          checked: new Map([[id, now]]),
          states: new Map(),
          panels: new Map(),
          making: new Set(),
          nudged,
        });
      const nudged = new Map([
        [MR, now],
        [mrUrl("99"), now - 2 * 60_000],
      ]);
      yield* round([{ ...card!, mr: null, mrs: [], runs: [] }], now + 1000, nudged);
      expect([...nudged.keys()]).toEqual([MR]);
      yield* round([card!], now + 2000, nudged);
      expect((yield* readForge(stateDir)).get(id)?.read).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(now + 2000)),
      );
      expect(nudged.size).toBe(0);
    }),
  ));

test("a publish that lands while a round reads its merge request keeps its nudge for the next round", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const now = epochMs("2026-09-17T10:00:00Z");
      const [card] = yield* board({ now });
      const nudged = new Map([[MR, now]]);
      const runner = gitlab("open");
      const read = latest.get("gitlab")!;
      latest.set("gitlab", {
        ...read,
        fetch: (input, init) =>
          read.fetch(input, init).then((answered) => {
            nudged.set(MR, now + 1000);
            return answered;
          }),
      });
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views: [card!],
        run: runner,
        record: () => Effect.void,
        stop: () => Effect.void,
        now: now + 1000,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        nudged,
      });
      expect([...nudged]).toEqual([[MR, now + 1000]]);
    }),
  ));

test("a publish that lands while the early pass reads a watched merge request keeps its nudge", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const now = epochMs("2026-09-17T10:00:00Z");
      const [card] = yield* board({ now });
      const nudged = new Map([[MR, now]]);
      const runner = gitlab("open");
      const read = latest.get("gitlab")!;
      let published = false;
      latest.set("gitlab", {
        ...read,
        fetch: (input, init) =>
          read.fetch(input, init).then((answered) => {
            if (!published && Str.includes("merge_requests/65")(input)) {
              published = true;
              nudged.set(MR, now + 1000);
            }
            return answered;
          }),
      });
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views: [card!],
        run: runner,
        record: () => Effect.void,
        stop: () => Effect.void,
        now: now + 1000,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        demand: new Map([[`${GITLAB}!65`, [run.id]]]),
        nudged,
      });
      expect(published).toBe(true);
      expect([...nudged]).toEqual([[MR, now + 1000]]);
    }),
  ));

test("a publish for a merge request the round passes over keeps its nudge until a read covers it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const now = epochMs("2026-09-17T10:00:00Z");
      const [card] = yield* board({ now });
      const later = `${GITLAB}!66`;
      const nudged = new Map<string, number>();
      const log: Array<string> = [];
      const runner = forge("gitlab", { mrs: [mr65({}), mr65({ iid: "66" })] }, log);
      const read = latest.get("gitlab")!;
      let published = false;
      latest.set("gitlab", {
        ...read,
        fetch: (input, init) =>
          read.fetch(input, init).then((answered) => {
            if (!published) {
              published = true;
              nudged.set(mrUrl("66"), now);
            }
            return answered;
          }),
      });
      const checked = new Map([[later, now]]);
      const round = (at: number) =>
        settleMerges({
          stateDir,
          cwd: stateDir,
          runs: [run],
          views: [card!],
          run: runner,
          record: () => Effect.void,
          stop: () => Effect.void,
          now: at,
          checked,
          states: new Map(),
          panels: new Map(),
          making: new Set(),
          demand: new Map([[later, [run.id]]]),
          nudged,
        });
      yield* round(now + 1000);
      yield* round(now + 2000);
      expect(Arr.some(log, Str.includes("merge_requests/66"))).toBe(true);
      expect(nudged.size).toBe(0);
    }),
  ));

test("a round drops the nudges of merge requests it will not read, and keeps one no card shows yet", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      yield* storedAnswers(stateDir, new Map([[`${GITLAB}!65`, "in-prod"]]));
      const log: Array<string> = [];
      const nudged = new Map([
        [MR, 0],
        [mrUrl("68"), 0],
        [mrUrl("70"), 0],
      ]);
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", { mrs: [mr65({ state: "merged" }), mr65({ iid: "68" })] }, log),
        views: [
          task({ id: "shipped", state: "done", landed: true, mr: MR, run: "r-shipped" }),
          task({
            id: "abandoned",
            state: "done",
            landed: true,
            mr: mrUrl("68"),
            run: "r-abandoned",
            disposition: "abandoned",
            mrs: [taskMr("mk/collie", 68, { run: "r-abandoned", settled: "abandoned" })],
          }),
        ],
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.void,
        now: 1000,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        nudged,
      });
      expect(Arr.filter(log, Str.includes("merge_requests/"))).toEqual([]);
      expect([...nudged.keys()]).toEqual([mrUrl("70")]);
    }),
  ));

test("an abandoned card does not drop the nudge an active card on the same merge request reads by", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      const log: Array<string> = [];
      const nudged = new Map([[MR, 0]]);
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", { mrs: [mr65({})] }, log),
        views: [
          task({
            id: "abandoned",
            state: "done",
            landed: true,
            mr: MR,
            run: "r-abandoned",
            disposition: "abandoned",
            mrs: [taskMr("mk/collie", 65, { run: "r-abandoned", settled: "abandoned" })],
          }),
          task({ id: "working", state: "active", mr: MR, run: "r-working" }),
        ],
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.void,
        now: 1000,
        checked: new Map([[`${GITLAB}!65`, 1000]]),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        nudged,
      });
      expect(Arr.some(log, Str.includes("merge_requests/65"))).toBe(true);
      expect(nudged.size).toBe(0);
    }),
  ));
