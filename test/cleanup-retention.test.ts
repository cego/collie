import { Launches, recordLaunch } from "../src/launches";
import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { CardRows } from "../src/card-rows";
import type { Archived } from "../src/card-rows";
import {
  clusterMessagesSweeper,
  keptVerdicts,
  retentionSweeper,
  sweep,
  usageLedgerSweeper,
} from "../src/cleanup";
import { RunRecords } from "../src/run-records";
import { appendUsage } from "../src/usage-ledger";
import * as SqlClient from "effect/sql/SqlClient";
import type { KeptVerdicts } from "../src/cleanup";
import { Herdr } from "../src/herdr";
import type { RunFacts } from "../src/runs";
import { readTask, writeTask } from "../src/task";
import type { TaskRecord } from "../src/task";
import { appendLine, deliveriesOf, readLedger } from "../src/steering";
import type { Delivery } from "../src/steering";
import { Store, storeLayer } from "../src/store";
import { recordsLayer } from "../src/records";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { memoryRecords, runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { runFacts } from "./support/records";

const DAY_MS = 24 * 60 * 60_000;

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const record: TaskRecord = {
  id: "task-1",
  workspace: "wGone",
  label: "Project | Picker",
  cwd: "/project",
  created_at: "2026-09-01T00:00:00.000Z",
};

const arranged = (days: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* writeTask(record);
    for (const dir of ["runs", "agents", "evidence"]) {
      yield* fs.makeDirectory(`${rig.stateDir}/${dir}/r1`, { recursive: true });
      yield* fs.writeFileString(`${rig.stateDir}/${dir}/r1/x`, "x");
    }
    yield* fs.writeFileString(`${rig.stateDir}/stop.r1`, "");
    yield* fs.makeDirectory(`${rig.stateDir}/agents/abc`, { recursive: true });
    yield* fs.writeFileString(`${rig.stateDir}/agents/abc/deliveries.jsonl`, '{"run":"r1"}\n');
    const now = yield* Clock.currentTimeMillis;
    return new Map<string, Archived>([
      ["task-1", { archived: now - days * DAY_MS, revived: null }],
    ]);
  });

const forgotten: Array<Array<string>> = [];
const sweeper = (
  archived: ReadonlyMap<string, Archived>,
  runs: ReadonlyArray<RunFacts> = [runFacts({ id: "r1", task: "task-1", state: "succeeded" })],
  kept?: KeptVerdicts,
) =>
  retentionSweeper({
    stateDir: rig.stateDir,
    kept,
    sessions: [new Herdr(rig.pluginEnv())],
    facts: Effect.succeed({ archived, runs }),
    retire: (ids) =>
      Effect.sync(() => {
        forgotten.push([...ids]);
        return ids;
      }),
  });

const launchOn = (runId: string, terminalId: string) => ({
  agent: "impl",
  output: "out.json",
  reused: false,
  runId,
  operation: "build",
  role: "implementer",
  workflow: "implement",
  harness: "claude",
  terminalId,
});

const madeIn = (path: string) => ({
  path,
  branch: "wt",
  created_by_collie: true,
  created_branch: false,
  created_on: null,
  managed_by: "git" as const,
  workspace_id: null,
  made_at: 1,
  root_tab_id: null,
  root_pane_id: null,
});

test("a Task archived 366 days ago is forgotten: its rows, then its files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      forgotten.length = 0;
      const archived = yield* arranged(366);
      yield* CardRows.use((rows) => rows.write([], [], [{ task: "task-1", at: 1 }]));

      const report = yield* sweep([sweeper(archived)], rig.stateDir, "host");
      expect(report.remove).toEqual([
        {
          kind: "task",
          target: "task-1",
          bytes: expect.any(Number),
          reason: "archived 366 days ago",
        },
      ]);
      expect(forgotten).toEqual([["r1"]]);
      for (const gone of ["runs/r1", "agents/r1", "evidence/r1", "stop.r1"]) {
        expect([gone, yield* fs.exists(`${rig.stateDir}/${gone}`)]).toEqual([gone, false]);
      }
      expect(yield* fs.exists(`${rig.stateDir}/agents/abc/deliveries.jsonl`)).toBe(true);
      expect(yield* readTask("task-1")).toBeNull();
      expect((yield* CardRows.use((rows) => rows.archive)).has("task-1")).toBe(false);
    }),
  ));

const deliveredTo: (run: string, incarnation: string) => Delivery = (run, incarnation) => ({
  id: `d-${run}-${incarnation}`,
  at: "2026-09-01T00:00:00.000Z",
  run,
  incarnation,
  agent: "builder",
  causal_key: `k-${run}`,
  request_id: "q",
  cause: { kind: "steer", ref: "s" },
  mode: "boundary",
  text_hash: "h",
  intent_version: 1,
  attempt: 1,
  state: "acknowledged",
});

test("a forgotten Task's deliveries go with its rows, and a ledger another Run shares stays", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(366);
      yield* appendLine(deliveredTo("r1", "term-own"));
      yield* appendLine(deliveredTo("r1", "term-shared"));
      yield* appendLine(deliveredTo("r2", "term-shared"));

      yield* sweep([sweeper(archived)], rig.stateDir, "host");
      expect(yield* readLedger("term-own")).toEqual([]);
      expect(Arr.map(yield* deliveriesOf("r1"), (one) => one.incarnation)).toEqual(["term-shared"]);
      expect(yield* deliveriesOf("r2")).toHaveLength(1);
    }),
  ));

test("a Task archived 364 days ago is kept, saying when", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(364);
      const judged = yield* sweeper(archived).judge;
      expect(judged).toEqual({
        remove: [],
        keep: [{ kind: "task", target: "task-1", reason: "archived 364 day(s) ago" }],
      });
    }),
  ));

test("a plan a kept Run's input points into is kept, at any age", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(400);
      const runs = [
        runFacts({ id: "r1", task: "task-1", state: "succeeded" }),
        runFacts({
          id: "r2",
          task: "task-2",
          settled: { inputs: { plan: `${rig.stateDir}/runs/r1/plan` } },
        }),
      ];
      const judged = yield* sweeper(archived, runs).judge;
      expect(judged.keep).toEqual([
        { kind: "task", target: "task-1", reason: "r2 still points into it" },
      ]);
    }),
  ));

test("a Task with a checkout of its own still on disk is kept", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(400);
      const runs = [
        runFacts({
          id: "r1",
          task: "task-1",
          state: "succeeded",
          worktree: madeIn(rig.projectDir),
        }),
      ];
      const judged = yield* sweeper(archived, runs).judge;
      expect(judged.keep).toEqual([
        {
          kind: "task",
          target: "task-1",
          reason: `a checkout it made is on disk (${rig.projectDir})`,
        },
      ]);
    }),
  ));

test("a Task one of whose agents core still has is kept", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(400);
      yield* recordLaunch(launchOn("r1", yield* rig.addAgent("impl")));
      const judged = yield* sweeper(archived).judge;
      expect(judged.keep).toEqual([
        { kind: "task", target: "task-1", reason: "an agent of it is alive" },
      ]);
    }),
  ));

test("a Live Task is never judged, however long ago it was archived before", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged(400);
      const live = new Map<string, Archived>([["task-1", { archived: null, revived: 1 }]]);
      expect(yield* sweeper(live).judge).toEqual({ remove: [], keep: [] });
    }),
  ));

test("one judgement of three archived Tasks asks core what is live once, and keeps each for its own reason", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* Clock.currentTimeMillis;
      const ids = ["alive", "also-alive", "recent"];
      const live = yield* rig.addAgent("impl");
      for (const id of ["alive", "also-alive"]) {
        yield* fs.makeDirectory(`${rig.stateDir}/agents/r-${id}`, { recursive: true });
        yield* recordLaunch(launchOn(`r-${id}`, live));
      }
      const asked = (yield* rig.cmds()).length;

      const judged = yield* retentionSweeper({
        stateDir: rig.stateDir,
        sessions: [new Herdr(rig.pluginEnv())],
        facts: Effect.succeed({
          archived: new Map(
            Arr.map(ids, (id) => [
              `task-${id}`,
              { archived: now - (id === "recent" ? 10 : 400) * DAY_MS, revived: null },
            ]),
          ),
          runs: Arr.map(ids, (id) =>
            runFacts({ id: `r-${id}`, task: `task-${id}`, state: "succeeded" }),
          ),
        }),
        retire: Effect.succeed,
      }).judge;

      expect(judged.keep).toEqual([
        { kind: "task", target: "task-alive", reason: "an agent of it is alive" },
        { kind: "task", target: "task-also-alive", reason: "an agent of it is alive" },
        { kind: "task", target: "task-recent", reason: "archived 10 day(s) ago" },
      ]);
      const coreAsked = (yield* rig.cmds()).slice(asked);
      expect(Arr.filter(coreAsked, (cmd) => cmd === "terminal.list")).toHaveLength(1);
    }),
  ));

test("a Task the merge watch makes Live between its verdict and its retirement keeps its Runs and files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* Store;
      const cardRows = yield* CardRows;
      yield* store.admit({
        request: "q-r1",
        run: "r1",
        workflow: "implement",
        project: "/project",
        input: {},
        provenance: {},
        options: {},
        generation: "g1",
        execution: "e-r1",
        task: "task-1",
        parent: null,
      });
      yield* store.accepted("r1");
      const at = (yield* arranged(366)).get("task-1")?.archived ?? 0;
      yield* cardRows.write([], [], [{ task: "task-1", at }]);

      const report = yield* sweep(
        [
          retentionSweeper({
            stateDir: rig.stateDir,
            sessions: [new Herdr(rig.pluginEnv())],
            facts: Effect.map(cardRows.archive, (archived) => ({
              archived,
              runs: [runFacts({ id: "r1", task: "task-1", state: "succeeded" })],
            })),
            retire: (ids, still) =>
              Effect.andThen(
                cardRows.revive(["task-1"]),
                store.retire(ids, () => Effect.void, still),
              ),
          }),
        ],
        rig.stateDir,
        "host",
      );
      expect(report.keep).toEqual([{ kind: "task", target: "task-1", reason: "it is Live again" }]);
      expect((yield* store.run("r1"))?.run).toBe("r1");
      expect(yield* fs.exists(`${rig.stateDir}/runs/r1/x`)).toBe(true);
      expect(yield* readTask("task-1")).not.toBeNull();
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("a Task kept for its checkout is not judged again while its Runs are unchanged", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const archived = yield* arranged(400);
      const checkout = `${rig.root}/made`;
      yield* fs.makeDirectory(checkout, { recursive: true });
      const run = runFacts({
        id: "r1",
        task: "task-1",
        state: "succeeded",
        worktree: madeIn(checkout),
      });
      const runs = [run];
      const kept = keptVerdicts();
      const keep = {
        remove: [],
        keep: [
          { kind: "task", target: "task-1", reason: `a checkout it made is on disk (${checkout})` },
        ],
      };
      const lookups: Array<string> = [];
      const recording: typeof fs = {
        ...fs,
        exists: (path) =>
          Effect.suspend(() => {
            lookups.push(path);
            return fs.exists(path);
          }),
      };
      const judge = sweeper(archived, runs, kept).judge.pipe(
        Effect.provideService(FileSystem.FileSystem, recording),
      );
      expect(yield* judge).toEqual(keep);
      expect(lookups).toEqual([checkout]);
      yield* fs.remove(checkout, { recursive: true });

      const before = Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.list").length;
      expect(yield* judge).toEqual(keep);
      expect(lookups).toEqual([checkout]);
      expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.list")).toHaveLength(
        before + 1,
      );
      const moved = [{ ...run, finished: "2026-12-01T00:00:00.000Z" }];
      expect((yield* sweeper(archived, moved, kept).judge).remove).toEqual([
        {
          kind: "task",
          target: "task-1",
          bytes: expect.any(Number),
          reason: "archived 400 days ago",
        },
      ]);
    }),
  ));

test("a Task whose terminal closed is judged afresh on the next sweep", () =>
  runEffect(
    Effect.gen(function* () {
      const archived = yield* arranged(400);
      yield* recordLaunch(launchOn("r1", yield* rig.addAgent("impl")));
      const kept = keptVerdicts();
      const clock = yield* TestClock.make();
      yield* clock.setTime(yield* Clock.currentTimeMillis);
      const launches = yield* Launches;
      const lookups: Array<ReadonlyArray<string>> = [];
      const judge = sweeper(archived, undefined, kept).judge.pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(Launches, {
          ...launches,
          of: (runs) =>
            Effect.suspend(() => {
              lookups.push(runs);
              return launches.of(runs);
            }),
        }),
      );
      const first = yield* judge;
      expect(first.keep).toEqual([
        { kind: "task", target: "task-1", reason: "an agent of it is alive" },
      ]);
      expect(yield* judge).toEqual(first);
      expect(lookups).toEqual([["r1"]]);
      yield* rig.dropAgent("impl");

      expect((yield* judge).remove).toEqual([
        {
          kind: "task",
          target: "task-1",
          bytes: expect.any(Number),
          reason: "archived 400 days ago",
        },
      ]);
      expect(lookups).toEqual([["r1"], ["r1"]]);
    }),
  ));

test("store.retire deletes cluster_messages and cluster_replies for the retired execution only", () =>
  runEffect(
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_messages (
          id INTEGER PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          processed BOOLEAN NOT NULL DEFAULT FALSE,
          request_id INTEGER NOT NULL,
          payload TEXT
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_replies (
          id INTEGER PRIMARY KEY,
          request_id INTEGER NOT NULL,
          payload TEXT NOT NULL
        )
      `;
      const base = (run: string, execution: string) => ({
        request: `req-${run}`,
        run,
        workflow: "implement",
        project: "/project",
        input: {},
        provenance: {},
        options: {},
        generation: "implement@1",
        execution,
        task: `task-${run}`,
        parent: null,
      });
      yield* store.admit(base("r-gone", "exec-gone"));
      yield* store.accepted("r-gone");
      yield* store.admit(base("r-keep", "exec-keep"));
      yield* store.accepted("r-keep");
      yield* sql`
        INSERT INTO cluster_messages (id, entity_type, entity_id, processed, request_id, payload)
        VALUES
          (101, 'Workflow/implement@1', 'exec-gone', 1, 101, '{"a":1}'),
          (102, 'Workflow/implement@1', 'exec-keep', 1, 102, '{"b":2}')
      `;
      yield* sql`
        INSERT INTO cluster_replies (id, request_id, payload)
        VALUES (201, 101, '{"ok":true}'), (202, 102, '{"ok":true}')
      `;
      const gone = yield* store.retire(["r-gone"], () => Effect.void);
      expect(gone).toEqual(["r-gone"]);
      expect(
        yield* sql<{ readonly entity_id: string }>`SELECT entity_id FROM cluster_messages`,
      ).toEqual([{ entity_id: "exec-keep" }]);
      expect(
        yield* sql<{ readonly request_id: number }>`SELECT request_id FROM cluster_replies`,
      ).toEqual([{ request_id: 102 }]);
    }).pipe(
      Effect.provide(
        recordsLayer.pipe(
          Layer.provideMerge(storeLayer()),
          Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
          Layer.provide(Reactivity.layer),
        ),
      ),
    ),
  ));

test("clusterMessagesSweeper prunes terminal Archived Runs > 7d and leaves stopped/parked Runs resumable", () =>
  runEffect(
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_messages (
          id INTEGER PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          processed BOOLEAN NOT NULL DEFAULT FALSE,
          request_id INTEGER NOT NULL,
          payload TEXT
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_replies (
          id INTEGER PRIMARY KEY,
          request_id INTEGER NOT NULL,
          payload TEXT NOT NULL
        )
      `;
      const admit = (run: string, execution: string) =>
        store.admit({
          request: `req-${run}`,
          run,
          workflow: "implement",
          project: "/project",
          input: {},
          provenance: {},
          options: {},
          generation: "implement@1",
          execution,
          task: `task-${run}`,
          parent: null,
        });
      yield* admit("r-term", "exec-term");
      yield* admit("r-stop", "exec-stop");
      yield* admit("r-park", "exec-park");
      yield* admit("r-fresh", "exec-fresh");
      yield* sql`
        INSERT INTO cluster_messages (id, entity_type, entity_id, processed, request_id, payload)
        VALUES
          (1, 'Workflow/implement@1', 'exec-term', 1, 1, '{"done":true}'),
          (2, 'Workflow/implement@1', 'exec-stop', 1, 2, '{"stopped":true}'),
          (3, 'Workflow/implement@1', 'exec-park', 1, 3, '{"parked":true}'),
          (4, 'Workflow/implement@1', 'exec-fresh', 1, 4, '{"recent":true}')
      `;
      yield* sql`
        INSERT INTO cluster_replies (id, request_id, payload)
        VALUES (11, 1, '{}'), (12, 2, '{}'), (13, 3, '{}'), (14, 4, '{}')
      `;
      const now = yield* Clock.currentTimeMillis;
      const cardRows = yield* CardRows;
      yield* cardRows.write(
        [],
        [],
        [
          { task: "task-r-term", at: now - 10 * DAY_MS },
          { task: "task-r-stop", at: now - 10 * DAY_MS },
          { task: "task-r-park", at: now - 10 * DAY_MS },
          { task: "task-r-fresh", at: now - 3 * DAY_MS },
        ],
      );
      const archived = yield* cardRows.archive;
      const runs: ReadonlyArray<RunFacts> = [
        runFacts({ id: "r-term", task: "task-r-term", state: "succeeded" }),
        runFacts({ id: "r-stop", task: "task-r-stop", state: "stopped" }),
        runFacts({ id: "r-park", task: "task-r-park", state: "ended", parked: "ci-red" }),
        runFacts({ id: "r-fresh", task: "task-r-fresh", state: "succeeded" }),
      ];
      const report = yield* sweep(
        [clusterMessagesSweeper({ facts: Effect.succeed({ archived, runs }) })],
        rig.stateDir,
        "host",
      );
      expect(Arr.map(report.remove, (one) => one.target)).toEqual(["exec-term"]);
      expect(
        Arr.map(
          yield* sql<{ readonly entity_id: string }>`
            SELECT entity_id FROM cluster_messages ORDER BY id
          `,
          (row) => row.entity_id,
        ),
      ).toEqual(["exec-stop", "exec-park", "exec-fresh"]);
      expect(
        Arr.map(
          yield* sql<{ readonly request_id: number }>`
            SELECT request_id FROM cluster_replies ORDER BY id
          `,
          (row) => row.request_id,
        ),
      ).toEqual([2, 3, 4]);
    }).pipe(
      Effect.provide(
        recordsLayer.pipe(
          Layer.provideMerge(storeLayer()),
          Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
          Layer.provide(Reactivity.layer),
        ),
      ),
    ),
  ));

test("reviving a Run between sweeper discovery and execution skips deleting cluster messages and usage events and reports freed: 0", () =>
  runEffect(
    Effect.gen(function* () {
      const store = yield* Store;
      const cardRows = yield* CardRows;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_messages (
          id INTEGER PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          processed BOOLEAN NOT NULL DEFAULT FALSE,
          request_id INTEGER NOT NULL,
          payload TEXT
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS cluster_replies (
          id INTEGER PRIMARY KEY,
          request_id INTEGER NOT NULL,
          payload TEXT NOT NULL
        )
      `;
      yield* store.admit({
        request: "req-r-revived",
        run: "r-revived",
        workflow: "implement",
        project: "/project",
        input: {},
        provenance: {},
        options: {},
        generation: "implement@1",
        execution: "exec-revived",
        task: "task-r-revived",
        parent: null,
      });
      yield* store.accepted("r-revived");
      yield* sql`
        INSERT INTO cluster_messages (id, entity_type, entity_id, processed, request_id, payload)
        VALUES (1, 'Workflow/implement@1', 'exec-revived', 1, 1, '{"done":true}')
      `;
      yield* sql`
        INSERT INTO cluster_replies (id, request_id, payload)
        VALUES (11, 1, '{"ok":true}')
      `;
      yield* appendUsage(`${rig.stateDir}/evidence/r-revived`, {
        what: "request",
        key: "req-1",
        at: "2026-09-01T00:00:00.000Z",
        agent: "build",
        session: "s1",
        parent: null,
        step: "build",
        harness: "codex",
        model: "gpt-5",
        effort: null,
        head: null,
        input: 100,
        cacheRead: 200,
        cacheCreation: 50,
        output: 80,
        reasoning: 10,
      });

      const now = yield* Clock.currentTimeMillis;
      yield* cardRows.write([], [], [{ task: "task-r-revived", at: now - 31 * DAY_MS }]);
      const archived = yield* cardRows.archive;
      const runs: ReadonlyArray<RunFacts> = [
        runFacts({ id: "r-revived", task: "task-r-revived", state: "succeeded" }),
      ];

      const clusterSweeper = clusterMessagesSweeper({
        facts: Effect.succeed({ archived, runs }),
      });
      const usageSweeper = usageLedgerSweeper({
        facts: Effect.succeed({ archived, runs }),
      });

      const clusterJudged = yield* clusterSweeper.judge;
      const usageJudged = yield* usageSweeper.judge;
      expect(clusterJudged.remove).toHaveLength(1);
      expect(usageJudged.remove).toHaveLength(1);
      expect(clusterJudged.remove[0]!.bytes).toBeGreaterThan(0);
      expect(usageJudged.remove[0]!.bytes).toBeGreaterThan(0);

      // Revive the Run between candidate discovery and execution.
      yield* cardRows.revive(["task-r-revived"]);

      const clusterOutcome = yield* clusterSweeper.remove(clusterJudged.remove[0]!);
      const usageOutcome = yield* usageSweeper.remove(usageJudged.remove[0]!);

      expect(clusterOutcome).toEqual({ freed: 0 });
      expect(usageOutcome).toEqual({ freed: 0 });
      expect(
        yield* sql<{ readonly entity_id: string }>`SELECT entity_id FROM cluster_messages`,
      ).toEqual([{ entity_id: "exec-revived" }]);
      expect(
        yield* sql<{ readonly request_id: number }>`SELECT request_id FROM cluster_replies`,
      ).toEqual([{ request_id: 1 }]);
      expect(
        yield* RunRecords.use(
          (records) => records.usageEvents?.("r-revived") ?? Effect.succeed([]),
        ),
      ).toHaveLength(1);
    }).pipe(
      Effect.provide(
        recordsLayer.pipe(
          Layer.provideMerge(storeLayer()),
          Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
          Layer.provide(Reactivity.layer),
        ),
      ),
    ),
  ));
