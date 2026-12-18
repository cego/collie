// WARNING: data only: nothing here is a threshold or refuses anything.
import * as Num from "effect/Number";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Schema, flow, Result } from "effect";
import { STOP } from "./engine";
import type { RunView } from "./engine";
import { isSuperseded, isUnanswered } from "./store";
import type { Metrics } from "./board-model";
import { epochMs, took } from "./time";
import { measuresFromSummaries, summarizeRunMeasures } from "./outcomes";
import type { Measures, OutcomeRecords, RunMeasuresSummary } from "./outcomes";
import type { Metric, RecoveryAction } from "./metrics";

const asJsonText = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const isText = Schema.is(Schema.String);
export const resultText = (value: Schema.Json) => (isText(value) ? value : asJsonText(value));

export type SummaryStatus =
  | { readonly status: "complete"; readonly value: Schema.Json }
  | { readonly status: "failed"; readonly reason: string; readonly entry: string }
  | { readonly status: "ended"; readonly at: string }
  | { readonly status: "suspended" }
  | { readonly status: "pending" };

export interface RunReportSummary {
  readonly runId: string;
  readonly created: string;
  readonly workflow: string;
  readonly parent: string | null;
  readonly project: string;
  readonly status: RunView["status"]["status"];
  readonly statusText: string | null;
  readonly mr: string | null;
  readonly stopped: boolean;
  readonly answered: number;
  readonly open: number;
  readonly rework: number;
  readonly verifications: {
    readonly pass: number;
    readonly fail: number;
    readonly unstable: number;
  };
  readonly closes: ReadonlyArray<number>;
  readonly goal?: string;
  readonly questions: ReadonlyArray<{ readonly name: string; readonly answer: string | null }>;
  readonly measures: RunMeasuresSummary;
}

export interface WorkflowTally {
  readonly workflow: string;
  readonly total: number;
  readonly complete: number;
  readonly ended: number;
  readonly failed: number;
  readonly suspended: number;
  readonly pending: number;
  readonly stopped: number;
  readonly withMr: number;
  readonly answered: number;
  readonly open: number;
  readonly rework: number;
  readonly verifications: {
    readonly pass: number;
    readonly fail: number;
    readonly unstable: number;
  };
}

export interface Report {
  readonly since: string | null;
  readonly total: number;
  readonly runs: ReadonlyArray<{
    readonly runId: string;
    readonly workflow: string;
    readonly parent: string | null;
    readonly project: string;
    readonly created: string;
    readonly status: RunView["status"]["status"];
    readonly closes: ReadonlyArray<number>;
    readonly goal?: string;
    readonly mr: string | null;
    readonly merged: boolean;
    readonly questions: ReadonlyArray<{ readonly name: string; readonly answer: string | null }>;
  }>;
  readonly workflows: ReadonlyArray<WorkflowTally>;
  readonly failed: ReadonlyArray<{ runId: string; workflow: string; reason: string }>;
  readonly completed: ReadonlyArray<{
    runId: string;
    workflow: string;
    value: string;
    mr: string | null;
  }>;
  readonly stopped: ReadonlyArray<{ runId: string; workflow: string }>;
  readonly measures: Measures;
}

// WARNING: null means the host could not read the record, not that it is empty.
export interface Recorded {
  readonly records: OutcomeRecords | null;
  readonly metrics: ReadonlyArray<Metric>;
}

const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)(?!\w)/gi;

export const goalIn = (input: RunView["input"]) => {
  const value = input.goal;
  return isText(value) && Str.trim(value) !== "" ? value : undefined;
};

export const closesIn = (input: RunView["input"], extra?: string) => {
  const texts = [
    ...Arr.filter(Rec.values(input), (value): value is string => isText(value)),
    ...(extra === undefined ? [] : [extra]),
  ];
  return [
    ...new Set(
      Arr.flatMap(texts, (text) =>
        Arr.map([...pipe(text, Str.matchAll(CLOSES))], (match) => Number(match[1])),
      ),
    ),
  ];
};

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

export function summarizeRunReport(opts: {
  readonly runId: string;
  readonly created: string;
  readonly workflow: string;
  readonly parent: string | null;
  readonly project: string;
  readonly status: SummaryStatus;
  readonly mr: string | null;
  readonly stopped: boolean;
  readonly decisions: ReadonlyArray<{
    readonly name: string;
    readonly answer: string | null;
    readonly superseded?: string | null | undefined;
  }>;
  readonly input: RunView["input"];
  readonly goal?: string;
  readonly runMetrics: {
    readonly rework: number;
    readonly verifications: {
      readonly pass: number;
      readonly fail: number;
      readonly unstable: number;
    };
  };
  readonly metrics: ReadonlyArray<Metric>;
  readonly records: OutcomeRecords | null;
}) {
  const {
    runId,
    created,
    workflow,
    parent,
    project,
    status,
    mr,
    stopped,
    decisions,
    input,
    goal: explicitGoal,
    runMetrics,
    metrics,
    records,
  } = opts;
  const open = Arr.filter(decisions, isUnanswered).length;
  const answered = Arr.filter(
    decisions,
    (decision) => !isUnanswered(decision) && !isSuperseded(decision),
  ).length;
  const questions = Arr.map(
    Arr.filter(decisions, (decision) => !isSuperseded(decision)),
    ({ name, answer }) => ({ name, answer }),
  );
  const statusText =
    status.status === "failed"
      ? status.reason
      : status.status === "complete"
        ? resultText(status.value)
        : null;
  const goal =
    explicitGoal !== undefined && Str.trim(explicitGoal) !== "" ? explicitGoal : goalIn(input);
  const returned: RunReportSummary = {
    runId,
    created,
    workflow,
    parent,
    project,
    status: status.status,
    statusText,
    mr,
    stopped,
    answered,
    open,
    rework: runMetrics.rework,
    verifications: {
      pass: runMetrics.verifications.pass,
      fail: runMetrics.verifications.fail,
      unstable: runMetrics.verifications.unstable,
    },
    closes: closesIn(input, goal),
    ...(goal !== undefined && { goal }),
    questions,
    measures: summarizeRunMeasures({ runId, records, metrics }),
  };
  return returned;
}

export function reportFromSummaries(
  summaries: ReadonlyArray<RunReportSummary>,
  since: string | null,
) {
  const from = since === null ? -Infinity : epochMs(since);
  const recent = Arr.filter(summaries, (summary) => epochMs(summary.created) >= from);
  const kept = Arr.sortWith(
    recent,
    (value) => value,
    (a, b) => Num.sign(epochMs(a.created) - epochMs(b.created)),
  );
  const tallies = new Map<string, Mutable<WorkflowTally>>();
  const failed: Mutable<Report["failed"]> = [];
  const completed: Mutable<Report["completed"]> = [];
  const stopped: Mutable<Report["stopped"]> = [];
  for (const summary of kept) {
    const { runId, workflow, status } = summary;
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
    tally.total++;
    tally[status]++;
    if (status === "failed") {
      failed.push({ runId, workflow, reason: summary.statusText ?? "" });
    }
    if (status === "complete") {
      completed.push({
        runId,
        workflow,
        value: summary.statusText ?? "",
        mr: summary.mr,
      });
    }
    if (summary.stopped) {
      tally.stopped++;
      stopped.push({ runId, workflow });
    }
    if (summary.mr !== null) {
      tally.withMr++;
    }
    tally.open += summary.open;
    tally.answered += summary.answered;
    tally.rework += summary.rework;
    tally.verifications.pass += summary.verifications.pass;
    tally.verifications.fail += summary.verifications.fail;
    tally.verifications.unstable += summary.verifications.unstable;
  }
  const workflows = Arr.sortWith(
    [...tallies.values()],
    (value) => value,
    (a, b) => Num.sign(b.total - a.total || pipe(a.workflow, Str.localeCompare(b.workflow))),
  );
  const runs = Arr.map(kept, (summary) => ({
    runId: summary.runId,
    workflow: summary.workflow,
    parent: summary.parent,
    project: summary.project,
    created: summary.created,
    status: summary.status,
    closes: summary.closes,
    ...(summary.goal !== undefined && { goal: summary.goal }),
    mr: summary.mr,
    merged: summary.measures.recordsReadable && summary.measures.disposition === "merged",
    questions: summary.questions,
  }));
  const measures = measuresFromSummaries(Arr.map(kept, (summary) => summary.measures));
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
}

const ZERO_METRICS = { rework: 0, verifications: { pass: 0, fail: 0, unstable: 0 } } as const;

export function reportOf(
  views: ReadonlyArray<RunView>,
  metrics: ReadonlyMap<string, Metrics>,
  since: string | null,
  recorded: ReadonlyMap<string, Recorded> = new Map(),
) {
  return reportFromSummaries(
    Arr.map(views, (view) => {
      const m = metrics.get(view.runId);
      const r = recorded.get(view.runId);
      return summarizeRunReport({
        runId: view.runId,
        created: view.created,
        workflow: view.workflow,
        parent: view.parent,
        project: view.project,
        status: view.status,
        mr: view.mr,
        stopped: view.controls.includes(STOP),
        decisions: view.waiting,
        input: view.input,
        runMetrics:
          m === undefined ? ZERO_METRICS : { rework: m.rework, verifications: m.verifications },
        metrics: r?.metrics ?? [],
        records: r?.records ?? null,
      });
    }),
    since,
  );
}

const capped = (lines: ReadonlyArray<string>, cap = 20) =>
  lines.length > cap ? [...lines.slice(0, cap), `  …and ${lines.length - cap} more`] : [...lines];

const percent = (share: number | null) => (share === null ? "" : ` (${Math.round(share * 100)}%)`);

const RECOVERED_FROM: Readonly<Record<RecoveryAction, string>> = {
  reminded: "turn end to Output",
  rechecked: "park to next step",
  resumed: "park to next step",
  healed: "Heal start to its judgement",
};

const citing = (runs: ReadonlyArray<string>, cap = 10) =>
  runs.length === 0
    ? ""
    : `: ${Arr.join(runs.slice(0, cap), ", ")}${runs.length > cap ? ` …and ${runs.length - cap} more` : ""}`;

const measureLines = (measures: Measures) => {
  const { rounds, dispositions, steering, verifications, parks, recoveries, peakContext } =
    measures;
  const recorded = Arr.filter(peakContext, (one) => one.tokens !== null);
  return [
    `review rounds: ${rounds.runs.length} Runs with a rally, median ${rounds.median ?? "none"}, ${rounds.atCap.count} hit the cap${citing(rounds.atCap.runs)}`,
    ...capped(Arr.map(rounds.runs, (one) => `  ${one.runId}  ${one.reached} of ${one.cap}`)),
    `dispositions: ${Arr.join(
      Arr.map(
        ["merged", "superseded", "abandoned"] as const,
        (kind) => `${dispositions[kind].count} ${kind}${percent(dispositions[kind].share)}`,
      ),
      ", ",
    )}`,
    ...Arr.flatMap(["merged", "superseded", "abandoned"] as const, (kind) =>
      dispositions[kind].count === 0 ? [] : [`  ${kind}${citing(dispositions[kind].runs)}`],
    ),
    `steering by origin: ${Arr.join(
      Arr.map(
        ["human", "chat", "agent", "host"] as const,
        (origin) => `${steering.byOrigin[origin].count} ${origin}`,
      ),
      ", ",
    )}`,
    ...capped(
      Arr.map(
        steering.runs,
        (one) =>
          `  ${one.runId}  ${one.steer} steers, ${one.followup} follow-ups, ${one.deliver} deliveries, ${one.correction} corrections`,
      ),
    ),
    `verifications: ${verifications.total}, ${verifications.byCollector.collie} by Collie, ${verifications.byCollector.agent} by agents; ${verifications.repeated.count} repeated${citing(verifications.repeated.runs)}; ${verifications.executableOnly.count} named only by their executable${citing(verifications.executableOnly.runs)}`,
    `parks by cause: ${Arr.reduce(parks.byCause, 0, (sum, one) => sum + one.count)}`,
    ...Arr.map(
      parks.byCause,
      (one) =>
        `  ${one.cause}  ${one.count} park${one.count === 1 ? "" : "s"}; ${
          one.toNextStep === null
            ? "none moved on yet"
            : `to next step median ${took(one.toNextStep.median)}, max ${took(one.toNextStep.max)}`
        }; ${one.humanResumes} human resume${one.humanResumes === 1 ? "" : "s"}${citing(one.runs)}`,
    ),
    `recoveries: ${Arr.reduce(recoveries.byCause, 0, (sum, one) => sum + one.count)}`,
    ...Arr.map(
      recoveries.byCause,
      (one) =>
        `  ${one.cause} ${one.action}  ${one.count} time${one.count === 1 ? "" : "s"}; ${one.recovered} recovered${one.falseRecoveries === undefined ? "" : `; ${one.falseRecoveries} false recover${one.falseRecoveries === 1 ? "y" : "ies"}`}${one.escalations === undefined ? "" : `; ${one.escalations} escalation${one.escalations === 1 ? "" : "s"}`}${
          one.toRecover === null
            ? ""
            : `; ${RECOVERED_FROM[one.action]} median ${took(one.toRecover)}`
        }${one.healMs === undefined ? "" : `; Heals ran ${took(one.healMs)} in all`}${citing(one.runs)}`,
    ),
    `parks: ${parks.collectExpiries.count} collect-budget expiries${citing(parks.collectExpiries.runs)}`,
    ...capped(
      Arr.map(
        parks.byReason,
        (one) => `  ${one.count}× ${pipe(one.reason, Str.slice(0, 120))}${citing(one.runs)}`,
      ),
    ),
    `peak context tokens: ${recorded.length} of ${peakContext.length} Runs recorded; the rest not recorded`,
    ...capped(Arr.map(recorded, (one) => `  ${one.runId}  ${one.tokens} on ${one.agent}`)),
  ];
};

export const reportLines = (report: Report, unreadable: string | null) => {
  const unread = unreadable === null ? [] : [`runs: ${unreadable}`];
  if (report.total === 0) {
    return Arr.join([...unread, "No runs found."], "\n");
  }
  return Arr.join(
    [
      `${report.total} Runs`,
      ...Arr.map(
        report.workflows,
        (t) =>
          `${t.workflow}  ${t.total}: ${t.complete} complete, ${t.failed} failed, ${t.suspended} suspended, ${t.pending} pending${t.ended === 0 ? "" : `, ${t.ended} ended with outcome unavailable`}; ${t.withMr} recorded a merge request; ${t.stopped} stopped; ${t.answered} decisions answered; rework ${t.rework}; verifications ${t.verifications.pass} pass, ${t.verifications.fail} fail, ${t.verifications.unstable} unstable`,
      ),
      ...(report.failed.length === 0 ? [] : ["failed:"]),
      ...capped(
        Arr.map(
          report.failed,
          (r) => `  ${r.runId}  ${r.workflow}  ${pipe(r.reason, Str.slice(0, 120))}`,
        ),
      ),
      ...(report.completed.length === 0 ? [] : ["complete:"]),
      ...capped(Arr.map(report.completed, (r) => `  ${r.runId}  ${r.workflow}  ${r.value}`)),
      ...(report.stopped.length === 0 ? [] : ["stopped:"]),
      ...capped(Arr.map(report.stopped, (r) => `  ${r.runId}  ${r.workflow}`)),
      ...measureLines(report.measures),
      ...unread,
    ],
    "\n",
  );
};
