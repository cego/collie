import { Herdr } from "../src/herdr";
import * as Order from "effect/Order";
import { recordsAt } from "./support/records";
import { MERGE_REQUESTS, MR_STATES_FILE, MergeRequests } from "../src/merge-requests";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import type { Records } from "../src/records";
import { Clock, DateTime, Effect, FileSystem, Layer, Schema } from "effect";
import type { Scope } from "effect";
import type { FetchLike } from "forges";
import { forgeHttpTest } from "../src/forge/http";
import type { ForgeHttp } from "../src/forge/http";
import { recordAudit } from "../src/audit";
import { buildBoard } from "../src/board";
import { sectionOf } from "../src/board-model";
import type { MrState, OfferView, TaskView } from "../src/board-model";
import { readDispositions, recordDisposition } from "../src/disposition";
import {
  MERGE_POLL_MS,
  readForge,
  readMrStates,
  settleMerges,
  watchedMr,
  writeMrStates,
} from "../src/merges";
import type { MrPanels } from "../src/merges";
import { foundationLayer, runDir } from "../src/engine";
import { Agents, agentsLayer } from "../src/agents";
import { recordLaunch } from "../src/launches";
import { Rig } from "./support/recorder";
import type { RunFacts } from "../src/runs";
import { appendVerification } from "../src/verify";
import type { Runner } from "../src/mr";
import { readEnv } from "../src/env";
import { madeRun } from "./support/records";
import { task, taskMr } from "./support/task";
import { memoryRecords, runEffect } from "./support/effect";
import { epochMs } from "../src/time";
import type { WatchEvent } from "../src/watch-journal";
import { readLanding, writeLanding } from "../src/landing";
import type { Landing } from "../src/landing";
import { fakeForge, storedAnswers } from "./support/forge";
import type { Check, FakeMr, ForgeModel } from "./support/forge";

const GITLAB = "gitlab.cego.dk/mk/collie";

const latest = new Map<"gitlab" | "github", { readonly run: Runner; readonly fetch: FetchLike }>();

function forge(name: "gitlab" | "github", over: Partial<ForgeModel>, log: Array<string> = []) {
  const fake = fakeForge(name, {
    installed: true,
    loggedIn: [name === "gitlab" ? "gitlab.cego.dk" : "github.com"],
    login: "mk",
    mrs: [],
    ...over,
  });
  const run: Runner = (cmd, args, cwd) =>
    Effect.tap(fake.run(cmd, args, cwd), () => Effect.sync(() => log.push(fake.calls.at(-1)!)));
  latest.set(name, {
    run,
    fetch: (input: string, init?: RequestInit) => {
      log.push(`${init?.method ?? "GET"} ${input}`);
      return fake.fetch(input, init);
    },
  });
  return run;
}

const forgeHttp = forgeHttpTest(
  (cmd, args, cwd) => latest.get(cmd === "gh" ? "github" : "gitlab")!.run(cmd, args, cwd),
  (input, init) =>
    latest.get(new URL(input).host === "api.github.com" ? "github" : "gitlab")!.fetch(input, init),
);

const runWithForge = <A, E>(
  effect: Effect.Effect<A, E, ForgeHttp | Scope.Scope | PlatformServices | Records>,
) =>
  runEffect(
    Clock.clockWith((real) =>
      effect.pipe(
        Effect.provide(Layer.fresh(forgeHttp)),
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => 0,
          currentTimeMillis: Effect.succeed(0),
          currentTimeNanosUnsafe: () => 0n,
          currentTimeNanos: Effect.succeed(0n),
          monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: real.monotonicTimeNanos,
          sleep: (duration) => real.sleep(duration),
        }),
      ),
    ),
  );

const mr65: (over: Partial<FakeMr>) => FakeMr = (over) => ({
  project: GITLAB,
  iid: "65",
  state: "open",
  title: "Cards",
  ...over,
});

const gitlab = (state: FakeMr["state"], log: Array<string> = []) =>
  forge("gitlab", { mrs: [mr65({ state })] }, log);

const mrUrl = (iid: string) => `https://gitlab.cego.dk/mk/collie/-/merge_requests/${iid}`;
const MR = mrUrl("65");

const seeded = Effect.fn("merges.seeded")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const run = yield* madeRun(stateDir, {
    state: "succeeded",
    mr: MR,
    created: "2026-09-17T09:00:00Z",
  });
  return {
    stateDir,
    run,
    board: (over: Omit<Parameters<typeof buildBoard>[0], "env" | "runs"> = {}) =>
      buildBoard({ env, runs: [run], ...over }),
  };
});

test("the merge watch never asks about an archived Task's merge request", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run } = yield* seeded();
      const asked: Array<string> = [];
      const states = new Map<string, MrState>();
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views: [],
        run: gitlab("merged", asked),
        record: () => Effect.die("the MR is already recorded"),
        stop: () => Effect.die("an archived Task's Runs are not stopped"),
        now: epochMs("2026-09-19T10:00:00Z"),
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });
      expect(asked).toEqual([]);
      expect(states.get(`${GITLAB}!65`)).toBeUndefined();
      expect(yield* readDispositions(run.dir)).toEqual([]);
    }),
  ));

test("a closed forge refresh settles superseded work after its checkout disappeared", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* seeded();
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: stateDir });
      const run = yield* madeRun(stateDir, {
        state: "succeeded",
        mr: MR,
        cwd: `${stateDir}/removed`,
        project: `${stateDir}/removed`,
        branch: "mk/obsolete",
        finished: "2026-09-17T09:00:00Z",
      });
      yield* recordDisposition(run.dir, {
        at: "2026-09-17T09:30:00Z",
        by: "mk",
        kind: "superseded",
        ref: "released-successor-commit",
        note: null,
      });
      yield* writeMrStates(
        stateDir,
        new Map([[`${GITLAB}!65`, "open"]]),
        new Map([
          [
            `${GITLAB}!65`,
            { checks: { state: "unknown" }, head: null, read: "2026-09-17T08:00:00Z" },
          ],
        ]),
      );
      const views = yield* buildBoard({ env, runs: [run], includeHistory: true });
      expect(views[0]?.landed).toBe(false);
      const base = gitlab("closed");
      const boundary: Runner = (cmd, args, cwd) =>
        fs.exists(cwd).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((exists) =>
            exists
              ? base(cmd, args, cwd)
              : Effect.succeed({
                  code: 127,
                  stdout: "",
                  stderr: "working directory does not exist",
                }),
          ),
        );
      latest.set("gitlab", { ...latest.get("gitlab")!, run: boundary });
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views,
        run: boundary,
        record: () => Effect.die("the MR is already recorded"),
        stop: () => Effect.die("completed work"),
        now: epochMs("2026-09-19T10:00:00Z"),
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      const [after] = yield* buildBoard({ env, runs: [run], includeHistory: true });
      expect(after?.mrState).toBe("closed");
      expect(after?.landed).toBe(true);
      expect(after?.mrs?.[0]?.settled).toBe("superseded");
      expect(sectionOf(after!)).toBe("finished");
      expect(after?.sentence).not.toContain("is open");
      expect((yield* readForge(stateDir)).get(`${GITLAB}!65`)?.read).toBe(
        "2026-09-19T10:00:00.000Z",
      );
    }),
  ));

test("a fresh detail read also reconciles the board and a watch's older in-memory state", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const id = `${GITLAB}!65`;
      yield* writeMrStates(stateDir, new Map([[id, "open"]]));
      const now = epochMs("2026-09-17T10:00:00Z");
      const runner = gitlab("merged");
      const panels = new Map();
      const panel = yield* watchedMr({
        stateDir,
        panels,
        target: MR,
        cwd: stateDir,
        run: runner,
        now,
        fresh: true,
      });
      expect(panel).toMatchObject({ _tag: "Details", state: "merged" });
      const [after] = yield* board({ now, includeHistory: true });
      expect(after?.mrState).toBe("merged");
      expect(after?.landed).toBe(true);
      expect(after?.sentence).toContain("Merged");
      expect(after?.sentence).not.toContain("is open");
      const states = new Map<string, MrState>([[id, "open"]]);
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views: [after!],
        run: gitlab("open"),
        record: () => Effect.void,
        stop: () => Effect.die("completed work"),
        now: now + 1000,
        checked: new Map(),
        states,
        panels,
        making: new Set(),
      });
      expect(states.get(id)).toBe("merged");
      expect((yield* board({ now: now + 1000, includeHistory: true }))[0]?.landed).toBe(true);
    }),
  ));

test("a fresh detail read that sees a merge request reopen revives its Task, once", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir } = yield* seeded();
      const id = `${GITLAB}!65`;
      yield* writeMrStates(
        stateDir,
        new Map([[id, "merged"]]),
        new Map([
          [
            id,
            {
              checks: { state: "passed" },
              head: "merged-head",
              read: "2026-09-16T10:00:00Z",
              asked: "2026-09-16T10:00:00Z",
            },
          ],
        ]),
      );
      const now = epochMs("2026-09-17T10:00:00Z");
      let revived = 0;
      const read = (at: number) =>
        watchedMr({
          stateDir,
          panels: new Map(),
          target: MR,
          cwd: stateDir,
          run: gitlab("open"),
          now: at,
          fresh: true,
          revive: Effect.sync(() => {
            revived += 1;
          }),
        });
      yield* read(now);
      expect(revived).toBe(1);
      yield* read(now + 1000);
      expect(revived).toBe(1);
    }),
  ));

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

test("the merge watch's round holds no archived Task's merge request", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board } = yield* seeded();
      const archived = `${GITLAB}!9`;
      const now = epochMs("2026-09-17T10:00:00Z");
      const read = DateTime.formatIso(DateTime.makeUnsafe(now - 60 * 60_000));
      yield* writeMrStates(
        stateDir,
        new Map([[archived, "merged"]]),
        new Map([[archived, { checks: { state: "passed" }, head: "old", read, asked: read }]]),
      );
      const states = new Map<string, MrState>();
      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [],
        views: yield* board({ now }),
        run: gitlab("open"),
        record: () => Effect.void,
        stop: () => Effect.void,
        now,
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });
      expect(states.has(`${GITLAB}!65`)).toBe(true);
      expect(states.has(archived)).toBe(false);
    }),
  ));

test("a delayed old answer cannot replace a newer forge state or its freshness", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "forge-order-" });
      const id = `${GITLAB}!65`;
      yield* writeMrStates(
        dir,
        new Map([[id, "closed"]]),
        new Map([
          [
            id,
            {
              checks: { state: "passed" },
              head: "new-head",
              read: "2026-09-17T10:00:00Z",
              asked: "2026-09-17T10:00:00Z",
            },
          ],
        ]),
      );
      yield* writeMrStates(
        dir,
        new Map([[id, "open"]]),
        new Map([
          [
            id,
            {
              checks: { state: "unknown" },
              head: "old-head",
              read: "2026-09-17T09:00:00Z",
              asked: "2026-09-17T09:00:00Z",
            },
          ],
        ]),
      );
      expect((yield* readMrStates(dir)).get(id)).toBe("closed");
      expect((yield* readForge(dir)).get(id)?.head).toBe("new-head");
      yield* writeMrStates(
        dir,
        new Map([[id, "open"]]),
        new Map([
          [
            id,
            {
              checks: { state: "unknown" },
              head: "old-head",
              read: "2026-09-17T09:00:00Z",
              asked: "2026-09-17T11:00:00Z",
            },
          ],
        ]),
      );
      expect((yield* readMrStates(dir)).get(id)).toBe("closed");
      expect((yield* readForge(dir)).get(id)).toMatchObject({
        read: "2026-09-17T10:00:00Z",
        asked: "2026-09-17T11:00:00Z",
      });
    }),
  ));

test("a merge GitLab reports lands the work: a disposition by gitlab, and the card moves", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board: boardOf } = yield* seeded();
      const before = yield* boardOf({ mrStates: new Map() });
      expect(before[0]!.sentence).toBe("mk/collie!65 is open; its checks have not been read.");

      const states = new Map();
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        run: gitlab("merged"),
        views: before,
        now: epochMs("2026-09-17T10:00:00Z"),
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });

      const recorded = yield* readDispositions(run.dir);
      expect(Arr.map(recorded, (line) => [line.by, line.kind, line.ref])).toEqual([
        ["gitlab", "merged", `${GITLAB}!65`],
      ]);
      expect(yield* readMrStates(stateDir)).toEqual(new Map([[`${GITLAB}!65`, "merged"]]));
      const after = yield* boardOf({ now: epochMs("2026-09-17T11:00:00Z") });
      expect(after[0]!.landed).toBe(true);
      expect(after[0]!.sentence).toBe("Merged as mk/collie!65.");
    }),
  ));

test("what an earlier host kept under a label is not taken for the merge request: its forge is asked again", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board: boardOf } = yield* seeded();
      yield* storedAnswers(stateDir, new Map([["mk/collie!65", "in-prod"]]));
      const log: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        run: gitlab("open", log),
        views: yield* boardOf({ mrStates: new Map() }),
        now: epochMs("2026-09-17T10:00:00Z"),
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });

      expect(log).not.toEqual([]);
      expect((yield* readMrStates(stateDir)).get(`${GITLAB}!65`)).toBe("open");
    }),
  ));

test("each merge request of a Task is asked about, and the branches it is stacked by are kept", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const runs = [
        yield* madeRun(stateDir, {
          id: "r-build",
          task: "task-1",
          state: "succeeded",
          mr: MR,
          created: "2026-09-17T09:00:00Z",
        }),
        yield* madeRun(stateDir, {
          id: "r-follow-up",
          task: "task-1",
          state: "succeeded",
          mr: mrUrl("66"),
          created: "2026-09-17T09:30:00Z",
        }),
      ];
      const board = (states: ReadonlyMap<string, MrState>) =>
        buildBoard({ env, runs, mrStates: states, now: epochMs("2026-09-17T10:00:00Z") });
      const states = new Map<string, MrState>();
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        run: forge("gitlab", {
          mrs: [
            mr65({ sourceBranch: "mk/cards", targetBranch: "master" }),
            mr65({ iid: "66", sourceBranch: "mk/cards-stage", targetBranch: "mk/cards" }),
          ],
        }),
        views: yield* board(states),
        now: epochMs("2026-09-17T10:00:00Z"),
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });

      expect(yield* readMrStates(stateDir)).toEqual(
        new Map([
          [`${GITLAB}!65`, "open"],
          [`${GITLAB}!66`, "open"],
        ]),
      );
      const [view] = yield* board(states);
      expect(Arr.map(view!.mrs ?? [], (one) => [one.short, one.waitsOn])).toEqual([
        ["collie!65", []],
        ["collie!66", [`${GITLAB}!65`]],
      ]);
    }),
  ));

test("a closed merge request is news, not a verdict, and a fresh answer is not asked for again", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board: boardOf } = yield* seeded();
      const views = yield* boardOf({ mrStates: new Map() });
      const log: Array<string> = [];
      const checked = new Map<string, number>();
      const states = new Map();
      const now = epochMs("2026-09-17T10:00:00Z");
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        run: gitlab("closed", log),
        views,
        now,
        checked,
        states,
        panels: new Map(),
        making: new Set(),
      });
      expect(yield* readDispositions(run.dir)).toEqual([]);
      const again = yield* boardOf({ mrStates: states, now });
      expect(again[0]!.sentence).toBe("Merge request mk/collie!65 closed without merging.");
      expect(again[0]!.landed).toBe(false);

      const asked = log.length;
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        run: gitlab("closed", log),
        views,
        now: now + 120_000,
        checked,
        states,
        panels: new Map(),
        making: new Set(),
      });
      expect(log.length).toBe(asked);
    }),
  ));

function deployed(live: { stage: string; prod: string | null }, log: Array<string> = []) {
  const merged = "35ae2cea5e5848602729dbc0e8a87ed0d9049c46";
  return forge(
    "gitlab",
    {
      mrs: [mr65({ state: "merged", mergedSha: merged })],
      environments: [
        { name: "stage", tier: "staging", deployed: live.stage },
        { name: "prod", tier: "production", deployed: live.prod ?? "0000000" },
        { name: "review/x", tier: "development", deployed: merged },
      ],
      ancestry: { child: [merged] },
    },
    log,
  );
}

test("a merged card follows its deploy jobs: on stage, then in production, then asked no more", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board: boardOf } = yield* seeded();
      const states = new Map();
      const checked = new Map<string, number>();
      let now = epochMs("2026-09-17T10:00:00Z");
      const settle = (gitlab: Runner, log: Array<string> = []) =>
        Effect.gen(function* () {
          const current = yield* boardOf({ mrStates: states, now });
          yield* settleMerges({
            stateDir,
            cwd: "/project",
            runs: [],
            record: () => Effect.void,
            stop: () => Effect.die("nothing here is stopped"),
            run: gitlab,
            views: current,
            now,
            checked,
            states,
            panels: new Map(),
            making: new Set(),
          });
          return log;
        });

      yield* settle(deployed({ stage: "child", prod: "0000000" }));
      expect(states.get(`${GITLAB}!65`)).toBe("on-stage");
      expect(Arr.map(yield* readDispositions(run.dir), (line) => line.kind)).toEqual(["merged"]);
      let board = yield* boardOf({ now });
      expect(board[0]!.landed).toBe(true);
      expect(board[0]!.sentence).toBe("Merged as mk/collie!65. On stage.");

      now += 6 * 60_000;
      yield* settle(deployed({ stage: "child", prod: "35ae2cea5e5848602729dbc0e8a87ed0d9049c46" }));
      expect(states.get(`${GITLAB}!65`)).toBe("in-prod");
      board = yield* boardOf({ now });
      expect(board[0]!.sentence).toBe("Merged as mk/collie!65. In production.");
      expect(Arr.map(yield* readDispositions(run.dir), (line) => line.kind)).toEqual(["merged"]);

      now += 6 * 60_000;
      const log: Array<string> = [];
      yield* settle(deployed({ stage: "child", prod: "child" }, log), log);
      expect(log).toEqual([]);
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

test("what is working or still owed is asked about, and what was abandoned is not", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      const log: Array<string> = [];
      const merged = (iid: string) => mr65({ iid, state: "merged" });
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge(
          "gitlab",
          { mrs: [merged("65"), merged("66"), merged("67"), merged("68")] },
          log,
        ),
        views: [
          task({ id: "working", state: "active", mr: MR, run: "r-working" }),
          task({ id: "needs-you", state: "blocked", mr: mrUrl("67"), run: "r-needs-you" }),
          task({
            id: "superseded",
            state: "done",
            landed: false,
            mr: mrUrl("66"),
            run: "r-superseded",
            disposition: "superseded r-earlier",
            mrs: [
              taskMr("mk/collie", 66, {
                run: "r-superseded",
                disposition: null,
              }),
            ],
          }),
          task({
            id: "abandoned",
            state: "done",
            landed: true,
            mr: mrUrl("68"),
            run: "r-abandoned",
            disposition: "abandoned",
            mrs: [
              taskMr("mk/collie", 68, {
                run: "r-abandoned",
                settled: "abandoned",
              }),
            ],
          }),
          task({ id: "no-mr", state: "failed" }),
        ],
        runs: [],
        record: () => Effect.die("nothing is found without a Run on the branch"),
        stop: () => Effect.die("nothing here is stopped"),
        now: epochMs("2026-09-17T10:00:00Z"),
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      for (const [run, label] of [
        ["r-working", `${GITLAB}!65`],
        ["r-needs-you", `${GITLAB}!67`],
        ["r-superseded", `${GITLAB}!66`],
      ] as const) {
        expect(
          Arr.map(yield* readDispositions(runDir(stateDir, run)), (line) => [line.by, line.ref]),
        ).toEqual([["gitlab", label]]);
      }
      expect(Arr.filter(log, (call) => /[ /]68\b/.test(call))).toEqual([]);
    }),
  ));

const supersededChain = Effect.fn("merges.supersededChain")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({
    prefix: "collie-merges-",
  });
  const env = readEnv({
    COLLIE_STATE_DIR: stateDir,
    COLLIE_CWD: "/project",
  });
  const first = yield* madeRun(stateDir, {
    id: "r-first",
    task: "task-1",
    state: "failed",
    mr: MR,
    created: "2026-09-17T08:00:00Z",
    finished: "2026-09-17T08:30:00Z",
  });
  const second = yield* madeRun(stateDir, {
    id: "r-second",
    task: "task-1",
    state: "succeeded",
    mr: MR,
    created: "2026-09-17T08:40:00Z",
    finished: "2026-09-17T09:30:00Z",
  });
  yield* recordDisposition(first.dir, {
    at: "2026-09-17T09:00:00Z",
    by: "cli:recovery",
    kind: "superseded",
    ref: `r-second; ${MR}`,
    note: null,
  });
  const runs = [first, second];
  const round = (run: Runner, now: number) =>
    Effect.gen(function* () {
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run,
        views: yield* buildBoard({ env, runs, now }),
        runs,
        record: () => Effect.void,
        stop: () => Effect.void,
        now,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      return (yield* buildBoard({ env, runs, now }))[0]!;
    });
  return { stateDir, second, round };
});

test("a follow-up's merge request is still asked about after its predecessor was superseded", () =>
  runWithForge(
    Effect.gen(function* () {
      const { round } = yield* supersededChain();
      const log: Array<string> = [];
      const card = yield* round(gitlab("open", log), epochMs("2026-09-17T10:00:00Z"));
      expect(Arr.filter(log, (call) => /[ /]65\b/.test(call))).not.toEqual([]);
      expect(card.mrState).toBe("open");
      expect(sectionOf(card)).toBe("waiting");
    }),
  ));

test("a forge that cannot be read leaves an owed merge request owed and a merged one landed", () =>
  runWithForge(
    Effect.gen(function* () {
      const now = epochMs("2026-09-17T10:00:00Z");
      for (const [state, landed] of [
        ["open", false],
        ["merged", true],
      ] as const) {
        const { stateDir, round } = yield* supersededChain();
        yield* stored(stateDir, state, "2026-09-17T09:55:00Z");
        const before = yield* round(forge("gitlab", { installed: false }), now);
        expect(before.landed).toBe(landed);
        const after = yield* round(forge("gitlab", { loggedIn: [] }), now + MERGE_POLL_MS);
        expect(after.landed).toBe(landed);
        expect(sectionOf(after)).toBe(landed ? "finished" : "waiting");
        expect(yield* readMrStates(stateDir)).toEqual(new Map([[`${GITLAB}!65`, state]]));
      }
    }),
  ));

const stored = (stateDir: string, state: MrState, read: string) =>
  storedAnswers(stateDir, new Map([[`${GITLAB}!65`, state]]), new Map(), read);

const watch = (stateDir: string, run: Runner, views: ReadonlyArray<TaskView>, now: number) =>
  settleMerges({
    stateDir,
    cwd: "/project",
    runs: [],
    record: () => Effect.void,
    stop: () => Effect.die("nothing here is stopped"),
    run,
    views,
    now,
    checked: new Map(),
    states: new Map(),
    panels: new Map(),
    making: new Set(),
  });

const markedMerged = (dir: string, at: string) =>
  recordDisposition(dir, { at, by: "desktop:mk", kind: "merged", ref: `${GITLAB}!65`, note: null });

test("a merged recorded by hand is outranked by the forge reading the merge request open after it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      yield* markedMerged(run.dir, "2026-09-17T09:30:00Z");
      const now = epochMs("2026-09-17T09:31:00Z");
      yield* watch(stateDir, gitlab("open"), yield* board({ now }), now);

      const [card] = yield* board({ now: now + 60_000 });
      expect(card!.landed).toBe(false);
      expect(sectionOf(card!)).toBe("waiting");
      expect(card!.sentence).toContain("mk/collie!65 is open");
      expect(yield* readDispositions(run.dir)).toHaveLength(1);
    }),
  ));

test("a forge answer of open read before a merged recorded by hand does not outrank it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, board } = yield* seeded();
      const now = epochMs("2026-09-17T09:20:00Z");
      yield* watch(stateDir, gitlab("open"), yield* board({ now }), now);
      yield* markedMerged(run.dir, "2026-09-17T09:30:00Z");

      const [card] = yield* board({ now: epochMs("2026-09-17T09:31:00Z") });
      expect(card!.landed).toBe(true);
      expect(sectionOf(card!)).toBe("finished");
    }),
  ));

test("a stored answer with no read time settles nothing until the watch has asked about it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board } = yield* seeded();
      yield* (yield* MergeRequests).merge(
        new Map([
          [
            `${GITLAB}!65`,
            { state: "merged", checks: { state: "passed", at: HEAD }, head: HEAD } as const,
          ],
        ]),
      );
      const now = epochMs("2026-09-17T10:00:00Z");
      const [before] = yield* board({ now });
      expect(before!.mrState).toBeNull();
      expect(before!.landed).toBe(false);

      const log: Array<string> = [];
      yield* watch(stateDir, gitlab("open", log), [before!], now);
      expect(Arr.filter(log, (call) => /[ /]65\b/.test(call))).not.toEqual([]);
      const [after] = yield* board({ now });
      expect(after!.mrState).toBe("open");
      expect(after!.landed).toBe(false);
    }),
  ));

test("repeated forge refusals record the last attempt without moving the board again", () =>
  runEffect(
    Effect.gen(function* () {
      const { stateDir } = yield* seeded();
      yield* Effect.gen(function* () {
        const requests = yield* MergeRequests;
        const reactivity = yield* Reactivity.Reactivity;
        let moves = 0;
        yield* Effect.acquireRelease(
          Effect.sync(() => reactivity.registerUnsafe([MERGE_REQUESTS], () => void moves++)),
          (remove) => Effect.sync(remove),
        );
        const id = `${GITLAB}!65`;
        const at = "2026-09-17T10:00:00.000Z";
        const first = "2026-09-17T10:01:00.000Z";
        const second = "2026-09-17T10:02:00.000Z";
        const read = { state: "open", checks: { state: "unknown" }, read: at } as const;
        yield* requests.merge(new Map([[id, { ...read, asked: at }]]));
        yield* requests.merge(new Map([[id, { ...read, asked: first }]]));
        expect(moves).toBe(2);
        yield* requests.merge(new Map([[id, { ...read, asked: second }]]));
        expect((yield* requests.entries).get(id)?.asked).toBe(second);
        expect(moves).toBe(2);
      }).pipe(Effect.provide(recordsAt(stateDir)));
    }),
  ));

test("stored answers keep their read time and head across a restart, and an old one is dated on the card", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board } = yield* seeded();
      const at = epochMs("2026-09-17T10:00:00Z");
      const open = () => forge("gitlab", { mrs: [mr65({ head: HEAD })] });
      yield* watch(stateDir, open(), yield* board({ now: at }), at);

      const kept = (yield* readForge(stateDir)).get(`${GITLAB}!65`);
      expect([kept?.read, kept?.head]).toEqual(["2026-09-17T10:00:00.000Z", HEAD]);
      const [fresh] = yield* board({ now: at + 2 * MERGE_POLL_MS });
      expect(fresh!.sentence).not.toContain("answered");
      const later = at + 2 * MERGE_POLL_MS + 60_000;
      const [stale] = yield* board({ now: later });
      expect(stale!.sentence).toContain("GitLab last answered 11 minutes ago.");

      const log: Array<string> = [];
      yield* watch(stateDir, gitlab("open", log), [stale!], later);
      expect(Arr.filter(log, (call) => /[ /]65\b/.test(call))).not.toEqual([]);
      expect((yield* readForge(stateDir)).get(`${GITLAB}!65`)?.read).toBe(
        "2026-09-17T10:11:00.000Z",
      );
    }),
  ));

test("a failed first forge read survives a restart without inventing a settlement answer", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board } = yield* seeded();
      const at = epochMs("2026-09-17T10:00:00Z");
      yield* watch(stateDir, forge("gitlab", { loggedIn: [] }), yield* board({ now: at }), at);
      const [card] = yield* board({ now: at + 60_000 });
      expect(card!.sentence).toContain("GitLab could not be read; it has not answered yet.");
      expect(card!.landed).toBe(false);
      expect(yield* readMrStates(stateDir)).toEqual(new Map());
      const facts = (yield* readForge(stateDir)).get(`${GITLAB}!65`);
      expect(facts?.asked).toBe("2026-09-17T10:00:00.000Z");
      expect(facts?.read).toBeUndefined();
      yield* watch(stateDir, gitlab("open"), [card!], at + MERGE_POLL_MS);
      const [recovered] = yield* board({ now: at + MERGE_POLL_MS });
      expect(recovered!.sentence).not.toContain("could not be read");
      expect(recovered!.mrState).toBe("open");
    }),
  ));

test("a forge that fails to answer leaves the stored answer and its read time, and the card says so", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board } = yield* seeded();
      const at = epochMs("2026-09-17T10:00:00Z");
      yield* watch(
        stateDir,
        forge("gitlab", { mrs: [mr65({ head: HEAD })] }),
        yield* board({ now: at }),
        at,
      );
      const later = at + MERGE_POLL_MS + 60_000;
      yield* watch(
        stateDir,
        forge("gitlab", { loggedIn: [] }),
        yield* board({ now: later }),
        later,
      );

      const kept = (yield* readForge(stateDir)).get(`${GITLAB}!65`);
      expect([kept?.read, kept?.head]).toEqual(["2026-09-17T10:00:00.000Z", HEAD]);
      expect(yield* readMrStates(stateDir)).toEqual(new Map([[`${GITLAB}!65`, "open"]]));
      const [card] = yield* board({ now: later });
      expect(card!.sentence).toContain("GitLab could not be read; it last answered 6 minutes ago.");
    }),
  ));

const BRANCH = "mk/reused-agent-token-cost";
const REPO = {
  github: { project: "github.com/cego/collie", origin: "git@github.com:cego/collie.git" },
  gitlab: { project: "gitlab.cego.dk/mk/collie", origin: "git@gitlab.cego.dk:mk/collie.git" },
} as const;
const LABEL = { github: "cego/collie#115", gitlab: "mk/collie!115" } as const;
const ID115 = { github: "github.com/cego/collie#115", gitlab: `${GITLAB}!115` } as const;
const URL115 = {
  github: "https://github.com/cego/collie/pull/115",
  gitlab: "https://gitlab.cego.dk/mk/collie/-/merge_requests/115",
} as const;

const fromBranch: (name: "gitlab" | "github", over?: Partial<FakeMr>) => FakeMr = (
  name,
  over = {},
) => ({
  project: REPO[name].project,
  iid: "115",
  state: "open",
  sourceBranch: BRANCH,
  createdAt: "2026-10-15T08:20:00Z",
  head: HEAD,
  ...over,
});

const onBranch = Effect.fn("merges.onBranch")(function* (
  name: "gitlab" | "github",
  mrs: ReadonlyArray<FakeMr>,
  over: { run?: Partial<RunFacts>; model?: Partial<ForgeModel> } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-discover-" });
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const made = yield* madeRun(stateDir, {
    id: "r-implement",
    task: "task-1",
    state: "succeeded",
    branch: BRANCH,
    created: "2026-10-15T08:00:00Z",
    finished: "2026-10-15T08:30:00Z",
    ...over.run,
  });
  const log: Array<string> = [];
  const runner = forge(name, { origin: REPO[name].origin, mrs, ...over.model }, log);
  const recorded = new Map<string, string>();
  const checked = new Map<string, number>();
  const states = new Map();
  const runs = () => [{ ...made, mr: recorded.get(made.id) ?? null }];
  const card = (now: number) =>
    buildBoard({ env, runs: runs(), now, quietMs: Infinity }).pipe(Effect.map((all) => all[0]!));
  const round = Effect.fn("merges.round")(function* (now: number) {
    yield* settleMerges({
      stateDir,
      cwd: "/project",
      run: runner,
      views: yield* buildBoard({ env, runs: runs(), now, quietMs: Infinity }),
      runs: runs(),
      record: (run, url) => Effect.sync(() => void recorded.set(run, url)),
      stop: () => Effect.die("nothing here is stopped"),
      now,
      checked,
      states,
      panels: new Map(),
      making: new Set(),
    });
  });
  return { stateDir, run: made, log, recorded, card, round };
});

const TEN = epochMs("2026-10-15T10:00:00Z");

test("a merge request opened from a Task's branch by anyone is found, recorded as its Run's, and lands it", () =>
  runWithForge(
    Effect.forEach(
      ["github", "gitlab"] as const,
      (name) =>
        Effect.gen(function* () {
          const { run, recorded, card, round } = yield* onBranch(name, [
            fromBranch(name, {
              state: "merged",
              mergedAt: "2026-10-15T08:40:00Z",
              mergedSha: HEAD,
            }),
          ]);
          expect((yield* card(TEN)).mr).toBeNull();
          yield* round(TEN);
          expect(recorded).toEqual(new Map([["r-implement", URL115[name]]]));
          expect(
            Arr.map(yield* readDispositions(run.dir), (line) => [line.by, line.kind, line.ref]),
          ).toEqual([[name, "merged", ID115[name]]]);
          const after = yield* card(TEN);
          expect(after.mr).not.toBeNull();
          expect(after.disposition).toBe(`merged ${LABEL[name]}`);
          expect(after.sentence).toBe(`Merged as ${LABEL[name]}.`);
        }).pipe(Effect.provide(Layer.fresh(memoryRecords))),
      { discard: true },
    ),
  ));

test("a merge request opened by hand from one Change run's branch is found when another Change run's is already recorded", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-discover-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const of = (over: Partial<RunFacts>) =>
        madeRun(stateDir, { task: "task-1", created: "2026-10-15T08:00:00Z", ...over });
      const runs = [
        yield* of({ id: "r-implement", state: "running" }),
        yield* of({
          id: "r-implement.app",
          parent: "r-implement",
          state: "succeeded",
          branch: `${BRANCH}--app`,
          mr: MR,
        }),
        yield* of({
          id: "r-implement.schema",
          parent: "r-implement",
          change: "schema",
          state: "succeeded",
          branch: BRANCH,
        }),
      ];
      const recorded = new Map<string, string>();
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", {
          origin: REPO.gitlab.origin,
          mrs: [mr65({ sourceBranch: `${BRANCH}--app` }), fromBranch("gitlab")],
        }),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: (run, url) => Effect.sync(() => void recorded.set(run, url)),
        stop: () => Effect.die("nothing here is stopped"),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      expect(recorded).toEqual(new Map([["r-implement.schema", URL115.gitlab]]));
    }),
  ));

test("a merge request opened from a Task's branch that ended before the Task began is not its", () =>
  runWithForge(
    Effect.gen(function* () {
      const { run, recorded, card, round } = yield* onBranch("github", [
        fromBranch("github", {
          state: "merged",
          createdAt: "2026-10-01T08:00:00Z",
          mergedAt: "2026-10-01T09:00:00Z",
        }),
        fromBranch("github", {
          iid: "116",
          state: "closed",
          createdAt: "2026-10-15T07:00:00Z",
          closedAt: "2026-10-15T07:30:00Z",
        }),
      ]);
      yield* round(TEN);
      expect(recorded).toEqual(new Map());
      expect(yield* readDispositions(run.dir)).toEqual([]);
      expect((yield* card(TEN)).mr).toBeNull();
    }),
  ));

test("a merge request opened from a Task's branch is found in Working and in Needs you, and its checks read", () =>
  runWithForge(
    Effect.gen(function* () {
      const lint = { name: "lint", state: "failed" } as const;
      for (const [over, section] of [
        [{ state: "running", finished: null }, "working"],
        [{ state: "waiting", finished: null }, "needs-you"],
      ] as const) {
        const { recorded, card, round } = yield* onBranch(
          "github",
          [fromBranch("github", { checks: [lint] })],
          { run: over },
        );
        expect(sectionOf(yield* card(TEN))).toBe(section);
        yield* round(TEN);
        expect(recorded).toEqual(new Map([["r-implement", URL115.github]]));
        const after = yield* card(TEN);
        expect(after.mr).not.toBeNull();
        expect(after.mrState).toBe("open");
        expect(after.readiness?.missing).toContainEqual({
          fact: "ci",
          said: "lint failed in CI",
          settling: false,
        });
      }
    }),
  ));

test("a merge request opened from a Task's branch is looked for once a round at most, and a forge that cannot say changes nothing", () =>
  runWithForge(
    Effect.gen(function* () {
      for (const model of [{ installed: false }, { loggedIn: [] }, {}]) {
        const { run, log, recorded, card, round } = yield* onBranch("github", [], { model });
        yield* round(TEN);
        const asked = log.length;
        expect(asked).toBeGreaterThan(0);
        yield* round(TEN + MERGE_POLL_MS - 1);
        expect(log.length).toBe(asked);
        yield* round(TEN + MERGE_POLL_MS);
        expect(log.length).toBeGreaterThan(asked);
        expect(recorded).toEqual(new Map());
        expect(yield* readDispositions(run.dir)).toEqual([]);
        expect((yield* card(TEN)).mr).toBeNull();
      }
    }),
  ));

const MERGED_AT = "2026-10-15T09:00:00Z";

const merging = Effect.fn("merges.merging")(function* (
  others: ReadonlyArray<Partial<RunFacts>> = [],
  mergedAt: string | null = MERGED_AT,
  stopping: (stateDir: string, run: string, reason: string) => Effect.Effect<void> = () =>
    Effect.void,
  over: {
    readonly mr?: Partial<FakeMr>;
    readonly making?: ReadonlySet<string>;
    readonly named?: string;
    readonly forge?: Partial<ForgeModel>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-settle-" });
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const of = (over: Partial<RunFacts>) =>
    madeRun(stateDir, { task: "task-1", created: "2026-10-15T08:00:00Z", ...over });
  let runs = [
    yield* of({ id: "r-plan", workflow: "plan", state: "running" }),
    yield* of({
      id: "r-plan.implement",
      workflow: "implement",
      parent: "r-plan",
      state: "waiting",
      parked: "Cannot open the merge request",
      branch: BRANCH,
      mr: over.named ?? MR,
      created: "2026-10-15T08:10:00Z",
    }),
  ];
  for (const over of others) {
    runs.push(yield* of(over));
  }
  const stops: Array<readonly [string, string]> = [];
  const runner = forge("gitlab", {
    ...over.forge,
    mrs: [
      mr65({
        ...(mergedAt === null ? { state: "merged" } : { state: "merged", mergedAt }),
        ...over.mr,
      }),
    ],
  });
  const checked = new Map<string, number>();
  const states = new Map();
  const panels = new Map();
  const round = Effect.fn("merges.settleRound")(function* (now: number) {
    yield* settleMerges({
      stateDir,
      cwd: "/project",
      run: runner,
      views: yield* buildBoard({ env, runs, now, quietMs: Infinity }),
      runs,
      record: () => Effect.void,
      stop: (run, reason) =>
        Effect.sync(() => void stops.push([run, reason])).pipe(
          Effect.andThen(stopping(stateDir, run, reason)),
        ),
      now,
      checked,
      states,
      panels,
      making: over.making ?? new Set(),
    });
  });
  const stopped = () => {
    const ids = new Set(Arr.map(stops, ([run]) => run));
    runs = Arr.map(runs, (run) => (ids.has(run.id) ? { ...run, state: "stopped" as const } : run));
  };
  const join = (over: Partial<RunFacts>) => Effect.map(of(over), (run) => void runs.push(run));
  return { stateDir, env, stops, round, stopped, join, runs: () => runs };
});

test("a merge stops what in its Task is still going: the parked builder and the plan waiting on it, once", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, stops, round, stopped } = yield* merging([
        { id: "r-review", workflow: "review", state: "stopped" },
        { id: "r-investigate", workflow: "investigate", state: "succeeded" },
      ]);
      yield* round(TEN);
      expect(
        Arr.map(yield* readDispositions(runDir(stateDir, "r-plan.implement")), (line) => [
          line.by,
          line.kind,
          line.ref,
        ]),
      ).toEqual([["gitlab", "merged", `${GITLAB}!65`]]);
      expect(
        Arr.sort(
          stops,
          Order.mapInput(Order.String, ([run]: readonly [string, string]) => run),
        ),
      ).toEqual([
        ["r-plan", "mk/collie!65 merged"],
        ["r-plan.implement", "mk/collie!65 merged"],
      ]);
      stopped();
      yield* round(TEN + MERGE_POLL_MS);
      expect(stops).toHaveLength(2);
    }),
  ));

test("a merge's stop ends the Run's agents through the one end, and its log names the merge", () =>
  runWithForge(
    Effect.gen(function* () {
      const rig = yield* Rig.make();
      const impl = yield* rig.addAgent("impl", rig.root, { run: "r-plan.implement" });
      const services = yield* Effect.context<PlatformServices>();
      const halting = (stateDir: string, run: string, reason: string) =>
        Agents.pipe(
          Effect.flatMap((agents) => agents.halt(run, reason)),
          Effect.provide(
            agentsLayer({
              dir: stateDir,
              env: rig.pluginEnv(),
              herdr: new Herdr(rig.pluginEnv()),
              harness: "claude",
              model: "opus",
              permissions: "auto",
              compactAtTokens: 0,
              help: () => Effect.succeed(""),
            }).pipe(
              Layer.provideMerge(
                foundationLayer({
                  dir: stateDir,
                }),
              ),
            ),
          ),
          Effect.scoped,
          Effect.orDie,
          Effect.asVoid,
          Effect.provideContext(services),
        );
      const { stateDir, round } = yield* merging([], MERGED_AT, halting);
      const fs = yield* FileSystem.FileSystem;
      const agents = `${stateDir}/agents/r-plan.implement`;
      yield* fs.makeDirectory(agents, { recursive: true });
      yield* recordLaunch({
        agent: "impl",
        output: `${agents}/build.json`,
        reused: false,
        runId: "r-plan.implement",
        operation: "build",
        role: "implementer",
        workflow: "implement",
        harness: "claude",
        terminalId: impl,
      }).pipe(Effect.provide(recordsAt(stateDir)));
      yield* round(TEN);
      const closed = Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.kill");
      expect(Arr.map(closed, (call) => call.params?.terminal)).toEqual([impl]);
      expect(yield* fs.readFileString(`${agents}/agents.log`)).toContain(
        "impl ended: mk/collie!65 merged",
      );
      yield* rig.close();
    }),
  ));

test("a merge of the one merge request recorded so far leaves a sibling Change run without one running, and the plan waiting on it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stops, round } = yield* merging([
        {
          id: "r-plan.implement--schema",
          workflow: "implement",
          parent: "r-plan",
          change: "schema",
          state: "running",
          branch: `${BRANCH}--schema`,
        },
      ]);
      yield* round(TEN);
      expect(Arr.map(stops, ([run]) => run)).toEqual(["r-plan.implement"]);
    }),
  ));

test("a Run of the Task started after the merge is not stopped by it", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stops, round } = yield* merging([
        {
          id: "r-follow-up",
          workflow: "implement",
          state: "running",
          branch: BRANCH,
          created: "2026-10-15T09:30:00Z",
        },
      ]);
      yield* round(TEN);
      expect(Arr.map(stops, ([run]) => run).sort()).toEqual(["r-plan", "r-plan.implement"]);
    }),
  ));

test("where the forge gives no merge time, the time the watch first read it merged is used", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stops, round } = yield* merging(
        [
          {
            id: "r-before",
            workflow: "review",
            state: "running",
            created: "2026-10-15T09:59:00Z",
            ...ON_65,
          },
          {
            id: "r-after",
            workflow: "review",
            state: "running",
            created: "2026-10-15T10:01:00Z",
            ...ON_65,
          },
        ],
        null,
      );
      yield* round(TEN);
      expect(Arr.map(stops, ([run]) => run).sort()).toEqual([
        "r-before",
        "r-plan",
        "r-plan.implement",
      ]);
    }),
  ));

test("a Run that follows the merge is not stopped when it leads the Task, however the forge dates the merge", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stops, round, stopped, join } = yield* merging([], null);
      yield* round(TEN);
      stopped();
      yield* join({
        id: "r-follow-up",
        workflow: "implement",
        branch: BRANCH,
        created: "2026-10-15T10:01:00Z",
      });
      yield* round(TEN + MERGE_POLL_MS);
      expect(Arr.map(stops, ([run]) => run).sort()).toEqual(["r-plan", "r-plan.implement"]);
    }),
  ));

test("the forge's merge time is the cutoff, not when a merge was recorded by hand", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, stops, round } = yield* merging([
        {
          id: "r-follow-up",
          workflow: "implement",
          state: "running",
          branch: BRANCH,
          created: "2026-10-15T09:30:00Z",
        },
      ]);
      yield* recordDisposition(runDir(stateDir, "r-plan.implement"), {
        at: "2026-10-15T10:00:00Z",
        by: "mk",
        kind: "merged",
        ref: "mk/collie!65",
        note: null,
      });
      yield* round(TEN);
      yield* round(TEN + 60_000);
      expect([...new Set(Arr.map(stops, ([run]) => run))].sort()).toEqual([
        "r-plan",
        "r-plan.implement",
      ]);
    }),
  ));

test("a merge an earlier host recorded under its hostless label is not recorded again, nor stops what began after it", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-restart-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const of = (over: Partial<RunFacts>) =>
        madeRun(stateDir, { task: "task-1", created: "2026-10-15T08:00:00Z", ...over });
      const runs = [
        yield* of({
          id: "r-build",
          workflow: "implement",
          state: "succeeded",
          branch: BRANCH,
          mr: MR,
        }),
        yield* of({
          id: "r-follow-up",
          workflow: "implement",
          state: "running",
          branch: BRANCH,
          created: "2026-10-15T09:30:00Z",
        }),
      ];
      // WARNING: v0.118.0 wrote a disposition with its label and no host.
      yield* recordDisposition(runDir(stateDir, "r-build"), {
        at: MERGED_AT,
        by: "gitlab",
        kind: "merged",
        ref: "mk/collie!65",
        note: null,
      });
      const stops: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        // WARNING: the forge gives no merge time; only the recorded Disposition dates the merge.
        run: forge("gitlab", { mrs: [mr65({ state: "merged" })] }),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: () => Effect.void,
        stop: (run) => Effect.sync(() => void stops.push(run)),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });

      const recorded = yield* Effect.forEach(runs, (run) => readDispositions(run.dir));
      expect(Arr.map(Arr.flatten(recorded), (line) => line.at)).toEqual([MERGED_AT]);
      expect(stops).toEqual([]);
    }),
  ));

test("a stop that did not take is asked again next round, before the forge is due and once it is in production", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stops, round } = yield* merging();
      yield* round(TEN);
      yield* round(TEN + 60_000);
      expect(Arr.map(stops, ([run]) => run).sort()).toEqual([
        "r-plan",
        "r-plan",
        "r-plan.implement",
        "r-plan.implement",
      ]);

      const restored = yield* merging();
      yield* storedAnswers(restored.stateDir, new Map([[`${GITLAB}!65`, "in-prod"]]));
      yield* recordDisposition(runDir(restored.stateDir, "r-plan.implement"), {
        at: MERGED_AT,
        by: "gitlab",
        kind: "merged",
        ref: "mk/collie!65",
        note: null,
      });
      yield* restored.round(TEN);
      expect(Arr.map(restored.stops, ([run]) => run).sort()).toEqual([
        "r-plan",
        "r-plan.implement",
      ]);
    }),
  ));

const LANDED_HEAD = "head-1";
const ON_65 = {
  settled: {
    inputs: { target: `mr:${GITLAB}!65` },
    strategies: { target: "diff-target" as const },
  },
};
const RELEASE: ReadonlyArray<Partial<RunFacts>> = [
  {
    id: "r-release",
    workflow: "release",
    parent: "r-plan.implement",
    state: "running",
    created: "2026-10-15T08:20:00Z",
    ...ON_65,
  },
  {
    id: "r-review",
    workflow: "review",
    state: "running",
    created: "2026-10-15T08:30:00Z",
    ...ON_65,
  },
];
const attempt: (over?: Partial<Landing>) => Landing = (over = {}) => ({
  state: "attempt",
  mr: MR,
  head: LANDED_HEAD,
  at: "2026-10-15T08:55:00Z",
  ...over,
});
const stoppedIds = (stops: ReadonlyArray<readonly [string, string]>) =>
  [...new Set(Arr.map(stops, ([run]) => run))].sort();
const EVERY_RUN = ["r-plan", "r-plan.implement", "r-release", "r-review"];

test("a landed Run, its parent and its grandparent are spared by the merge; a sibling is stopped", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, stops, round } = yield* merging(RELEASE);
      const landed = attempt({ state: "landed", sha: "m1" });
      yield* writeLanding(runDir(stateDir, "r-release"), landed);
      yield* round(TEN);
      expect(stoppedIds(stops)).toEqual(["r-review"]);
      expect(yield* readLanding(runDir(stateDir, "r-release"))).toEqual(landed);
    }),
  ));

test("an attempt this host is making is spared, with its lineage, before it records landed", () =>
  runWithForge(
    Effect.gen(function* () {
      const making = new Set<string>();
      const { stateDir, stops, round } = yield* merging(RELEASE, MERGED_AT, undefined, {
        making,
        mr: { mergedBy: "alice" },
      });
      making.add(runDir(stateDir, "r-release"));
      yield* writeLanding(runDir(stateDir, "r-release"), attempt());
      yield* round(TEN);
      expect(stoppedIds(stops)).toEqual(["r-review"]);
      expect((yield* readLanding(runDir(stateDir, "r-release")))?.state).toBe("attempt");
    }),
  ));

test("a withdrawn landing, or one of another merge request, spares nothing", () =>
  runWithForge(
    Effect.gen(function* () {
      for (const landing of [
        attempt({ state: "withdrawn", why: "the head moved to head-2" }),
        attempt({ state: "landed", sha: "m1", mr: mrUrl("66") }),
      ]) {
        const { stateDir, stops, round } = yield* merging(RELEASE);
        yield* writeLanding(runDir(stateDir, "r-release"), landing);
        yield* round(TEN);
        expect(stoppedIds(stops)).toEqual(EVERY_RUN);
      }
    }),
  ));

test("an interrupted attempt is someone else's where another login, an earlier merge or another head merged it: withdrawn, and every Run stopped", () =>
  runWithForge(
    Effect.gen(function* () {
      for (const mr of [
        { mergedBy: "alice", head: LANDED_HEAD, mergedAt: "2026-10-15T09:00:00Z" },
        { mergedBy: "mk", head: LANDED_HEAD, mergedAt: "2026-10-15T08:53:00Z" },
        { mergedBy: "mk", head: "head-2", mergedAt: "2026-10-15T09:00:00Z" },
      ]) {
        const { stateDir, stops, round } = yield* merging(RELEASE, mr.mergedAt, undefined, {
          mr: { ...mr, mergedSha: "m1" },
        });
        yield* writeLanding(runDir(stateDir, "r-release"), attempt());
        yield* round(TEN);
        expect(stoppedIds(stops)).toEqual(EVERY_RUN);
        expect(yield* readLanding(runDir(stateDir, "r-release"))).toMatchObject({
          state: "withdrawn",
          why: `merged outside this Run by ${mr.mergedBy}`,
        });
      }
    }),
  ));

test("an interrupted attempt merged by Collie's login at its head after it was written is landed, and spared", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir, stops, round } = yield* merging(
        RELEASE,
        "2026-10-15T08:54:30Z",
        undefined,
        {
          mr: { mergedBy: "mk", head: LANDED_HEAD, mergedSha: "m1" },
        },
      );
      yield* writeLanding(runDir(stateDir, "r-release"), attempt());
      yield* round(TEN);
      expect(stoppedIds(stops)).toEqual(["r-review"]);
      expect(yield* readLanding(runDir(stateDir, "r-release"))).toEqual(
        attempt({ state: "landed", sha: "m1" }),
      );
      expect(yield* fs.readFileString(`${runDir(stateDir, "r-release")}/log.txt`)).toContain(
        `landing: merged ${MR} at ${LANDED_HEAD} as m1`,
      );
    }),
  ));

test("an interrupted attempt on a legacy bare merge request is settled as the MR id it resolved to", () =>
  runWithForge(
    Effect.gen(function* () {
      const bare = "mr:65";
      // WARNING: within the minute the forge's clock may run behind the host's.
      const { stateDir, stops, round } = yield* merging(
        Arr.map(RELEASE, (run) => ({
          ...run,
          settled: { ...ON_65.settled, inputs: { target: bare } },
        })),
        "2026-10-15T08:54:30Z",
        undefined,
        {
          mr: { mergedBy: "mk", head: LANDED_HEAD, mergedSha: "m1" },
          named: bare,
          forge: { origin: "git@gitlab.cego.dk:mk/collie.git" },
        },
      );
      yield* writeLanding(runDir(stateDir, "r-release"), attempt({ mr: bare }));
      yield* round(TEN);
      expect(yield* readLanding(runDir(stateDir, "r-release"))).toEqual(
        attempt({ mr: bare, state: "landed", sha: "m1" }),
      );
      expect(stoppedIds(stops)).toEqual(["r-review"]);
    }),
  ));

test("a Task its merge stopped is Finished and reads as the merge; one a human stopped still says so", () =>
  runWithForge(
    Effect.gen(function* () {
      for (const [origin, sentence] of [
        ["host", "Merged as mk/collie!65."],
        ["board", "Stopped by you. Merged as mk/collie!65."],
      ] as const) {
        const { env, stops, round, stopped, runs } = yield* merging();
        yield* round(TEN);
        for (const [run, reason] of stops) {
          yield* recordAudit(runDir(env.stateDir, run), {
            operation: "stop",
            request: `stop-${run}`,
            origin,
            reason,
            result: Schema.Struct({}),
            value: {},
          });
        }
        stopped();
        const [card] = yield* buildBoard({ env, runs: runs(), now: TEN, quietMs: Infinity });
        expect(sectionOf(card!)).toBe("finished");
        expect(card!.sentence).toBe(sentence);
      }
    }),
  ));

test("a card whose Run ended is still followed while its Reopened agent works or waits", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      const log: Array<string> = [];
      const reopened = (status: string) => ({ delivery: "d1", agent: "a1", told: null, status });
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: gitlab("open", log),
        views: [task({ id: "reopened", state: "active", mr: MR, reopened: reopened("working") })],
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        now: epochMs("2026-09-17T10:00:00Z"),
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      expect(log).not.toEqual([]);
      const asked = log.length;
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: gitlab("open", log),
        views: [task({ id: "reopened", state: "blocked", mr: MR, reopened: reopened("blocked") })],
        runs: [],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        now: epochMs("2026-09-17T11:00:00Z"),
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      expect(log.length).toBeGreaterThan(asked);
    }),
  ));

const HEAD = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";

const piped = (state: Check["state"]) =>
  forge("gitlab", { mrs: [mr65({ head: HEAD, checks: [{ name: "build", state }] })] });

const PR = "https://github.com/cego/collie/pull/30";

const github = (
  state: FakeMr["state"],
  checks: ReadonlyArray<Check>,
  over: Partial<ForgeModel> = {},
) =>
  forge("github", {
    mrs: [
      {
        project: "github.com/cego/collie",
        iid: "30",
        state,
        head: HEAD,
        mergedSha: state === "merged" ? HEAD : "",
        checks,
      },
    ],
    ...over,
  });

const collieRan = (run: string, at: string, result: "pass" | "fail" = "pass") => ({
  id: `v-${at}`,
  run,
  name: "test",
  executable: result === "pass" ? "/usr/bin/true" : "/usr/bin/false",
  argv: [],
  cwd: "/project",
  start: { head_sha: at, fingerprint: "f" },
  end: { head_sha: at, fingerprint: "f" },
  exit: result === "pass" ? 0 : 1,
  seconds: 1,
  expect: "pass" as const,
  tail: { stdout: "", stderr: "" },
  result,
  at: "2026-09-17T09:00:00Z",
  by: "collie" as const,
});

const cardAfter = Effect.fn("merges.cardAfter")(function* (
  mr: string,
  run: Runner,
  passedAt?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-forge-" });
  // WARNING: Each state directory has its own host.db, as each host does: the forge's answers are rows in it.
  return yield* cardIn(stateDir, mr, run, passedAt).pipe(Effect.provide(recordsAt(stateDir)));
});

const cardIn = Effect.fn("merges.cardIn")(function* (
  stateDir: string,
  mr: string,
  run: Runner,
  passedAt?: string,
) {
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const made = yield* madeRun(stateDir, {
    state: "succeeded",
    mr,
    created: "2026-09-17T09:00:00Z",
  });
  if (passedAt !== undefined) {
    yield* appendVerification(made.evidence, collieRan(made.id, passedAt));
  }
  const now = epochMs("2026-09-17T10:00:00Z");
  // WARNING: What it offers is the host's to say, and no host runs here.
  const offers = () => Effect.succeed<ReadonlyArray<OfferView>>([]);
  const views = yield* buildBoard({ env, runs: [made], now, offers });
  yield* settleMerges({
    stateDir,
    cwd: "/project",
    runs: [],
    record: () => Effect.void,
    stop: () => Effect.die("nothing here is stopped"),
    run,
    views,
    now,
    checked: new Map(),
    states: new Map(),
    panels: new Map(),
    making: new Set(),
  });
  const [card] = yield* buildBoard({ env, runs: [made], now, offers });
  return { card: card!, run: made, stateDir, recorded: yield* readDispositions(made.dir) };
});

test("a GitLab pipeline that failed, is running or passed is what the card's checks say", () =>
  runWithForge(
    Effect.gen(function* () {
      const red = (yield* cardAfter(MR, piped("failed"))).card;
      expect(red.checks).toEqual({ state: "failed", name: "pipeline", at: HEAD });
      expect(red.sentence).toBe(
        "mk/collie!65 is open, but pipeline failed at 1a2b3c4. Next: fix pipeline.",
      );
      const going = (yield* cardAfter(MR, piped("running"))).card;
      expect(going.checks).toEqual({ state: "running" });
      expect(going.sentence).toBe("mk/collie!65 is open; its pipeline is still running.");
      expect((yield* cardAfter(MR, piped("passed"))).card.ready).toBe(false);
      const green = (yield* cardAfter(MR, piped("passed"), HEAD)).card;
      expect(green.ready).toBe(true);
      expect(green.sentence).toBe(
        "Ready to release: mk/collie!65 is open and its checks passed at 1a2b3c4. Next: Release.",
      );
    }),
  ));

test("a GitHub check rollup that is red, pending or green is what the card's checks say", () =>
  runWithForge(
    Effect.gen(function* () {
      const lint = { name: "lint", state: "failed" } as const;
      const tests = { name: "test", state: "passed" } as const;
      const queued = { name: "e2e", state: "running" } as const;

      const red = (yield* cardAfter(PR, github("open", [tests, lint]))).card;
      expect(red.checks).toEqual({ state: "failed", name: "lint", at: HEAD });
      expect(red.sentence).toBe(
        "cego/collie#30 is open, but lint failed at 1a2b3c4. Next: fix lint.",
      );
      expect((yield* cardAfter(PR, github("open", [tests, queued]))).card.checks).toEqual({
        state: "running",
      });
      const green = (yield* cardAfter(PR, github("open", [tests]), HEAD)).card;
      expect(green.ready).toBe(true);
      expect(green.sentence).toBe(
        "Ready to release: cego/collie#30 is open and its checks passed at 1a2b3c4. Next: Release.",
      );
    }),
  ));

test("a draft, and what the forge says of merging, reach the card's readiness", () =>
  runWithForge(
    Effect.gen(function* () {
      const green = [{ name: "build", state: "passed" }] as const;
      const draft = (yield* cardAfter(
        MR,
        forge("gitlab", { mrs: [mr65({ head: HEAD, draft: true, checks: green })] }),
        HEAD,
      )).card;
      expect(draft.ready).toBe(false);
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(draft.readiness), (present) =>
            Arr.map(present.missing, (one) => one.fact),
          ),
        ),
      ).toEqual(["not-draft"]);

      const conflicted = (yield* cardAfter(
        PR,
        github("open", green, {
          mrs: [
            {
              project: "github.com/cego/collie",
              iid: "30",
              state: "open",
              head: HEAD,
              checks: green,
              mergeable: "conflict",
            },
          ],
        }),
        HEAD,
      )).card;
      expect(conflicted.readiness?.missing).toEqual([
        {
          fact: "mergeable",
          said: "the forge says it cannot merge: conflicting",
          settling: false,
        },
      ]);
    }),
  ));

test("a merged GitHub pull request lands its card, by github's word", () =>
  runWithForge(
    Effect.gen(function* () {
      const { card, recorded } = yield* cardAfter(PR, github("merged", []));
      expect(Arr.map(recorded, (line) => [line.by, line.kind, line.ref])).toEqual([
        ["github", "merged", "github.com/cego/collie#30"],
      ]);
      expect(sectionOf(card)).toBe("finished");
      expect(card.sentence).toBe("Merged as cego/collie#30.");
    }),
  ));

test("no gh, or a gh nobody logged in to, leaves the card unchecked and discloses the failed read", () =>
  runWithForge(
    Effect.gen(function* () {
      for (const over of [{ installed: false }, { loggedIn: [] }]) {
        const { card } = yield* cardAfter(PR, github("open", [], over));
        expect(card.checks).toEqual({ state: "unchecked" });
        expect(card.sentence).toBe(
          "cego/collie#30 has not been read. GitHub could not be read; it has not answered yet.",
        );
      }
    }),
  ));

test("a board file in the old shape still reads, as never asked: it has no read time", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, board: boardOf } = yield* seeded();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${stateDir}/board`, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/${MR_STATES_FILE}`, `{"${GITLAB}!65":"open"}\n`);
      // WARNING: An older host's file is read once, into the database a newer host opens over it.
      yield* Effect.gen(function* () {
        expect(yield* (yield* MergeRequests).entries).toEqual(
          new Map([[`${GITLAB}!65`, { state: "open" }]]),
        );
        expect(yield* readMrStates(stateDir)).toEqual(new Map());
        expect(yield* readForge(stateDir)).toEqual(new Map());
        const [card] = yield* boardOf({ now: epochMs("2026-09-17T10:00:00Z") });
        expect(card!.mrState).toBeNull();
        expect(card!.checks).toEqual({ state: "unchecked" });
      }).pipe(Effect.provide(recordsAt(stateDir)));
    }),
  ));

test("green forge checks never stand in for Collie's own, which count only at the forge's head", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-forge-older-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const made = yield* madeRun(stateDir, { state: "succeeded", mr: PR });
      yield* appendVerification(made.evidence, collieRan(made.id, "0ld0ld0", "fail"));
      const now = epochMs("2026-09-17T10:00:00Z");
      const tests = { name: "test", state: "passed" } as const;
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: github("open", [tests]),
        views: yield* buildBoard({ env, runs: [made], now }),
        runs: [made],
        record: () => Effect.void,
        stop: () => Effect.die("nothing here is stopped"),
        now,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      const [card] = yield* buildBoard({ env, runs: [made], now });
      expect(card!.checks).toEqual({ state: "unchecked" });
      expect(card!.ready).toBe(false);
      yield* appendVerification(made.evidence, collieRan(made.id, HEAD));
      const [passed] = yield* buildBoard({ env, runs: [made], now });
      expect(passed!.checks).toEqual({ state: "passed", at: HEAD });
      expect(passed!.sentence).toContain("passed at 1a2b3c4.");
    }),
  ));

test("a merged pull request is followed to stage, then production, then asked no more", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pr-deploys-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const made = yield* madeRun(stateDir, {
        state: "succeeded",
        mr: PR,
        created: "2026-09-17T09:00:00Z",
      });
      const states = new Map();
      const checked = new Map<string, number>();
      let now = epochMs("2026-09-17T10:00:00Z");
      const deployedTo = (prod: string, log: Array<string> = []) =>
        forge(
          "github",
          {
            mrs: [
              { project: "github.com/cego/collie", iid: "30", state: "merged", mergedSha: HEAD },
            ],
            environments: [
              { name: "staging", tier: "staging", deployed: "child" },
              { name: "production", tier: "production", deployed: prod },
            ],
            ancestry: { child: [HEAD] },
          },
          log,
        );
      const settle = (run: Runner) =>
        Effect.gen(function* () {
          yield* settleMerges({
            stateDir,
            cwd: "/project",
            run,
            views: yield* buildBoard({ env, runs: [made], mrStates: states, now }),
            runs: [made],
            record: () => Effect.void,
            stop: () => Effect.die("nothing here is stopped"),
            now,
            checked,
            states,
            panels: new Map(),
            making: new Set(),
          });
          return (yield* buildBoard({ env, runs: [made], now }))[0]!;
        });
      expect((yield* settle(deployedTo("0ld"))).sentence).toBe(
        "Merged as cego/collie#30. On stage.",
      );
      now += 6 * 60_000;
      expect((yield* settle(deployedTo(HEAD))).sentence).toBe(
        "Merged as cego/collie#30. In production.",
      );
      now += 6 * 60_000;
      const log: Array<string> = [];
      yield* settle(deployedTo(HEAD, log));
      expect(log).toEqual([]);
    }),
  ));

const fannedOut = Effect.fn("merges.fannedOut")(function* (
  repos: ReadonlyArray<{ repo: string; iid: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({
    prefix: "collie-fan-merges-",
  });
  const env = readEnv({
    COLLIE_STATE_DIR: stateDir,
    COLLIE_CWD: "/project",
  });
  const of = (over: Partial<RunFacts>) =>
    madeRun(stateDir, {
      task: "task-1",
      created: "2026-10-15T08:00:00Z",
      ...over,
    });
  const parent = yield* of({ id: "r-fan", state: "running" });
  const runs = [parent];
  for (const { repo, iid } of repos) {
    runs.push(
      yield* of({
        id: `r-fan.${repo}`,
        parent: "r-fan",
        repo,
        state: "running",
        branch: `mk/${repo}`,
        mr: mrUrl(iid),
        created: "2026-10-15T08:10:00Z",
      }),
    );
  }
  return { stateDir, env, runs };
});

test("a fan-out's Repo run's merge request is watched: its facts recorded, its merge landing and stopping that Repo run", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, env, runs } = yield* fannedOut([
        { repo: "api", iid: "65" },
        { repo: "web", iid: "66" },
      ]);
      const stops: Array<readonly [string, string]> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", {
          mrs: [
            mr65({ state: "merged", mergedAt: MERGED_AT, head: HEAD }),
            mr65({
              iid: "66",
              head: HEAD,
              checks: [{ name: "test", state: "passed" }],
            }),
          ],
        }),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: () => Effect.die("a Repo run's merge request is its own"),
        stop: (run, reason) => Effect.sync(() => void stops.push([run, reason])),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });

      expect(
        Arr.map(yield* readDispositions(runDir(stateDir, "r-fan.api")), (line) => [
          line.by,
          line.kind,
          line.ref,
        ]),
      ).toEqual([["gitlab", "merged", `${GITLAB}!65`]]);
      expect(yield* readDispositions(runDir(stateDir, "r-fan"))).toEqual([]);
      expect(yield* readMrStates(stateDir)).toEqual(
        new Map([
          [`${GITLAB}!65`, "merged"],
          [`${GITLAB}!66`, "open"],
        ]),
      );
      const facts = (yield* readForge(stateDir)).get(`${GITLAB}!66`);
      expect(facts?.head).toBe(HEAD);
      expect(facts?.checks.state).toBe("passed");
      expect(facts?.draft).toBe(false);
      expect(facts?.mergeable?.state).toBe("mergeable");
      expect(stops).toEqual([["r-fan.api", "mk/collie!65 merged"]]);
    }),
  ));

test("a merge of a fan-out's only admitted Change leaves the fan-out running, since a later wave may be still to start", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, env, runs } = yield* fannedOut([{ repo: "app", iid: "65" }]);
      const stops: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", { mrs: [mr65({ state: "merged", mergedAt: MERGED_AT })] }),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: () => Effect.void,
        stop: (run) => Effect.sync(() => void stops.push(run)),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      expect(stops).toEqual(["r-fan.app"]);
    }),
  ));

const API3 = "https://gitlab.cego.dk/cego/api/-/merge_requests/3";
const WEB8 = "https://gitlab.cego.dk/cego/web/-/merge_requests/8";
const given = (target: string) => ({
  settled: { inputs: { target }, strategies: { target: "diff-target" as const } },
});

const apiMerged = Effect.fn("merges.apiMerged")(function* (
  others: ReadonlyArray<Partial<RunFacts>>,
  lander?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-own-work-" });
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const of = (over: Partial<RunFacts>) =>
    madeRun(stateDir, { task: "task-1", created: "2026-10-15T08:00:00Z", ...over });
  const child = (repo: string, mr: string) =>
    of({
      id: `r-fan.${repo}`,
      parent: "r-fan",
      repo,
      project: `/root/${repo}`,
      state: "running",
      branch: "mk/plan",
      mr,
    });
  const runs = [
    yield* of({ id: "r-fan", state: "running" }),
    yield* child("api", API3),
    yield* child("web", WEB8),
  ];
  for (const over of others) {
    runs.push(yield* of(over));
  }
  if (lander !== undefined) {
    yield* writeLanding(
      runDir(stateDir, lander),
      attempt({ state: "landed", sha: "m1", mr: API3 }),
    );
  }
  const mr = (project: string, iid: string, state: FakeMr["state"]) => ({
    project: `gitlab.cego.dk/cego/${project}`,
    iid,
    title: project,
    state,
    sourceBranch: "mk/plan",
    targetBranch: "master",
  });
  const stops: Array<string> = [];
  yield* settleMerges({
    stateDir,
    cwd: "/project",
    run: forge("gitlab", {
      mrs: [{ ...mr("api", "3", "merged"), mergedAt: MERGED_AT }, mr("web", "8", "open")],
    }),
    views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
    runs,
    record: () => Effect.void,
    stop: (run) => Effect.sync(() => void stops.push(run)),
    now: TEN,
    checked: new Map(),
    states: new Map(),
    panels: new Map(),
    making: new Set(),
  });
  return Arr.sort(stops, Order.String);
});

test("a merge stops the Follow-up Run on its branch, and not the Repo run working on another merge request", () =>
  runWithForge(
    Effect.gen(function* () {
      const stops = yield* apiMerged([
        {
          id: "r-fan.api.follow-up",
          parent: "r-fan.api",
          project: "/root/api",
          branch: "mk/plan",
          state: "running",
          created: "2026-10-15T08:30:00Z",
        },
      ]);
      expect(stops).toEqual(["r-fan.api", "r-fan.api.follow-up"]);
    }),
  ));

test("a merge stops a Run given it as its target, and not one given another merge request", () =>
  runWithForge(
    Effect.gen(function* () {
      const stops = yield* apiMerged([
        { id: "r-review-api", state: "running", ...given("mr:gitlab.cego.dk/cego/api!3") },
        { id: "r-review-web", state: "running", ...given("mr:gitlab.cego.dk/cego/web!8") },
      ]);
      expect(stops).toEqual(["r-fan.api", "r-review-api"]);
    }),
  ));

test("a Release Run landing a merge request of several is spared by its merge, with its parent", () =>
  runWithForge(
    Effect.gen(function* () {
      const target = given("mr:gitlab.cego.dk/cego/api!3");
      const stops = yield* apiMerged(
        [
          { id: "r-fan.api.release", parent: "r-fan.api", state: "running", ...target },
          { id: "r-review-api", state: "running", ...target },
        ],
        "r-fan.api.release",
      );
      expect(stops).toEqual(["r-review-api"]);
    }),
  ));

const singleRepo = Effect.fn("merges.singleRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { stateDir, env, runs: made } = yield* fannedOut([{ repo: "api", iid: "65" }]);
  const root = `${stateDir}/root`;
  yield* fs.makeDirectory(`${root}/api/.git`, { recursive: true });
  yield* fs.makeDirectory(`${made[0]!.dir}/plan/issues`, {
    recursive: true,
  });
  yield* fs.writeFileString(
    `${made[0]!.dir}/plan/issues/01-api.md`,
    "# api\n\n**Blocked by:** None\n\n**Repo:** api\n",
  );
  const runs = Arr.map(made, (run) => ({
    ...run,
    state: "succeeded" as const,
    cwd: run.repo === null ? root : run.cwd,
  }));
  return { stateDir, env, runs };
});

test("a single-repository fan-out's card is its one merge request's, watched, and no plan left to implement", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, env, runs } = yield* singleRepo();
      const states = new Map();
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", {
          mrs: [mr65({ head: HEAD, checks: [{ name: "test", state: "passed" }] })],
        }),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: () => Effect.die("a Repo run's merge request is its own"),
        stop: () => Effect.die("nothing here is stopped"),
        now: TEN,
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });

      const [card] = yield* buildBoard({
        env,
        runs,
        now: TEN,
        quietMs: Infinity,
      });
      expect(card!.mr).toBe(MR);
      expect(card!.mrState).toBe("open");
      expect(card!.planReady).toBe(false);
      expect(card!.sentence).toBe(
        "mk/collie!65 is open; its checks passed at 1a2b3c4, but Collie has not checked it there.",
      );
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(card!.readiness), (present_) =>
            Arr.map(present_.missing, (one) => one.fact),
          ),
        ),
      ).toEqual(["checks"]);
    }),
  ));

test("a single-repository fan-out's card says what became of its Repo run's work", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, env, runs } = yield* singleRepo();
      yield* recordDisposition(runDir(stateDir, "r-fan.api"), {
        at: "2026-10-15T10:00:00Z",
        by: "gitlab",
        kind: "merged",
        ref: "mk/collie!65",
        note: null,
      });
      const [card] = yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity });
      expect(card!.sentence).toBe("Merged as mk/collie!65.");
      expect(card!.disposition).toBe("merged mk/collie!65");
    }),
  ));

test("a single-repository fan-out's merge request is not watched once its Repo run's work is abandoned", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, env, runs } = yield* singleRepo();
      yield* recordDisposition(runDir(stateDir, "r-fan.api"), {
        at: "2026-10-15T10:00:00Z",
        by: "mk",
        kind: "abandoned",
        ref: "",
        note: null,
      });
      const log: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", { mrs: [mr65({})] }, log),
        views: yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity }),
        runs,
        record: () => Effect.die("nothing is recorded"),
        stop: () => Effect.die("nothing here is stopped"),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });
      expect(log).toEqual([]);
    }),
  ));

test("a legacy bare merge request is asked about in its owner's checkout, not the host's", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-legacy-" });
      const owner = yield* madeRun(stateDir, {
        id: "r-a",
        task: "t1",
        cwd: "/checkout-a",
        project: "/checkout-a",
        state: "running",
        created: "2026-10-15T08:00:00Z",
        settled: {
          inputs: { target: "mr:42" },
          strategies: { target: "diff-target" },
          sources: {},
        },
      });
      const fake = forge("gitlab", {
        mrs: [
          { project: "gitlab.cego.dk/group/a", iid: "42", state: "open", title: "A" },
          { project: "gitlab.cego.dk/group/b", iid: "42", state: "merged", title: "B" },
        ],
      });
      const run: Runner = (cmd, args, cwd) =>
        cmd === "git" && args[0] === "remote"
          ? Effect.succeed({
              code: 0,
              stdout: `git@gitlab.cego.dk:group/${cwd === "/checkout-a" ? "a" : "b"}.git\n`,
              stderr: "",
            })
          : fake(cmd, args, cwd);
      const states = new Map<string, MrState>();
      const stops: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/checkout-b",
        run,
        views: [task({ run: "r-a", runs: ["r-a"], mr: "mr:42", branch: null })],
        runs: [owner],
        record: () => Effect.void,
        stop: (id) => Effect.sync(() => void stops.push(id)),
        now: TEN,
        checked: new Map(),
        states,
        panels: new Map(),
        making: new Set(),
      });

      expect(states.get("gitlab.cego.dk/group/a!42")).toBe("open");
      expect(stops).toEqual([]);
    }),
  ));

test("a watched merge request a card names bare is judged before another card's merge request is read", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bare-watch-" });
      const of = (id: string, target: string) =>
        madeRun(stateDir, {
          id,
          task: id,
          cwd: "/checkout-a",
          project: "/checkout-a",
          state: "running",
          created: "2026-10-15T08:00:00Z",
          settled: { inputs: { target }, strategies: { target: "diff-target" }, sources: {} },
        });
      const other = "https://gitlab.cego.dk/group/a/-/merge_requests/43";
      const runs = [yield* of("r-other", other), yield* of("r-a", "mr:42")];
      const log: Array<string> = [];
      const fake = forge(
        "gitlab",
        {
          mrs: [
            { project: "gitlab.cego.dk/group/a", iid: "42", state: "open", title: "A" },
            { project: "gitlab.cego.dk/group/a", iid: "43", state: "open", title: "B" },
          ],
        },
        log,
      );
      const run: Runner = (cmd, args, cwd) =>
        cmd === "git" && args[0] === "remote"
          ? Effect.succeed({ code: 0, stdout: "git@gitlab.cego.dk:group/a.git\n", stderr: "" })
          : fake(cmd, args, cwd);
      const watched = "gitlab.cego.dk/group/a!42";
      yield* settleMerges({
        stateDir,
        cwd: "/checkout-a",
        run,
        views: [
          task({ run: "r-other", runs: ["r-other"], mr: other, branch: null }),
          task({ run: "r-a", runs: ["r-a"], mr: "mr:42", branch: null }),
        ],
        runs,
        record: () => Effect.void,
        stop: () => Effect.void,
        now: TEN,
        checked: new Map([[watched, TEN - 2 * 60_000]]),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        demand: new Map([[watched, ["r-a"]]]),
        judged: (id) => Effect.sync(() => void log.push(`judged ${id}`)),
      });
      const judged = log.indexOf(`judged ${watched}`);
      expect(judged).toBeGreaterThanOrEqual(0);
      expect(judged).toBeLessThan(
        Option.getOrThrow(Arr.findFirstIndex(log, Str.includes("/merge_requests/43"))),
      );
    }),
  ));

test("a watched merge request's judgement is handed the answer the round read, not one a later refresh stored", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-watch-handoff-" });
      const runs = [
        yield* madeRun(stateDir, {
          id: "r-a",
          task: "r-a",
          cwd: "/checkout-a",
          project: "/checkout-a",
          state: "running",
          created: "2026-10-15T08:00:00Z",
          settled: {
            inputs: { target: "mr:42" },
            strategies: { target: "diff-target" },
            sources: {},
          },
        }),
      ];
      const read = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const fake = forge("gitlab", {
        mrs: [
          { project: "gitlab.cego.dk/group/a", iid: "42", state: "open", title: "A", head: read },
        ],
      });
      const run: Runner = (cmd, args, cwd) =>
        cmd === "git" && args[0] === "remote"
          ? Effect.succeed({ code: 0, stdout: "git@gitlab.cego.dk:group/a.git\n", stderr: "" })
          : fake(cmd, args, cwd);
      const watched = "gitlab.cego.dk/group/a!42";
      const panels: MrPanels = new Map();
      const handed: Array<string | null> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/checkout-a",
        run,
        views: [task({ run: "r-a", runs: ["r-a"], mr: "mr:42", branch: null })],
        runs,
        record: () => Effect.void,
        stop: () => Effect.void,
        now: TEN,
        checked: new Map([[watched, TEN - 2 * 60_000]]),
        states: new Map(),
        panels,
        making: new Set(),
        demand: new Map([[watched, ["r-a"]]]),
        event: (event) =>
          Effect.sync(() => {
            const stored = panels.get(watched);
            if (event._tag === "poll" && stored?.panel._tag === "Details") {
              panels.set(watched, {
                ...stored,
                panel: { ...stored.panel, head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
              });
            }
          }),
        judged: (_, answer) =>
          Effect.sync(
            () =>
              void handed.push(
                answer.panel._tag === "Details" ? (answer.panel.head ?? null) : null,
              ),
          ),
      });
      expect(handed).toEqual([read]);
    }),
  ));

test("a watched merge request a card finds from its branch is judged before the branch is looked up", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run, log, card } = yield* onBranch("gitlab", [fromBranch("gitlab")], {
        run: { state: "running" },
      });
      const watched = ID115.gitlab;
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: latest.get("gitlab")!.run,
        views: [yield* card(TEN)],
        runs: [run],
        record: () => Effect.void,
        stop: () => Effect.void,
        now: TEN,
        checked: new Map([[watched, TEN - 2 * 60_000]]),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        demand: new Map([[watched, [run.id]]]),
        judged: (id) => Effect.sync(() => void log.push(`judged ${id}`)),
      });
      const judged = log.indexOf(`judged ${watched}`);
      expect(judged).toBeGreaterThanOrEqual(0);
      expect(judged).toBeLessThan(
        Option.getOrThrow(Arr.findFirstIndex(log, Str.includes("source_branch"))),
      );
    }),
  ));

test("a watched merge request whose watcher is off the board is not read after another card's merge request, when a shown card finds it from its branch", () =>
  runWithForge(
    Effect.gen(function* () {
      const url116 = mrUrl("116");
      const { stateDir, run, log, card } = yield* onBranch(
        "gitlab",
        [fromBranch("gitlab"), { project: GITLAB, iid: "116", state: "open", title: "Other" }],
        { run: { state: "running" } },
      );
      const other = yield* madeRun(stateDir, {
        id: "r-other",
        task: "task-2",
        state: "running",
        mr: url116,
        created: "2026-10-15T08:00:00Z",
      });
      const watched = ID115.gitlab;
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: latest.get("gitlab")!.run,
        views: [task({ run: "r-other", runs: ["r-other"], mr: url116 }), yield* card(TEN)],
        runs: [run, other],
        record: () => Effect.void,
        stop: () => Effect.void,
        now: TEN,
        checked: new Map([[watched, TEN - 2 * 60_000]]),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
        demand: new Map([[watched, ["r-watcher"]]]),
        judged: (id) => Effect.sync(() => void log.push(`judged ${id}`)),
      });
      const unrelated = Option.getOrThrow(
        Arr.findFirstIndex(log, Str.includes("/merge_requests/116")),
      );
      expect(Arr.filter(log.slice(unrelated), Str.includes("/merge_requests/115"))).toEqual([]);
    }),
  ));

test("a Task's one merge request is watched as the Run that owns it, so its merge leaves a newer Run on another branch going", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-owner-" });
      const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
      const of = (over: Partial<RunFacts>) =>
        madeRun(stateDir, { task: "task-1", workflow: "implement", ...over });
      const runs = [
        yield* of({
          id: "r-build",
          state: "succeeded",
          branch: "feature-a",
          mr: MR,
          created: "2026-10-15T08:00:00Z",
        }),
        yield* of({
          id: "r-other",
          state: "running",
          branch: "feature-b",
          created: "2026-10-15T08:30:00Z",
        }),
      ];
      const views = yield* buildBoard({ env, runs, now: TEN, quietMs: Infinity });
      expect(Arr.map(views[0]!.mrs ?? [], (one) => one.run)).toEqual(["r-build"]);

      const stops: Array<string> = [];
      yield* settleMerges({
        stateDir,
        cwd: "/project",
        run: forge("gitlab", {
          mrs: [mr65({ state: "merged", sourceBranch: "feature-a", mergedAt: MERGED_AT })],
        }),
        views,
        runs,
        record: () => Effect.void,
        stop: (run) => Effect.sync(() => void stops.push(run)),
        now: TEN,
        checked: new Map(),
        states: new Map(),
        panels: new Map(),
        making: new Set(),
      });

      expect(stops).toEqual([]);
    }),
  ));

test("an abandoned merge request is read once per due interval for the Run still watching it, and settles nothing", () =>
  runWithForge(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
      const log: Array<string> = [];
      const id = `${GITLAB}!68`;
      const states = new Map<string, MrState>();
      const checked = new Map<string, number>();
      const events: Array<WatchEvent> = [];
      const asked = () => Arr.filter(log, (call) => /^GET .*merge_requests\/68$/.test(call));
      const settle = (
        now: number,
        demand?: ReadonlyMap<string, ReadonlyArray<string>>,
        over: Partial<FakeMr> = {},
      ) =>
        settleMerges({
          stateDir,
          cwd: "/project",
          run: forge("gitlab", { mrs: [mr65({ iid: "68", state: "open", ...over })] }, log),
          views: [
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
          record: () => Effect.die("nothing is found without a Run on the branch"),
          stop: () => Effect.die("abandoned work is settled already"),
          now,
          checked,
          states,
          panels: new Map(),
          making: new Set(),
          demand,
          event: (one) => Effect.sync(() => events.push(one)),
        });
      const ten = epochMs("2026-09-17T10:00:00Z");
      const demand = new Map([[id, ["r-abandoned"]]]);

      yield* settle(ten);
      expect(asked()).toEqual([]);

      yield* settle(ten, demand);
      expect(asked()).toHaveLength(1);
      yield* settle(ten, new Map([[id, ["r-abandoned", "r-other"]]]));
      expect(asked()).toHaveLength(1);
      yield* settle(ten + MERGE_POLL_MS, demand);
      expect(asked()).toHaveLength(2);

      yield* settle(ten + 2 * MERGE_POLL_MS, demand, { state: "merged" });
      expect(states.get(id)).toBe("merged");
      expect(yield* readDispositions(runDir(stateDir, "r-abandoned"))).toEqual([]);
      expect(
        Arr.map(
          Arr.filter(events, (one) => one._tag === "poll"),
          (one) => one.source,
        ),
      ).toEqual(["watch", "watch", "watch"]);
    }),
  ));
