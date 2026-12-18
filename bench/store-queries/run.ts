/* oxlint-disable effecttsgo/global-console, no-restricted-globals, effecttsgo/prefer-effect-array -- standalone benchmark harness for collie measure. */
import { Effect, FileSystem, Layer, ManagedRuntime } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { Registry } from "../../src/engine";
import type { RunView } from "../../src/engine";
import { stringifyJson } from "../../src/json";
import { platformLayer } from "../../src/platform";
import { Store, storeLayer } from "../../src/store";
import type { RunRow } from "../../src/store";
import { TaskContext, activityOf, taskContextLayer } from "../../src/task-context";
import type { TaskPost } from "../../src/task-context";
import { checklistTickets } from "../../src/task-record";

const RUN_COUNT = 3_000;
const HISTORY_RUN_COUNT = 80;
const PLAN_RUN_INDEX = 14;
const TASKS = ["task-a", "task-b", "task-c", "task-d"] as const;
const POSTS_PER_TASK = 600;
const BODY_FILLER = "x".repeat(520);

const toRunView = (row: RunRow): RunView => ({
  runId: row.run,
  workflow: row.workflow,
  project: row.project,
  task: row.task,
  parent: row.parent,
  registration: row.generation,
  entry: "/bench/workflow.ts",
  input: {},
  provenance: {},
  strategies: {},
  options: {},
  cwd: row.project,
  branch: null,
  workspace: null,
  worktree: null,
  outcome: "none",
  created: row.admitted,
  status: { status: "ended", at: row.admitted },
  waiting: [],
  controls: [],
  diagnostic: null,
  parked: null,
  awaiting: null,
  mr: null,
  landing: null,
});

const expectedDecisions = (task: string) =>
  Array.from({ length: 8 }, (_, k) => `${task}-p-${(k + 1) * 70}`);

const expectedUnresolved = (task: string) => [
  `${task}-p-380`,
  `${task}-p-456`,
  `${task}-p-532`,
];

const sameStrings = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const runtime = ManagedRuntime.make(platformLayer);

const result = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bench-store-queries-" });
      const dbFile = `${stateDir}/host.db`;

      const sqlite = SqliteClient.layer({ filename: dbFile });
      const base = Layer.mergeAll(sqlite, Reactivity.layer);
      const storeProvided = storeLayer(stateDir).pipe(Layer.provideMerge(base));
      const contextProvided = taskContextLayer.pipe(Layer.provideMerge(storeProvided));

      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        const context = yield* TaskContext;

        yield* sql`PRAGMA synchronous = OFF`.pipe(Effect.orDie);
        yield* sql`PRAGMA journal_mode = MEMORY`.pipe(Effect.orDie);

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (let i = 0; i < RUN_COUNT; i += 1) {
                const pad = String(i).padStart(5, "0");
                yield* store.admit({
                  request: `req-${pad}-bucket-${i % 13}:tail-${pad}`,
                  run: `run-${pad}`,
                  workflow: "bench",
                  project: "/bench/project",
                  input: {},
                  provenance: {},
                  options: {},
                  generation: "bench@1",
                  execution: `exec-${pad}`,
                  task: null,
                  parent: null,
                });
              }

              for (let i = 0; i < HISTORY_RUN_COUNT; i += 1) {
                const pad = String(i).padStart(4, "0");
                const run = `run-hist-${pad}`;
                yield* store.admit({
                  request: `hist-req-${pad}`,
                  run,
                  workflow: "plan",
                  project: "/bench/project",
                  input: {},
                  provenance: {},
                  options: {},
                  generation: "plan@1",
                  execution: `exec-hist-${pad}`,
                  task: "task-hist",
                  parent: null,
                });
                const sec = String(i % 60).padStart(2, "0");
                const min = String(Math.floor(i / 60)).padStart(2, "0");
                yield* sql`UPDATE collie_runs SET admitted = ${`2026-01-01T00:${min}:${sec}.000Z`} WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
              }
            }),
          )
          .pipe(Effect.orDie);

        const planRun = `run-hist-${String(PLAN_RUN_INDEX).padStart(4, "0")}`;
        const planDir = `${stateDir}/runs/${planRun}/plan`;
        yield* fs.makeDirectory(`${planDir}/issues`, { recursive: true });
        yield* fs.writeFileString(`${planDir}/SPEC.md`, "## Objective\n\nBenchmark checklist.\n");
        yield* fs.writeFileString(
          `${planDir}/issues/01-first.md`,
          "# First ticket\n\n**Blocked by:** none\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] First check passes.\n",
        );
        yield* fs.writeFileString(
          `${planDir}/issues/02-second.md`,
          "# Second ticket\n\n**Blocked by:** 01\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] Second check passes.\n",
        );

        const fillerKinds: ReadonlyArray<TaskPost["kind"]> = [
          "comment",
          "run_started",
          "run_ended",
          "review",
          "answer",
        ];
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (const task of TASKS) {
                const resolvedTargets: Array<string> = [];
                for (let seq = 1; seq <= POSTS_PER_TASK; seq += 1) {
                  const id = `${task}-p-${seq}`;
                  let kind: TaskPost["kind"] = fillerKinds[seq % fillerKinds.length]!;
                  let about: Array<string> = [];
                  let question = false;

                  if (seq % 70 === 0 && seq <= 560) {
                    kind = "decision";
                  } else if (seq % 76 === 0 && seq <= 532) {
                    kind = "challenge";
                    question = true;
                    if (resolvedTargets.length < 4) {
                      resolvedTargets.push(id);
                    }
                  } else if (seq >= 570 && seq < 574) {
                    kind = "resolution";
                    about = [resolvedTargets[seq - 570]!];
                  }

                  yield* context.add({
                    task,
                    seq,
                    id,
                    kind,
                    at: `2026-01-01T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
                    actor: { by: "bench", kind: "agent" },
                    text: `Post ${seq} on ${task}: ${BODY_FILLER}`,
                    source: null,
                    about,
                    question,
                  });
                }
              }
            }),
          )
          .pipe(Effect.orDie);

        const registryLayer = Layer.succeed(Registry, {
          history: (after, limit, scope) =>
            store.history(after, limit, scope).pipe(Effect.map((rows) => rows.map(toRunView))),
        } as unknown as typeof Registry.Service);

        const suffixQueries = [
          ...Array.from({ length: 20 }, (_, k) => {
            const idx = (k * 131 + 17) % RUN_COUNT;
            const pad = String(idx).padStart(5, "0");
            return { suffix: `:tail-${pad}`, expectedRun: `run-${pad}` as string | null };
          }),
          ...Array.from({ length: 20 }, (_, k) => ({
            suffix: `:tail-missing-${String(k).padStart(5, "0")}`,
            expectedRun: null as string | null,
          })),
        ];

        const expectedTickets = [
          { id: "1", criteria: ["First check passes."] },
          { id: "2", criteria: ["Second check passes."] },
        ];

        let mismatches = 0;
        const started = performance.now();

        for (const query of suffixQueries) {
          const found = yield* store.requestedEnding(query.suffix);
          if ((found?.run ?? null) !== query.expectedRun) {
            mismatches += 1;
          }
        }

        for (let i = 0; i < 8; i += 1) {
          const readiness = yield* context.readinessOf(TASKS);
          for (const task of TASKS) {
            const entry = readiness.get(task);
            if (entry === undefined || entry.spec !== null || entry.challenges !== 3) {
              mismatches += 1;
            }
          }
        }

        for (let i = 0; i < 8; i += 1) {
          const task = TASKS[i % TASKS.length]!;
          const before = i % 2 === 0 ? undefined : 350;
          const act = yield* activityOf(task, { limit: 25, before });
          const expectedOlder = before === undefined ? POSTS_PER_TASK - 25 : 350 - 1 - 25;
          if (
            act.posts.length !== 25 ||
            act.older !== expectedOlder ||
            !sameStrings(act.decisions, expectedDecisions(task)) ||
            !sameStrings(act.unresolved, expectedUnresolved(task))
          ) {
            mismatches += 1;
          }
        }

        for (let i = 0; i < 8; i += 1) {
          const tickets = yield* checklistTickets(stateDir, "task-hist", null).pipe(
            Effect.provide(registryLayer),
          );
          if (
            tickets === null ||
            tickets.length !== expectedTickets.length ||
            tickets[0]?.id !== expectedTickets[0]!.id ||
            tickets[1]?.id !== expectedTickets[1]!.id ||
            !sameStrings(tickets[0]?.criteria ?? [], expectedTickets[0]!.criteria) ||
            !sameStrings(tickets[1]?.criteria ?? [], expectedTickets[1]!.criteria)
          ) {
            mismatches += 1;
          }
        }

        const total_ms = performance.now() - started;
        return { total_ms, mismatches };
      }).pipe(Effect.provide(contextProvided));
    }),
  ),
);

await runtime.dispose();
console.log(stringifyJson(result));
