import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Data, DateTime, Effect, Result, Schema, flow } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { AuditLine } from "./audit";
import { STOP } from "./controls";
import { INTENT_FILE } from "./intent";
import { Launches } from "./launches";
import type { Launched } from "./launches";
import { MetricSchema, metricsOf } from "./metrics";
import { resumesIn, roundsOfLaunches, steeringIn } from "./outcomes";
import type { OutcomeRecords } from "./outcomes";
import { ParkCause } from "./park-cause";
import { reportFromSummaries, summarizeRunReport } from "./report";
import type { RunReportSummary, SummaryStatus } from "./report";
import { RecoveryAction, ReportRunStatus } from "./report-model";
import {
  MERGE_REQUEST,
  METRICS_JOURNAL,
  outcomeMutationEpochOf,
  RunRecords,
  STEPS,
  VERIFICATIONS_JOURNAL,
} from "./run-records";
import { Deliveries, DeliverySchema } from "./steering";
import { Store } from "./store";
import type { RunRow } from "./store";
import { StepLine } from "./steps";
import { epochMs, nowIso } from "./time";

const DISPOSITIONS = ["merged", "superseded", "abandoned"] as const;
const CHUNK_SIZE = 500;
const TERMINAL = "terminal.json";

const TerminalStatusSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("complete"), value: Schema.Json }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    reason: Schema.String,
    entry: Schema.String,
  }),
]);

const VerificationBriefSchema = Schema.Struct({
  id: Schema.String,
  run: Schema.String,
  name: Schema.String,
  executable: Schema.String,
  argv: Schema.Array(Schema.String),
  cwd: Schema.String,
  start: Schema.Struct({
    head_sha: Schema.String,
    fingerprint: Schema.String,
  }),
  end: Schema.Struct({
    head_sha: Schema.String,
    fingerprint: Schema.String,
  }),
  exit: Schema.Int,
  seconds: Schema.Finite,
  result: Schema.Literals(["pass", "fail", "unstable"]),
  at: Schema.String,
  by: Schema.Literals(["agent", "collie"]),
});

const SummaryDetailSchema = Schema.Struct({
  closes: Schema.Array(Schema.Int),
  goal: Schema.optionalKey(Schema.String),
  questions: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      answer: Schema.NullOr(Schema.String),
    }),
  ),
  parks: Schema.Struct({
    byCause: Schema.Array(
      Schema.Struct({
        cause: ParkCause,
        count: Schema.Int,
        waits: Schema.Array(Schema.Finite),
        humanResumes: Schema.Int,
      }),
    ),
    byReason: Schema.Array(
      Schema.Struct({
        reason: Schema.String,
        count: Schema.Int,
      }),
    ),
    collectExpiries: Schema.Int,
  }),
  recoveries: Schema.Array(
    Schema.Struct({
      cause: ParkCause,
      action: RecoveryAction,
      count: Schema.Int,
      waits: Schema.Array(Schema.Finite),
      falseRecoveries: Schema.Int,
      escalations: Schema.Int,
      healMs: Schema.Finite,
    }),
  ),
});
type SummaryDetail = typeof SummaryDetailSchema.Type;

const SummaryDetailJson = Schema.fromJsonString(SummaryDetailSchema);
const encodeSummaryDetail = flow(Schema.encodeResult(SummaryDetailJson), Result.getOrThrow);
const decodeSummaryDetail = Schema.decodeUnknownOption(SummaryDetailJson);
const decodeAuditLine = Schema.decodeUnknownOption(Schema.fromJsonString(AuditLine));
const decodeStepLine = Schema.decodeUnknownOption(Schema.fromJsonString(StepLine));
const decodeMetricLine = Schema.decodeUnknownOption(Schema.fromJsonString(MetricSchema));
const decodeDeliveryLine = Schema.decodeUnknownOption(Schema.fromJsonString(DeliverySchema));
const decodeVerificationBrief = Schema.decodeUnknownOption(
  Schema.fromJsonString(VerificationBriefSchema),
);
const decodeInputJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const decodeTerminalStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(TerminalStatusSchema),
);
const decodeIntentGoal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ goal: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
);
const isReportRunStatus = Schema.is(ReportRunStatus);
const isDispositionKind = Schema.is(Schema.Literals(DISPOSITIONS));

const EMPTY_DETAIL: SummaryDetail = {
  closes: [],
  questions: [],
  parks: { byCause: [], byReason: [], collectExpiries: 0 },
  recoveries: [],
};

interface JoinedSummaryRow {
  readonly run: string;
  readonly admitted: string;
  readonly summary_run: string | null;
  readonly summary_admitted: string | null;
  readonly workflow: string | null;
  readonly parent: string | null;
  readonly project: string | null;
  readonly status: string | null;
  readonly status_text: string | null;
  readonly mr: string | null;
  readonly stopped: number | null;
  readonly answered: number | null;
  readonly open: number | null;
  readonly rework: number | null;
  readonly verifications_pass: number | null;
  readonly verifications_fail: number | null;
  readonly verifications_unstable: number | null;
  readonly rounds_reached: number | null;
  readonly rounds_cap: number | null;
  readonly disposition: string | null;
  readonly steering_steer: number | null;
  readonly steering_followup: number | null;
  readonly steering_deliver: number | null;
  readonly steering_correction: number | null;
  readonly steering_human: number | null;
  readonly steering_chat: number | null;
  readonly steering_agent: number | null;
  readonly steering_host: number | null;
  readonly verifications_total: number | null;
  readonly verifications_agent: number | null;
  readonly verifications_collie: number | null;
  readonly verifications_repeated: number | null;
  readonly verifications_executable_only: number | null;
  readonly peak_context_tokens: number | null;
  readonly peak_context_agent: string | null;
  readonly records_readable: number | null;
  readonly detail_json: string | null;
  readonly dirty: number | null;
  readonly updated_at: string | null;
}

interface PendingPersist {
  readonly summary: RunReportSummary;
  readonly updatedAt: string;
  readonly epochBefore: number;
  readonly versionBefore: number | null;
}

export class InvalidReportSince extends Data.TaggedError("InvalidReportSince")<{
  readonly since: string;
}> {}

const isSettledStatus = (status: SummaryStatus["status"]) =>
  status === "complete" || status === "failed" || status === "ended";

const fromJoinedRow = (row: JoinedSummaryRow) => {
  if (
    row.summary_run === null ||
    row.dirty !== 0 ||
    row.workflow === null ||
    row.project === null ||
    row.status === null ||
    !isReportRunStatus(row.status) ||
    row.detail_json === null ||
    row.updated_at === null
  ) {
    return null;
  }
  const detail = Option.getOrElse(decodeSummaryDetail(row.detail_json), () => EMPTY_DETAIL);
  const disposition =
    row.disposition !== null && isDispositionKind(row.disposition) ? row.disposition : null;
  const returned: RunReportSummary = {
    runId: row.summary_run,
    created: row.summary_admitted ?? row.admitted,
    workflow: row.workflow,
    parent: row.parent,
    project: row.project,
    status: row.status,
    statusText: row.status_text,
    mr: row.mr,
    stopped: row.stopped === 1,
    answered: row.answered ?? 0,
    open: row.open ?? 0,
    rework: row.rework ?? 0,
    verifications: {
      pass: row.verifications_pass ?? 0,
      fail: row.verifications_fail ?? 0,
      unstable: row.verifications_unstable ?? 0,
    },
    closes: detail.closes,
    ...(detail.goal !== undefined && { goal: detail.goal }),
    questions: detail.questions,
    measures: {
      runId: row.summary_run,
      recordsReadable: (row.records_readable ?? 1) === 1,
      rounds:
        row.rounds_reached !== null && row.rounds_cap !== null
          ? { reached: row.rounds_reached, cap: row.rounds_cap }
          : null,
      disposition,
      steering: {
        steer: row.steering_steer ?? 0,
        followup: row.steering_followup ?? 0,
        deliver: row.steering_deliver ?? 0,
        correction: row.steering_correction ?? 0,
        byOrigin: {
          human: row.steering_human ?? 0,
          chat: row.steering_chat ?? 0,
          agent: row.steering_agent ?? 0,
          host: row.steering_host ?? 0,
        },
      },
      verifications: {
        total: row.verifications_total ?? 0,
        agent: row.verifications_agent ?? 0,
        collie: row.verifications_collie ?? 0,
        repeated: row.verifications_repeated ?? 0,
        executableOnly: row.verifications_executable_only ?? 0,
      },
      parks: detail.parks,
      recoveries: detail.recoveries,
      peakContext: {
        tokens: row.peak_context_tokens,
        agent: row.peak_context_agent,
      },
    },
  };
  return returned;
};

const detailOf = (summary: RunReportSummary) =>
  encodeSummaryDetail({
    closes: summary.closes,
    ...(summary.goal !== undefined && { goal: summary.goal }),
    questions: summary.questions,
    parks: summary.measures.parks,
    recoveries: summary.measures.recoveries,
  });

const persistSummaries = (sql: SqlClient.SqlClient, items: ReadonlyArray<PendingPersist>) => {
  if (items.length === 0) {
    return Effect.void;
  }
  return sql
    .withTransaction(
      Effect.forEach(
        items,
        ({ summary, updatedAt, epochBefore, versionBefore }) =>
          Effect.gen(function* () {
            if (outcomeMutationEpochOf(summary.runId) !== epochBefore) {
              return;
            }
            const { measures } = summary;
            const stopped = summary.stopped ? 1 : 0;
            const recordsReadable = measures.recordsReadable ? 1 : 0;
            const roundsReached = measures.rounds?.reached ?? null;
            const roundsCap = measures.rounds?.cap ?? null;
            const detailJson = detailOf(summary);
            if (versionBefore === null) {
              yield* sql`
                INSERT INTO collie_run_outcome_summaries (
                  run, admitted, workflow, parent, project, status, status_text, mr,
                  stopped, answered, open, rework,
                  verifications_pass, verifications_fail, verifications_unstable,
                  rounds_reached, rounds_cap, disposition,
                  steering_steer, steering_followup, steering_deliver, steering_correction,
                  steering_human, steering_chat, steering_agent, steering_host,
                  verifications_total, verifications_agent, verifications_collie,
                  verifications_repeated, verifications_executable_only,
                  peak_context_tokens, peak_context_agent,
                  records_readable, detail_json, dirty, version, updated_at
                )
                SELECT
                  ${summary.runId}, ${summary.created}, ${summary.workflow}, ${summary.parent}, ${summary.project},
                  ${summary.status}, ${summary.statusText}, ${summary.mr},
                  ${stopped}, ${summary.answered}, ${summary.open}, ${summary.rework},
                  ${summary.verifications.pass}, ${summary.verifications.fail}, ${summary.verifications.unstable},
                  ${roundsReached}, ${roundsCap}, ${measures.disposition},
                  ${measures.steering.steer}, ${measures.steering.followup}, ${measures.steering.deliver}, ${measures.steering.correction},
                  ${measures.steering.byOrigin.human}, ${measures.steering.byOrigin.chat}, ${measures.steering.byOrigin.agent}, ${measures.steering.byOrigin.host},
                  ${measures.verifications.total}, ${measures.verifications.agent}, ${measures.verifications.collie},
                  ${measures.verifications.repeated}, ${measures.verifications.executableOnly},
                  ${measures.peakContext.tokens}, ${measures.peakContext.agent},
                  ${recordsReadable}, ${detailJson}, 0, 1, ${updatedAt}
                WHERE EXISTS (SELECT 1 FROM collie_runs WHERE run = ${summary.runId})
                ON CONFLICT (run) DO NOTHING
              `;
              return;
            }
            yield* sql`
              UPDATE collie_run_outcome_summaries SET
                admitted = ${summary.created},
                workflow = ${summary.workflow},
                parent = ${summary.parent},
                project = ${summary.project},
                status = ${summary.status},
                status_text = ${summary.statusText},
                mr = ${summary.mr},
                stopped = ${stopped},
                answered = ${summary.answered},
                open = ${summary.open},
                rework = ${summary.rework},
                verifications_pass = ${summary.verifications.pass},
                verifications_fail = ${summary.verifications.fail},
                verifications_unstable = ${summary.verifications.unstable},
                rounds_reached = ${roundsReached},
                rounds_cap = ${roundsCap},
                disposition = ${measures.disposition},
                steering_steer = ${measures.steering.steer},
                steering_followup = ${measures.steering.followup},
                steering_deliver = ${measures.steering.deliver},
                steering_correction = ${measures.steering.correction},
                steering_human = ${measures.steering.byOrigin.human},
                steering_chat = ${measures.steering.byOrigin.chat},
                steering_agent = ${measures.steering.byOrigin.agent},
                steering_host = ${measures.steering.byOrigin.host},
                verifications_total = ${measures.verifications.total},
                verifications_agent = ${measures.verifications.agent},
                verifications_collie = ${measures.verifications.collie},
                verifications_repeated = ${measures.verifications.repeated},
                verifications_executable_only = ${measures.verifications.executableOnly},
                peak_context_tokens = ${measures.peakContext.tokens},
                peak_context_agent = ${measures.peakContext.agent},
                records_readable = ${recordsReadable},
                detail_json = ${detailJson},
                dirty = 0,
                version = version + 1,
                updated_at = ${updatedAt}
              WHERE run = ${summary.runId} AND version = ${versionBefore}
            `;
          }),
        { discard: true },
      ),
    )
    .pipe(Effect.orDie);
};

export const computeSummaries = Effect.fn("OutcomeSummaries.compute")(function* (opts: {
  readonly stateDir: string;
  readonly rows: ReadonlyArray<RunRow>;
  readonly resolveStatus: (row: RunRow, finalAt: string | null) => Effect.Effect<SummaryStatus>;
}) {
  const { stateDir, rows, resolveStatus } = opts;
  const computed = new Map<string, RunReportSummary>();
  if (rows.length === 0) {
    return computed;
  }
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store;
  const runRecords = yield* RunRecords;
  const launches = yield* Launches;
  const deliveries = yield* Deliveries;
  const updatedAt = yield* nowIso;
  const toPersist: Array<PendingPersist> = [];

  for (const chunk of Arr.chunksOf(rows, CHUNK_SIZE)) {
    const ids = Arr.map(chunk, (row) => row.run);
    // WARNING: capture each Run's epoch and summary version before reading its records so concurrent writes are never marked clean.
    const epochsBefore = new Map<string, number>();
    for (const id of ids) {
      epochsBefore.set(id, outcomeMutationEpochOf(id));
    }
    const existingRows = yield* sql<{ readonly run: string; readonly version: number }>`
      SELECT run, version FROM collie_run_outcome_summaries WHERE run IN ${sql.in(ids)}
    `.pipe(Effect.orDie);
    const versionsBefore = new Map<string, number>();
    for (const one of existingRows) {
      versionsBefore.set(one.run, one.version);
    }

    const [
      decisionsByRun,
      terminalsByRun,
      mrsByRun,
      intentsByRun,
      controlsByRun,
      dispositionsByRun,
      verificationBriefsByRun,
      metricLinesByRun,
      stepLinesByRun,
      auditLinesByRun,
      launchesByRun,
      deliveriesByRun,
    ] = yield* Effect.all([
      store.askedOf(ids),
      runRecords.factsOf(ids, TERMINAL),
      runRecords.factsOf(ids, MERGE_REQUEST),
      runRecords.factsOf(ids, INTENT_FILE),
      runRecords.controlsIn(ids),
      runRecords.dispositionsOf(ids),
      runRecords.briefsOf(ids, VERIFICATIONS_JOURNAL),
      runRecords.linesOf(ids, METRICS_JOURNAL),
      runRecords.linesOf(ids, STEPS),
      runRecords.linesOf(ids, "operations.jsonl"),
      launches.of(ids),
      deliveries.newestOf(ids),
    ]);

    const needFinal = Arr.filter(chunk, (row) => {
      const raw = terminalsByRun.get(row.run);
      return raw === undefined || Option.isNone(decodeTerminalStatus(raw));
    });
    const finalsByRun = new Map<string, string>();
    if (needFinal.length > 0) {
      const needIds = Arr.map(needFinal, (row) => row.run);
      const finalRows = yield* sql<{ readonly run: string; readonly final_at: string }>`
        SELECT run, final_at FROM collie_run_card_latest
        WHERE run IN ${sql.in(needIds)} AND final_at IS NOT NULL
      `.pipe(Effect.orDie);
      for (const one of finalRows) {
        finalsByRun.set(one.run, one.final_at);
      }
    }

    for (const row of chunk) {
      const rawTerminal = terminalsByRun.get(row.run);
      const terminal =
        rawTerminal === undefined
          ? undefined
          : Option.getOrUndefined(decodeTerminalStatus(rawTerminal));
      const status: SummaryStatus =
        terminal !== undefined
          ? terminal
          : yield* resolveStatus(row, finalsByRun.get(row.run) ?? null);

      const rawMr = mrsByRun.get(row.run);
      const mr = rawMr === undefined ? null : Str.trim(rawMr) || null;
      const stopped = Arr.some(controlsByRun.get(row.run) ?? [], (one) => one.control === STOP);
      const decisions = Arr.map(decisionsByRun.get(row.run) ?? [], (one) => ({
        name: one.decision,
        answer: one.answer,
        superseded: one.superseded,
      }));
      const metrics = Arr.flatMap(metricLinesByRun.get(row.run) ?? [], (line) =>
        Option.toArray(decodeMetricLine(line)),
      );
      const auditLines = Arr.flatMap(auditLinesByRun.get(row.run) ?? [], (line) =>
        Option.toArray(decodeAuditLine(line)),
      );
      const stepLines = Arr.flatMap(stepLinesByRun.get(row.run) ?? [], (line) =>
        Option.toArray(decodeStepLine(line)),
      );
      const verifications = Arr.flatMap(verificationBriefsByRun.get(row.run) ?? [], (line) =>
        Option.toArray(decodeVerificationBrief(line)),
      );
      const decodedDeliveries = Arr.flatMap(deliveriesByRun.get(row.run) ?? [], (line) =>
        Option.toArray(decodeDeliveryLine(line)),
      );
      const runLaunches: ReadonlyArray<Launched> = launchesByRun.get(row.run) ?? [];
      const rounds = yield* roundsOfLaunches(stateDir, row.run, runLaunches);
      const disposition = dispositionsByRun.get(row.run)?.kind ?? null;

      const records: OutcomeRecords = {
        rounds,
        disposition,
        steering: steeringIn(auditLines, decodedDeliveries),
        verifications: Arr.map(verifications, (one) => ({
          name: one.name,
          executable: one.executable,
          argv: one.argv,
          cwd: one.cwd,
          start: `${one.start.head_sha}:${one.start.fingerprint}`,
          result: one.result,
          by: one.by,
        })),
        moved: Arr.flatMap(stepLines, (line) =>
          line.kind === "enter" || line.kind === "leave" ? [line.at] : [],
        ),
        resumes: resumesIn(auditLines),
      };

      const input = Option.getOrElse(decodeInputJson(row.input), () => ({}));
      const rawIntent = isSettledStatus(status.status) ? undefined : intentsByRun.get(row.run);
      const intentGoal =
        rawIntent === undefined
          ? undefined
          : (Option.getOrUndefined(decodeIntentGoal(rawIntent))?.goal ?? undefined);
      const runMetrics = metricsOf(metrics, row.admitted);
      const summary = summarizeRunReport({
        runId: row.run,
        created: row.admitted,
        workflow: row.workflow,
        parent: row.parent,
        project: row.project,
        status,
        mr,
        stopped,
        decisions,
        input,
        ...(intentGoal !== undefined && Str.trim(intentGoal) !== "" && { goal: intentGoal }),
        runMetrics: { rework: runMetrics.rework, verifications: runMetrics.verifications },
        metrics,
        records,
      });
      computed.set(row.run, summary);
      if (isSettledStatus(status.status)) {
        toPersist.push({
          summary,
          updatedAt,
          epochBefore: epochsBefore.get(row.run) ?? 0,
          versionBefore: versionsBefore.get(row.run) ?? null,
        });
      }
    }
  }

  yield* persistSummaries(sql, toPersist);
  return computed;
});

const SUMMARY_JOIN_COLUMNS = (sql: SqlClient.SqlClient) => sql`
  r.run, r.admitted,
  s.run AS summary_run, s.admitted AS summary_admitted,
  s.workflow, s.parent, s.project, s.status, s.status_text, s.mr,
  s.stopped, s.answered, s.open, s.rework,
  s.verifications_pass, s.verifications_fail, s.verifications_unstable,
  s.rounds_reached, s.rounds_cap, s.disposition,
  s.steering_steer, s.steering_followup, s.steering_deliver, s.steering_correction,
  s.steering_human, s.steering_chat, s.steering_agent, s.steering_host,
  s.verifications_total, s.verifications_agent, s.verifications_collie,
  s.verifications_repeated, s.verifications_executable_only,
  s.peak_context_tokens, s.peak_context_agent,
  s.records_readable, s.detail_json, s.dirty, s.updated_at
`;

export const readReport = Effect.fn("OutcomeSummaries.readReport")(function* (opts: {
  readonly stateDir: string;
  readonly since: string | null;
  readonly resolveStatus: (row: RunRow, finalAt: string | null) => Effect.Effect<SummaryStatus>;
}) {
  const { stateDir, since, resolveStatus } = opts;
  let sinceIso: string | null = null;
  if (since !== null) {
    const from = epochMs(since);
    if (!Number.isFinite(from)) {
      return yield* new InvalidReportSince({ since });
    }
    sinceIso = DateTime.formatIso(DateTime.makeUnsafe(from));
  }
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store;
  const cols = SUMMARY_JOIN_COLUMNS(sql);
  const joined = yield* (
    sinceIso === null
      ? sql<JoinedSummaryRow>`
        SELECT ${cols}
        FROM collie_runs r
        LEFT JOIN collie_run_outcome_summaries s ON s.run = r.run
        ORDER BY r.admitted, r.run
      `
      : sql<JoinedSummaryRow>`
        SELECT ${cols}
        FROM collie_runs r
        LEFT JOIN collie_run_outcome_summaries s ON s.run = r.run
        WHERE r.admitted >= ${sinceIso}
        ORDER BY r.admitted, r.run
      `
  ).pipe(Effect.orDie);

  const clean = new Map<string, RunReportSummary>();
  const missing: Array<string> = [];
  for (const row of joined) {
    const cached = fromJoinedRow(row);
    if (cached !== null) {
      clean.set(row.run, cached);
    } else {
      missing.push(row.run);
    }
  }

  let fresh = new Map<string, RunReportSummary>();
  if (missing.length > 0) {
    const runRows: Array<RunRow> = [];
    for (const chunk of Arr.chunksOf(missing, CHUNK_SIZE)) {
      runRows.push(...(yield* store.ofRuns(chunk)));
    }
    fresh = yield* computeSummaries({ stateDir, rows: runRows, resolveStatus });
  }

  const ordered: Array<RunReportSummary> = [];
  for (const row of joined) {
    const found = clean.get(row.run) ?? fresh.get(row.run);
    if (found !== undefined) {
      ordered.push(found);
    }
  }
  return reportFromSummaries(ordered, since);
});

export const materializeSettledSummary = Effect.fn("OutcomeSummaries.materializeSettled")(
  function* (stateDir: string, runId: string, status: SummaryStatus) {
    if (!isSettledStatus(status.status)) {
      return;
    }
    const store = yield* Store;
    const row = yield* store.run(runId);
    if (row === null) {
      return;
    }
    yield* computeSummaries({
      stateDir,
      rows: [row],
      resolveStatus: () => Effect.succeed(status),
    });
  },
);
