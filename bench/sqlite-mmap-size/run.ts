/* oxlint-disable effecttsgo/global-console -- benchmark harness prints JSON metrics to stdout. */
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { Clock, Context, Effect, FileSystem, Layer, ManagedRuntime } from "effect";
import { stringifyJson } from "../../src/json";
import { platformLayer } from "../../src/platform";
import { Projects } from "../../src/project";
import { hostDatabase, recordsAt, recordsLayer } from "../../src/records";
import { RunRecords } from "../../src/run-records";
import { encodeStepLine } from "../../src/steps";
import { Store } from "../../src/store";
import { Tasks } from "../../src/task";

const PROJECT_COUNT = 3;
const TASK_COUNT = 6;
const RUNS_PER_TASK = 4;
const RUN_COUNT = TASK_COUNT * RUNS_PER_TASK;
const STEPS_PER_RUN = 8;
const CARDS_PER_RUN = 4;
const VERIFICATIONS_PER_RUN = 3;
const WARMUP_ROUNDS = 5;
const ROUNDS = 15;
const BASE_AT = "2026-09-14T10:00:00.000Z";
const STEP_NAMES = ["plan", "build", "review", "verify"] as const;

const readOnlyConnection = (stateDir: string) =>
  recordsLayer.pipe(
    Layer.provideMerge(Layer.orDie(hostDatabase(stateDir, { readonly: true }))),
    Layer.provide(Reactivity.layer),
  );

const readMmapSize = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly mmap_size?: number }>("PRAGMA mmap_size")
    .pipe(Effect.map((rows) => rows[0]?.mmap_size ?? -1));

const pad2 = (value: number) => (value < 10 ? `0${value}` : `${value}`);

const stepTime = (runIndex: number, stepIndex: number) => {
  const totalSeconds = runIndex * 30 + stepIndex * 3;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = 10 + Math.floor(totalSeconds / 3600);
  const seconds = totalSeconds % 60;
  return `2026-09-14T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.000Z`;
};

const padPayload = (tag: string, index: number) =>
  `${tag}-${index}-${Arr.join(
    Arr.makeBy(12, (n) => `${tag}:${index}:${n}`),
    "|",
  )}`;

const seedHostDb = (
  writer: Context.Context<SqlClient.SqlClient | Store | Projects | Tasks | RunRecords>,
) =>
  Effect.gen(function* () {
    const sql = Context.get(writer, SqlClient.SqlClient);
    const store = Context.get(writer, Store);
    const projects = Context.get(writer, Projects);
    const tasks = Context.get(writer, Tasks);
    const runRecords = Context.get(writer, RunRecords);

    const runIds: Array<string> = [];

    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (let p = 0; p < PROJECT_COUNT; p++) {
          yield* projects.put({
            id: `proj-${pad2(p)}`,
            name: `project-${pad2(p)}`,
            created_at: BASE_AT,
            repository: `acme/service-${pad2(p)}`,
            forge: "gitlab",
          });
        }

        for (let t = 0; t < TASK_COUNT; t++) {
          const projectIndex = t % PROJECT_COUNT;
          yield* tasks.put({
            id: `task-${pad2(t)}`,
            workspace: `/work/task-${pad2(t)}`,
            label: `task-label-${pad2(t)}`,
            cwd: `/work/task-${pad2(t)}`,
            created_at: BASE_AT,
            project: { installation: "bench", id: `proj-${pad2(projectIndex)}` },
          });
        }

        for (let r = 0; r < RUN_COUNT; r++) {
          const taskIndex = Math.floor(r / RUNS_PER_TASK);
          const taskId = `task-${pad2(taskIndex)}`;
          const runId = `run-${pad2(r)}`;
          runIds.push(runId);

          yield* store.admit({
            request: `req-${runId}`,
            run: runId,
            workflow: "implement",
            project: `/work/${taskId}`,
            input: { slice: r },
            provenance: { origin: "cli" },
            options: {},
            generation: "bench-gen-1",
            execution: `exec-${runId}`,
            task: taskId,
            parent: null,
            placing: stringifyJson({
              from: `/work/${taskId}`,
              taskLabel: `task-label-${pad2(taskIndex)}`,
            }),
          });

          yield* store.place(runId, {
            checkout: stringifyJson({
              cwd: `/work/${taskId}`,
              branch: `feat/${runId}`,
              workspace: `/work/${taskId}`,
              worktree: `/work/${taskId}`,
            }),
            task: taskId,
          });

          const stepLines: Array<string> = [];
          for (let s = 0; s < STEPS_PER_RUN; s++) {
            const name = STEP_NAMES[Math.floor(s / 2) % STEP_NAMES.length]!;
            const key = `${name}-${Math.floor(s / 2)}`;
            if (s % 2 === 0) {
              stepLines.push(
                encodeStepLine({
                  kind: "enter",
                  key,
                  step: {
                    id: name,
                    title: name,
                    description: `Step ${name}`,
                    kind: "agent",
                    role: "implementer",
                    produces: null,
                  },
                  place: null,
                  at: stepTime(r, s),
                }),
              );
            } else {
              stepLines.push(
                encodeStepLine({
                  kind: "leave",
                  key,
                  at: stepTime(r, s),
                }),
              );
            }
          }
          yield* runRecords.append(runId, "steps.jsonl", stepLines);

          const cardLines: Array<string> = [];
          for (let c = 0; c < CARDS_PER_RUN; c++) {
            cardLines.push(
              stringifyJson({
                id: `card-${runId}-${c}`,
                kind: c === CARDS_PER_RUN - 1 ? "final" : "progress",
                step: STEP_NAMES[c % STEP_NAMES.length]!,
                readiness: "ready",
                summary: padPayload(`card-${runId}`, c),
                at: stepTime(r, c),
              }),
            );
          }
          yield* runRecords.append(runId, "steering/cards.jsonl", cardLines);

          const verificationLines: Array<string> = [];
          for (let v = 0; v < VERIFICATIONS_PER_RUN; v++) {
            verificationLines.push(
              stringifyJson({
                name: `check-${v}`,
                result: "pass",
                at: stepTime(r, v + 4),
                step: "verify",
                seconds: 1.5 + v * 0.25,
                executable: "bun",
                place: `/work/${taskId}`,
                detail: padPayload(`verify-${runId}`, v),
              }),
            );
          }
          yield* runRecords.append(
            runId,
            "evidence/steering/verifications.jsonl",
            verificationLines,
          );

          yield* runRecords.append(runId, "steering/disposition.jsonl", [
            stringifyJson({
              at: stepTime(r, STEPS_PER_RUN),
              by: "human",
              kind: "merged",
              ref: `mr-${r + 1}`,
              note: padPayload(`disp-${runId}`, r),
            }),
          ]);

          yield* runRecords.put(
            runId,
            "intent.json",
            stringifyJson({ version: 1, slice: r, summary: padPayload("intent", r) }),
          );
          yield* runRecords.put(
            runId,
            "merge-request",
            `https://gitlab.example.com/acme/service-${pad2(taskIndex % PROJECT_COUNT)}/-/merge_requests/${r + 1}`,
          );
          yield* runRecords.touch(runId);
        }
      }),
    );

    return runIds;
  });

const runBoardQueries = (
  ctx: Context.Context<Projects | Tasks | RunRecords>,
  runIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const projects = Context.get(ctx, Projects);
    const tasks = Context.get(ctx, Tasks);
    const runRecords = Context.get(ctx, RunRecords);

    const [
      projectList,
      taskList,
      stepMap,
      cardMap,
      verificationMap,
      intentMap,
      mrMap,
      dispositionMap,
      activityMap,
      samples,
      latestVerifications,
      cardLatest,
      stepState,
    ] = yield* Effect.all([
      projects.list,
      tasks.listLive,
      runRecords.linesOf(runIds, "steps.jsonl"),
      runRecords.linesOf(runIds, "steering/cards.jsonl"),
      runRecords.briefsOf(runIds, "evidence/steering/verifications.jsonl"),
      runRecords.factsOf(runIds, "intent.json"),
      runRecords.factsOf(runIds, "merge-request"),
      runRecords.dispositionsOf(runIds),
      runRecords.activity(runIds),
      runRecords.stepSamples,
      runRecords.latestVerifications?.(runIds[0]!) ?? Effect.succeed([]),
      runRecords.cardLatest?.(runIds[0]!) ?? Effect.succeed(null),
      runRecords.stepState?.(runIds[0]!) ?? Effect.succeed(null),
    ]);

    return {
      projectList,
      taskList,
      stepMap,
      cardMap,
      verificationMap,
      intentMap,
      mrMap,
      dispositionMap,
      activityMap,
      samples,
      latestVerifications,
      cardLatest,
      stepState,
    };
  });

const verifyBoardSnapshot = (
  snapshot: Effect.Success<ReturnType<typeof runBoardQueries>>,
  runIds: ReadonlyArray<string>,
) => {
  const {
    projectList,
    taskList,
    stepMap,
    cardMap,
    verificationMap,
    intentMap,
    mrMap,
    dispositionMap,
    activityMap,
    samples,
    latestVerifications,
    cardLatest,
    stepState,
  } = snapshot;

  let stepLineCount = 0;
  let cardCount = 0;
  let verificationBriefCount = 0;
  let intentCount = 0;
  let mrCount = 0;
  let dispositionCount = 0;
  const perRunParts: Array<string> = [];

  for (const runId of runIds) {
    const steps = stepMap.get(runId) ?? [];
    const cards = cardMap.get(runId) ?? [];
    const verifications = verificationMap.get(runId) ?? [];
    const intent = intentMap.get(runId) ?? "";
    const mr = mrMap.get(runId) ?? "";
    const disposition = dispositionMap.get(runId);
    stepLineCount += steps.length;
    cardCount += cards.length;
    verificationBriefCount += verifications.length;
    if (intent !== "") {
      intentCount += 1;
    }
    if (mr !== "") {
      mrCount += 1;
    }
    if (disposition !== undefined) {
      dispositionCount += 1;
    }
    perRunParts.push(
      `${runId}:${steps.length}:${cards.length}:${verifications.length}:${intent.length}:${mr}:${disposition?.kind ?? ""}:${disposition?.ref ?? ""}`,
    );
  }

  const sortedProjects = Arr.sort(
    Arr.map(projectList, (one) => one.id),
    Str.Order,
  );
  const sortedTasks = Arr.sort(
    Arr.map(taskList, (one) => one.id),
    Str.Order,
  );
  const sortedVerifications = Arr.sort(
    Arr.map(latestVerifications, (one) => `${one.name}:${one.result}`),
    Str.Order,
  );

  const countMismatch =
    projectList.length !== PROJECT_COUNT ||
    taskList.length !== TASK_COUNT ||
    stepLineCount !== RUN_COUNT * STEPS_PER_RUN ||
    cardCount !== RUN_COUNT * CARDS_PER_RUN ||
    verificationBriefCount !== RUN_COUNT * VERIFICATIONS_PER_RUN ||
    intentCount !== RUN_COUNT ||
    mrCount !== RUN_COUNT ||
    dispositionCount !== RUN_COUNT ||
    activityMap.size !== RUN_COUNT ||
    latestVerifications.length !== VERIFICATIONS_PER_RUN ||
    cardLatest === null ||
    stepState === null;

  const digestInput = stringifyJson({
    projects: sortedProjects,
    tasks: sortedTasks,
    runs: perRunParts,
    verifications: sortedVerifications,
    cardLatestId: cardLatest?.id ?? null,
    stepCount: stepState?.step_count ?? 0,
    sampleCount: samples.length,
  });

  return {
    digest: Bun.hash(digestInput).toString(16),
    countMismatch,
  };
};

const runtime = ManagedRuntime.make(platformLayer);

const result = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bench-sqlite-mmap-" });

      const writer = yield* Layer.build(recordsAt(stateDir));
      const runIds = yield* seedHostDb(writer);
      const readerA = yield* Layer.build(readOnlyConnection(stateDir));
      const readerB = yield* Layer.build(readOnlyConnection(stateDir));

      const connections = [writer, readerA, readerB] as const;

      const mmapSizes = yield* Effect.forEach(connections, (ctx) =>
        readMmapSize(Context.get(ctx, SqlClient.SqlClient)),
      );
      let mismatches = 0;
      let mmapTotal = 0;
      for (const size of mmapSizes) {
        if (size < 0) {
          mismatches += 1;
        } else {
          mmapTotal += size;
        }
      }

      const expected = verifyBoardSnapshot(yield* runBoardQueries(writer, runIds), runIds);
      if (expected.countMismatch) {
        mismatches += 1;
      }
      for (let warm = 0; warm < WARMUP_ROUNDS; warm++) {
        for (const ctx of connections) {
          const checked = verifyBoardSnapshot(yield* runBoardQueries(ctx, runIds), runIds);
          if (checked.countMismatch || checked.digest !== expected.digest) {
            mismatches += 1;
          }
        }
      }

      const passMs: Array<number> = [];
      const collected: Array<Effect.Success<ReturnType<typeof runBoardQueries>>> = [];
      for (let round = 0; round < ROUNDS; round++) {
        for (const ctx of connections) {
          const started = yield* Clock.currentTimeNanos;
          const snapshot = yield* runBoardQueries(ctx, runIds);
          const ended = yield* Clock.currentTimeNanos;
          passMs.push(Number(ended - started) / 1e6);
          collected.push(snapshot);
        }
      }

      for (const snapshot of collected) {
        const checked = verifyBoardSnapshot(snapshot, runIds);
        if (checked.countMismatch || checked.digest !== expected.digest) {
          mismatches += 1;
        }
      }

      const sortedSizes = Arr.sort(mmapSizes, Order.Number);
      const sortedPassMs = Arr.sort(passMs, Order.Number);
      const readMs = sortedPassMs.at(Math.floor(sortedPassMs.length / 2)) ?? 0;

      return {
        connections: connections.length,
        runs: runIds.length,
        rounds: ROUNDS,
        mmap_bytes_min: sortedSizes.at(0) ?? 0,
        mmap_bytes_max: sortedSizes.at(-1) ?? 0,
        mmap_bytes_total: mmapTotal,
        read_ms: readMs,
        mismatches,
      };
    }),
  ),
);

await runtime.dispose();
console.log(stringifyJson(result));
