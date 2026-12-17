import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import type { Scope } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { buildBoard } from "../src/board";
import type { KeptCards } from "../src/board";
import * as Scheduler from "effect/Scheduler";
import { CardRows, cardWrites } from "../src/card-rows";
import type { Written } from "../src/card-rows";
import { readEnv } from "../src/env";
import { append as appendProposal, everyProposal } from "../src/proposals";
import type { ProposalLine } from "../src/proposals";
import { recordsLayer } from "../src/records";
import { RUNNING_CHECK, RunRecords, STEPS } from "../src/run-records";
import { recordLaunch } from "../src/launches";
import type { Records } from "../src/records";
import type { PlatformServices } from "../src/platform";
import type { RunFacts } from "../src/runs";
import { markSeenSince } from "../src/seen";
import { executorFor } from "../src/executors";
import { registerRunExecutors } from "../src/run-actions";
import { appendLine } from "../src/steering";
import { writeTask } from "../src/task";
import { Store, migrate, storeLayer } from "../src/store";
import { StoreWrites } from "../src/store-writes";
import type { Admission } from "../src/store";
import { epochMs } from "../src/time";
import { stringifyJson } from "../src/json";
import { costsTaken, rowsReadSoFar } from "../src/costs";
import { recordedCheck } from "./board.test-utils";
import { memoryRecords, runEffect } from "./support/effect";
import { madeRun } from "./support/records";

const HOUR_MS = 60 * 60_000;
const FINISHED = "2026-09-14T10:00:00Z";
const A_DAY_LATER = epochMs(FINISHED) + 25 * HOUR_MS;
const MR = "https://gitlab.cego.dk/mk/collie/-/merge_requests/65";

const scratch = Effect.fn("archive.scratch")(function* () {
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "collie-archive-",
  });
  return { dir, env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }) };
});

const finishedRun = (dir: string, over: Partial<RunFacts> = {}) =>
  madeRun(dir, {
    id: "r1",
    task: "task-1",
    state: "succeeded",
    created: "2026-09-14T09:00:00Z",
    finished: FINISHED,
    ...over,
  });

const projector = (env: ReturnType<typeof readEnv>) => {
  const cards: KeptCards = { revision: () => 0, kept: new Map() };
  const written: Written = new Map();
  return {
    cards,
    pass: <R = never>(
      runs: ReadonlyArray<RunFacts>,
      now: number,
      over: Partial<Parameters<typeof buildBoard>[0]> = {},
      between: Effect.Effect<unknown, never, R> = Effect.void,
    ) =>
      Effect.gen(function* () {
        const moved = yield* CardRows.use((rows) => rows.moved);
        const views = yield* buildBoard({
          env,
          runs,
          registered: [],
          proposals: [],
          mrStates: new Map(),
          now,
          cards,
          ...over,
        });
        yield* between;
        const writes = cardWrites(cards, written, views, now, moved);
        yield* CardRows.use((rows) => rows.write(writes.put, writes.drop, writes.archive, moved));
        return views;
      }),
  };
};

const rowsNow = Effect.map(
  CardRows.use((rows) => rows.all),
  Arr.map((row) => row.task),
);
const archivedNow = CardRows.use((rows) => rows.archive);

test("a Task Finished for a day and seen is archived once: its card row goes and it is not derived again", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* finishedRun(dir);
      const board = projector(env);

      yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);
      expect(yield* rowsNow).toEqual(["task-1"]);

      expect(yield* board.pass([run], A_DAY_LATER)).toEqual([]);
      expect(yield* rowsNow).toEqual([]);
      expect((yield* archivedNow).get("task-1")).toEqual({ archived: A_DAY_LATER, revived: null });

      expect(yield* board.pass([run], A_DAY_LATER + HOUR_MS)).toEqual([]);
      expect(board.cards.kept.has("task-1")).toBe(false);
      expect((yield* archivedNow).get("task-1")?.archived).toBe(A_DAY_LATER);
    }),
  ));

test("under board.done_days 3 a seen Finished Task stays at one and two days and is archived at three", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* finishedRun(dir);
      const board = projector(env);
      const finished = epochMs(FINISHED);

      for (const days of [1, 2]) {
        const views = yield* board.pass([run], finished + days * 24 * HOUR_MS + HOUR_MS, {
          doneDays: 3,
        });
        expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
      }
      const archivedAt = epochMs("2026-09-17T11:00:00Z");
      expect(yield* board.pass([run], archivedAt, { doneDays: 3 })).toEqual([]);
      expect((yield* archivedNow).get("task-1")?.archived).toBe(archivedAt);
    }),
  ));

test("a Finished card under board.done_days 3 is due three days after its last activity", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* finishedRun(dir);
      const board = projector(env);

      yield* board.pass([run], epochMs(FINISHED) + HOUR_MS, { doneDays: 3 });
      expect(board.cards.kept.get("task-1")?.due).toBe(epochMs("2026-09-17T10:00:00.001Z"));
    }),
  ));

const pending: ProposalLine = {
  kind: "proposal",
  id: "p-1",
  created_at: "2026-09-14T09:00:00Z",
  expires_at: "2026-09-20T11:00:00Z",
  interpretation: "the run drifted",
  targets: [{ run: "r1" }],
  actions: [{ kind: "stop", run: "r1" }],
  allowed_now: [],
  intent_versions: {},
  content_hash: "abc",
  by: "evaluator:call-1",
  state: "pending",
};

const keptLive = <E>(
  arrange: (
    dir: string,
  ) => Effect.Effect<
    { readonly run: RunFacts; readonly over?: Partial<Parameters<typeof buildBoard>[0]> },
    E,
    PlatformServices | Records | Scope.Scope
  >,
) =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const { run, over } = yield* arrange(dir);
      const views = yield* projector(env).pass([run], A_DAY_LATER, over);
      expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
      expect(yield* rowsNow).toEqual(["task-1"]);
      expect((yield* archivedNow).has("task-1")).toBe(false);
    }),
  );

test("an Unseen report keeps its Task Live a day later", () =>
  keptLive((dir) =>
    Effect.gen(function* () {
      yield* markSeenSince(dir, "2026-09-14T09:00:00Z");
      return { run: yield* finishedRun(dir, { summary: "two blockers remain" }) };
    }),
  ));

test("a check still running keeps its Task Live a day later", () =>
  keptLive((dir) =>
    Effect.gen(function* () {
      const run = yield* finishedRun(dir);
      yield* recordedCheck(run, "c1");
      return { run };
    }),
  ));

test("a pending proposal keeps its Task Live a day later", () =>
  keptLive((dir) =>
    Effect.map(finishedRun(dir), (run) => ({ run, over: { proposals: [pending] } })),
  ));

test("an open merge request keeps its Task Live a day later", () =>
  keptLive((dir) =>
    Effect.map(finishedRun(dir, { mr: MR, branch: "mk/cards" }), (run) => ({
      run,
      over: { mrStates: new Map([["gitlab.cego.dk/mk/collie!65", "open" as const]]) },
    })),
  ));

const admission: (over: Partial<Admission>) => Admission = (over) => ({
  request: `q-${over.run ?? "r1"}`,
  run: "r1",
  workflow: "implement",
  project: "/project",
  input: {},
  provenance: {},
  options: {},
  generation: "g1",
  execution: `e-${over.run ?? "r1"}`,
  task: "task-1",
  parent: null,
  ...over,
});

const archivedTask = Effect.fn("archive.archivedTask")(function* (dir: string, task = "task-1") {
  const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
  const run = yield* finishedRun(dir, { id: task === "task-1" ? "r1" : `r-${task}`, task });
  const board = projector(env);
  yield* board.pass([run], A_DAY_LATER);
  expect((yield* archivedNow).get(task)?.archived).toBe(A_DAY_LATER);
  return { run, board };
});

const afterCommit = { wrote: (_runs: ReadonlyArray<string>) => {} };
const watchedRecords = recordsLayer.pipe(
  Layer.provideMerge(storeLayer()),
  Layer.provide(Layer.succeed(StoreWrites, (runs) => afterCommit.wrote(runs))),
  Layer.provide(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provide(Reactivity.layer),
);

const inStore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, memoryRecords);

test("a steer delivered to an archived Task's agent makes it Live, and its card is drawn again; one that failed does not", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        const { run, board } = yield* archivedTask(dir);
        const steer = {
          id: "d-1",
          at: "2026-09-15T11:00:00.000Z",
          run: "r1",
          incarnation: "term-1",
          agent: "builder",
          causal_key: "k-r1",
          request_id: "q",
          cause: { kind: "steer" as const, ref: "s" },
          mode: "boundary" as const,
          text_hash: "h",
          intent_version: 1,
          attempt: 1,
        };

        yield* appendLine({ ...steer, state: "reserved" });
        yield* appendLine({ ...steer, state: "failed", note: "core refused it" });
        expect((yield* archivedNow).get("task-1")?.archived).toBe(A_DAY_LATER);

        yield* appendLine({ ...steer, state: "acknowledged" });

        const revived = (yield* archivedNow).get("task-1");
        expect(revived?.archived).toBeNull();
        expect(revived?.revived).toBeGreaterThan(0);
        const later = Math.max(A_DAY_LATER, revived!.revived!) + HOUR_MS;
        const views = yield* board.pass([run], later);
        expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        expect(yield* rowsNow).toEqual(["task-1"]);
      }),
    ),
  ));

test("a Finished Task whose Run a steer reopened since the board drew it is archived by hand only once the board draws it again", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        yield* writeTask({
          id: "task-1",
          workspace: null,
          label: "Handle duplicate refunds",
          cwd: "/project",
          herd: null,
          created_at: "2026-09-14T08:00:00Z",
          project: null,
        });
        const run = yield* finishedRun(dir);
        const board = projector(env);
        yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);
        yield* appendLine({
          id: "d-1",
          at: "2026-09-14T11:30:00.000Z",
          run: "r1",
          incarnation: "term-1",
          agent: "builder",
          causal_key: "k-r1",
          request_id: "q",
          cause: { kind: "steer" as const, ref: "s" },
          mode: "boundary" as const,
          text_hash: "h",
          intent_version: 1,
          attempt: 1,
          state: "acknowledged",
        });
        yield* registerRunExecutors();
        const archive = executorFor("task_archive")!(
          { kind: "task_archive", task: "task-1" },
          { origin: "cli", requestId: "q-archive" },
          env,
        );

        expect(yield* archive).toMatchObject({ state: "failed" });
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();

        yield* board.pass([run], epochMs(FINISHED) + 2 * HOUR_MS);
        expect(yield* archive).toMatchObject({ state: "applied" });
        expect((yield* archivedNow).get("task-1")?.archived).not.toBeNull();
      }),
    ),
  ));

test("a Finished Task whose agent turned since the board drew it is archived by hand only once the board draws it again", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        yield* writeTask({
          id: "task-1",
          workspace: null,
          label: "Handle duplicate refunds",
          cwd: "/project",
          herd: null,
          created_at: "2026-09-14T08:00:00Z",
          project: null,
        });
        const run = yield* finishedRun(dir);
        const board = projector(env);
        yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);
        yield* CardRows.use((rows) => rows.agentTurned);
        yield* registerRunExecutors();
        const archive = executorFor("task_archive")!(
          { kind: "task_archive", task: "task-1" },
          { origin: "cli", requestId: "q-archive" },
          env,
        );

        expect(yield* archive).toMatchObject({
          state: "failed",
          note: expect.stringContaining("an agent on this Machine changed state"),
        });
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();

        yield* board.pass([run], epochMs(FINISHED) + 2 * HOUR_MS);
        expect(yield* archive).toMatchObject({ state: "applied" });
      }),
    ),
  ));

test("an archive written with what the board drew loses to an agent turning after it was read", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        const run = yield* finishedRun(dir);
        const board = projector(env);
        yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);
        const rows = yield* CardRows;
        const drawn = (yield* rows.drawn)!;
        yield* rows.agentTurned;
        yield* rows.write([], [], [{ task: "task-1", at: 1, ...drawn }]);

        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();
      }),
    ),
  ));

test("an agent turning once a card write has begun waits for it to commit, never landing between its check and its archive", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const rows = yield* CardRows;
        const archivedOf = (task: string) =>
          Effect.map(rows.archiveOf([task]), (read) => read.get(task)?.archived ?? null);
        for (let delay = 1; delay <= 20; delay++) {
          const task = `task-${delay}`;
          const turns = yield* rows.agentTurns;
          const [, seenByTurn] = yield* Effect.all(
            [
              rows.write([], [], [{ task, at: 1, turns }]),
              Effect.gen(function* () {
                for (let step = 0; step < delay; step++) {
                  yield* Effect.yieldNow;
                }
                yield* rows.agentTurned;
                return yield* archivedOf(task);
              }),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));

          expect({ delay, seenByTurn }).toEqual({ delay, seenByTurn: 1 });
        }
      }),
    ),
  ));

test("a steer delivered to an archived Task's agent puts its Runs back in the Store's Live set", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir } = yield* scratch();
        const store = yield* Store;
        yield* store.admit(admission({}));
        yield* archivedTask(dir);
        const liveRuns = Effect.map(
          store.runs,
          Arr.map((row) => row.run),
        );
        expect(yield* liveRuns).toEqual([]);

        yield* appendLine({
          id: "d-1",
          at: "2026-09-15T11:00:00.000Z",
          run: "r1",
          incarnation: "term-1",
          agent: "builder",
          causal_key: "k-r1",
          request_id: "q",
          cause: { kind: "steer" as const, ref: "s" },
          mode: "boundary" as const,
          text_hash: "h",
          intent_version: 1,
          attempt: 1,
          state: "acknowledged",
        });

        expect(yield* liveRuns).toEqual(["r1"]);
      }),
    ),
  ));

test("a Run admitted into a Task while a pass reads keeps it Live, though that pass found it folded", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        const store = yield* Store;
        yield* store.admit(admission({}));
        const run = yield* finishedRun(dir);
        const board = projector(env);
        yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);

        expect(
          yield* board.pass(
            [run],
            A_DAY_LATER,
            {},
            Effect.orDie(store.admit(admission({ run: "r2" }))),
          ),
        ).toEqual([]);
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();
        expect(yield* rowsNow).toEqual(["task-1"]);
      }),
    ),
  ));

test("a check started on a Task's Run while a pass reads keeps it Live, though that pass found it folded", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        const run = yield* finishedRun(dir);
        const board = projector(env);
        const started = RunRecords.use((records) =>
          records.setControl(RUNNING_CHECK, "", "{}", "check-1", "r1"),
        );
        yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);

        expect(yield* board.pass([run], A_DAY_LATER, {}, started)).toEqual([]);
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();
        expect(yield* rowsNow).toEqual(["task-1"]);
      }),
    ),
  ));

test("a check that makes a Task Live outranks an older pass archiving it the moment the check commits", () =>
  runEffect(
    Effect.provide(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        yield* (yield* Store).admit(admission({}));
        const run = yield* finishedRun(dir);
        yield* projector(env).pass([run], epochMs(FINISHED) + HOUR_MS);
        const moved = yield* CardRows.use((rows) => rows.moved);
        const olderPassArchives = Effect.runSyncWith(yield* Effect.context<CardRows>());
        afterCommit.wrote = (runs) => {
          if (runs.includes("r1")) {
            afterCommit.wrote = () => {};
            olderPassArchives(
              CardRows.use((rows) =>
                rows.write([], [], [{ task: "task-1", at: A_DAY_LATER, moved }]),
              ),
            );
          }
        };

        yield* RunRecords.use((records) =>
          records.setControl(RUNNING_CHECK, "", "{}", "check-1", "r1"),
        );
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();
      }),
      watchedRecords,
    ),
  ));

test("a pass that read before a revival does not archive over it, though the card moved last since was forgotten", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir, env } = yield* scratch();
        const store = yield* Store;
        yield* store.admit(admission({}));
        yield* store.admit(admission({ run: "r-lone", task: null }));
        const run = yield* finishedRun(dir);
        const board = projector(env);
        const revivedAfterForgetting = CardRows.use((rows) =>
          Effect.andThen(rows.forget(["r-lone"]), rows.revive(["task-1"])),
        );

        expect(yield* board.pass([run], A_DAY_LATER, {}, revivedAfterForgetting)).toEqual([]);
        expect((yield* archivedNow).get("task-1")?.archived ?? null).toBeNull();
      }),
    ),
  ));

test("a Run admitted into an archived Task, or as a Follow-up of one of its Runs, makes it Live", () =>
  runEffect(
    inStore(
      Effect.gen(function* () {
        const { dir } = yield* scratch();
        const store = yield* Store;
        yield* store.admit(admission({}));
        yield* archivedTask(dir);
        yield* store.admit(admission({ run: "r2" }));
        expect((yield* archivedNow).get("task-1")?.archived).toBeNull();

        yield* store.admit(admission({ run: "r-task-2", task: "task-2" }));
        yield* archivedTask(dir, "task-2");
        yield* store.admit(admission({ run: "r3", task: null, parent: "r-task-2" }));
        expect((yield* archivedNow).get("task-2")?.archived).toBeNull();
      }),
    ),
  ));

test("the first start of this version archives every folded card at its last Run's recorded finish, not its last step or later activity", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-archive-migrate-" });
      const database = Layer.orDie(SqliteClient.layer({ filename: `${dir}/host.db` }));
      const records = recordsLayer.pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(database),
        Layer.provide(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        yield* store.admit(admission({}));
        yield* store.admit(admission({ run: "r2", task: "task-2" }));
        yield* store.admit(admission({ run: "r-alone", task: null }));
        const ended = "2026-09-20T10:20:00.000Z";
        for (const [journal, seq, line] of [
          ["steps.jsonl", 0, { kind: "enter", key: "build", at: "2026-09-20T09:00:00.000Z" }],
          ["steps.jsonl", 1, { kind: "leave", key: "build", at: "2026-09-20T10:00:00.000Z" }],
          [
            "steering/cards.jsonl",
            0,
            { kind: "checkpoint", step: "build", at: "2026-09-20T09:30:00.000Z" },
          ],
          ["steering/cards.jsonl", 1, { kind: "final", step: "finish", at: ended }],
        ] as const) {
          yield* sql`
            INSERT INTO collie_run_lines (run, journal, seq, line)
            VALUES ('r1', ${journal}, ${seq}, ${stringifyJson(line)})
          `;
        }
        const steered = epochMs("2026-09-25T10:00:00Z");
        yield* sql`INSERT INTO collie_run_activity (run, at) VALUES ('r1', ${steered})`;
        yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 33`;
        yield* sql`DROP TABLE collie_archive`;
        for (const [task, view] of [
          ["task-1", null],
          ["r-alone", null],
          ["task-2", "{}"],
        ] as const) {
          yield* sql`INSERT INTO collie_cards (task, view, digest, due, at) VALUES (${task}, ${view}, 'd', NULL, 1)`;
        }

        yield* migrate(undefined);

        const tasks = yield* sql<{ readonly task: string }>`SELECT task FROM collie_cards`;
        expect(Arr.map(tasks, (row) => row.task)).toEqual(["task-2"]);
        const archive = yield* CardRows.use((rows) => rows.archive);
        expect(archive.get("task-1")).toEqual({ archived: epochMs(ended), revived: null });
        expect(archive.get("r-alone")?.archived).toBe(
          epochMs((yield* store.run("r-alone"))?.admitted ?? ""),
        );
        expect(archive.get("task-2")).toEqual({ archived: null, revived: null });
        expect(Arr.map(yield* store.live, (row) => row.run)).toEqual(["r2"]);
        for (const run of ["r1", "r2", "r-alone"]) {
          expect((yield* store.run(run))?.run).toBe(run);
        }
      }).pipe(Effect.provide(records));
    }),
  ));

test("a host whose database master migrated through 58_guidance_waiting gains the archive's merged-into columns on upgrade", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-archive-merged-into-" });
      const database = Layer.orDie(SqliteClient.layer({ filename: `${dir}/host.db` }));
      const records = recordsLayer.pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(database),
        Layer.provide(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Store;
        yield* sql`ALTER TABLE collie_archive DROP COLUMN merged_into`;
        yield* sql`ALTER TABLE collie_archive DROP COLUMN merged_into_shared`;
        yield* sql`DELETE FROM collie_migrations WHERE migration_id > 58`;

        yield* migrate(undefined);

        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_archive)`;
        expect(Arr.map(columns, (one) => one.name)).toEqual(
          expect.arrayContaining(["merged_into", "merged_into_shared"]),
        );
      }).pipe(Effect.provide(records));
    }),
  ));

test("a Task archived by hand and then by its age keeps the first archive's time", () =>
  runEffect(
    Effect.gen(function* () {
      const moved = yield* CardRows.use((rows) => rows.moved);
      yield* CardRows.use((rows) => rows.write([], [], [{ task: "task-1", at: 1000 }]));
      yield* CardRows.use((rows) => rows.write([], [], [{ task: "task-1", at: 2000, moved }]));
      expect((yield* archivedNow).get("task-1")?.archived).toBe(1000);
    }),
  ));

test("a board pass reads the archive rows of its own Tasks, not every archived Task's", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const run = yield* finishedRun(dir);
      yield* CardRows.use((rows) =>
        rows.write(
          [],
          [],
          Arr.map(Arr.range(1, 500), (n) => ({ task: `old-${n}`, at: A_DAY_LATER })),
        ),
      );
      yield* costsTaken(`${dir}/costs.counts`);
      const before = rowsReadSoFar();
      const views = yield* buildBoard({
        env,
        runs: [run],
        registered: [],
        proposals: [],
        mrStates: new Map(),
        now: epochMs(FINISHED) + HOUR_MS,
      });
      expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
      expect(rowsReadSoFar() - before).toBeLessThan(500);
    }),
  ));

const archivedBy = Effect.fn("archive.archivedBy")(function* (
  dir: string,
  env: ReturnType<typeof readEnv>,
  by: "age" | "hand",
  task = "task-1",
  runId = "r1",
) {
  yield* writeTask({
    id: task,
    workspace: null,
    label: "Handle duplicate refunds",
    cwd: "/project",
    herd: null,
    created_at: "2026-09-14T08:00:00Z",
    project: null,
  });
  const run = yield* finishedRun(dir, { id: runId, task });
  const board = projector(env);
  if (by === "age") {
    yield* board.pass([run], A_DAY_LATER);
  } else {
    yield* board.pass([run], epochMs(FINISHED) + HOUR_MS);
    yield* registerRunExecutors();
    expect(
      yield* executorFor("task_archive")!(
        { kind: "task_archive", task },
        { origin: "cli", requestId: `q-archive-${task}-${by}` },
        env,
      ),
    ).toMatchObject({ state: "applied" });
  }
  expect((yield* archivedNow).get(task)?.archived).not.toBeNull();
  return { run, board };
});

for (const by of ["age", "hand"] as const) {
  test(`a Run asking a decision unarchives its ${by}-archived Task onto the board`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          const { run, board } = yield* archivedBy(dir, env, by);
          expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual([]);

          yield* store.asking({
            run: "r1",
            decision: "ship",
            prompt: "Ship this change?",
            options: ["yes", "no"],
          });

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual(["r1"]);
          const asking = Arr.map(yield* store.asked("r1"), (row) => ({
            name: row.decision,
            prompt: row.prompt,
            options: [
              { id: "yes", title: "Yes" },
              { id: "no", title: "No" },
            ],
            asker: row.asker,
          }));
          const views = yield* board.pass(
            [{ ...run, asking }],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
          expect(views[0]?.decision?.text).toBe("Ship this change?");
        }),
      ),
    ));

  test(`a Run reopening a revised decision unarchives its ${by}-archived Task onto the board`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          yield* store.asking({
            run: "r1",
            decision: "ship",
            prompt: "Ship this change?",
            options: ["yes", "no"],
          });
          const superseded = yield* store.supersede({
            run: "r1",
            decision: "ship",
            cause: "steered",
            actor: { origin: "cli", requestId: `q-sup-${by}` },
            agent: "builder",
          });
          expect(superseded._tag).toBe("accepted");
          const messaged =
            superseded._tag === "accepted" && superseded.row.messaged !== null
              ? superseded.row.messaged
              : [];
          const { run, board } = yield* archivedBy(dir, env, by);
          expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual([]);

          expect(
            yield* store.revise({
              run: "r1",
              decision: "ship",
              name: "ship-r2",
              messaged,
            }),
          ).toBe(true);

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual(["r1"]);
          const asking = Arr.flatMap(yield* store.asked("r1"), (row) =>
            row.superseded === null && row.answer === null
              ? [
                  {
                    name: row.decision,
                    prompt: row.prompt,
                    options: [
                      { id: "yes", title: "Yes" },
                      { id: "no", title: "No" },
                    ],
                    asker: row.asker,
                  },
                ]
              : [],
          );
          const views = yield* board.pass(
            [{ ...run, asking }],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
          expect(views[0]?.decision?.text).toBe("Ship this change?");
        }),
      ),
    ));

  test(`a pending proposal targeting a Run unarchives its ${by}-archived Task; settling or declining does not`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          yield* appendProposal("j-1", { ...pending, id: `p-confirm-${by}` });
          yield* appendProposal("j-1", { ...pending, id: `p-decline-${by}` });
          const { run, board } = yield* archivedBy(dir, env, by);

          yield* appendProposal("j-1", {
            kind: "confirmed",
            id: `p-confirm-${by}`,
            at: "2026-09-15T11:00:00Z",
            by: "mk",
          });
          yield* appendProposal("j-1", {
            kind: "declined",
            id: `p-decline-${by}`,
            at: "2026-09-15T11:01:00Z",
            by: "mk",
          });
          expect((yield* archivedNow).get("task-1")?.archived).not.toBeNull();

          yield* appendProposal("j-1", { ...pending, id: `p-${by}` });

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          const views = yield* board.pass(
            [run],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
            { proposals: yield* everyProposal },
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        }),
      ),
    ));

  test(`an escalation naming a Task unarchives its ${by}-archived Task onto the board`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          const { run, board } = yield* archivedBy(dir, env, by);

          yield* appendProposal("j-esc", {
            kind: "proposal",
            id: `esc-${by}`,
            created_at: "2026-09-15T11:00:00Z",
            expires_at: "2026-09-20T11:00:00Z",
            interpretation: "needs a human decision",
            targets: [],
            actions: [],
            allowed_now: [],
            intent_versions: {},
            content_hash: "esc-hash",
            by: "manager:m1",
            state: "pending",
            escalation: {
              task: "task-1",
              question: "Retry the migration?",
              options: [{ id: "retry", title: "Retry", detail: "run it again" }],
              revisions: {},
            },
          });

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          const views = yield* board.pass(
            [run],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
            { proposals: yield* everyProposal },
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        }),
      ),
    ));

  test(`recording an agent launch unarchives its ${by}-archived Task onto the board`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          const { run, board } = yield* archivedBy(dir, env, by);

          yield* recordLaunch({
            agent: "builder-2",
            output: "builder-2.json",
            reused: false,
            runId: "r1",
            operation: "build",
            role: "builder",
            workflow: "implement",
            harness: "claude",
          });

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          const views = yield* board.pass(
            [run],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        }),
      ),
    ));

  test(`entering a workflow step unarchives its ${by}-archived Task onto the board`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          const { run, board } = yield* archivedBy(dir, env, by);

          yield* RunRecords.use((records) =>
            records.append("r1", STEPS, [
              stringifyJson({
                kind: "enter",
                key: "build-2",
                step: { id: "build" },
                at: "2026-09-15T11:30:00.000Z",
              }),
            ]),
          );

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          const views = yield* board.pass(
            [run],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        }),
      ),
    ));

  test(`starting a check unarchives its ${by}-archived Task; clearing a check does not`, () =>
    runEffect(
      inStore(
        Effect.gen(function* () {
          const { dir, env } = yield* scratch();
          const store = yield* Store;
          yield* store.admit(admission({}));
          yield* RunRecords.use((records) =>
            records.setControl(RUNNING_CHECK, "", "{}", "stale-check", "r1"),
          );
          const { run, board } = yield* archivedBy(dir, env, by);

          yield* RunRecords.use((records) =>
            records.setControl(RUNNING_CHECK, "", null, "stale-check", "r1"),
          );
          expect((yield* archivedNow).get("task-1")?.archived).not.toBeNull();

          yield* RunRecords.use((records) =>
            records.setControl(RUNNING_CHECK, "", "{}", "fresh-check", "r1"),
          );

          const revived = (yield* archivedNow).get("task-1");
          expect(revived?.archived).toBeNull();
          const views = yield* board.pass(
            [run],
            Math.max(A_DAY_LATER, revived?.revived ?? 0) + HOUR_MS,
          );
          expect(Arr.map(views, (view) => view.id)).toEqual(["task-1"]);
        }),
      ),
    ));
}
