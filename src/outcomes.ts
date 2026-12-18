import * as Num from "effect/Number";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Schema } from "effect";
import { evidenceDir, runDir } from "./engine";
import { readAudit } from "./audit";
import type { AuditLine } from "./audit";
import { readDispositions, latest } from "./disposition";
import { launchDir, readLaunches, reviewerRoundIn, stemOf } from "./launches";
import type { Launched } from "./launches";
import { deliveriesOf } from "./steering";
import { readVerifications } from "./verify";
import { recoveriesIn } from "./metrics";
import type { Metric, RecoveryAction } from "./metrics";
import type { ParkCause } from "./park-cause";
import { readStepLines } from "./steps";
import { epochMs } from "./time";
import type * as Types from "effect/Types";
import { stringifyJson } from "./json";

export const STEERING = ["steer", "followup", "deliver", "correction"] as const;
export type SteeringKind = (typeof STEERING)[number];

export const OutcomeRecords = Schema.Struct({
  rounds: Schema.Array(Schema.Struct({ round: Schema.Int, of: Schema.Int })),
  disposition: Schema.NullOr(Schema.Literals(["merged", "abandoned", "superseded"])),
  steering: Schema.Array(Schema.Struct({ kind: Schema.Literals(STEERING), origin: Schema.String })),
  verifications: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      executable: Schema.String,
      argv: Schema.Array(Schema.String),
      cwd: Schema.String,
      start: Schema.String,
      result: Schema.String,
      by: Schema.String,
    }),
  ),
  moved: Schema.optionalKey(Schema.Array(Schema.String)),
  resumes: Schema.optionalKey(
    Schema.Array(Schema.Struct({ at: Schema.String, origin: Schema.String })),
  ),
});
export type OutcomeRecords = typeof OutcomeRecords.Type;

export const resumesIn = (trail: ReadonlyArray<AuditLine>) =>
  Arr.flatMap(trail, (line) =>
    line.operation === "resume"
      ? [{ at: line.requested ?? line.at, origin: line.actor.origin }]
      : [],
  );

export const roundsOfLaunches = Effect.fn("Outcomes.roundsOfLaunches")(function* (
  stateDir: string,
  runId: string,
  launches: ReadonlyArray<Launched>,
) {
  const fs = yield* FileSystem.FileSystem;
  const rounds: Array<{ round: number; of: number }> = [];
  for (const launch of launches) {
    if (launch.role !== "reviewer") {
      continue;
    }
    if (launch.round !== undefined) {
      if (launch.round !== null && launch.of !== null && launch.of !== undefined) {
        rounds.push({ round: launch.round, of: launch.of });
      }
      continue;
    }
    const prompt = yield* fs
      .readFileString(`${launchDir(stateDir, runId)}/${stemOf(launch)}.prompt.md`)
      .pipe(Effect.orElseSucceed(() => ""));
    const found = reviewerRoundIn(prompt);
    if (found !== null) {
      rounds.push(found);
    }
  }
  return rounds;
});

export const steeringIn = (
  trail: ReadonlyArray<AuditLine>,
  deliveries: ReadonlyArray<{
    readonly cause: { readonly kind: string };
    readonly causal_key: string;
  }>,
) => {
  const steering: Array<{ kind: SteeringKind; origin: string }> = [];
  for (const line of trail) {
    for (const kind of STEERING) {
      if (line.operation === kind) {
        steering.push({ kind, origin: line.actor.origin });
      }
    }
  }
  const corrections = new Set<string>();
  for (const delivery of deliveries) {
    if (delivery.cause.kind === "correction") {
      corrections.add(delivery.causal_key);
    }
  }
  for (const _ of corrections) {
    steering.push({ kind: "correction", origin: "evaluator" });
  }
  return steering;
};

export const outcomeRecordsOf = Effect.fn("Outcomes.records")(function* (
  stateDir: string,
  runId: string,
) {
  const rounds = yield* roundsOfLaunches(stateDir, runId, yield* readLaunches(runId));
  const dir = runDir(stateDir, runId);
  const trail = yield* readAudit(dir).pipe(Effect.orElseSucceed(() => []));
  const steering = steeringIn(trail, yield* deliveriesOf(runId));
  const verifications = yield* readVerifications(evidenceDir(stateDir, runId)).pipe(
    Effect.orElseSucceed(() => []),
  );
  const returned: OutcomeRecords = {
    rounds,
    disposition:
      latest(yield* readDispositions(dir).pipe(Effect.orElseSucceed(() => [])))?.kind ?? null,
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
    moved: Arr.flatMap(yield* readStepLines(dir), (line) =>
      line.kind === "enter" || line.kind === "leave" ? [line.at] : [],
    ),
    resumes: resumesIn(trail),
  };
  return returned;
});

export interface Counted {
  readonly count: number;
  readonly runs: ReadonlyArray<string>;
}

export const ORIGINS = ["human", "chat", "agent", "host"] as const;
export type Origin = (typeof ORIGINS)[number];

export const originOf = (door: string) => {
  switch (door) {
    case "cli-tty":
    case "board":
    case "desktop":
      return "human";
    case "chat":
      return "chat";
    case "cli":
    case "agent":
      return "agent";
    default:
      return "host";
  }
};

export interface Measures {
  readonly rounds: {
    readonly runs: ReadonlyArray<{ runId: string; reached: number; cap: number }>;
    readonly median: number | null;
    readonly atCap: Counted;
  };
  readonly dispositions: Record<
    "merged" | "superseded" | "abandoned",
    Counted & { readonly share: number | null }
  >;
  readonly steering: {
    readonly runs: ReadonlyArray<
      { runId: string } & Record<SteeringKind, number> & { byOrigin: Record<Origin, number> }
    >;
    readonly byOrigin: Record<Origin, Counted>;
  };
  readonly verifications: {
    readonly total: number;
    readonly runs: ReadonlyArray<{ runId: string; total: number; agent: number; collie: number }>;
    readonly byCollector: { readonly agent: number; readonly collie: number };
    readonly repeated: Counted;
    readonly executableOnly: Counted;
  };
  readonly parks: {
    readonly byCause: ReadonlyArray<
      Counted & {
        readonly cause: ParkCause;
        readonly toNextStep: { readonly median: number; readonly max: number } | null;
        readonly humanResumes: number;
      }
    >;
    readonly byReason: ReadonlyArray<Counted & { readonly reason: string }>;
    readonly collectExpiries: Counted;
  };
  readonly recoveries: {
    readonly byCause: ReadonlyArray<
      Counted & {
        readonly cause: ParkCause;
        readonly action: RecoveryAction;
        readonly recovered: number;
        readonly toRecover: number | null;
        readonly falseRecoveries?: number;
        readonly escalations?: number;
        readonly healMs?: number;
      }
    >;
  };
  readonly peakContext: ReadonlyArray<{
    runId: string;
    tokens: number | null;
    agent: string | null;
  }>;
}

export interface RunParkCauseSummary {
  readonly cause: ParkCause;
  readonly count: number;
  readonly waits: ReadonlyArray<number>;
  readonly humanResumes: number;
}

export interface RunParkReasonSummary {
  readonly reason: string;
  readonly count: number;
}

export interface RunRecoverySummary {
  readonly cause: ParkCause;
  readonly action: RecoveryAction;
  readonly count: number;
  readonly waits: ReadonlyArray<number>;
  readonly falseRecoveries: number;
  readonly escalations: number;
  readonly healMs: number;
}

export interface RunMeasuresSummary {
  readonly runId: string;
  readonly recordsReadable: boolean;
  readonly rounds: { readonly reached: number; readonly cap: number } | null;
  readonly disposition: "merged" | "superseded" | "abandoned" | null;
  readonly steering: {
    readonly steer: number;
    readonly followup: number;
    readonly deliver: number;
    readonly correction: number;
    readonly byOrigin: Record<Origin, number>;
  };
  readonly verifications: {
    readonly total: number;
    readonly agent: number;
    readonly collie: number;
    readonly repeated: number;
    readonly executableOnly: number;
  };
  readonly parks: {
    readonly byCause: ReadonlyArray<RunParkCauseSummary>;
    readonly byReason: ReadonlyArray<RunParkReasonSummary>;
    readonly collectExpiries: number;
  };
  readonly recoveries: ReadonlyArray<RunRecoverySummary>;
  readonly peakContext: { readonly tokens: number | null; readonly agent: string | null };
}

const counted = (runs: ReadonlyArray<string>) => {
  const returned: Counted = {
    count: runs.length,
    runs: [...new Set(runs)],
  };
  return returned;
};

const countedFrom = (count: number, runs: ReadonlyArray<string>) => {
  const returned: Counted = {
    count,
    runs: [...new Set(runs)],
  };
  return returned;
};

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

const COLLECT_EXPIRY = "has written nothing";

export const reasonOf = (note: string) =>
  pipe(
    note,
    Str.replaceAll(/`[^`]*`/g, "<command>"),
    Str.replaceAll(/(?<![\w-])\/\S+/g, "<path>"),
    Str.replaceAll(/\brun-[0-9a-f]+[\w.-]*/g, "<run>"),
    Str.replaceAll(/\bw\w*:p\d+\b/g, "<pane>"),
  );

const executableName = (path: string) => Str.split(path, "/").at(-1) ?? path;

export function summarizeRunMeasures(input: {
  readonly runId: string;
  readonly records: OutcomeRecords | null;
  readonly metrics: ReadonlyArray<Metric>;
}) {
  const { runId, records, metrics } = input;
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

  let rounds: { readonly reached: number; readonly cap: number } | null = null;
  let disposition: "merged" | "superseded" | "abandoned" | null = null;
  const steering = {
    steer: 0,
    followup: 0,
    deliver: 0,
    correction: 0,
    byOrigin: { human: 0, chat: 0, agent: 0, host: 0 },
  };
  let verificationsTotal = 0;
  let verificationsAgent = 0;
  let verificationsRepeated = 0;
  let verificationsExecutableOnly = 0;

  if (records !== null) {
    const rally = Arr.filter(records.rounds, (one) => one.of > 1);
    if (rally.length > 0) {
      rounds = {
        reached: Math.max(...Arr.map(rally, (one) => one.round)),
        cap: Math.max(...Arr.map(rally, (one) => one.of)),
      };
    }
    disposition = records.disposition;
    for (const { kind, origin } of records.steering) {
      steering[kind] += 1;
      steering.byOrigin[originOf(origin)] += 1;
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

  const returned: RunMeasuresSummary = {
    runId,
    recordsReadable: records !== null,
    rounds,
    disposition,
    steering,
    verifications: {
      total: verificationsTotal,
      agent: verificationsAgent,
      collie: verificationsTotal - verificationsAgent,
      repeated: verificationsRepeated,
      executableOnly: verificationsExecutableOnly,
    },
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
    peakContext: { tokens: peak?.value ?? null, agent: peak?.subject ?? null },
  };
  return returned;
}

export function measuresFromSummaries(summaries: ReadonlyArray<RunMeasuresSummary>) {
  const rounds: Array<{ runId: string; reached: number; cap: number }> = [];
  const dispositions: Record<"merged" | "superseded" | "abandoned", Array<string>> = {
    merged: [],
    superseded: [],
    abandoned: [],
  };
  const steering: Array<Measures["steering"]["runs"][number]> = [];
  const byOrigin: Record<Origin, { count: number; runs: Array<string> }> = {
    human: { count: 0, runs: [] },
    chat: { count: 0, runs: [] },
    agent: { count: 0, runs: [] },
    host: { count: 0, runs: [] },
  };
  const verifications: Array<Measures["verifications"]["runs"][number]> = [];
  let repeatedCount = 0;
  const repeatedRuns: Array<string> = [];
  let executableOnlyCount = 0;
  const executableOnlyRuns: Array<string> = [];
  const reasons = new Map<string, { count: number; runs: Array<string> }>();
  const causes = new Map<
    ParkCause,
    { count: number; runs: Array<string>; waits: Array<number>; humanResumes: number }
  >();
  let collectExpiryCount = 0;
  const collectExpiryRuns: Array<string> = [];
  const recoveries = new Map<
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

  for (const summary of summaries) {
    const { runId } = summary;
    for (const entry of summary.parks.byCause) {
      const kept = causes.get(entry.cause) ?? { count: 0, runs: [], waits: [], humanResumes: 0 };
      causes.set(entry.cause, kept);
      kept.count += entry.count;
      if (entry.count > 0) {
        kept.runs.push(runId);
      }
      kept.waits.push(...entry.waits);
      kept.humanResumes += entry.humanResumes;
    }
    for (const entry of summary.parks.byReason) {
      const kept = reasons.get(entry.reason) ?? { count: 0, runs: [] };
      reasons.set(entry.reason, kept);
      kept.count += entry.count;
      if (entry.count > 0) {
        kept.runs.push(runId);
      }
    }
    if (summary.parks.collectExpiries > 0) {
      collectExpiryCount += summary.parks.collectExpiries;
      collectExpiryRuns.push(runId);
    }
    for (const entry of summary.recoveries) {
      const key = `${entry.cause} ${entry.action}`;
      const kept = recoveries.get(key) ?? {
        cause: entry.cause,
        action: entry.action,
        count: 0,
        runs: [],
        waits: [],
        falseRecoveries: 0,
        escalations: 0,
        healMs: 0,
      };
      recoveries.set(key, kept);
      kept.count += entry.count;
      if (entry.count > 0) {
        kept.runs.push(runId);
      }
      kept.waits.push(...entry.waits);
      kept.falseRecoveries += entry.falseRecoveries;
      kept.escalations += entry.escalations;
      kept.healMs += entry.healMs;
    }
    peakContext.push({
      runId,
      tokens: summary.peakContext.tokens,
      agent: summary.peakContext.agent,
    });

    if (!summary.recordsReadable) {
      continue;
    }
    if (summary.rounds !== null) {
      rounds.push({ runId, reached: summary.rounds.reached, cap: summary.rounds.cap });
    }
    if (summary.disposition !== null) {
      dispositions[summary.disposition].push(runId);
    }
    const steeringTotal =
      summary.steering.steer +
      summary.steering.followup +
      summary.steering.deliver +
      summary.steering.correction;
    if (steeringTotal > 0) {
      steering.push({
        runId,
        steer: summary.steering.steer,
        followup: summary.steering.followup,
        deliver: summary.steering.deliver,
        correction: summary.steering.correction,
        byOrigin: { ...summary.steering.byOrigin },
      });
      for (const origin of ORIGINS) {
        const count = summary.steering.byOrigin[origin];
        if (count > 0) {
          byOrigin[origin].count += count;
          byOrigin[origin].runs.push(runId);
        }
      }
    }
    if (summary.verifications.total > 0) {
      verifications.push({
        runId,
        total: summary.verifications.total,
        agent: summary.verifications.agent,
        collie: summary.verifications.collie,
      });
      if (summary.verifications.repeated > 0) {
        repeatedCount += summary.verifications.repeated;
        repeatedRuns.push(runId);
      }
      if (summary.verifications.executableOnly > 0) {
        executableOnlyCount += summary.verifications.executableOnly;
        executableOnlyRuns.push(runId);
      }
    }
  }

  const disposed =
    dispositions.merged.length + dispositions.superseded.length + dispositions.abandoned.length;
  const share = (of: Array<string>) => (disposed === 0 ? null : of.length / disposed);
  const atCap = Arr.map(
    Arr.filter(rounds, (one) => one.reached >= one.cap),
    (one) => one.runId,
  );
  const returned: Measures = {
    rounds: {
      runs: rounds,
      median: median(Arr.map(rounds, (one) => one.reached)),
      atCap: counted(atCap),
    },
    dispositions: {
      merged: { ...counted(dispositions.merged), share: share(dispositions.merged) },
      superseded: { ...counted(dispositions.superseded), share: share(dispositions.superseded) },
      abandoned: { ...counted(dispositions.abandoned), share: share(dispositions.abandoned) },
    },
    steering: {
      runs: steering,
      byOrigin: {
        human: countedFrom(byOrigin.human.count, byOrigin.human.runs),
        chat: countedFrom(byOrigin.chat.count, byOrigin.chat.runs),
        agent: countedFrom(byOrigin.agent.count, byOrigin.agent.runs),
        host: countedFrom(byOrigin.host.count, byOrigin.host.runs),
      },
    },
    verifications: {
      total: Arr.reduce(verifications, 0, (sum, one) => sum + one.total),
      runs: verifications,
      byCollector: {
        agent: Arr.reduce(verifications, 0, (sum, one) => sum + one.agent),
        collie: Arr.reduce(verifications, 0, (sum, one) => sum + one.collie),
      },
      repeated: countedFrom(repeatedCount, repeatedRuns),
      executableOnly: countedFrom(executableOnlyCount, executableOnlyRuns),
    },
    parks: {
      byCause: Arr.sortWith(
        Arr.map([...causes], ([cause, { count, runs: ofRuns, waits, humanResumes }]) => ({
          cause,
          ...countedFrom(count, ofRuns),
          toNextStep:
            waits.length === 0 ? null : { median: median(waits)!, max: Math.max(...waits) },
          humanResumes,
        })),
        (value) => value,
        (a, b) => Num.sign(b.count - a.count || pipe(a.cause, Str.localeCompare(b.cause))),
      ),
      byReason: Arr.sortWith(
        Arr.map([...reasons], ([reason, { count, runs: ofRuns }]) => ({
          reason,
          ...countedFrom(count, ofRuns),
        })),
        (value) => value,
        (a, b) => Num.sign(b.count - a.count || pipe(a.reason, Str.localeCompare(b.reason))),
      ),
      collectExpiries: countedFrom(collectExpiryCount, collectExpiryRuns),
    },
    recoveries: {
      byCause: Arr.sortWith(
        Arr.map(
          [...recoveries.values()],
          ({ cause, action, count, runs: ofRuns, waits, falseRecoveries, escalations, healMs }) => {
            const result: Types.Mutable<Measures["recoveries"]["byCause"][number]> = {
              cause,
              action,
              ...countedFrom(count, ofRuns),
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
  return returned;
}

export function measuresOf(
  runs: ReadonlyArray<{
    readonly runId: string;
    readonly records: OutcomeRecords | null;
    readonly metrics: ReadonlyArray<Metric>;
  }>,
) {
  return measuresFromSummaries(Arr.map(runs, summarizeRunMeasures));
}
