import * as Arr from "effect/Array";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Data, DateTime, Effect, Result, Schema, flow } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Types from "effect/Types";
import { AuditLine } from "./audit";
import { STOP } from "./controls";
import { stringifyJson } from "./json";
import { Launches } from "./launches";
import type { Launched } from "./launches";
import { MetricSchema, metricsOf, recoveriesIn } from "./metrics";
import type { Metric } from "./metrics";
import { originOf, reasonOf, resumesIn, roundsOfLaunches } from "./outcomes";
import type { Measures, Origin, OutcomeRecords } from "./outcomes";
import { ParkCause } from "./park-cause";
import { resultText } from "./report";
import type { Report, WorkflowTally } from "./report";
import { RecoveryAction, ReportRunStatus } from "./report-model";
import {
  MERGE_REQUEST,
  METRICS_JOURNAL,
  RunRecords,
  STEPS,
  VERIFICATIONS_JOURNAL,
} from "./run-records";
import { Deliveries, DeliverySchema } from "./steering";
import { isSuperseded, isUnanswered, Store } from "./store";
import type { DecisionRow, RunRow } from "./store";
import { StepLine } from "./steps";
import { epochMs, nowIso } from "./time";

const STEERING = ["steer", "followup", "deliver", "correction"] as const;
type SteeringKind = (typeof STEERING)[number];

const DISPOSITIONS = ["merged", "superseded", "abandoned"] as const;
type DispositionKind = (typeof DISPOSITIONS)[number];

const COLLECT_EXPIRY = "has written nothing";
const CLOSES = /Closes #(\d+)/gi;
const CHUNK_SIZE = 500;
const TERMINAL = "terminal.json";

export type SummaryStatus =
  | { readonly status: "complete"; readonly value: Schema.Json }
  | { readonly status: "failed"; readonly reason: string; readonly entry: string }
  | { readonly status: "ended"; readonly at: string }
  | { readonly status: "suspended" }
  | { readonly status: "pending" };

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
const isText = Schema.is(Schema.String);
const isReportRunStatus = Schema.is(ReportRunStatus);
const isDispositionKind = Schema.is(Schema.Literals(DISPOSITIONS));

const EMPTY_DETAIL: SummaryDetail = {
  closes: [],
  questions: [],
  parks: { byCause: [], byReason: [], collectExpiries: 0 },
  recoveries: [],
};

export interface OutcomeSummaryRow {
  readonly run: string;
  readonly admitted: string;
  readonly workflow: string;
  readonly parent: string | null;
  readonly project: string;
  readonly status: ReportRunStatus;
  readonly status_text: string | null;
  readonly mr: string | null;
  readonly stopped: number;
  readonly answered: number;
  readonly open: number;
  readonly rework: number;
  readonly verifications_pass: number;
  readonly verifications_fail: number;
  readonly verifications_unstable: number;
  readonly rounds_reached: number | null;
  readonly rounds_cap: number | null;
  readonly disposition: DispositionKind | null;
  readonly steering_steer: number;
  readonly steering_followup: number;
  readonly steering_deliver: number;
  readonly steering_correction: number;
  readonly steering_human: number;
  readonly steering_chat: number;
  readonly steering_agent: number;
  readonly steering_host: number;
  readonly verifications_total: number;
  readonly verifications_agent: number;
  readonly verifications_collie: number;
  readonly verifications_repeated: number;
  readonly verifications_executable_only: number;
  readonly peak_context_tokens: number | null;
  readonly peak_context_agent: string | null;
  readonly records_readable: number;
  readonly detail_json: string;
  readonly dirty: number;
  readonly updated_at: string;
}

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

export class InvalidReportSince extends Data.TaggedError("InvalidReportSince")<{
  readonly since: string;
}> {}

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) {
    return null;
  }
  const sorted = Arr.sortWith(
    values,
    (value) => value,
    (a, b) => Num.sign(a - b),
  );
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

const executableName = (path: string) => Str.split(path, "/").at(-1) ?? path;

const closesInInput = (raw: string) => {
  const input = Option.getOrUndefined(decodeInputJson(raw));
  if (input === undefined) {
    return [];
  }
  const texts = Arr.filter(Rec.values(input), (value): value is string => isText(value));
  return [
    ...new Set(
      Arr.flatMap(texts, (text) =>
        Arr.map([...pipe(text, Str.matchAll(CLOSES))], (match) => Number(match[1])),
      ),
    ),
  ];
};

const isSettledStatus = (status: SummaryStatus["status"]) =>
  status === "complete" || status === "failed" || status === "ended";

const asSummaryRow = (row: JoinedSummaryRow) => {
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
  const disposition =
    row.disposition !== null && isDispositionKind(row.disposition) ? row.disposition : null;
  const returned: OutcomeSummaryRow = {
    run: row.summary_run,
    admitted: row.summary_admitted ?? row.admitted,
    workflow: row.workflow,
    parent: row.parent,
    project: row.project,
    status: row.status,
    status_text: row.status_text,
    mr: row.mr,
    stopped: row.stopped ?? 0,
    answered: row.answered ?? 0,
    open: row.open ?? 0,
    rework: row.rework ?? 0,
    verifications_pass: row.verifications_pass ?? 0,
    verifications_fail: row.verifications_fail ?? 0,
    verifications_unstable: row.verifications_unstable ?? 0,
    rounds_reached: row.rounds_reached,
    rounds_cap: row.rounds_cap,
    disposition,
    steering_steer: row.steering_steer ?? 0,
    steering_followup: row.steering_followup ?? 0,
    steering_deliver: row.steering_deliver ?? 0,
    steering_correction: row.steering_correction ?? 0,
    steering_human: row.steering_human ?? 0,
    steering_chat: row.steering_chat ?? 0,
    steering_agent: row.steering_agent ?? 0,
    steering_host: row.steering_host ?? 0,
    verifications_total: row.verifications_total ?? 0,
    verifications_agent: row.verifications_agent ?? 0,
    verifications_collie: row.verifications_collie ?? 0,
    verifications_repeated: row.verifications_repeated ?? 0,
    verifications_executable_only: row.verifications_executable_only ?? 0,
    peak_context_tokens: row.peak_context_tokens,
    peak_context_agent: row.peak_context_agent,
    records_readable: row.records_readable ?? 1,
    detail_json: row.detail_json,
    dirty: row.dirty,
    updated_at: row.updated_at,
  };
  return returned;
};

export const buildSummaryRow = (opts: {
  readonly row: RunRow;
  readonly status: SummaryStatus;
  readonly mr: string | null;
  readonly stopped: boolean;
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly metrics: ReadonlyArray<Metric>;
  readonly records: OutcomeRecords | null;
  readonly updatedAt: string;
}) => {
  const { row, status, mr, stopped, decisions, metrics, records, updatedAt } = opts;
  const open = Arr.filter(decisions, isUnanswered).length;
  const answered = Arr.filter(
    decisions,
    (decision) => !isUnanswered(decision) && !isSuperseded(decision),
  ).length;
  const questions = Arr.map(
    Arr.filter(decisions, (decision) => !isSuperseded(decision)),
    ({ decision, answer }) => ({ name: decision, answer }),
  );
  const runMetrics = metricsOf(metrics, row.admitted);

  const halts = Arr.filter(metrics, (line) => line.kind === "halt");
  const moved = Arr.map(records?.moved ?? [], epochMs);
  const parkCauses = new Map<
    ParkCause,
    { count: number; waits: Array<number>; humanResumes: number }
  >();
  const parkCauseOf = (cause: ParkCause) => {
    const kept = parkCauses.get(cause) ?? { count: 0, waits: [], humanResumes: 0 };
    parkCauses.set(cause, kept);
    return kept;
  };
  const parkReasons = new Map<string, number>();
  let collectExpiries = 0;

  for (const line of halts) {
    const at = epochMs(line.at);
    const kept = parkCauseOf(line.cause ?? "unknown");
    kept.count += 1;
    const next = Arr.findFirst(moved, (when) => when > at);
    if (Option.isSome(next)) {
      kept.waits.push(next.value - at);
    }
    if (pipe(line.note, Str.includes(COLLECT_EXPIRY))) {
      collectExpiries += 1;
    } else {
      const reason = reasonOf(line.note);
      parkReasons.set(reason, (parkReasons.get(reason) ?? 0) + 1);
    }
  }

  for (const resume of records?.resumes ?? []) {
    if (originOf(resume.origin) !== "human") {
      continue;
    }
    const at = epochMs(resume.at);
    const parkedFor = Arr.findLast(halts, (line) => epochMs(line.at) <= at);
    if (Option.isNone(parkedFor)) {
      continue;
    }
    const parkedAt = epochMs(parkedFor.value.at);
    if (Arr.some(moved, (when) => when > parkedAt && when < at)) {
      continue;
    }
    parkCauseOf(parkedFor.value.cause ?? "unknown").humanResumes += 1;
  }

  const recoveries = new Map<
    string,
    {
      cause: ParkCause;
      action: RecoveryAction;
      count: number;
      waits: Array<number>;
      falseRecoveries: number;
      escalations: number;
      healMs: number;
    }
  >();
  for (const line of recoveriesIn(metrics)) {
    if (line.action === undefined) {
      continue;
    }
    if (line.action === "resumed" && line.outcome !== "resumed") {
      continue;
    }
    if (line.action === "healed" && (line.outcome === "skipped" || line.outcome === "claimed")) {
      continue;
    }
    const cause = line.cause ?? "unknown";
    const key = `${cause} ${line.action}`;
    const kept = recoveries.get(key) ?? {
      cause,
      action: line.action,
      count: 0,
      waits: [],
      falseRecoveries: 0,
      escalations: 0,
      healMs: 0,
    };
    recoveries.set(key, kept);
    kept.count += 1;
    if (line.outcome === "output-written") {
      kept.waits.push(line.value);
    }
    if (line.action === "healed" && line.outcome !== "started") {
      kept.healMs += line.value;
      if (line.outcome === "recovered") {
        kept.waits.push(line.value);
      } else {
        kept.escalations += 1;
      }
      if (line.outcome === "false-recovery") {
        kept.falseRecoveries += 1;
      }
    }
    if (line.action === "resumed") {
      const claim =
        Option.getOrUndefined(
          Arr.findFirst(
            metrics,
            (one) => one.recoveryId === line.recoveryId && one.outcome === "claimed",
          ),
        ) ?? line;
      const nextPark = Option.getOrUndefined(
        Arr.findFirst(
          halts,
          (one) =>
            epochMs(one.at) >= epochMs(claim.at) &&
            (line.park === undefined ||
              one.park !== line.park ||
              (one.since !== undefined && one.since !== line.since)),
        ),
      );
      if (nextPark?.cause === cause) {
        kept.falseRecoveries += 1;
      } else {
        const next = Option.getOrUndefined(Arr.findFirst(moved, (at) => at >= epochMs(claim.at)));
        kept.waits.push(
          next === undefined || line.since === undefined
            ? line.value
            : Math.max(0, next - epochMs(line.since)),
        );
      }
    }
  }

  const peak = Arr.reduce<Metric, Metric | null>(
    Arr.filter(metrics, (line) => line.kind === "context"),
    null,
    (top, line) => (top === null || line.value > top.value ? line : top),
  );

  let roundsReached: number | null = null;
  let roundsCap: number | null = null;
  let disposition: DispositionKind | null = null;
  const steeringKinds: Record<SteeringKind, number> = {
    steer: 0,
    followup: 0,
    deliver: 0,
    correction: 0,
  };
  const steeringOrigins: Record<Origin, number> = {
    human: 0,
    chat: 0,
    agent: 0,
    host: 0,
  };
  let verificationsTotal = 0;
  let verificationsAgent = 0;
  let verificationsRepeated = 0;
  let verificationsExecutableOnly = 0;

  if (records !== null) {
    const rally = Arr.filter(records.rounds, (one) => one.of > 1);
    if (rally.length > 0) {
      roundsReached = Math.max(...Arr.map(rally, (one) => one.round));
      roundsCap = Math.max(...Arr.map(rally, (one) => one.of));
    }
    disposition = records.disposition;
    for (const { kind, origin } of records.steering) {
      steeringKinds[kind] += 1;
      steeringOrigins[originOf(origin)] += 1;
    }
    if (records.verifications.length > 0) {
      const seen = new Set<string>();
      for (const one of records.verifications) {
        if (one.by === "agent") {
          verificationsAgent += 1;
        }
        const key = stringifyJson([
          one.name,
          one.executable,
          one.argv,
          one.cwd,
          one.start,
          one.result,
          one.by,
        ]);
        if (seen.has(key)) {
          verificationsRepeated += 1;
        }
        seen.add(key);
        if (one.name === executableName(one.executable)) {
          verificationsExecutableOnly += 1;
        }
      }
      verificationsTotal = records.verifications.length;
    }
  }

  const detail: SummaryDetail = {
    closes: closesInInput(row.input),
    questions,
    parks: {
      byCause: Arr.map([...parkCauses], ([cause, one]) => ({
        cause,
        count: one.count,
        waits: one.waits,
        humanResumes: one.humanResumes,
      })),
      byReason: Arr.map([...parkReasons], ([reason, count]) => ({ reason, count })),
      collectExpiries,
    },
    recoveries: [...recoveries.values()],
  };

  const statusText =
    status.status === "failed"
      ? status.reason
      : status.status === "complete"
        ? resultText(status.value)
        : null;

  const returned: OutcomeSummaryRow = {
    run: row.run,
    admitted: row.admitted,
    workflow: row.workflow,
    parent: row.parent,
    project: row.project,
    status: status.status,
    status_text: statusText,
    mr,
    stopped: stopped ? 1 : 0,
    answered,
    open,
    rework: runMetrics.rework,
    verifications_pass: runMetrics.verifications.pass,
    verifications_fail: runMetrics.verifications.fail,
    verifications_unstable: runMetrics.verifications.unstable,
    rounds_reached: roundsReached,
    rounds_cap: roundsCap,
    disposition,
    steering_steer: steeringKinds.steer,
    steering_followup: steeringKinds.followup,
    steering_deliver: steeringKinds.deliver,
    steering_correction: steeringKinds.correction,
    steering_human: steeringOrigins.human,
    steering_chat: steeringOrigins.chat,
    steering_agent: steeringOrigins.agent,
    steering_host: steeringOrigins.host,
    verifications_total: verificationsTotal,
    verifications_agent: verificationsAgent,
    verifications_collie: verificationsTotal - verificationsAgent,
    verifications_repeated: verificationsRepeated,
    verifications_executable_only: verificationsExecutableOnly,
    peak_context_tokens: peak?.value ?? null,
    peak_context_agent: peak?.subject ?? null,
    records_readable: records === null ? 0 : 1,
    detail_json: encodeSummaryDetail(detail),
    dirty: 0,
    updated_at: updatedAt,
  };
  return returned;
};

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

export const reportFromSummaries = (
  summaries: ReadonlyArray<OutcomeSummaryRow>,
  since: string | null,
) => {
  const from = since === null ? -Infinity : epochMs(since);
  const recent = Arr.filter(summaries, (summary) => epochMs(summary.admitted) >= from);
  const kept = Arr.sortWith(
    recent,
    (value) => value,
    (a, b) => Num.sign(epochMs(a.admitted) - epochMs(b.admitted)),
  );

  const tallies = new Map<string, Mutable<WorkflowTally>>();
  const failed: Mutable<Report["failed"]> = [];
  const completed: Mutable<Report["completed"]> = [];
  const stopped: Mutable<Report["stopped"]> = [];
  const runs: Array<Report["runs"][number]> = [];

  const rounds: Array<{ runId: string; reached: number; cap: number }> = [];
  const dispositions: Record<DispositionKind, Array<string>> = {
    merged: [],
    superseded: [],
    abandoned: [],
  };
  const steeringRuns: Array<Measures["steering"]["runs"][number]> = [];
  const steeringByOrigin: Record<Origin, { count: number; runs: Array<string> }> = {
    human: { count: 0, runs: [] },
    chat: { count: 0, runs: [] },
    agent: { count: 0, runs: [] },
    host: { count: 0, runs: [] },
  };
  const verificationRuns: Array<Measures["verifications"]["runs"][number]> = [];
  let repeatedCount = 0;
  const repeatedRuns: Array<string> = [];
  let executableOnlyCount = 0;
  const executableOnlyRuns: Array<string> = [];
  const parkCauses = new Map<
    ParkCause,
    { count: number; runs: Array<string>; waits: Array<number>; humanResumes: number }
  >();
  const parkReasons = new Map<string, { count: number; runs: Array<string> }>();
  let collectExpiryCount = 0;
  const collectExpiryRuns: Array<string> = [];
  const recoveryByKey = new Map<
    string,
    {
      cause: ParkCause;
      action: RecoveryAction;
      count: number;
      runs: Array<string>;
      waits: Array<number>;
      falseRecoveries: number;
      escalations: number;
      healMs: number;
    }
  >();
  const peakContext: Array<Measures["peakContext"][number]> = [];

  for (const summary of kept) {
    const detail = Option.getOrElse(decodeSummaryDetail(summary.detail_json), () => EMPTY_DETAIL);
    const { run: runId, workflow, status } = summary;
    let tally = tallies.get(workflow);
    if (tally === undefined) {
      tally = {
        workflow,
        total: 0,
        complete: 0,
        ended: 0,
        failed: 0,
        suspended: 0,
        pending: 0,
        stopped: 0,
        withMr: 0,
        answered: 0,
        open: 0,
        rework: 0,
        verifications: { pass: 0, fail: 0, unstable: 0 },
      };
      tallies.set(workflow, tally);
    }
    tally.total += 1;
    tally[status] += 1;
    if (status === "failed") {
      failed.push({ runId, workflow, reason: summary.status_text ?? "" });
    }
    if (status === "complete") {
      completed.push({
        runId,
        workflow,
        value: summary.status_text ?? "",
        mr: summary.mr,
      });
    }
    if (summary.stopped === 1) {
      tally.stopped += 1;
      stopped.push({ runId, workflow });
    }
    if (summary.mr !== null) {
      tally.withMr += 1;
    }
    tally.open += summary.open;
    tally.answered += summary.answered;
    tally.rework += summary.rework;
    tally.verifications.pass += summary.verifications_pass;
    tally.verifications.fail += summary.verifications_fail;
    tally.verifications.unstable += summary.verifications_unstable;

    runs.push({
      runId,
      workflow,
      parent: summary.parent,
      project: summary.project,
      created: summary.admitted,
      status,
      closes: detail.closes,
      mr: summary.mr,
      merged: summary.records_readable === 1 && summary.disposition === "merged",
      questions: detail.questions,
    });

    for (const entry of detail.parks.byCause) {
      const agg = parkCauses.get(entry.cause) ?? { count: 0, runs: [], waits: [], humanResumes: 0 };
      parkCauses.set(entry.cause, agg);
      agg.count += entry.count;
      if (entry.count > 0) {
        agg.runs.push(runId);
      }
      agg.waits.push(...entry.waits);
      agg.humanResumes += entry.humanResumes;
    }
    for (const entry of detail.parks.byReason) {
      const agg = parkReasons.get(entry.reason) ?? { count: 0, runs: [] };
      parkReasons.set(entry.reason, agg);
      agg.count += entry.count;
      if (entry.count > 0) {
        agg.runs.push(runId);
      }
    }
    if (detail.parks.collectExpiries > 0) {
      collectExpiryCount += detail.parks.collectExpiries;
      collectExpiryRuns.push(runId);
    }
    for (const entry of detail.recoveries) {
      const key = `${entry.cause} ${entry.action}`;
      const agg = recoveryByKey.get(key) ?? {
        cause: entry.cause,
        action: entry.action,
        count: 0,
        runs: [],
        waits: [],
        falseRecoveries: 0,
        escalations: 0,
        healMs: 0,
      };
      recoveryByKey.set(key, agg);
      agg.count += entry.count;
      if (entry.count > 0) {
        agg.runs.push(runId);
      }
      agg.waits.push(...entry.waits);
      agg.falseRecoveries += entry.falseRecoveries;
      agg.escalations += entry.escalations;
      agg.healMs += entry.healMs;
    }
    peakContext.push({
      runId,
      tokens: summary.peak_context_tokens,
      agent: summary.peak_context_agent,
    });

    if (summary.records_readable !== 1) {
      continue;
    }
    if (summary.rounds_reached !== null && summary.rounds_cap !== null) {
      rounds.push({ runId, reached: summary.rounds_reached, cap: summary.rounds_cap });
    }
    if (summary.disposition !== null) {
      dispositions[summary.disposition].push(runId);
    }
    const steeringTotal =
      summary.steering_steer +
      summary.steering_followup +
      summary.steering_deliver +
      summary.steering_correction;
    if (steeringTotal > 0) {
      steeringRuns.push({
        runId,
        steer: summary.steering_steer,
        followup: summary.steering_followup,
        deliver: summary.steering_deliver,
        correction: summary.steering_correction,
        byOrigin: {
          human: summary.steering_human,
          chat: summary.steering_chat,
          agent: summary.steering_agent,
          host: summary.steering_host,
        },
      });
      if (summary.steering_human > 0) {
        steeringByOrigin.human.count += summary.steering_human;
        steeringByOrigin.human.runs.push(runId);
      }
      if (summary.steering_chat > 0) {
        steeringByOrigin.chat.count += summary.steering_chat;
        steeringByOrigin.chat.runs.push(runId);
      }
      if (summary.steering_agent > 0) {
        steeringByOrigin.agent.count += summary.steering_agent;
        steeringByOrigin.agent.runs.push(runId);
      }
      if (summary.steering_host > 0) {
        steeringByOrigin.host.count += summary.steering_host;
        steeringByOrigin.host.runs.push(runId);
      }
    }
    if (summary.verifications_total > 0) {
      verificationRuns.push({
        runId,
        total: summary.verifications_total,
        agent: summary.verifications_agent,
        collie: summary.verifications_collie,
      });
      if (summary.verifications_repeated > 0) {
        repeatedCount += summary.verifications_repeated;
        repeatedRuns.push(runId);
      }
      if (summary.verifications_executable_only > 0) {
        executableOnlyCount += summary.verifications_executable_only;
        executableOnlyRuns.push(runId);
      }
    }
  }

  const workflows = Arr.sortWith(
    [...tallies.values()],
    (value) => value,
    (a, b) => Num.sign(b.total - a.total || pipe(a.workflow, Str.localeCompare(b.workflow))),
  );
  const disposed =
    dispositions.merged.length + dispositions.superseded.length + dispositions.abandoned.length;
  const share = (of: ReadonlyArray<string>) => (disposed === 0 ? null : of.length / disposed);
  const atCapRuns = Arr.map(
    Arr.filter(rounds, (one) => one.reached >= one.cap),
    (one) => one.runId,
  );

  const measures: Measures = {
    rounds: {
      runs: rounds,
      median: median(Arr.map(rounds, (one) => one.reached)),
      atCap: { count: atCapRuns.length, runs: atCapRuns },
    },
    dispositions: {
      merged: {
        count: dispositions.merged.length,
        runs: dispositions.merged,
        share: share(dispositions.merged),
      },
      superseded: {
        count: dispositions.superseded.length,
        runs: dispositions.superseded,
        share: share(dispositions.superseded),
      },
      abandoned: {
        count: dispositions.abandoned.length,
        runs: dispositions.abandoned,
        share: share(dispositions.abandoned),
      },
    },
    steering: {
      runs: steeringRuns,
      byOrigin: {
        human: steeringByOrigin.human,
        chat: steeringByOrigin.chat,
        agent: steeringByOrigin.agent,
        host: steeringByOrigin.host,
      },
    },
    verifications: {
      total: Arr.reduce(verificationRuns, 0, (sum, one) => sum + one.total),
      runs: verificationRuns,
      byCollector: {
        agent: Arr.reduce(verificationRuns, 0, (sum, one) => sum + one.agent),
        collie: Arr.reduce(verificationRuns, 0, (sum, one) => sum + one.collie),
      },
      repeated: { count: repeatedCount, runs: repeatedRuns },
      executableOnly: { count: executableOnlyCount, runs: executableOnlyRuns },
    },
    parks: {
      byCause: Arr.sortWith(
        Arr.map([...parkCauses], ([cause, { count, runs: ofRuns, waits, humanResumes }]) => ({
          cause,
          count,
          runs: ofRuns,
          toNextStep:
            waits.length === 0 ? null : { median: median(waits)!, max: Math.max(...waits) },
          humanResumes,
        })),
        (value) => value,
        (a, b) => Num.sign(b.count - a.count || pipe(a.cause, Str.localeCompare(b.cause))),
      ),
      byReason: Arr.sortWith(
        Arr.map([...parkReasons], ([reason, { count, runs: ofRuns }]) => ({
          reason,
          count,
          runs: ofRuns,
        })),
        (value) => value,
        (a, b) => Num.sign(b.count - a.count || pipe(a.reason, Str.localeCompare(b.reason))),
      ),
      collectExpiries: { count: collectExpiryCount, runs: collectExpiryRuns },
    },
    recoveries: {
      byCause: Arr.sortWith(
        Arr.map(
          [...recoveryByKey.values()],
          ({ cause, action, count, runs: ofRuns, waits, falseRecoveries, escalations, healMs }) => {
            const result: Types.Mutable<Measures["recoveries"]["byCause"][number]> = {
              cause,
              action,
              count,
              runs: ofRuns,
              recovered: waits.length,
              toRecover: median(waits),
            };
            if (action === "resumed" || action === "healed") {
              result.falseRecoveries = falseRecoveries;
            }
            if (action === "healed") {
              result.escalations = escalations;
              result.healMs = healMs;
            }
            return result;
          },
        ),
        (value) => value,
        (a, b) => Num.sign(b.count - a.count || pipe(a.cause, Str.localeCompare(b.cause))),
      ),
    },
    peakContext,
  };

  const returned: Report = {
    since,
    total: kept.length,
    runs,
    workflows,
    failed,
    completed,
    stopped,
    measures,
  };
  return returned;
};

const persistSummaries = (sql: SqlClient.SqlClient, rows: ReadonlyArray<OutcomeSummaryRow>) => {
  if (rows.length === 0) {
    return Effect.void;
  }
  return sql
    .withTransaction(
      Effect.forEach(
        rows,
        (row) => sql`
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
            records_readable, detail_json, dirty, updated_at
          ) VALUES (
            ${row.run}, ${row.admitted}, ${row.workflow}, ${row.parent}, ${row.project},
            ${row.status}, ${row.status_text}, ${row.mr},
            ${row.stopped}, ${row.answered}, ${row.open}, ${row.rework},
            ${row.verifications_pass}, ${row.verifications_fail}, ${row.verifications_unstable},
            ${row.rounds_reached}, ${row.rounds_cap}, ${row.disposition},
            ${row.steering_steer}, ${row.steering_followup}, ${row.steering_deliver}, ${row.steering_correction},
            ${row.steering_human}, ${row.steering_chat}, ${row.steering_agent}, ${row.steering_host},
            ${row.verifications_total}, ${row.verifications_agent}, ${row.verifications_collie},
            ${row.verifications_repeated}, ${row.verifications_executable_only},
            ${row.peak_context_tokens}, ${row.peak_context_agent},
            ${row.records_readable}, ${row.detail_json}, 0, ${row.updated_at}
          )
          ON CONFLICT (run) DO UPDATE SET
            admitted = excluded.admitted,
            workflow = excluded.workflow,
            parent = excluded.parent,
            project = excluded.project,
            status = excluded.status,
            status_text = excluded.status_text,
            mr = excluded.mr,
            stopped = excluded.stopped,
            answered = excluded.answered,
            open = excluded.open,
            rework = excluded.rework,
            verifications_pass = excluded.verifications_pass,
            verifications_fail = excluded.verifications_fail,
            verifications_unstable = excluded.verifications_unstable,
            rounds_reached = excluded.rounds_reached,
            rounds_cap = excluded.rounds_cap,
            disposition = excluded.disposition,
            steering_steer = excluded.steering_steer,
            steering_followup = excluded.steering_followup,
            steering_deliver = excluded.steering_deliver,
            steering_correction = excluded.steering_correction,
            steering_human = excluded.steering_human,
            steering_chat = excluded.steering_chat,
            steering_agent = excluded.steering_agent,
            steering_host = excluded.steering_host,
            verifications_total = excluded.verifications_total,
            verifications_agent = excluded.verifications_agent,
            verifications_collie = excluded.verifications_collie,
            verifications_repeated = excluded.verifications_repeated,
            verifications_executable_only = excluded.verifications_executable_only,
            peak_context_tokens = excluded.peak_context_tokens,
            peak_context_agent = excluded.peak_context_agent,
            records_readable = excluded.records_readable,
            detail_json = excluded.detail_json,
            dirty = 0,
            updated_at = excluded.updated_at
        `,
        { discard: true },
      ),
    )
    .pipe(Effect.orDie);
};

const steeringFrom = (
  auditLines: ReadonlyArray<AuditLine>,
  deliveryLines: ReadonlyArray<string>,
) => {
  const steering: Array<{ kind: SteeringKind; origin: string }> = [];
  for (const line of auditLines) {
    for (const kind of STEERING) {
      if (line.operation === kind) {
        steering.push({ kind, origin: line.actor.origin });
      }
    }
  }
  const corrections = new Set<string>();
  for (const raw of deliveryLines) {
    const parsed = Option.getOrUndefined(decodeDeliveryLine(raw));
    if (parsed !== undefined && parsed.cause.kind === "correction") {
      corrections.add(parsed.causal_key);
    }
  }
  for (const _ of corrections) {
    steering.push({ kind: "correction", origin: "evaluator" });
  }
  return steering;
};

export const computeSummaries = Effect.fn("OutcomeSummaries.compute")(function* (opts: {
  readonly stateDir: string;
  readonly rows: ReadonlyArray<RunRow>;
  readonly resolveStatus: (row: RunRow, finalAt: string | null) => Effect.Effect<SummaryStatus>;
}) {
  const { stateDir, rows, resolveStatus } = opts;
  const computed = new Map<string, OutcomeSummaryRow>();
  if (rows.length === 0) {
    return computed;
  }
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store;
  const runRecords = yield* RunRecords;
  const launches = yield* Launches;
  const deliveries = yield* Deliveries;
  const updatedAt = yield* nowIso;
  const toPersist: Array<OutcomeSummaryRow> = [];

  for (const chunk of Arr.chunksOf(rows, CHUNK_SIZE)) {
    const ids = Arr.map(chunk, (row) => row.run);
    const [
      decisionsByRun,
      terminalsByRun,
      mrsByRun,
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
      const decisions = decisionsByRun.get(row.run) ?? [];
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
      const runLaunches: ReadonlyArray<Launched> = launchesByRun.get(row.run) ?? [];
      const rounds = yield* roundsOfLaunches(stateDir, row.run, runLaunches);
      const disposition = dispositionsByRun.get(row.run)?.kind ?? null;
      const steering = steeringFrom(auditLines, deliveriesByRun.get(row.run) ?? []);

      const records: OutcomeRecords = {
        rounds,
        disposition,
        steering,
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

      const summary = buildSummaryRow({
        row,
        status,
        mr,
        stopped,
        decisions,
        metrics,
        records,
        updatedAt,
      });
      computed.set(row.run, summary);
      if (isSettledStatus(status.status)) {
        toPersist.push(summary);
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

  const clean = new Map<string, OutcomeSummaryRow>();
  const missing: Array<string> = [];
  for (const row of joined) {
    const cached = asSummaryRow(row);
    if (cached !== null) {
      clean.set(row.run, cached);
    } else {
      missing.push(row.run);
    }
  }

  let fresh = new Map<string, OutcomeSummaryRow>();
  if (missing.length > 0) {
    const runRows: Array<RunRow> = [];
    for (const chunk of Arr.chunksOf(missing, CHUNK_SIZE)) {
      runRows.push(...(yield* store.ofRuns(chunk)));
    }
    fresh = yield* computeSummaries({ stateDir, rows: runRows, resolveStatus });
  }

  const ordered: Array<OutcomeSummaryRow> = [];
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
