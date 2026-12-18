import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { FrontDoorRpcs } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { reportFor } from "../src/lifecycle";
import { metricsOf } from "../src/metrics";
import type { OutcomeRecords } from "../src/outcomes";
import { reportOf } from "../src/report";
import type { Recorded } from "../src/report";
import { DISPOSITION_JOURNAL, METRICS_JOURNAL } from "../src/run-records";
import { hosted, settledRun } from "./support/hosted";
import { recordsAt } from "./support/records";
import { collie } from "./support/world";

test("FrontDoorRpcs.report and reportFor return exact parity with live aggregation without .prompt.md files", () =>
  hosted("collie-report-rpc-", ({ world, env }) =>
    Effect.gen(function* () {
      expect(FrontDoorRpcs.requests.has("report")).toBe(true);

      const settled = yield* settledRun(world, "hello");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO collie_runs (
            run, execution, request, generation, workflow, project, task, parent,
            input, admitted, accepted, checkout, placing, provenance, options
          ) VALUES (
            'run-hosted-hist', 'exec-hosted-hist', 'req-hosted-hist', 'gen-implement',
            'implement', ${world.project}, 'task-hosted-hist', NULL,
            '{"goal":"Historical fix. Closes #91"}',
            '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${world.project},
            '{}', '{}', '{}'
          )
        `;
        yield* sql`
          INSERT INTO collie_archive (task, archived_at, ending)
          VALUES ('task-hosted-hist', 1790000000000, 'done')
        `;
        yield* sql`
          INSERT INTO collie_run_facts (run, name, data)
          VALUES ('run-hosted-hist', 'terminal.json', '{"status":"complete","value":"done"}')
        `;
        const disp = stringifyJson({
          at: "2026-12-01T01:00:00.000Z",
          kind: "merged",
          by: "human",
          ref: "https://github.com/cego/collie/pull/91",
          note: null,
        });
        yield* sql`
          INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
          VALUES ('run-hosted-hist', ${DISPOSITION_JOURNAL}, 0, 'merged', NULL, ${disp})
        `;
        yield* sql`
          INSERT INTO collie_run_disposition_latest (run, seq, line)
          VALUES ('run-hosted-hist', 0, ${disp})
        `;
        yield* sql`
          INSERT INTO collie_launches (run, stem, record, ordered, ordered_at)
          VALUES (
            'run-hosted-hist',
            'review-1',
            ${stringifyJson({
              agent: "r-hist-1",
              output: "/tmp/r-hist-1.out",
              reused: false,
              runId: "run-hosted-hist",
              operation: "review-1",
              role: "reviewer",
              workflow: "implement",
              harness: "claude",
              round: 2,
              of: 3,
            })},
            0,
            1790000000000
          )
        `;
        yield* sql`
          INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
          VALUES (
            'run-hosted-hist',
            ${METRICS_JOURNAL},
            0,
            'context',
            NULL,
            ${stringifyJson({
              at: "2026-12-01T00:10:00.000Z",
              kind: "context",
              subject: "r-hist-1",
              value: 52_000,
              note: "",
            })}
          )
        `;
      }).pipe(Effect.provide(recordsAt(world.state)));

      const door = yield* frontDoor(socketOf(world.state));
      const viaRpc = yield* door.report({ since: null }).pipe(Effect.orDie);
      const viaLifecycle = yield* reportFor(env, null);
      expect(viaLifecycle.ok).toBe(true);
      if (!viaLifecycle.ok) {
        return;
      }
      expect(viaLifecycle.report).toEqual(viaRpc);

      const client = yield* connect(world.state).pipe(Effect.orDie);
      const views = [];
      const metricsMap = new Map();
      const recordedMap = new Map<string, Recorded>();
      for (const runId of [settled.id, "run-hosted-hist"]) {
        const view = yield* client.run({ runId }).pipe(Effect.orDie);
        if (view !== null) {
          views.push(view);
          const lines = yield* client.runMetrics({ runId }).pipe(Effect.orDie);
          const records = yield* client
            .runOutcomes({ runId })
            .pipe(Effect.orElseSucceed(() => null satisfies OutcomeRecords | null));
          metricsMap.set(runId, metricsOf(lines, view.created));
          recordedMap.set(runId, { records, metrics: lines });
        }
      }
      expect(viaRpc).toEqual(reportOf(views, metricsMap, null, recordedMap));

      const windowed = yield* door.report({ since: "2026-12-05T00:00:00.000Z" }).pipe(Effect.orDie);
      expect(windowed).toEqual(
        reportOf(views, metricsMap, "2026-12-05T00:00:00.000Z", recordedMap),
      );

      const cli = yield* collie(world, ["run", "report"]);
      expect(cli.exit).toBe(0);
      expect(cli.envelope.data).toMatchObject({ total: 2 });

      const stored = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly run: string; readonly dirty: number }>`
          SELECT run, dirty FROM collie_run_outcome_summaries ORDER BY run
        `;
      }).pipe(Effect.provide(recordsAt(world.state)));
      expect(stored.length).toBe(2);
      expect(Arr.every(stored, (row) => row.dirty === 0)).toBe(true);
    }),
  ));
