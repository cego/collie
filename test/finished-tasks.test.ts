import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { buildBoard } from "../src/board";
import type { KeptCards } from "../src/board";
import { CardRows, cardWrites } from "../src/card-rows";
import type { Written } from "../src/card-rows";
import { costsTaken, rowsReadSoFar } from "../src/costs";
import { readEnv } from "../src/env";
import { writeTask } from "../src/task";
import { readFinishedTasks } from "../src/task-record";
import { Store, storeLayer } from "../src/store";
import { tasksLayer } from "../src/task";
import type { Admission } from "../src/store";
import { epochMs } from "../src/time";
import { memoryRecords, runEffect } from "./support/effect";
import { issued, madeRun } from "./support/records";

const HOUR_MS = 60 * 60_000;
const FINISHED = "2026-09-14T10:00:00Z";
const A_DAY_LATER = epochMs(FINISHED) + 25 * HOUR_MS;
const PAYMENTS = { installation: "inst-pc", id: "project-payments" };

const scratch = Effect.fn("finishedTasks.scratch")(function* () {
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "collie-finished-",
  });
  return { dir, env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }) };
});

const admission = (run: string, task: string, workflow: string) =>
  ({
    request: `q-${run}`,
    run,
    workflow,
    project: "/project",
    input: {},
    provenance: {},
    options: {},
    generation: "g1",
    execution: `e-${run}`,
    task,
    parent: null,
  }) satisfies Admission;

const task = (id: string, label: string, project: typeof PAYMENTS | null) => ({
  id,
  workspace: null,
  label,
  cwd: "/project",
  herd: null,
  created_at: "2026-09-14T08:00:00Z",
  project,
});

test("a Task archived a day after it lands is listed Finished in its Project and in the Flock, with its newest Run", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const store = yield* Store;
      yield* store.admit(admission("r1-plan", "task-1", "plan"));
      yield* store.admit(admission("r2-build", "task-1", "implement"));
      yield* store.admit(admission("r3-rename", "task-2", "implement"));
      yield* writeTask(task("task-1", "Handle duplicate refunds", PAYMENTS));
      yield* writeTask(task("task-2", "Rename the ledger", null));
      const plan = yield* madeRun(dir, {
        id: "r1-plan",
        task: "task-1",
        workflow: "plan",
        state: "succeeded",
        created: "2026-09-14T08:30:00Z",
        finished: "2026-09-14T09:00:00Z",
      });
      const build = yield* madeRun(dir, {
        id: "r2-build",
        task: "task-1",
        workflow: "implement",
        state: "succeeded",
        created: "2026-09-14T09:00:00Z",
        finished: FINISHED,
      });
      const rename = yield* madeRun(dir, {
        id: "r3-rename",
        task: "task-2",
        state: "succeeded",
        created: "2026-09-14T09:00:00Z",
        finished: FINISHED,
      });
      const cards: KeptCards = { revision: () => 0, kept: new Map() };
      const written: Written = new Map();
      const pass = (now: number) =>
        Effect.gen(function* () {
          const moved = yield* CardRows.use((rows) => rows.moved);
          const views = yield* buildBoard({
            env,
            runs: [plan, build, rename],
            registered: [],
            proposals: [],
            mrStates: new Map(),
            now,
            cards,
          });
          const writes = cardWrites(cards, written, views, now, moved);
          yield* CardRows.use((rows) => rows.write(writes.put, writes.drop, writes.archive));
        });

      yield* pass(epochMs(FINISHED) + HOUR_MS);
      expect((yield* readFinishedTasks({ installation: "inst-pc" })).tasks).toEqual([]);

      yield* pass(A_DAY_LATER);
      const flock = yield* readFinishedTasks({ installation: "inst-pc" });
      expect(Arr.map(flock.tasks, (one) => one.task).sort()).toEqual(["task-1", "task-2"]);
      expect(flock.next).toBeNull();
      const payments = yield* readFinishedTasks({ installation: "inst-pc", project: PAYMENTS });
      expect(payments).toEqual({
        tasks: [
          {
            installation: "inst-pc",
            task: "task-1",
            label: "Handle duplicate refunds",
            projectId: PAYMENTS,
            archivedAt: A_DAY_LATER,
            ending: "finished",
            archivedBy: "age",
            run: "r2-build",
            runs: 2,
            workflow: "implement",
          },
        ],
        next: null,
      });
      expect(
        (yield* readFinishedTasks({
          installation: "inst-pc",
          project: { installation: "inst-laptop", id: "project-payments" },
        })).tasks,
      ).toEqual([]);
    }).pipe(Effect.provide(memoryRecords)),
  ));

const seeded = tasksLayer.pipe(
  Layer.provideMerge(storeLayer()),
  Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provide(Reactivity.layer),
);

test("with 5,000 archived Tasks a page reads only its own rows, newest first, and the next page carries on", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir } = yield* scratch();
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.forEach(
          Arr.range(1, 5000),
          (n) => {
            const id = `task-${Str.padStart(String(n), 4, "0")}`;
            const record = JSON.stringify(task(id, `Task ${n}`, n % 2 === 0 ? PAYMENTS : null));
            return Effect.andThen(
              sql`INSERT INTO collie_tasks (id, record) VALUES (${id}, ${record})`,
              sql`INSERT INTO collie_archive (task, archived_at) VALUES (${id}, ${A_DAY_LATER + Math.floor(n / 2)})`,
            );
          },
          { discard: true },
        ),
      );
      yield* costsTaken(`${dir}/costs.counts`);
      const before = rowsReadSoFar();
      const first = yield* readFinishedTasks({ installation: "inst-pc", limit: 20 });
      expect(rowsReadSoFar() - before).toBeLessThanOrEqual(21);
      expect(Arr.map(first.tasks, (one) => one.task).slice(0, 3)).toEqual([
        "task-5000",
        "task-4999",
        "task-4998",
      ]);
      expect(first.tasks.length).toBe(20);
      const second = yield* readFinishedTasks({
        installation: "inst-pc",
        limit: 20,
        before: first.next ?? undefined,
      });
      expect(second.tasks[0]?.task).toBe("task-4980");
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT task FROM collie_archive
        WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, task DESC LIMIT 21
      `;
      expect(
        Arr.join(
          Arr.map(plan, (row) => row.detail),
          "; ",
        ),
      ).not.toContain("TEMP B-TREE");

      const payments = yield* readFinishedTasks({
        installation: "inst-pc",
        project: PAYMENTS,
        limit: 20,
      });
      expect(Arr.every(payments.tasks, (one) => one.projectId?.id === "project-payments")).toBe(
        true,
      );
      expect(payments.tasks[0]?.task).toBe("task-5000");
      expect(payments.next).not.toBeNull();
    }).pipe(Effect.provide(seeded)),
  ));

test("archiving more Tasks at once reads their last cards in one statement, adding only each Task's write", () =>
  runEffect(
    Effect.gen(function* () {
      const archiving = (tasks: ReadonlyArray<string>) =>
        issued(
          CardRows.use((rows) =>
            rows.write(
              [],
              [],
              Arr.map(tasks, (task) => ({ task, at: A_DAY_LATER, by: "hand" as const })),
            ),
          ),
        );
      const one = yield* archiving(["task-1"]);
      const three = yield* archiving(["task-2", "task-3", "task-4"]);
      expect(three.statements - one.statements).toBe(2);
      const archived = yield* CardRows.use((rows) => rows.archive);
      expect([...archived.keys()].sort()).toEqual(["task-1", "task-2", "task-3", "task-4"]);
    }).pipe(Effect.provide(memoryRecords)),
  ));
