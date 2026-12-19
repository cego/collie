import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Option, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as ShardingConfig from "effect/cluster/ShardingConfig";
import * as SqlMessageStorage from "effect/cluster/SqlMessageStorage";
import * as Digest from "effect/crypto/Digest";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { HeldRecords, StoreWrites, withHeldBatch } from "../src/store-writes";
import { makeRunModel } from "../src/run-model";
import { PUSHES_MIGRATION_ID, RunRecords, runRecordsLayer } from "../src/run-records";
import { Store, storeLayer } from "../src/store";
import { branchesLayer } from "../src/branches";
import { tasksMrs } from "../src/board";
import { runEffect } from "./support/effect";
import { isVersionProbe, issued } from "./support/records";
import { pushedBy } from "../src/pushes";
import { ManagerLog, managerLogLayer } from "../src/manager-log";
import { Tasks, tasksLayer, writeTask } from "../src/task";
import { projectsLayer, writeProject } from "../src/project";
import { applyInverse, claimActs, logManagerAct } from "../src/run-actions";
import {
  Collaboration,
  collaborationLayer,
  helperChainDepth,
  stoppedRunIds,
  threadWaits,
} from "../src/collaboration";
import { appendEvent, editSpec, taskContextLayer } from "../src/task-context";
import { readEnv } from "../src/env";

interface PlanRow {
  readonly id: number;
  readonly parent: number;
  readonly notused: number;
  readonly detail: string;
}

const explain = (sql: SqlClient.SqlClient, query: string, params: ReadonlyArray<unknown> = []) =>
  sql
    .unsafe<PlanRow>(`EXPLAIN QUERY PLAN ${query}`, params)
    .pipe(Effect.map(Arr.map((row) => row.detail)));

const assertIndexed = (
  name: string,
  details: ReadonlyArray<string>,
  opts: {
    readonly allowTempOrder?: boolean;
    readonly allowScanTables?: ReadonlyArray<string>;
    readonly requireSubstrings?: ReadonlyArray<string>;
  } = {},
) => {
  const joined = Arr.join(details, "\n");
  const allowedScans = opts.allowScanTables ?? [];
  for (const detail of details) {
    const isIndexedScan =
      Str.includes("USING INDEX")(detail) ||
      Str.includes("USING COVERING INDEX")(detail) ||
      Str.includes("USING VIRTUAL TABLE")(detail);
    if (Str.startsWith("SCAN ")(detail) && !isIndexedScan) {
      const ok = Arr.some(
        allowedScans,
        (table) =>
          Str.startsWith(`SCAN ${table}`)(detail) ||
          Str.startsWith(`SCAN CONSTANT`)(detail) ||
          /^SCAN \d+ CONSTANT ROWS$/.test(detail),
      );
      if (!ok) {
        throw new Error(`${name} performed an unindexed table scan:\n${joined}`);
      }
    }
    if (!opts.allowTempOrder && Str.includes("USE TEMP B-TREE FOR ORDER BY")(detail)) {
      throw new Error(`${name} used a TEMP B-TREE FOR ORDER BY:\n${joined}`);
    }
  }
  const hasSearch = Arr.some(
    details,
    (detail) =>
      Str.includes("SEARCH ")(detail) ||
      Str.includes("USING INDEX")(detail) ||
      Str.includes("USING COVERING INDEX")(detail),
  );
  if (!hasSearch) {
    throw new Error(`${name} did not use an index search:\n${joined}`);
  }
  for (const sub of opts.requireSubstrings ?? []) {
    if (!Str.includes(sub)(joined)) {
      throw new Error(`${name} expected plan to include "${sub}", got:\n${joined}`);
    }
  }
};

test("hot host queries use indexes without unindexed scans or TEMP B-TREE sorts", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-query-plans-" });
      const dbFile = `${dir}/host.db`;
      const sqlite = SqliteClient.layer({ filename: dbFile });
      const clusterStorage = SqlMessageStorage.layer.pipe(
        Layer.provide(sqlite),
        Layer.provide(Reactivity.layer),
        Layer.provide(ShardingConfig.layerDefaults),
        Layer.provide(Digest.layerWebCrypto),
      );
      const base = storeLayer(dir).pipe(
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      const full = Layer.mergeAll(base, clusterStorage);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE INDEX IF NOT EXISTS cluster_messages_wake_idx
          ON cluster_messages (shard_id, entity_type, entity_id, deliver_at)
          WHERE processed = 0
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS cluster_messages_entity_id_idx
          ON cluster_messages (entity_id, processed)
        `;
        yield* sql`ANALYZE`;

        const wakePlan = yield* explain(
          sql,
          `SELECT deliver_at FROM cluster_messages
           WHERE shard_id = ? AND processed = 0
             AND entity_type = 'Workflow/-/DurableClock' AND entity_id = ?
           ORDER BY deliver_at LIMIT 1`,
          ["default:1", "exec-1"],
        );
        assertIndexed("Engine.wakeOf", wakePlan, {
          requireSubstrings: ["cluster_messages_wake_idx"],
        });

        const polledPlan = yield* explain(sql, `SELECT * FROM cluster_messages WHERE id = ?`, [1]);
        assertIndexed("Engine.polled", polledPlan);

        const livePlan = yield* explain(
          sql,
          `SELECT run FROM collie_runs WHERE run IN (
             SELECT runs.run FROM collie_archive live CROSS JOIN collie_runs runs
             WHERE live.archived_at IS NULL AND runs.task = live.task
             UNION ALL
             SELECT runs.run FROM collie_archive live CROSS JOIN collie_runs runs
             WHERE live.archived_at IS NULL AND runs.run = live.task AND runs.task IS NULL
           ) ORDER BY admitted, run`,
        );
        assertIndexed("Store.live", livePlan, {
          allowTempOrder: true,
          requireSubstrings: ["collie_archive_live"],
        });

        const reportsPendingPlan = yield* explain(
          sql,
          `SELECT run FROM collie_runs WHERE report_pending = 1 ORDER BY admitted, run`,
        );
        assertIndexed("Store.reportsPending", reportsPendingPlan, { allowTempOrder: true });

        const inTaskPlan = yield* explain(
          sql,
          `SELECT run FROM collie_runs WHERE task = ? ORDER BY admitted, run`,
          ["task-1"],
        );
        assertIndexed("Store.inTask", inTaskPlan, { allowTempOrder: true });

        const onMrPlan = yield* explain(
          sql,
          `SELECT run FROM collie_runs WHERE run IN (SELECT DISTINCT run FROM collie_run_mrs WHERE mr = ? AND source NOT IN ('goal', 'push')) ORDER BY admitted, run`,
          ["github.com/o/r!1"],
        );
        assertIndexed("Store.onMergeRequest", onMrPlan, {
          allowTempOrder: true,
          requireSubstrings: ["collie_run_mrs"],
        });

        const linesPlan = yield* explain(
          sql,
          `SELECT seq, line FROM collie_run_lines WHERE run = ? AND journal = ? ORDER BY seq`,
          ["run-1", "steps.jsonl"],
        );
        assertIndexed("RunRecords.lines", linesPlan);

        const linesDeltaPlan = yield* explain(
          sql,
          `SELECT seq, line FROM collie_run_lines WHERE run = ? AND journal = ? AND seq > ? ORDER BY seq`,
          ["run-1", "steps.jsonl", 49],
        );
        assertIndexed("RunRecords.lines(delta)", linesDeltaPlan);

        const blobLinesPlan = yield* explain(
          sql,
          `SELECT l.seq, COALESCE(b.body, l.line) AS line
           FROM collie_run_lines l
           LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
           WHERE l.run = ? AND l.journal = ? ORDER BY l.seq`,
          ["run-1", "steering/cards.jsonl"],
        );
        assertIndexed("RunRecords.lines(blobs)", blobLinesPlan);

        const verLatestPlan = yield* explain(
          sql,
          `SELECT run, name, result, at, step, seconds, executable, place, seq, line
           FROM collie_run_verifications_latest WHERE run = ? ORDER BY seq`,
          ["run-1"],
        );
        assertIndexed("RunRecords.latestVerifications", verLatestPlan, { allowTempOrder: true });

        const stepStatePlan = yield* explain(
          sql,
          `SELECT run, current_step, current_key, entered_at, last_kind, last_at, step_count
           FROM collie_run_step_state WHERE run = ?`,
          ["run-1"],
        );
        assertIndexed("RunRecords.stepState", stepStatePlan);

        const cardLatestPlan = yield* explain(
          sql,
          `SELECT run, seq, id, kind, step, readiness, summary, cross_run, at, final_at
           FROM collie_run_card_latest WHERE run = ?`,
          ["run-1"],
        );
        assertIndexed("RunRecords.cardLatest", cardLatestPlan);

        const recoveryStatePlan = yield* explain(
          sql,
          `SELECT run, last_halt_at, last_halt_park, recovery_count, recent_json
           FROM collie_run_recovery_state WHERE run = ?`,
          ["run-1"],
        );
        assertIndexed("RunRecords.recoveryState", recoveryStatePlan);

        const linesOfPlan = yield* explain(
          sql,
          `SELECT run, line FROM collie_run_lines WHERE journal = ? AND run IN (?, ?) ORDER BY run, seq`,
          ["steps.jsonl", "run-1", "run-2"],
        );
        assertIndexed("RunRecords.linesOf", linesOfPlan);

        const factsOfPlan = yield* explain(
          sql,
          `SELECT run, data FROM collie_run_facts WHERE name = ? AND run IN (?, ?)`,
          ["intent.json", "run-1", "run-2"],
        );
        assertIndexed("RunRecords.factsOf", factsOfPlan);

        const lastOfSinglePlan = yield* explain(
          sql,
          `SELECT line FROM collie_run_lines WHERE run = ? AND journal = ? ORDER BY seq DESC LIMIT 1`,
          ["run-1", "steps.jsonl"],
        );
        assertIndexed("RunRecords.lastOf(null)", lastOfSinglePlan);

        const lastOfKindPlan = yield* explain(
          sql,
          `SELECT run, line FROM collie_run_lines WHERE journal = ? AND kind IN (?) AND run IN (?, ?) ORDER BY run, seq DESC`,
          ["steps.jsonl", "enter", "run-1", "run-2"],
        );
        assertIndexed("RunRecords.lastOf(kinds)", lastOfKindPlan, {
          allowTempOrder: true,
          requireSubstrings: ["collie_run_lines_kind"],
        });

        const lastOfBatchPlan = yield* explain(
          sql,
          `WITH asked(run) AS (VALUES (?), (?))
           SELECT run, line FROM (
             SELECT run, (
               SELECT line FROM collie_run_lines
               WHERE run = asked.run AND journal = ? ORDER BY seq DESC LIMIT 1
             ) AS line FROM asked
           ) WHERE line IS NOT NULL`,
          ["run-1", "run-2", "steps.jsonl"],
        );
        assertIndexed("RunRecords.lastOf(null) batched", lastOfBatchPlan, {
          allowScanTables: ["asked"],
        });

        const pushesOfPlan = yield* explain(
          sql,
          `SELECT run, seq, at, branch, head, mr, url, opened FROM collie_run_mr_pushes
           WHERE run IN (?, ?)
           UNION
           SELECT run, seq, at, branch, head, mr, url, opened FROM collie_run_push_latest
           WHERE run IN (?, ?)
           ORDER BY run, seq`,
          ["run-1", "run-2", "run-1", "run-2"],
        );
        assertIndexed("Pushes.pushesOf", pushesOfPlan);

        const dispositionsPlan = yield* explain(
          sql,
          `SELECT run, line FROM collie_run_disposition_latest WHERE run IN (?, ?)`,
          ["run-1", "run-2"],
        );
        assertIndexed("Disposition.latestOf", dispositionsPlan);

        const controlsInPlan = yield* explain(
          sql,
          `SELECT run, control, key, data FROM collie_controls WHERE run IN (?, ?)`,
          ["run-1", "run-2"],
        );
        assertIndexed("RunRecords.controlsIn", controlsInPlan, {
          requireSubstrings: ["collie_controls_run"],
        });

        const artefactListPlan = yield* explain(
          sql,
          `SELECT data FROM collie_artefacts WHERE run = ? ORDER BY origin`,
          ["run-1"],
        );
        assertIndexed("Artefacts.list", artefactListPlan);

        const artefactGetOnePlan = yield* explain(
          sql,
          `SELECT data FROM collie_artefacts WHERE run = ? AND id = ?`,
          ["run-1", "art-1"],
        );
        assertIndexed("Artefacts.getOne", artefactGetOnePlan);

        const artefactSearchPlan = yield* explain(
          sql,
          `SELECT data FROM collie_artefact_words
           JOIN collie_artefact_slots ON collie_artefact_slots.slot = collie_artefact_words.rowid
           JOIN collie_artefacts USING (run, id)
           WHERE collie_artefact_words MATCH ?
           ORDER BY collie_artefact_words.rowid DESC LIMIT 20`,
          ["all"],
        );
        assertIndexed("Artefacts.search", artefactSearchPlan, {
          allowScanTables: ["collie_artefact_words"],
        });

        const projectSearchPlan = yield* explain(
          sql,
          `SELECT data FROM collie_artefact_words
           JOIN collie_artefact_slots ON collie_artefact_slots.slot = collie_artefact_words.rowid
           JOIN collie_artefacts USING (run, id)
           WHERE collie_artefact_words MATCH ?
             AND NOT EXISTS (SELECT 1 FROM collie_artefacts AS gone WHERE gone.run = collie_artefact_slots.run AND gone.id = collie_artefact_slots.id AND gone.removed_at IS NOT NULL)
           ORDER BY collie_artefact_words.rowid DESC LIMIT 20`,
          ["all"],
        );
        assertIndexed("Artefacts.search(project)", projectSearchPlan, {
          allowScanTables: ["collie_artefact_words"],
          requireSubstrings: ["SEARCH gone"],
        });

        const taskPostsMarksPlan = yield* explain(
          sql,
          `SELECT task, COALESCE(MAX(seq), 0) AS m FROM collie_task_posts WHERE task IN (?, ?) GROUP BY task`,
          ["task-1", "task-2"],
        );
        assertIndexed("TaskContext.marksOf(posts)", taskPostsMarksPlan);

        const taskSpecsMarksPlan = yield* explain(
          sql,
          `SELECT task, COALESCE(MAX(revision), 0) AS m FROM collie_task_specs WHERE task IN (?, ?) GROUP BY task`,
          ["task-1", "task-2"],
        );
        assertIndexed("TaskContext.marksOf(specs)", taskSpecsMarksPlan);

        const tickMarksPlan = yield* explain(
          sql,
          `SELECT task, COALESCE(MAX(seq), 0) AS m FROM collie_criterion_ticks WHERE task IN (?, ?) GROUP BY task`,
          ["task-1", "task-2"],
        );
        assertIndexed("TaskContext.marksOf(ticks)", tickMarksPlan);

        const latestSpecsPlan = yield* explain(
          sql,
          `SELECT task, record FROM collie_task_specs
           WHERE task IN (?, ?)
             AND revision = (SELECT MAX(revision) FROM collie_task_specs AS later WHERE later.task = collie_task_specs.task)`,
          ["task-1", "task-2"],
        );
        assertIndexed("TaskContext.readinessOf(specs)", latestSpecsPlan);

        const readinessPostsPlan = yield* explain(
          sql,
          `SELECT task, record FROM collie_task_posts WHERE task IN (?, ?)`,
          ["task-1", "task-2"],
        );
        assertIndexed("TaskContext.readinessOf(posts)", readinessPostsPlan);

        const latestTicksPlan = yield* explain(
          sql,
          `SELECT ticket, key, ticked, name, origin, at FROM collie_criterion_ticks
           WHERE seq IN (
             SELECT MAX(seq) FROM collie_criterion_ticks WHERE task = ? GROUP BY ticket, key
           )`,
          ["task-1"],
        );
        assertIndexed("TaskContext.ticks", latestTicksPlan);

        const listLiveTasksPlan = yield* explain(
          sql,
          `SELECT record, archived_at
           FROM collie_tasks
           WHERE archived_at IS NULL
           ORDER BY created_at DESC`,
        );
        assertIndexed("Tasks.listLive", listLiveTasksPlan, {
          requireSubstrings: ["collie_tasks_live"],
        });

        const trackedArtefactsPlan = yield* explain(
          sql,
          `SELECT data FROM collie_artefacts
           WHERE run = ? AND (tracking = 'local' OR provider IS NOT NULL)
           ORDER BY observed_at`,
          ["run-1"],
        );
        assertIndexed("Artefacts.tracked", trackedArtefactsPlan, {
          requireSubstrings: ["collie_artefacts_tracked"],
        });

        const runsByBranchPlan = yield* explain(
          sql,
          `SELECT run FROM collie_runs WHERE branch = ? ORDER BY admitted, run`,
          ["feature"],
        );
        assertIndexed("Store.onBranch", runsByBranchPlan, {
          requireSubstrings: ["collie_runs_branch"],
        });

        const tasksByProjectPlan = yield* explain(
          sql,
          `SELECT id FROM collie_tasks WHERE project_installation = ? AND project_id = ? ORDER BY created_at DESC`,
          ["inst-1", "proj-1"],
        );
        assertIndexed("Tasks.byProject", tasksByProjectPlan, {
          requireSubstrings: ["collie_tasks_project"],
        });

        const readmeRunPlan = yield* explain(
          sql,
          `SELECT runs.project, runs.checkout FROM collie_tasks tasks
           JOIN collie_runs runs ON runs.task = tasks.id
           WHERE tasks.project_installation = ? AND tasks.project_id = ?
           ORDER BY runs.admitted DESC, runs.run DESC LIMIT 1`,
          ["inst-1", "proj-1"],
        );
        assertIndexed("ProjectSources.readme", readmeRunPlan, {
          allowTempOrder: true,
          requireSubstrings: ["collie_tasks_project", "collie_runs_task"],
        });

        const runMrsByRunPlan = yield* explain(
          sql,
          `SELECT mr, source FROM collie_run_mrs WHERE run = ? AND source != 'push'`,
          ["run-1"],
        );
        assertIndexed("RunRecords.familyMrsOf(own)", runMrsByRunPlan, {
          requireSubstrings: ["collie_run_mrs_run"],
        });

        const runMrsByMrPlan = yield* explain(
          sql,
          `SELECT DISTINCT run FROM collie_run_mrs
           WHERE mr IN (?, ?) AND source != 'push' AND (source != 'goal' OR mr IN (?))`,
          ["gitlab.example.com/g/p!1", "gitlab.example.com/g/p!2", "gitlab.example.com/g/p!1"],
        );
        assertIndexed("RunRecords.familyMrsOf(shared)", runMrsByMrPlan);

        const pushersPlan = yield* explain(
          sql,
          `SELECT run, mr FROM collie_run_mrs WHERE run IN (?, ?, ?) AND source = 'push'`,
          ["run-1", "run-2", "run-3"],
        );
        assertIndexed("Pushes.pushedBy", pushersPlan, {
          requireSubstrings: ["collie_run_mrs_run"],
        });
        const pushers = yield* issued(pushedBy(["run-1", "run-2", "run-3", "run-4", "run-5"]));
        expect(pushers.statements).toBe(1);
        expect(yield* issued(pushedBy([]))).toMatchObject({ statements: 0 });

        const raisedByManagersPlan = yield* explain(
          sql,
          `SELECT line FROM collie_proposals WHERE proposal IN (
             SELECT proposal FROM collie_proposals WHERE manager IS NOT NULL
           )`,
        );
        assertIndexed("Proposals.ofManagers", raisedByManagersPlan, {
          requireSubstrings: ["collie_proposals_manager", "collie_proposals_proposal"],
        });

        const usageEventsPlan = yield* explain(
          sql,
          `SELECT data FROM collie_run_usage_events WHERE run = ? ORDER BY id`,
          ["run-1"],
        );
        assertIndexed("RunRecords.usageEvents", usageEventsPlan, {
          requireSubstrings: ["collie_run_usage_events_run"],
        });

        const usageSessionPlan = yield* explain(
          sql,
          `SELECT entry_key, data FROM collie_run_usage_events WHERE run = ? AND kind = 'session' AND agent = ?`,
          ["run-1", "build"],
        );
        assertIndexed("RunRecords.usageSession(heal)", usageSessionPlan, {
          requireSubstrings: ["collie_run_usage_events_session"],
        });

        const usageTotalsPlan = yield* explain(
          sql,
          `SELECT run, model, input_tokens FROM collie_run_usage_totals WHERE run = ? ORDER BY model`,
          ["run-1"],
        );
        assertIndexed("RunRecords.usageTotals", usageTotalsPlan);

        const archivedPage = (where: string) => `
          SELECT archive.task, tasks.record, archive.archived_at, newest.run, newest.workflow,
            archive.ending, archive.mr, archive.archived_by,
            (SELECT count(*) FROM collie_runs WHERE task = archive.task) AS runs
          FROM collie_archive archive
          JOIN collie_tasks tasks ON tasks.id = archive.task
          LEFT JOIN collie_runs newest ON newest.run = (
            SELECT run FROM collie_runs WHERE task = archive.task
            ORDER BY admitted DESC, run DESC LIMIT 1
          )
          WHERE archive.archived_at IS NOT NULL
            AND (archive.archived_at, archive.task) < (?, ?) ${where}
          ORDER BY archive.archived_at DESC, archive.task DESC LIMIT 50`;
        const archivedPlan = yield* explain(sql, archivedPage(""), [1, "task-9"]);
        assertIndexed("Tasks.archived", archivedPlan, {
          requireSubstrings: ["collie_archive_archived"],
        });
        expect(Arr.join(archivedPlan, "\n")).not.toContain("TEMP B-TREE");
        const archivedInProjectPlan = yield* explain(
          sql,
          archivedPage("AND tasks.project_installation = ? AND tasks.project_id = ?"),
          [1, "task-9", "inst-1", "proj-1"],
        );
        assertIndexed("Tasks.archived(project)", archivedInProjectPlan);
        expect(Arr.join(archivedInProjectPlan, "\n")).not.toContain("TEMP B-TREE");
        const archivedSearchPlan = yield* explain(
          sql,
          archivedPage(
            `AND (json_extract(tasks.record, '$.label') LIKE ? ESCAPE '\\'
              OR archive.mr LIKE ? ESCAPE '\\' OR archive.ending LIKE ? ESCAPE '\\')`,
          ),
          [1, "task-9", "%refund%", "%refund%", "%refund%"],
        );
        assertIndexed("Tasks.archived(q)", archivedSearchPlan, {
          requireSubstrings: ["collie_archive_archived"],
        });
        expect(Arr.join(archivedSearchPlan, "\n")).not.toContain("TEMP B-TREE");

        const clusterPrunePlan = yield* explain(
          sql,
          `SELECT id FROM cluster_messages WHERE entity_id = ? AND processed = 1`,
          ["exec-1"],
        );
        assertIndexed("RunRecords.pruneClusterExecution", clusterPrunePlan, {
          requireSubstrings: ["cluster_messages_entity_id_idx"],
        });
        const unsortedPlan = yield* explain(
          sql,
          `SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
           WHERE collie_tasks.archived_at IS NULL AND project_id IS NULL
           ORDER BY created_at DESC`,
        );
        assertIndexed("Tasks.unsorted", unsortedPlan, { requireSubstrings: ["collie_tasks_live"] });

        const unsortedAmongPlan = yield* explain(
          sql,
          `SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
           WHERE id IN (?, ?) AND collie_tasks.archived_at IS NULL AND project_id IS NULL
           ORDER BY created_at DESC`,
          ["task-1", "task-2"],
        );
        assertIndexed("Tasks.unsortedAmong", unsortedAmongPlan, { allowTempOrder: true });

        const checkoutsPlan = yield* explain(
          sql,
          `SELECT task, run, json_extract(checkout, '$.cwd') AS cwd,
             json_extract(checkout, '$.worktree.path') AS worktree
           FROM collie_runs WHERE task IN (?, ?) AND json_valid(checkout)`,
          ["task-1", "task-2"],
        );
        assertIndexed("Tasks.checkouts", checkoutsPlan);

        const dismissedPlan = yield* explain(
          sql,
          `SELECT key FROM collie_suggestion_dismissals WHERE key IN (?, ?)`,
          ["repo:github.com/o/r", "linear:p"],
        );
        assertIndexed("Projects.dismissed", dismissedPlan);

        const intakePlan = yield* explain(
          sql,
          `SELECT issue, installation, task FROM collie_linear_intake
           WHERE workspace = ? AND seq = 1 AND issue IN (?, ?)`,
          ["workspace-1", "PAY-1", "PAY-2"],
        );
        assertIndexed("LinearIndex.tasksOfIssues", intakePlan);

        const guidanceWaitingPlan = yield* explain(
          sql,
          `SELECT project, count(*) AS waiting FROM collie_guidance_waiting GROUP BY project`,
        );
        assertIndexed("Proposals.guidanceWaiting", guidanceWaitingPlan, {
          requireSubstrings: ["collie_guidance_waiting_project"],
        });

        const pushesBeganPlan = yield* explain(
          sql,
          `SELECT created_at FROM collie_migrations WHERE migration_id = ?`,
          [PUSHES_MIGRATION_ID],
        );
        assertIndexed("Pushes.journalBegan", pushesBeganPlan);
      }).pipe(Effect.provide(full));
    }).pipe(Effect.scoped),
  ));

test("withHeldBatch caps PRAGMA data_version probes at <= 2 across many warm held reads", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-dv-budget-" });
      const rawSqlite = SqliteClient.layer({ filename: `${dir}/host.db` });
      let probes = 0;
      const counting: Statement.Transformer = (self) =>
        Effect.sync(() => {
          if (isVersionProbe(self)) {
            probes += 1;
          }
          return self;
        });
      const model = yield* makeRunModel(dir, "installation");
      const layer = runRecordsLayer.pipe(
        Layer.provideMerge(storeLayer(dir)),
        Layer.provideMerge(Layer.succeed(HeldRecords, model.heldRecords)),
        Layer.provideMerge(Layer.succeed(StoreWrites, model.wrote)),
        Layer.provideMerge(rawSqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const records = yield* RunRecords;
        const runs = ["run-a", "run-b", "run-c", "run-d", "run-e"];
        model.hold(new Set(runs));
        for (const run of runs) {
          yield* records.append(run, "steps.jsonl", ['{"kind":"enter"}']);
          yield* records.put(run, "intent.json", '{"version":1}');
        }
        yield* withHeldBatch(
          Effect.gen(function* () {
            for (const run of runs) {
              yield* records.lines(run, "steps.jsonl");
              yield* records.fact(run, "intent.json");
            }
          }),
        );
        probes = 0;
        yield* withHeldBatch(
          Effect.gen(function* () {
            for (const run of runs) {
              yield* records.lines(run, "steps.jsonl");
              yield* records.fact(run, "intent.json");
              yield* records.control("hold", run);
            }
            yield* records.linesOf(runs, "steps.jsonl");
            yield* records.factsOf(runs, "intent.json");
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, counting));
        expect(probes).toBeGreaterThanOrEqual(1);
        expect(probes).toBeLessThanOrEqual(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("a backlog read takes the Runs and the branch rows of all its Tasks in one statement each", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-backlog-reads-" });
      const layer = branchesLayer.pipe(
        Layer.provideMerge(storeLayer(dir)),
        Layer.provideMerge(SqliteClient.layer({ filename: `${dir}/host.db` })),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        assertIndexed(
          "Store.inTasks",
          yield* explain(
            sql,
            `SELECT run FROM collie_runs WHERE task IN (?, ?, ?) ORDER BY admitted, run`,
            ["task-1", "task-2", "task-3"],
          ),
          { allowTempOrder: true, requireSubstrings: ["collie_runs_task"] },
        );
        expect((yield* issued(store.inTasks(["task-1", "task-2", "task-3"]))).statements).toBe(1);
        expect(yield* issued(store.inTasks([]))).toMatchObject({ statements: 0 });
        expect((yield* issued(tasksMrs([[], [], []]))).statements).toBe(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("a Manager log page reads by act time through its index, claims are read in one statement, and a warm board reads no log", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-manager-log-reads-" });
      const layer = managerLogLayer.pipe(
        Layer.provideMerge(storeLayer(dir)),
        Layer.provideMerge(SqliteClient.layer({ filename: `${dir}/host.db` })),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const log = yield* ManagerLog;
        assertIndexed(
          "ManagerLog.page",
          yield* explain(
            sql,
            `SELECT seq, at, record FROM collie_manager_log WHERE project = ? AND (at, seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?`,
            ["p", "~", 10, 21],
          ),
          { requireSubstrings: ["collie_manager_log_at"] },
        );
        assertIndexed(
          "ManagerLog.put",
          yield* explain(
            sql,
            `SELECT seq, record FROM collie_manager_log WHERE project = ? AND request = ?`,
            ["p", "r"],
          ),
        );
        assertIndexed(
          "ManagerLog.claim",
          yield* explain(
            sql,
            `SELECT c.request, c.act, c.result, c.holder, p.result AS pending FROM collie_manager_claims c
             LEFT JOIN collie_manager_pending p USING (project, request, asker)
             WHERE c.project = ? AND c.asker = ? AND c.request IN (?, ?, ?)`,
            ["p", "manager:inst-1/p", "m-1:0", "m-1:1", "m-1:2"],
          ),
        );
        for (const at of [1, 2, 3]) {
          yield* log.put("p", `r-${at}`, {
            at: `2026-12-14T00:00:0${at}.000Z`,
            kind: "acted",
            evidence: [],
          });
        }
        const page = yield* issued(log.page("p", undefined, 2));
        expect(page.statements).toBe(2);
        expect(page.value).toMatchObject({ count: 3, next: "log-2", older: 1 });
        expect((yield* log.page("p", page.value.next, 2)).older).toBeUndefined();
        const warm = yield* issued(log.markers);
        expect(warm.statements).toBe(0);
        expect(warm.value.get("p")).toEqual({ latest: "log-3", count: 3, revision: 3 });

        yield* fs.writeFileString(`${dir}/installation`, "inst-1");
        const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
        const actor = {
          origin: "agent",
          requestId: "m-1",
          project: { installation: "inst-1", id: "p" },
          why: "Waiting on the API.",
        } as const;
        const asks = Arr.map(["run-1", "run-2", "run-3"], (run, index) => ({
          request: `m-1:${index}`,
          act: { kind: "hold", run } as const,
        }));
        const claimed = yield* issued(claimActs(actor, asks));
        expect(claimed.statements).toBe(2);
        const recorded = ({ request, act }: (typeof asks)[number]) =>
          logManagerAct(env, act, actor, request, { state: "applied", note: "held" });
        const one = yield* issued(recorded(asks[0]!));
        expect(one.statements).toBe(2);
        const rest = yield* issued(Effect.forEach(asks.slice(1), recorded));
        expect(rest.statements).toBe(2 * one.statements);
        const replayed = yield* issued(claimActs(actor, asks));
        expect(replayed.statements).toBe(1);
        expect(Arr.map(asks, ({ request }) => replayed.value?.claimed.get(request)?.state)).toEqual(
          ["done", "done", "done"],
        );
        expect((yield* log.markers).get("p")).toMatchObject({ count: 6 });
        const lost = { ...asks[0]!, request: "lost" };
        const pending = yield* claimActs(actor, [lost]);
        yield* sql`CREATE TRIGGER ignore_claim BEFORE UPDATE ON collie_manager_claims BEGIN SELECT RAISE(IGNORE); END`;
        const refused = yield* issued(Effect.exit(recorded(lost)));
        expect(refused.value._tag).toBe("Failure");
        expect(refused.statements).toBe(2);
        yield* pending!.release;
        yield* sql`DROP TRIGGER ignore_claim`;
        expect((yield* log.markers).get("p")?.count).toBe(6);
        const recovered = yield* issued(claimActs(actor, [lost]));
        expect(recovered.value?.claimed.get("lost")?.state).toBe("done");
        expect(recovered.statements).toBe(4);
        expect((yield* issued(claimActs(actor, [lost]))).statements).toBe(1);
        const hold = { ...asks[1]!, request: "hold-again" };
        const first = yield* claimActs(actor, [hold]);
        yield* logManagerAct(env, hold.act, actor, hold.request, { state: "failed", note: "busy" });
        yield* first!.release;
        const failed = Arr.filter(
          (yield* log.page("p", undefined, 20)).entries,
          (entry) => entry.receipt?.request === hold.request,
        )[0]!;
        expect(failed.receipt?.state).toBe("failed");
        const before = (yield* log.markers).get("p");
        const unused = yield* issued(claimActs(actor, [hold]));
        expect(unused.statements).toBe(2);
        expect((yield* issued(unused.value!.release)).statements).toBe(1);
        const retry = yield* claimActs(actor, [hold]);
        expect(retry?.claimed.get(hold.request)?.state).toBe("fresh");
        yield* sql`CREATE TRIGGER ignore_rewrite BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END`;
        const missed = yield* Effect.exit(recorded(hold));
        yield* retry!.release;
        expect(missed._tag).toBe("Failure");
        expect((yield* Effect.exit(claimActs(actor, [hold])))._tag).toBe("Failure");
        expect(yield* log.entry("p", failed.id)).toEqual(failed);
        expect((yield* log.markers).get("p")).toEqual(before);
        yield* sql`DROP TRIGGER ignore_rewrite`;
        const fixed = yield* issued(claimActs(actor, [hold]));
        expect(fixed.value?.claimed.get(hold.request)).toMatchObject({
          state: "done",
          result: { state: "applied" },
        });
        expect(fixed.statements).toBe(6);
        expect(yield* log.entry("p", failed.id)).toMatchObject({
          receipt: { state: "applied", note: "held" },
          undo: { label: "Lift the hold", action: { kind: "release", run: "run-2" } },
        });
        assertIndexed(
          "ManagerLog.rewrite",
          yield* explain(
            sql,
            `UPDATE collie_manager_log SET record = ?, revised = ? WHERE seq = ? AND project = ? RETURNING 1`,
            ["{}", 1, 1, "p"],
          ),
        );
        assertIndexed(
          "ManagerLog.releaseUnused",
          yield* explain(
            sql,
            `DELETE FROM collie_manager_claims WHERE project = ? AND asker = ? AND result IS NULL AND request IN (?, ?) RETURNING request`,
            ["p", "manager:inst-1/p", "m-1:0", "m-1:1"],
          ),
        );
        assertIndexed(
          "ManagerLog.releaseRetry",
          yield* explain(
            sql,
            `UPDATE collie_manager_claims SET holder = '' WHERE project = ? AND asker = ? AND request IN (?, ?) AND result IS NOT NULL RETURNING request`,
            ["p", "manager:inst-1/p", "m-1:0", "m-1:1"],
          ),
        );
        assertIndexed(
          "ManagerLog.record",
          yield* explain(
            sql,
            `UPDATE collie_manager_claims SET result = ?, holder = '' WHERE project = ? AND request = ? AND asker = ? AND result IS ? RETURNING 1`,
            ["{}", "p", "m-1:0", "manager:inst-1/p", null],
          ),
        );
        assertIndexed(
          "ManagerLog.pending",
          yield* explain(
            sql,
            `INSERT INTO collie_manager_pending (project, request, asker, result)
             SELECT project, request, asker, ? FROM collie_manager_claims
             WHERE project = ? AND request = ? AND asker = ? AND result IS ? RETURNING 1`,
            ["{}", "p", "m-1:0", "manager:inst-1/p", null],
          ),
        );
        assertIndexed(
          "ManagerLog.clearPending",
          yield* explain(
            sql,
            `DELETE FROM collie_manager_pending WHERE project = ? AND request = ? AND asker = ? RETURNING 1`,
            ["p", "m-1:0", "manager:inst-1/p"],
          ),
        );
        assertIndexed(
          "ManagerLog.pendingUndo",
          yield* explain(
            sql,
            `SELECT undone FROM collie_manager_pending_undos WHERE project = ? AND entry = ?`,
            ["p", "log-1"],
          ),
        );
        assertIndexed(
          "ManagerLog.clearPendingUndo",
          yield* explain(
            sql,
            `DELETE FROM collie_manager_pending_undos WHERE project = ? AND entry = ? RETURNING 1`,
            ["p", "log-1"],
          ),
        );
        const pendingUndoDdl = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'collie_manager_pending_undos'
        `;
        expect(pendingUndoDdl[0]?.sql).toBeDefined();
        expect(pendingUndoDdl[0]?.sql).not.toContain("WITHOUT ROWID");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("Tasks filed back together are read and written in one statement each, and none is written unless all are", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-file-back-" });
      yield* fs.writeFileString(`${dir}/installation`, "inst-1");
      const layer = Layer.mergeAll(tasksLayer, projectsLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provide(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* Tasks;
        const books = { installation: "inst-1", id: "project-books" };
        const payments = { installation: "inst-1", id: "project-payments" };
        assertIndexed(
          "Tasks.getMany",
          yield* explain(
            sql,
            `SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id WHERE id IN (?, ?, ?)`,
            ["task-1", "task-2", "task-3"],
          ),
        );
        const ids = ["task-1", "task-2", "task-3"];
        for (const id of ids) {
          yield* writeTask({
            id,
            workspace: null,
            label: id,
            cwd: "/project",
            herd: null,
            created_at: "2026-12-14T08:00:00Z",
            project: books,
            membership_seq: 2,
          });
        }
        yield* writeProject({
          id: payments.id,
          name: "Payments",
          created_at: "2026-12-14T08:00:00Z",
        });
        const where = Effect.map(
          tasks.getMany(ids),
          Arr.map((task) => task.project?.id),
        );
        const stale = yield* issued(
          tasks.fileTogether(
            Arr.map(ids, (id, at) => ({ id, project: payments, expected: at === 2 ? 1 : 2 })),
          ),
        );
        expect(stale.value).toMatchObject({
          written: false,
          filed: [{ task: "task-3", result: "stale" }],
        });
        yield* sql`
          CREATE TRIGGER refuse_second BEFORE UPDATE ON collie_tasks WHEN NEW.id = 'task-2'
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `;
        const refused = yield* Effect.exit(
          tasks.fileTogether(Arr.map(ids, (id) => ({ id, project: payments, expected: 2 }))),
        );
        expect(refused._tag).toBe("Failure");
        expect(yield* where).toEqual([books.id, books.id, books.id]);
        yield* sql`DROP TRIGGER refuse_second`;
        const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
        const undone = yield* issued(
          applyInverse(
            env,
            {
              kind: "task_file",
              filings: Arr.map(ids, (task) => ({ task, project: payments, expected: 2 })),
            },
            undefined,
            { origin: "desktop", requestId: "u-1" },
          ),
        );
        expect(undone.value).toMatchObject({ state: "applied", note: "3 filed back" });
        expect(stale.statements).toBe(1);
        expect(undone.statements).toBe(3);
        expect(yield* where).toEqual([payments.id, payments.id, payments.id]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("collie_release_claims lookups use indexed plans without table scans", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = storeLayer().pipe(
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provide(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        assertIndexed(
          "Store.releaseClaims",
          yield* explain(
            sql,
            `SELECT mr, project, task, request, run_id, policy, created_at FROM collie_release_claims WHERE mr IN (?, ?)`,
            ["gitlab.example.com/mk/app!1", "gitlab.example.com/mk/app!2"],
          ),
        );
        assertIndexed(
          "Store.releaseClaimsByRun",
          yield* explain(
            sql,
            `SELECT mr, project, task, request, run_id, policy, created_at FROM collie_release_claims WHERE run_id = ?`,
            ["run-1"],
          ),
        );
        assertIndexed(
          "Store.pendingReleaseClaims",
          yield* explain(
            sql,
            `SELECT mr, project, task, request, run_id, policy, created_at FROM collie_release_claims WHERE run_id IS NULL`,
            [],
          ),
        );
        yield* store.claimRelease([
          {
            mr: "gitlab.example.com/mk/app!1",
            project: "project-1",
            task: "task-1",
            request: "auto-release:task-1:gitlab.example.com/mk/app!1",
            run_id: null,
            policy: "automatic",
            created_at: "2026-12-16T00:00:00Z",
          },
          {
            mr: "gitlab.example.com/mk/app!2",
            project: "project-1",
            task: "task-1",
            request: "auto-release:task-1:gitlab.example.com/mk/app!1",
            run_id: null,
            policy: "automatic",
            created_at: "2026-12-16T00:00:00Z",
          },
        ]);
        const pendingCount = yield* issued(store.pendingReleaseClaims);
        expect(pendingCount.value.length).toBe(2);
        expect(pendingCount.statements).toBe(1);
        const batchCount = yield* issued(
          store.releaseClaims(["gitlab.example.com/mk/app!1", "gitlab.example.com/mk/app!2"]),
        );
        expect(batchCount.value.length).toBe(2);
        expect(batchCount.statements).toBe(1);
        const bindCount = yield* issued(
          store.bindReleaseClaim("auto-release:task-1:gitlab.example.com/mk/app!1", "run-1"),
        );
        expect(bindCount.statements).toBe(1);
        const byRunCount = yield* issued(store.releaseClaimsByRun("run-1"));
        expect(byRunCount.value.length).toBe(2);
        expect(byRunCount.statements).toBe(1);
        assertIndexed(
          "Store.bindReleaseClaim",
          yield* explain(
            sql,
            `UPDATE collie_release_claims SET run_id = ? WHERE request = ? AND run_id IS NULL`,
            ["run-1", "auto-release:task-1:mr-1"],
          ),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("collie_threads and collie_thread_messages hot queries use indexed plans without scans or TEMP B-TREE", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = storeLayer().pipe(
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provide(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assertIndexed(
          "Threads.openByStatus",
          yield* explain(
            sql,
            `SELECT id, task, project, subject, status, delivery_state, owner, requester_origin, requester_name, requester_run, requester_agent, waiting_run, waiting_agent, turn_count, hop_count, last_seq, created_at, updated_at
             FROM collie_threads
             WHERE status = ? AND last_seq > ?
             ORDER BY last_seq ASC, id ASC
             LIMIT ?`,
            ["open", 0, 50],
          ),
          { requireSubstrings: ["collie_threads_status_last_seq"] },
        );
        assertIndexed(
          "Threads.byTaskAndStatus",
          yield* explain(
            sql,
            `SELECT id, task, project, subject, status, delivery_state, owner, requester_origin, requester_name, requester_run, requester_agent, waiting_run, waiting_agent, turn_count, hop_count, last_seq, created_at, updated_at
             FROM collie_threads
             WHERE task = ? AND status = ? AND last_seq > ?
             ORDER BY last_seq ASC
             LIMIT ?`,
            ["task-1", "waiting", 0, 50],
          ),
          { requireSubstrings: ["collie_threads_task_status"] },
        );
        assertIndexed(
          "Threads.byProjectAndStatus",
          yield* explain(
            sql,
            `SELECT id, task, project, subject, status, delivery_state, owner, requester_origin, requester_name, requester_run, requester_agent, waiting_run, waiting_agent, turn_count, hop_count, last_seq, created_at, updated_at
             FROM collie_threads
             WHERE project = ? AND status = ? AND last_seq > ?
             ORDER BY last_seq ASC
             LIMIT ?`,
            ["project-1", "open", 0, 50],
          ),
          { requireSubstrings: ["collie_threads_project_status"] },
        );
        assertIndexed(
          "Threads.deltaByLastSeq",
          yield* explain(
            sql,
            `SELECT id, task, project, subject, status, delivery_state, owner, requester_origin, requester_name, requester_run, requester_agent, waiting_run, waiting_agent, turn_count, hop_count, last_seq, created_at, updated_at
             FROM collie_threads
             WHERE last_seq > ?
             ORDER BY last_seq ASC, id ASC
             LIMIT ?`,
            [10, 50],
          ),
          { requireSubstrings: ["collie_threads_last_seq"] },
        );
        assertIndexed(
          "Threads.boardWaits",
          yield* explain(
            sql,
            `SELECT task, owner, owner_rung
             FROM collie_threads
             WHERE status IN ('open', 'waiting', 'escalated') AND task IS NOT NULL`,
          ),
          { requireSubstrings: ["collie_threads_status_last_seq"] },
        );
        assertIndexed(
          "Threads.waitingByRunAgent",
          yield* explain(
            sql,
            `SELECT id, owner FROM collie_threads WHERE waiting_run = ? AND waiting_agent = ? LIMIT 1`,
            ["run-1", "run-1-build-r1"],
          ),
          { requireSubstrings: ["collie_threads_waiting_run"] },
        );
        assertIndexed(
          "ThreadMessages.batchedDelta",
          yield* explain(
            sql,
            `SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent, to_target, body, request, decision, spec_revision, at
             FROM collie_thread_messages
             WHERE thread IN (?, ?) AND seq > ?
             ORDER BY thread ASC, seq ASC`,
            ["thread-1", "thread-2", 5],
          ),
          { requireSubstrings: ["collie_thread_messages_thread_seq"] },
        );
        assertIndexed(
          "ThreadMessages.byRequest",
          yield* explain(
            sql,
            `SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent, to_target, body, request, decision, spec_revision, at
             FROM collie_thread_messages
             WHERE request = ? AND kind = 'ask' AND from_origin = ? AND from_name = ? AND from_run IS ? AND from_agent IS ?
             LIMIT 1`,
            ["req-1", "agent", "a1", "run-1", "a1"],
          ),
          { requireSubstrings: ["collie_thread_messages_request"] },
        );
        assertIndexed(
          "Threads.nextSeq",
          yield* explain(
            sql,
            `SELECT COALESCE(MAX(last_seq), 0) + 1 AS next_seq FROM collie_threads`,
          ),
          { requireSubstrings: ["collie_threads_last_seq"] },
        );
        assertIndexed(
          "Threads.byOwnerAgentIdle",
          yield* explain(
            sql,
            `SELECT id, updated_at FROM collie_threads
             WHERE owner_agent = ? AND delivery_state = 'delivered' AND status IN ('open', 'waiting', 'escalated')
             ORDER BY updated_at ASC`,
            ["task-1-chat"],
          ),
          {
            allowTempOrder: true,
            requireSubstrings: ["collie_threads_owner_agent_delivery"],
          },
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("Collaboration.threads reads multiple threads and incremental deltas with batched SQL statements", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer = {
        deliver: (opts: { readonly target: string }) =>
          Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(runRecordsLayer),
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const first = yield* collab.ask(
          { to: "run:run-2", question: "Q1", task: "task-1", waitSeconds: 0 },
          { request: "qp-1", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );
        yield* collab.ask(
          { to: "run:run-3", question: "Q2", task: "task-1", waitSeconds: 0 },
          { request: "qp-2", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );
        yield* collab.ask(
          { to: "run:run-4", question: "Q3", task: "task-1", waitSeconds: 0 },
          { request: "qp-3", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );

        const initial = yield* issued(collab.threads({ task: "task-1", status: ["waiting"] }));
        expect(initial.value.threads).toHaveLength(3);
        expect(initial.statements).toBe(2);

        const cursor = initial.value.lastSeq;
        yield* collab.reply(
          { thread: first.thread, answer: "A1" },
          { request: "qp-4", actor: { origin: "agent", name: "a2", run: "run-2", agent: "a2" } },
        );

        const delta = yield* issued(collab.threads({ lastSeq: cursor }));
        expect(delta.value.threads).toHaveLength(1);
        expect(delta.value.threads[0]!.messages).toHaveLength(1);
        expect(delta.statements).toBe(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("collie_task_room_events and Collaboration.taskRoom use indexed plans and batched SQL without N+1", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const deliverer = {
        deliver: (opts: { readonly target: string }) =>
          Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const base = Layer.mergeAll(runRecordsLayer, taskContextLayer).pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(sqlite),
        Layer.provide(Reactivity.layer),
      );
      const layer = collaborationLayer(deliverer).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const collab = yield* Collaboration;

        assertIndexed(
          "TaskRoom.eventsByTaskSeq",
          yield* explain(
            sql,
            `SELECT seq, task, kind, ref_id, ref_seq, at
             FROM collie_task_room_events
             WHERE task = ? AND seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
            ["task-tr", 0, 100],
          ),
          { requireSubstrings: ["collie_task_room_events_task_seq"] },
        );
        assertIndexed(
          "TaskRoom.threadsBatched",
          yield* explain(
            sql,
            `SELECT id, task, project, subject, status, delivery_state, owner,
                    owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                    requester_origin, requester_name, requester_run, requester_agent,
                    waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                    created_at, updated_at
             FROM collie_threads
             WHERE id IN (?, ?)`,
            ["thread-1", "thread-2"],
          ),
        );
        assertIndexed(
          "TaskRoom.messagesBatched",
          yield* explain(
            sql,
            `SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                    to_target, body, request, decision, spec_revision, at
             FROM collie_thread_messages
             WHERE seq IN (?, ?)`,
            [1, 2],
          ),
        );
        assertIndexed(
          "TaskRoom.postsBatched",
          yield* explain(
            sql,
            `SELECT seq, record
             FROM collie_task_posts
             WHERE task = ? AND seq IN (?, ?)`,
            ["task-tr", 1, 2],
          ),
        );
        assertIndexed(
          "TaskRoom.specsBatched",
          yield* explain(
            sql,
            `SELECT revision, record
             FROM collie_task_specs
             WHERE task = ? AND revision IN (?, ?)`,
            ["task-tr", 1, 2],
          ),
        );

        const task = "task-tr";
        yield* appendEvent({
          task,
          id: "run:run-1",
          kind: "run_started",
          text: "Run run-1 started",
          source: { kind: "run", run: "run-1" },
        });
        yield* appendEvent({
          task,
          id: "run:run-2",
          kind: "run_started",
          text: "Run run-2 started",
          source: { kind: "run", run: "run-2" },
        });
        yield* editSpec({
          task,
          text: "# Spec\n\n## Tickets\n\n### 01: One\n**Repo:** .\n**Domain:** backend\n- [ ] One",
          actor: "planner",
          expected: 0,
        });
        const t1 = yield* collab.ask(
          { to: "run:run-2", question: "Q1", task, waitSeconds: 0 },
          { request: "tr-qp-1", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );
        const t2 = yield* collab.ask(
          { to: "run:run-2", question: "Q2", task, waitSeconds: 0 },
          { request: "tr-qp-2", actor: { origin: "agent", name: "a1", run: "run-1", agent: "a1" } },
        );
        yield* collab.reply(
          {
            thread: t1.thread,
            answer: "A1",
            decision: "Decision 1",
            spec_revision: {
              text: "# Spec\n\n## Tickets\n\n### 01: One\n**Repo:** .\n**Domain:** backend\n- [ ] One v2",
              expected: 1,
            },
          },
          { request: "tr-qp-3", actor: { origin: "agent", name: "a2", run: "run-2", agent: "a2" } },
        );
        yield* collab.reply(
          { thread: t2.thread, answer: "A2", decision: "Decision 2" },
          { request: "tr-qp-4", actor: { origin: "agent", name: "a2", run: "run-2", agent: "a2" } },
        );

        const full = yield* issued(collab.taskRoom({ task, lastSeq: 0 }));
        expect(full.value.entries.length).toBe(10);
        expect(full.statements).toBe(5);

        const empty = yield* issued(collab.taskRoom({ task, lastSeq: full.value.lastSeq }));
        expect(empty.value.entries).toHaveLength(0);
        expect(empty.statements).toBe(1);

        const opened = yield* issued(Stream.runHead(collab.taskRoomFeed({ task })));
        expect(Option.getOrThrow(opened.value).entries).toHaveLength(10);
        expect(opened.statements).toBe(5);

        const paged = yield* issued(Stream.runHead(collab.taskRoomFeed({ task, limit: 4 })));
        expect(Option.getOrThrow(paged.value).entries).toHaveLength(10);
        expect(paged.statements).toBe(14);

        const waits = yield* issued(threadWaits);
        expect(waits.statements).toBe(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("collie_thread_outbox and collie_thread_routes hot queries use indexed plans without scans or TEMP B-TREE", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const layer = storeLayer().pipe(Layer.provideMerge(sqlite), Layer.provide(Reactivity.layer));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assertIndexed(
          "ThreadOutbox.pendingForPeer",
          yield* explain(
            sql,
            `SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                    sender_origin, sender_run, sender_agent, payload, status, attempts,
                    next_attempt_at, last_error, created_at, updated_at
             FROM collie_thread_outbox
             WHERE status = 'pending' AND peer_installation = ?
             ORDER BY seq ASC`,
            ["inst-b"],
          ),
          { requireSubstrings: ["collie_thread_outbox_status_peer_seq"] },
        );
        assertIndexed(
          "ThreadOutbox.duePending",
          yield* explain(
            sql,
            `SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                    sender_origin, sender_run, sender_agent, payload, status, attempts,
                    next_attempt_at, last_error, created_at, updated_at
             FROM collie_thread_outbox
             WHERE status = 'pending' AND next_attempt_at <= ?
             ORDER BY next_attempt_at ASC, seq ASC`,
            ["2026-12-18T00:00:00.000Z"],
          ),
          { requireSubstrings: ["collie_thread_outbox_status_next_seq"] },
        );
        assertIndexed(
          "ThreadOutbox.nextWaitMs",
          yield* explain(
            sql,
            `SELECT next_attempt_at
             FROM collie_thread_outbox
             WHERE status = 'pending'
             ORDER BY next_attempt_at ASC, seq ASC
             LIMIT 1`,
            [],
          ),
          { requireSubstrings: ["collie_thread_outbox_status_next_seq"] },
        );
        assertIndexed(
          "ThreadOutbox.byRequest",
          yield* explain(sql, `SELECT seq FROM collie_thread_outbox WHERE request = ? LIMIT 1`, [
            "req-1",
          ]),
        );
        assertIndexed(
          "ThreadRoutes.lookup",
          yield* explain(
            sql,
            `SELECT peer_installation, peer_name
             FROM collie_thread_routes
             WHERE kind = ? AND target_id = ?
             LIMIT 1`,
            ["task", "task-1"],
          ),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("delegation reconciliation and depth queries use indexed plans with O(1) statement counts", () =>
  runEffect(
    Effect.gen(function* () {
      const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
      const layer = storeLayer().pipe(Layer.provideMerge(sqlite), Layer.provide(Reactivity.layer));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assertIndexed(
          "Delegation.stoppedRunIds",
          yield* explain(
            sql,
            `SELECT run
             FROM collie_controls
             WHERE control = 'stop'
               AND run IN (?, ?, ?, ?)
               AND key = ''`,
            ["run-p1", "run-p2", "run-p3", "run-p4"],
          ),
          { requireSubstrings: ["collie_controls"] },
        );
        assertIndexed(
          "Delegation.helperChainDepth",
          yield* explain(
            sql,
            `WITH RECURSIVE chain(run, workflow, parent, depth) AS (
               SELECT run, workflow, parent, 0
               FROM collie_runs
               WHERE run = ?
               UNION ALL
               SELECT r.run, r.workflow, r.parent, c.depth + 1
               FROM collie_runs r
               JOIN chain c ON r.run = c.parent
               WHERE c.depth < 16
             )
             SELECT COUNT(*) AS helper_depth
             FROM chain
             WHERE workflow = 'helper'`,
            ["run-h2"],
          ),
          { allowScanTables: ["chain", "c"], requireSubstrings: ["collie_runs"] },
        );
        assertIndexed(
          "Delegation.requestLookup",
          yield* explain(
            sql,
            `SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                    to_target, body, request, decision, spec_revision, at
             FROM collie_thread_messages
             WHERE request = ? AND request IS NOT NULL
             LIMIT 1`,
            ["req-del-1"],
          ),
          { requireSubstrings: ["collie_thread_messages_request"] },
        );

        const now = "2026-12-19T00:00:00.000Z";
        yield* sql`
          INSERT INTO collie_runs (run, request, workflow, project, input, generation, execution, admitted, task, parent)
          VALUES
            (${"run-root"}, ${"req-root"}, ${"implement"}, ${"/p"}, ${"{}"}, ${"g"}, ${"e"}, ${now}, ${"task-1"}, ${null}),
            (${"run-h1"}, ${"req-h1"}, ${"helper"}, ${"/p"}, ${"{}"}, ${"g"}, ${"e"}, ${now}, ${"task-1"}, ${"run-root"}),
            (${"run-h2"}, ${"req-h2"}, ${"helper"}, ${"/p"}, ${"{}"}, ${"g"}, ${"e"}, ${now}, ${"task-1"}, ${"run-h1"})
        `;
        yield* sql`
          INSERT INTO collie_controls (control, run, key, data)
          VALUES (${"stop"}, ${"run-p2"}, ${""}, ${"{}"})
        `;

        const stopped = yield* issued(stoppedRunIds(["run-p1", "run-p2", "run-p3", "run-p4"]));
        expect(stopped.statements).toBe(1);
        expect([...stopped.value]).toEqual(["run-p2"]);

        const depth = yield* issued(helperChainDepth("run-h2"));
        expect(depth.statements).toBe(1);
        expect(depth.value).toBe(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));
