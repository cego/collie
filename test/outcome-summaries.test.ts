import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Str from "effect/String";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { agentsLayer } from "../src/agents";
import { encodeBlob } from "../src/blob-codec";
import { cardRowsLayer } from "../src/card-rows";
import { evidenceDir, foundationLayer, Registry, registryLayer } from "../src/engine";
import type { HostServices } from "../src/engine";
import { Herdr } from "../src/herdr";
import { stringifyJson } from "../src/json";
import { readLaunches, recordLaunch, reviewerRoundIn } from "../src/launches";
import type { Launched, Launches } from "../src/launches";
import { metricsOf, readMetrics } from "../src/metrics";
import { outcomeRecordsOf } from "../src/outcomes";
import type { OutcomeRecords } from "../src/outcomes";
import { computeSummaries, readReport } from "../src/outcome-summaries";
import { reportOf } from "../src/report";
import type { Recorded } from "../src/report";
import {
  DISPOSITION_JOURNAL,
  METRICS_JOURNAL,
  RunRecords,
  STEPS,
  VERIFICATIONS_JOURNAL,
} from "../src/run-records";
import { Deliveries } from "../src/steering";
import { Store } from "../src/store";
import { fastForward, runEffect } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { issued } from "./support/records";
import { Rig } from "./support/recorder";

const ROOT = new URL("../", import.meta.url).pathname;

const reviewerLaunch = (runId: string, operation: string, extra: Partial<Launched> = {}) => {
  const returned: Launched = {
    agent: `${runId}-${operation}-r1`,
    output: `/tmp/${runId}/${operation}.out`,
    reused: false,
    runId,
    operation,
    role: "reviewer",
    workflow: "implement",
    harness: "claude",
    ...extra,
  };
  return returned;
};

const seedHistoricalRun = (
  sql: SqlClient.SqlClient,
  opts: {
    readonly runId: string;
    readonly admitted: string;
    readonly project: string;
    readonly workflow?: string;
    readonly status?: "complete" | "failed";
    readonly goal?: string;
  },
) =>
  Effect.gen(function* () {
    const workflow = opts.workflow ?? "implement";
    const status = opts.status ?? "complete";
    const task = `task-${opts.runId}`;
    yield* sql`
      INSERT INTO collie_runs (
        run, execution, request, generation, workflow, project, task, parent,
        input, admitted, accepted, checkout, placing, provenance, options
      ) VALUES (
        ${opts.runId}, ${`exec-${opts.runId}`}, ${`req-${opts.runId}`}, ${`gen-${workflow}`},
        ${workflow}, ${opts.project}, ${task}, NULL,
        ${stringifyJson({ goal: opts.goal ?? "Ship it. Closes #42" })},
        ${opts.admitted}, ${opts.admitted}, ${opts.project},
        '{}', '{}', '{}'
      )
    `;
    yield* sql`
      INSERT INTO collie_archive (task, archived_at, ending)
      VALUES (${task}, 1790000000000, ${status === "failed" ? "failed" : "done"})
    `;
    yield* sql`
      INSERT INTO collie_run_facts (run, name, data)
      VALUES (${opts.runId}, 'terminal.json', ${stringifyJson(
        status === "failed"
          ? { status: "failed", reason: "boom", entry: "" }
          : { status: "complete", value: "shipped" },
      )})
    `;
    yield* sql`
      INSERT INTO collie_run_facts (run, name, data)
      VALUES (${opts.runId}, 'merge-request', ${`https://github.com/cego/collie/pull/77`})
    `;
    yield* sql`
      INSERT INTO collie_decisions (
        run, decision, prompt, options, asked, answer, answered, request
      ) VALUES (
        ${opts.runId}, 'go-1', 'Proceed?', '["yes","no"]',
        ${opts.admitted}, 'yes', ${opts.admitted}, ${`ans-${opts.runId}`}
      )
    `;
    const dispLine = stringifyJson({
      at: opts.admitted,
      kind: "merged",
      by: "human",
      ref: "https://github.com/cego/collie/pull/77",
      note: null,
    });
    yield* sql`
      INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
      VALUES (${opts.runId}, ${DISPOSITION_JOURNAL}, 0, 'merged', NULL, ${dispLine})
    `;
    yield* sql`
      INSERT INTO collie_run_disposition_latest (run, seq, line)
      VALUES (${opts.runId}, 0, ${dispLine})
    `;
    yield* sql`
      INSERT INTO collie_launches (run, stem, record, ordered, ordered_at)
      VALUES (
        ${opts.runId},
        'review-1',
        ${stringifyJson(reviewerLaunch(opts.runId, "review-1", { workflow, round: 2, of: 3 }))},
        0,
        1790000001000
      )
    `;
    const opLine = stringifyJson({
      at: opts.admitted,
      operation: "steer",
      request: `st-${opts.runId}`,
      actor: { origin: "desktop", requestId: `st-${opts.runId}` },
      result: "ok",
    });
    yield* sql`
      INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
      VALUES (${opts.runId}, 'operations.jsonl', 0, NULL, NULL, '')
    `;
    yield* sql`
      INSERT INTO collie_run_blobs (run, journal, seq, body)
      VALUES (${opts.runId}, 'operations.jsonl', 0, ${encodeBlob(opLine)})
    `;
    const brief = {
      id: `v-${opts.runId}-0`,
      run: opts.runId,
      at: opts.admitted,
      name: "bun",
      executable: "/usr/bin/bun",
      argv: ["test"],
      cwd: opts.project,
      start: { head_sha: "abc", fingerprint: "fp" },
      end: { head_sha: "abc", fingerprint: "fp" },
      exit: 0,
      result: "pass",
      seconds: 1,
      by: "collie",
    };
    yield* sql`
      INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
      VALUES (${opts.runId}, ${VERIFICATIONS_JOURNAL}, 0, 'pass', 'bun', ${stringifyJson(brief)})
    `;
    yield* sql`
      INSERT INTO collie_run_blobs (run, journal, seq, body)
      VALUES (${opts.runId}, ${VERIFICATIONS_JOURNAL}, 0, ${encodeBlob(stringifyJson({ stdout: Str.repeat(500)("x"), stderr: "" }))})
    `;
    const enterLine = stringifyJson({
      at: "2026-12-10T00:02:00.000Z",
      kind: "enter",
      key: "build",
      step: {
        id: "build",
        title: "Build",
        description: "Build",
        kind: "agent",
        role: "builder",
        produces: null,
      },
      place: null,
    });
    yield* sql`
      INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
      VALUES (${opts.runId}, ${STEPS}, 0, 'enter', NULL, ${enterLine})
    `;
    const metrics = [
      { at: "2026-12-10T00:00:30.000Z", kind: "context", subject: "b-1", value: 64_000, note: "" },
      {
        at: "2026-12-10T00:00:40.000Z",
        kind: "verification",
        subject: "v-0",
        value: 1,
        note: "pass",
      },
      {
        at: "2026-12-10T00:01:00.000Z",
        kind: "halt",
        subject: "build",
        value: 0,
        note: "waiting on check",
        cause: "ci-job-absent",
        park: "p-1",
      },
      {
        at: "2026-12-10T00:01:30.000Z",
        kind: "recovery",
        subject: "build",
        value: 30_000,
        note: "",
        cause: "ci-job-absent",
        action: "resumed",
        outcome: "resumed",
        recoveryId: "rec-1",
        park: "p-1",
        since: "2026-12-10T00:01:00.000Z",
      },
    ];
    for (let seq = 0; seq < metrics.length; seq++) {
      yield* sql`
        INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
        VALUES (${opts.runId}, ${METRICS_JOURNAL}, ${seq}, ${metrics[seq]!.kind}, NULL, ${stringifyJson(metrics[seq]!)})
      `;
    }
  });

type RegistryServices =
  | Registry
  | Store
  | RunRecords
  | Launches
  | Deliveries
  | SqlClient.SqlClient
  | FileSystem.FileSystem
  | HostServices;

const bootRegistry = <A, E>(
  rig: Rig,
  body: (ctx: {
    readonly rig: Rig;
    readonly polls: Map<string, number>;
    readonly promptReads: Array<string>;
  }) => Effect.Effect<A, E, RegistryServices>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const env = rig.pluginEnv({ COLLIE_ROOT: ROOT });
      const polls = new Map<string, number>();
      const promptReads: Array<string> = [];
      const spyFs = FileSystem.makeNoop({
        ...realFs,
        readFileString: (filePath, encoding) =>
          Effect.suspend(() => {
            if (Str.endsWith(".prompt.md")(filePath)) {
              promptReads.push(filePath);
            }
            return realFs.readFileString(filePath, encoding);
          }),
      });
      const countedEngine = Layer.effect(WorkflowEngine.WorkflowEngine)(
        Effect.map(WorkflowEngine.WorkflowEngine, (engine) => {
          const poll: typeof engine.poll = (workflow, execution) => {
            polls.set(execution, (polls.get(execution) ?? 0) + 1);
            return engine.poll(workflow, execution);
          };
          return { ...engine, poll };
        }),
      );
      const layer = registryLayer(env.stateDir, {
        placing: { herdr: new Herdr(env), env },
      }).pipe(
        Layer.provideMerge(countedEngine),
        Layer.provideMerge(
          agentsLayer({
            dir: env.stateDir,
            env,
            herdr: new Herdr(env),
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(cardRowsLayer),
        Layer.provideMerge(foundationLayer({ dir: env.stateDir, userDir: rig.userDir })),
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, spyFs)),
      );
      return yield* body({ rig, polls, promptReads }).pipe(Effect.provide(layer));
    }),
  );

const withRegistry = <A, E>(
  body: (ctx: {
    readonly rig: Rig;
    readonly polls: Map<string, number>;
    readonly promptReads: Array<string>;
  }) => Effect.Effect<A, E, RegistryServices>,
) =>
  runEffect(
    fastForward(
      Effect.scoped(
        Effect.gen(function* () {
          const rig = yield* Rig.make();
          yield* Effect.addFinalizer(() => rig.close().pipe(Effect.ignore));
          const realFs = yield* FileSystem.FileSystem;
          yield* realFs.makeDirectory(rig.projectDir, { recursive: true });
          yield* installFakeSkills(rig.root);
          return yield* bootRegistry(rig, body);
        }),
      ),
    ),
  );

test("outcomeRecordsOf uses launch-time reviewer rounds with zero .prompt.md reads and falls back only for legacy launches", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const stateDir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-rounds-" });
      const promptReads: Array<string> = [];
      const spyFs = FileSystem.makeNoop({
        ...realFs,
        readFileString: (filePath, encoding) =>
          Effect.suspend(() => {
            if (Str.endsWith(".prompt.md")(filePath)) {
              promptReads.push(filePath);
            }
            return realFs.readFileString(filePath, encoding);
          }),
      });

      expect(reviewerRoundIn("Header\nIteration 2 of at most 4.\nBody")).toEqual({
        round: 2,
        of: 4,
      });
      expect(reviewerRoundIn("Plain review prompt without iteration marker.")).toBeNull();

      yield* recordLaunch(reviewerLaunch("r-captured", "review-1", { round: 1, of: 4 }));
      yield* recordLaunch(reviewerLaunch("r-captured", "review-2", { round: 2, of: 4 }));
      yield* recordLaunch(reviewerLaunch("r-captured", "review-plain", { round: null, of: null }));

      const stored = yield* readLaunches("r-captured");
      expect(
        Arr.map(stored, (one) => ({ op: one.operation, round: one.round, of: one.of })),
      ).toEqual([
        { op: "review-1", round: 1, of: 4 },
        { op: "review-2", round: 2, of: 4 },
        { op: "review-plain", round: null, of: null },
      ]);

      const captured = yield* outcomeRecordsOf(stateDir, "r-captured").pipe(
        Effect.provideService(FileSystem.FileSystem, spyFs),
      );
      expect(promptReads).toEqual([]);
      expect(captured.rounds).toEqual([
        { round: 1, of: 4 },
        { round: 2, of: 4 },
      ]);

      yield* realFs.makeDirectory(`${stateDir}/agents/r-legacy`, { recursive: true });
      yield* realFs.writeFileString(
        `${stateDir}/agents/r-legacy/review-1.prompt.md`,
        "Iteration 3 of at most 5.",
      );
      yield* recordLaunch(reviewerLaunch("r-legacy", "review-1"));

      const legacy = yield* outcomeRecordsOf(stateDir, "r-legacy").pipe(
        Effect.provideService(FileSystem.FileSystem, spyFs),
      );
      expect(promptReads).toEqual([`${stateDir}/agents/r-legacy/review-1.prompt.md`]);
      expect(legacy.rounds).toEqual([{ round: 3, of: 5 }]);
    }),
  ));

test("Registry.report matches live reportOf across settled, backfilled historical, and live Runs with zero engine.poll on settled History Runs and zero .prompt.md reads", () =>
  withRegistry(({ rig, polls, promptReads }) =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      const stateDir = rig.pluginEnv({ COLLIE_ROOT: ROOT }).stateDir;

      const hello = yield* registry.load(`${fixtures}/hello.workflow.ts`);
      const asks = yield* registry.load(`${fixtures}/asks.workflow.ts`);

      const settledStart = yield* registry.start({
        generation: hello,
        request: "req-settled",
        project: rig.projectDir,
        input: { name: "world" },
        task: "task-settled",
      });
      yield* until(
        () => registry.view(settledStart.runId),
        (view) => view?.status.status === "complete",
      );
      const [settledSummary] = yield* sql<{ readonly run: string; readonly dirty: number }>`
        SELECT run, dirty FROM collie_run_outcome_summaries WHERE run = ${settledStart.runId}
      `;
      expect(settledSummary).toEqual({ run: settledStart.runId, dirty: 0 });
      yield* sql`
        INSERT INTO collie_archive (task, archived_at, ending)
        VALUES ('task-settled', 1790000000000, 'done')
        ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at, ending = excluded.ending
      `;

      const liveStart = yield* registry.start({
        generation: asks,
        request: "req-live",
        project: rig.projectDir,
        input: { goal: "live goal" },
        task: "task-live",
      });
      yield* until(
        () => registry.view(liveStart.runId),
        (view) => view?.status.status === "suspended" && view.waiting.length === 1,
      );

      yield* seedHistoricalRun(sql, {
        runId: "run-hist-old",
        admitted: "2026-12-01T10:00:00.000Z",
        project: rig.projectDir,
        status: "failed",
        goal: "Old failure. Closes #10",
      });
      yield* seedHistoricalRun(sql, {
        runId: "run-hist-recent",
        admitted: "2026-12-10T00:00:00.000Z",
        project: rig.projectDir,
        status: "complete",
        goal: "Recent win. Closes #42",
      });

      const settledRow = yield* store.run(settledStart.runId);
      polls.clear();
      promptReads.length = 0;

      const allReport = yield* registry.report(null);
      expect(polls.get(settledRow!.execution)).toBeUndefined();
      expect(polls.get("exec-run-hist-old")).toBeUndefined();
      expect(polls.get("exec-run-hist-recent")).toBeUndefined();
      expect(promptReads).toEqual([]);

      const backfilled = yield* sql<{ readonly run: string; readonly dirty: number }>`
        SELECT run, dirty FROM collie_run_outcome_summaries ORDER BY run
      `;
      expect(backfilled).toEqual(
        Arr.sortWith(
          [
            { run: settledStart.runId, dirty: 0 },
            { run: "run-hist-old", dirty: 0 },
            { run: "run-hist-recent", dirty: 0 },
          ],
          (one) => one.run,
          Order.String,
        ),
      );

      const ids = [settledStart.runId, liveStart.runId, "run-hist-old", "run-hist-recent"];
      const views = Arr.flatMap(yield* Effect.forEach(ids, (id) => registry.view(id)), (view) =>
        view === null ? [] : [view],
      );
      const metricsMap = new Map();
      const recordedMap = new Map<string, Recorded>();
      for (const view of views) {
        const lines = yield* readMetrics(evidenceDir(stateDir, view.runId));
        const records = yield* outcomeRecordsOf(stateDir, view.runId).pipe(
          Effect.orElseSucceed(() => null satisfies OutcomeRecords | null),
        );
        metricsMap.set(view.runId, metricsOf(lines, view.created));
        recordedMap.set(view.runId, { records, metrics: lines });
      }
      expect(allReport).toEqual(reportOf(views, metricsMap, null, recordedMap));

      polls.clear();
      promptReads.length = 0;
      const since = "2026-12-05T00:00:00.000Z";
      const windowed = yield* registry.report(since);
      expect(polls.get(settledRow!.execution)).toBeUndefined();
      expect(polls.get("exec-run-hist-recent")).toBeUndefined();
      expect(promptReads).toEqual([]);
      expect(windowed).toEqual(reportOf(views, metricsMap, since, recordedMap));
    }),
  ));

test("post-settlement mutations refresh materialized summaries and Store.retire removes them atomically", () =>
  withRegistry(({ rig }) =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const store = yield* Store;
      const records = yield* RunRecords;
      const deliveries = yield* Deliveries;
      const sql = yield* SqlClient.SqlClient;

      const hello = yield* registry.load(`${fixtures}/hello.workflow.ts`);
      const started = yield* registry.start({
        generation: hello,
        request: "req-fresh",
        project: rig.projectDir,
        input: { name: "fresh" },
        task: "task-fresh",
      });
      yield* until(
        () => registry.view(started.runId),
        (view) => view?.status.status === "complete",
      );
      const runId = started.runId;

      const dirtyState = () =>
        sql<{ readonly dirty: number }>`
          SELECT dirty FROM collie_run_outcome_summaries WHERE run = ${runId}
        `.pipe(Effect.map(([row]) => row?.dirty ?? null));

      expect(yield* dirtyState()).toBe(0);

      yield* records.append(runId, "operations.jsonl", [
        stringifyJson({
          at: "2026-12-18T11:00:00.000Z",
          operation: "steer",
          request: "steer-post-1",
          actor: { origin: "desktop", requestId: "steer-post-1" },
          result: "ok",
        }),
      ]);
      expect(yield* dirtyState()).toBe(1);
      const afterSteer = yield* registry.report(null);
      expect(afterSteer.measures.steering.byOrigin.human.count).toBe(1);
      expect(yield* dirtyState()).toBe(0);

      yield* deliveries.append({
        id: "del-corr-1",
        at: "2026-12-18T11:01:00.000Z",
        run: runId,
        incarnation: "term-1",
        agent: "builder-1",
        causal_key: "ck-corr-1",
        request_id: "req-corr-1",
        cause: { kind: "correction", ref: "drift-1" },
        mode: "boundary",
        text_hash: "h1",
        intent_version: 1,
        attempt: 1,
        state: "submitted",
      });
      expect(yield* dirtyState()).toBe(1);
      const afterCorrection = yield* registry.report(null);
      expect(afterCorrection.measures.steering.runs[0]?.correction).toBe(1);
      expect(yield* dirtyState()).toBe(0);

      yield* records.append(runId, DISPOSITION_JOURNAL, [
        stringifyJson({
          at: "2026-12-18T11:02:00.000Z",
          kind: "merged",
          by: "human",
          ref: "https://github.com/cego/collie/pull/99",
          note: null,
        }),
      ]);
      expect(yield* dirtyState()).toBe(1);
      const afterDisposition = yield* registry.report(null);
      expect(afterDisposition.measures.dispositions.merged.count).toBe(1);
      expect(afterDisposition.runs[0]?.merged).toBe(true);
      expect(yield* dirtyState()).toBe(0);

      yield* records.append(runId, VERIFICATIONS_JOURNAL, [
        stringifyJson({
          id: "ver-late-1",
          run: runId,
          at: "2026-12-18T11:03:00.000Z",
          name: "typecheck",
          executable: "/usr/bin/bun",
          argv: ["run", "typecheck"],
          cwd: rig.projectDir,
          start: { head_sha: "abc", fingerprint: "fp1" },
          end: { head_sha: "abc", fingerprint: "fp1" },
          exit: 0,
          result: "pass",
          seconds: 1.5,
          by: "collie",
        }),
      ]);
      expect(yield* dirtyState()).toBe(1);
      const afterVerification = yield* registry.report(null);
      expect(afterVerification.measures.verifications.total).toBe(1);
      expect(yield* dirtyState()).toBe(0);

      yield* records.append(runId, METRICS_JOURNAL, [
        stringifyJson({
          at: "2026-12-18T11:04:00.000Z",
          kind: "halt",
          subject: "build",
          value: 0,
          note: "ci job missing",
          cause: "ci-job-absent",
          park: "p-late",
        }),
        stringifyJson({
          at: "2026-12-18T11:05:00.000Z",
          kind: "recovery",
          subject: "build",
          value: 60_000,
          note: "",
          cause: "ci-job-absent",
          action: "healed",
          outcome: "recovered",
          recoveryId: "heal-late-1",
          park: "p-late",
        }),
      ]);
      yield* records.append(runId, STEPS, [
        stringifyJson({
          at: "2026-12-18T11:05:30.000Z",
          kind: "enter",
          key: "verify",
          step: {
            id: "verify",
            title: "Verify",
            description: "Verify",
            kind: "check",
            role: null,
            produces: "evidence",
          },
          place: null,
        }),
      ]);
      expect(yield* dirtyState()).toBe(1);
      const afterRecovery = yield* registry.report(null);
      expect(afterRecovery.measures.parks.byCause[0]).toMatchObject({
        cause: "ci-job-absent",
        count: 1,
        toNextStep: { median: 90_000, max: 90_000 },
      });
      expect(afterRecovery.measures.recoveries.byCause[0]).toMatchObject({
        cause: "ci-job-absent",
        action: "healed",
        count: 1,
        recovered: 1,
        healMs: 60_000,
      });
      expect(yield* dirtyState()).toBe(0);

      yield* store.revive([runId]);
      expect(yield* dirtyState()).toBe(1);
      yield* registry.report(null);
      expect(yield* dirtyState()).toBe(0);

      yield* store.retire([runId], () => Effect.void);
      expect(yield* dirtyState()).toBeNull();
      const afterRetire = yield* registry.report(null);
      expect(afterRetire.total).toBe(0);
    }),
  ));

test("restarted host skips engine.poll on settled live-generation Runs and serves clean summaries in one SQL statement", () =>
  runEffect(
    fastForward(
      Effect.scoped(
        Effect.gen(function* () {
          const rig = yield* Rig.make();
          yield* Effect.addFinalizer(() => rig.close().pipe(Effect.ignore));
          const realFs = yield* FileSystem.FileSystem;
          yield* realFs.makeDirectory(rig.projectDir, { recursive: true });
          yield* installFakeSkills(rig.root);

          const beforeRestart = yield* bootRegistry(rig, () =>
            Effect.gen(function* () {
              const registry = yield* Registry;
              const store = yield* Store;
              const sql = yield* SqlClient.SqlClient;
              const hello = yield* registry.load(`${fixtures}/hello.workflow.ts`);
              const started = yield* registry.start({
                generation: hello,
                request: "req-before-restart",
                project: rig.projectDir,
                input: { name: "world" },
                task: "task-before-restart",
              });
              yield* until(
                () => registry.view(started.runId),
                (view) => view?.status.status === "complete",
              );
              const row = yield* store.run(started.runId);
              const [summary] = yield* sql<{
                readonly dirty: number;
                readonly updated_at: string;
              }>`
                SELECT dirty, updated_at FROM collie_run_outcome_summaries WHERE run = ${started.runId}
              `;
              expect(summary?.dirty).toBe(0);
              return {
                runId: started.runId,
                execution: row!.execution,
                generation: row!.generation,
                updatedAt: summary!.updated_at,
              };
            }),
          );

          yield* bootRegistry(rig, ({ polls, promptReads }) =>
            Effect.gen(function* () {
              const registry = yield* Registry;
              const store = yield* Store;
              const sql = yield* SqlClient.SqlClient;

              yield* sql`
                INSERT INTO collie_runs (
                  run, execution, request, generation, workflow, project, task, parent,
                  input, admitted, accepted, checkout, placing, provenance, options
                ) VALUES (
                  'run-hist-live-gen', 'exec-hist-live-gen', 'req-hist-live-gen', ${beforeRestart.generation},
                  'hello', ${rig.projectDir}, 'task-hist-live-gen', NULL,
                  '{"name":"legacy"}',
                  '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', ${rig.projectDir},
                  '{}', '{}', '{}'
                )
              `;
              yield* sql`
                INSERT INTO collie_run_facts (run, name, data)
                VALUES ('run-hist-live-gen', 'terminal.json', '{"status":"complete","value":"historical"}')
              `;
              yield* sql`
                INSERT INTO collie_runs (
                  run, execution, request, generation, workflow, project, task, parent,
                  input, admitted, accepted, checkout, placing, provenance, options
                ) VALUES (
                  'run-live-unsettled', 'exec-live-unsettled', 'req-live-unsettled', ${beforeRestart.generation},
                  'hello', ${rig.projectDir}, 'task-live-unsettled', NULL,
                  '{"name":"pending"}',
                  '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z', ${rig.projectDir},
                  '{}', '{}', '{}'
                )
              `;

              polls.clear();
              promptReads.length = 0;

              const coldReport = yield* registry.report(null);
              expect(coldReport.total).toBe(3);
              expect(polls.get("exec-live-unsettled")).toBeGreaterThanOrEqual(1);
              expect(polls.get(beforeRestart.execution)).toBeUndefined();
              expect(polls.get("exec-hist-live-gen")).toBeUndefined();
              expect(promptReads).toEqual([]);

              const [afterColdPersisted] = yield* sql<{ readonly updated_at: string }>`
                SELECT updated_at FROM collie_run_outcome_summaries WHERE run = ${beforeRestart.runId}
              `;
              expect(afterColdPersisted?.updated_at).toBe(beforeRestart.updatedAt);

              const [afterColdBackfilled] = yield* sql<{
                readonly dirty: number;
                readonly updated_at: string;
              }>`
                SELECT dirty, updated_at FROM collie_run_outcome_summaries WHERE run = 'run-hist-live-gen'
              `;
              expect(afterColdBackfilled?.dirty).toBe(0);

              yield* store.retire(["run-live-unsettled"], () => Effect.void);
              polls.clear();
              promptReads.length = 0;

              const warm = yield* issued(registry.report(null));
              expect(warm.statements).toBe(1);
              expect(polls.size).toBe(0);
              expect(promptReads).toEqual([]);
              expect(warm.value.total).toBe(2);
              expect(Arr.map(warm.value.completed, (one) => one.runId)).toContain(
                beforeRestart.runId,
              );
              expect(Arr.map(warm.value.completed, (one) => one.runId)).toContain(
                "run-hist-live-gen",
              );

              const afterWarm = yield* sql<{ readonly run: string; readonly updated_at: string }>`
                SELECT run, updated_at FROM collie_run_outcome_summaries ORDER BY run
              `;
              expect(afterWarm).toEqual(
                Arr.sortWith(
                  [
                    { run: beforeRestart.runId, updated_at: beforeRestart.updatedAt },
                    { run: "run-hist-live-gen", updated_at: afterColdBackfilled!.updated_at },
                  ],
                  (one) => one.run,
                  Order.String,
                ),
              );
            }),
          );
        }),
      ),
    ),
  ));

test("a mutation landing during summary computation is never overwritten as clean", () =>
  withRegistry(({ rig }) =>
    Effect.gen(function* () {
      const store = yield* Store;
      const records = yield* RunRecords;
      const sql = yield* SqlClient.SqlClient;
      const stateDir = rig.pluginEnv({ COLLIE_ROOT: ROOT }).stateDir;

      const runId = "run-race-summary";
      yield* sql`
        INSERT INTO collie_runs (
          run, execution, request, generation, workflow, project, task, parent,
          input, admitted, accepted, checkout, placing, provenance, options
        ) VALUES (
          ${runId}, 'exec-race-summary', 'req-race-summary', 'gen-implement',
          'implement', ${rig.projectDir}, 'task-race-summary', NULL,
          '{"goal":"Race test"}',
          '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', ${rig.projectDir},
          '{}', '{}', '{}'
        )
      `;

      const row = yield* store.run(runId);
      expect(row).not.toBeNull();

      const settledStatus = () => Effect.succeed({ status: "complete", value: "done" } as const);

      yield* computeSummaries({
        stateDir,
        rows: [row!],
        resolveStatus: () =>
          records
            .append(runId, VERIFICATIONS_JOURNAL, [
              stringifyJson({
                id: "ver-race-1",
                run: runId,
                at: "2026-12-12T00:05:00.000Z",
                name: "typecheck",
                executable: "/usr/bin/bun",
                argv: ["run", "typecheck"],
                cwd: rig.projectDir,
                start: { head_sha: "abc", fingerprint: "fp1" },
                end: { head_sha: "abc", fingerprint: "fp1" },
                exit: 0,
                result: "pass",
                seconds: 1,
                by: "collie",
              }),
            ])
            .pipe(Effect.as({ status: "complete", value: "done" } as const)),
      });

      const [afterRace1Row] = yield* sql<{ readonly dirty: number }>`
        SELECT dirty FROM collie_run_outcome_summaries WHERE run = ${runId}
      `;
      expect(afterRace1Row?.dirty).not.toBe(0);

      const afterFirstRace = yield* readReport({
        stateDir,
        since: null,
        resolveStatus: settledStatus,
      });
      expect(afterFirstRace.measures.verifications.total).toBe(1);

      const [cleanRow] = yield* sql<{ readonly dirty: number }>`
        SELECT dirty FROM collie_run_outcome_summaries WHERE run = ${runId}
      `;
      expect(cleanRow?.dirty).toBe(0);

      yield* records.append(runId, "operations.jsonl", [
        stringifyJson({
          at: "2026-12-12T00:06:00.000Z",
          operation: "steer",
          request: "steer-race-1",
          actor: { origin: "desktop", requestId: "steer-race-1" },
          result: "ok",
        }),
      ]);

      yield* computeSummaries({
        stateDir,
        rows: [row!],
        resolveStatus: () =>
          records
            .append(runId, DISPOSITION_JOURNAL, [
              stringifyJson({
                at: "2026-12-12T00:07:00.000Z",
                kind: "merged",
                by: "human",
                ref: "https://github.com/cego/collie/pull/555",
                note: null,
              }),
            ])
            .pipe(Effect.as({ status: "complete", value: "done" } as const)),
      });

      const [stillDirty] = yield* sql<{ readonly dirty: number }>`
        SELECT dirty FROM collie_run_outcome_summaries WHERE run = ${runId}
      `;
      expect(stillDirty?.dirty).toBe(1);

      const afterSecondRace = yield* readReport({
        stateDir,
        since: null,
        resolveStatus: settledStatus,
      });
      expect(afterSecondRace.measures.dispositions.merged.count).toBe(1);
      expect(afterSecondRace.measures.steering.byOrigin.human.count).toBe(1);
      const [refreshedRow] = yield* sql<{ readonly dirty: number }>`
        SELECT dirty FROM collie_run_outcome_summaries WHERE run = ${runId}
      `;
      expect(refreshedRow?.dirty).toBe(0);
    }),
  ));

test("active Runs expose SQLite closes and goal in report without reading disk intent.json", () =>
  withRegistry(({ rig }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stateDir = rig.pluginEnv({ COLLIE_ROOT: ROOT }).stateDir;

      yield* sql`
        INSERT INTO collie_runs (
          run, execution, request, generation, workflow, project, task, parent,
          input, admitted, accepted, checkout, placing, provenance, options
        ) VALUES (
          'run-active-intent', 'exec-active-intent', 'req-active-intent', 'gen-implement',
          'implement', ${rig.projectDir}, 'task-active-intent', NULL,
          ${stringifyJson({ plan_dir: "/tmp/plan" })},
          '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', ${rig.projectDir},
          '{}', '{}', '{}'
        )
      `;
      yield* sql`
        INSERT INTO collie_run_facts (run, name, data)
        VALUES ('run-active-intent', 'intent.json', ${stringifyJson({ goal: "Fix slow-boot. Closes #42" })})
      `;
      yield* sql`
        INSERT INTO collie_runs (
          run, execution, request, generation, workflow, project, task, parent,
          input, admitted, accepted, checkout, placing, provenance, options
        ) VALUES (
          'run-active-input', 'exec-active-input', 'req-active-input', 'gen-plan',
          'plan', ${rig.projectDir}, 'task-active-input', NULL,
          ${stringifyJson({ goal: "Resolve flaky-ci. Fixes #99" })},
          '2026-12-12T00:01:00.000Z', '2026-12-12T00:01:00.000Z', ${rig.projectDir},
          '{}', '{}', '{}'
        )
      `;

      const report = yield* readReport({
        stateDir,
        since: null,
        resolveStatus: () => Effect.succeed({ status: "suspended" as const }),
      });
      const byId = new Map(Arr.map(report.runs, (one) => [one.runId, one]));
      expect(byId.get("run-active-intent")).toMatchObject({
        status: "suspended",
        closes: [42],
        goal: "Fix slow-boot. Closes #42",
      });
      expect(byId.get("run-active-input")).toMatchObject({
        status: "suspended",
        closes: [99],
        goal: "Resolve flaky-ci. Fixes #99",
      });
    }),
  ));
