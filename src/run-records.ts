// WARNING: each record is named by the file an older build kept it in: the import reads and the rollback writes those names.
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { Clock, Context, Effect, Layer, Option, Result, Schema, Stream, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { dataVersion, HeldRecords, StoreWrites, journalTopic } from "./store-writes";
import type { RecordTopic } from "./store-writes";
import { reviveCardsOf, touchCardsOf } from "./archive";
import { decodeBlob, decodeOptionalBlob, encodeBlob } from "./blob-codec";
import type { BlobValue } from "./blob-codec";
import { Disposition, mrId, mrsNamedIn } from "./board-model";
import { nowIso } from "./time";
import {
  entryKeyOf,
  ledgerOf,
  mergeUsageEntry,
  UsageEntry,
  usageEntryChanged,
} from "./usage-ledger-model";
import type { UsageTotalRow } from "./usage-ledger-model";

export const RUN_RECORDS_MIGRATION_ID = 25;
export const RUN_RECORDS_MIGRATION = `${RUN_RECORDS_MIGRATION_ID}_run_records`;
export const PUSHES_MIGRATION_ID = 52;
export const PUSHES_MIGRATION = `${PUSHES_MIGRATION_ID}_push_journal`;
export const PUSHES_JOURNAL = "pushes.jsonl";
export const DISPOSITION_JOURNAL = "steering/disposition.jsonl";
export const PROJECTIONS_MIGRATION = "57_push_and_disposition_projections";
export const MERGE_REQUEST = "merge-request";
const RUN_MOVED = "collie/run-moved";
const CONTROL_MOVED = "collie/run-control-moved";

export const AREAS = ["runs", "evidence"] as const;

export const recordName = (area: (typeof AREAS)[number], path: string) =>
  area === "runs" ? path : `${area}/${path}`;

export const LEGACY_JOURNALS: ReadonlyArray<string> = [
  "steps.jsonl",
  "operations.jsonl",
  "replies.jsonl",
  "reviews.jsonl",
  "ci-rechecks.jsonl",
  "ci-failed.jsonl",
  "links.jsonl",
  "link-deliveries.jsonl",
  "link-notices.jsonl",
  "metrics.jsonl",
  PUSHES_JOURNAL,
  "steering/cards.jsonl",
  "steering/disposition.jsonl",
  "steering/drift.jsonl",
  "steering/seen.jsonl",
  "steering/carded",
  "evidence/metrics.jsonl",
  "evidence/measurements.jsonl",
  "evidence/steering/verifications.jsonl",
];

export const TEXT_JOURNALS: ReadonlySet<string> = new Set(["steering/carded"]);

export const BLOB_JOURNALS: ReadonlySet<string> = new Set([
  "steering/cards.jsonl",
  "operations.jsonl",
  "reviews.jsonl",
]);
export const VERIFICATIONS_JOURNAL = "evidence/steering/verifications.jsonl";
export const CARDS_JOURNAL = "steering/cards.jsonl";
export const METRICS_JOURNAL = "evidence/metrics.jsonl";

export interface VerificationLatestRow {
  readonly run: string;
  readonly name: string;
  readonly result: string;
  readonly at: string;
  readonly step: string | null;
  readonly seconds: number | null;
  readonly executable: string | null;
  readonly place: string | null;
  readonly seq: number;
  readonly line: string;
}

export interface StepStateRow {
  readonly run: string;
  readonly current_step: string | null;
  readonly current_key: string | null;
  readonly entered_at: string | null;
  readonly last_kind: string | null;
  readonly last_at: string | null;
  readonly step_count: number;
}

export interface CardLatestRow {
  readonly run: string;
  readonly seq: number;
  readonly id: string;
  readonly kind: string;
  readonly step: string | null;
  readonly readiness: string | null;
  readonly summary: string | null;
  readonly cross_run: string | null;
  readonly at: string;
  readonly final_at: string | null;
}

export interface RecoveryStateRow {
  readonly run: string;
  readonly last_halt_at: string | null;
  readonly last_halt_park: string | null;
  readonly recovery_count: number;
  readonly recent_json: string;
}

const VerificationProjectionJson = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    result: Schema.optionalKey(Schema.String),
    at: Schema.optionalKey(Schema.String),
    step: Schema.optionalKey(Schema.NullOr(Schema.String)),
    seconds: Schema.optionalKey(Schema.Finite),
    executable: Schema.optionalKey(Schema.String),
    place: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeVerificationProj = Schema.decodeOption(VerificationProjectionJson);

const StepProjectionJson = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(Schema.String),
    at: Schema.optionalKey(Schema.String),
    step: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  }),
);
const decodeStepProj = Schema.decodeOption(StepProjectionJson);

const CardProjectionJson = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    step: Schema.optionalKey(Schema.NullOr(Schema.String)),
    readiness: Schema.optionalKey(Schema.NullOr(Schema.String)),
    summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
    cross_run: Schema.optionalKey(Schema.NullOr(Schema.String)),
    at: Schema.String,
  }),
);
const decodeCardProj = Schema.decodeOption(CardProjectionJson);

export const Push = Schema.Struct({
  at: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  mr: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  opened: Schema.Boolean,
});
export type Push = typeof Push.Type;
const decodePushProj = Schema.decodeOption(Schema.fromJsonString(Push));
const decodeDispositionProj = Schema.decodeOption(Schema.fromJsonString(Disposition));

// WARNING: a push to no merge request only replaces the Run's latest push, so reads never walk branch-only history.
const projectPush = (sql: SqlClient.SqlClient, run: string, seq: number, push: Push) =>
  Effect.gen(function* () {
    const opened = push.opened ? 1 : 0;
    yield* sql`
      INSERT INTO collie_run_push_latest (run, seq, at, branch, head, mr, url, opened)
      VALUES (${run}, ${seq}, ${push.at}, ${push.branch}, ${push.head}, ${push.mr}, ${push.url}, ${opened})
      ON CONFLICT (run) DO UPDATE SET seq = excluded.seq, at = excluded.at, branch = excluded.branch,
        head = excluded.head, mr = excluded.mr, url = excluded.url, opened = excluded.opened
      WHERE excluded.seq >= collie_run_push_latest.seq
    `;
    if (push.mr !== null) {
      yield* sql`
        INSERT OR REPLACE INTO collie_run_mr_pushes (run, seq, at, branch, head, mr, url, opened)
        VALUES (${run}, ${seq}, ${push.at}, ${push.branch}, ${push.head}, ${push.mr}, ${push.url}, ${opened})
      `;
      yield* sql`
        INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${push.mr}, ${run}, 'push')
      `;
    }
  });

const projectDisposition = (sql: SqlClient.SqlClient, run: string, seq: number, line: string) =>
  sql`
    INSERT INTO collie_run_disposition_latest (run, seq, line) VALUES (${run}, ${seq}, ${line})
    ON CONFLICT (run) DO UPDATE SET seq = excluded.seq, line = excluded.line
    WHERE excluded.seq >= collie_run_disposition_latest.seq
  `;

// WARNING: only lines that decode are projected, so each projection keeps a Run's last valid record.
export const projectPushesAndDispositions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS collie_run_pushes`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_run_mr_pushes (
      run TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at TEXT NOT NULL,
      branch TEXT NOT NULL,
      head TEXT NOT NULL,
      mr TEXT NOT NULL,
      url TEXT,
      opened INTEGER NOT NULL,
      PRIMARY KEY (run, seq)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_run_push_latest (
      run TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      at TEXT NOT NULL,
      branch TEXT NOT NULL,
      head TEXT NOT NULL,
      mr TEXT,
      url TEXT,
      opened INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_run_disposition_latest (
      run TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      line TEXT NOT NULL
    )
  `;
  yield* sql`DELETE FROM collie_run_mr_pushes`;
  yield* sql`DELETE FROM collie_run_push_latest`;
  yield* sql`DELETE FROM collie_run_disposition_latest`;
  const rows = yield* sql<{
    readonly run: string;
    readonly journal: string;
    readonly seq: number;
    readonly line: string;
  }>`
    SELECT run, journal, seq, line FROM collie_run_lines
    WHERE journal IN (${PUSHES_JOURNAL}, ${DISPOSITION_JOURNAL})
    ORDER BY run, journal, seq
  `;
  for (const row of rows) {
    if (row.journal === PUSHES_JOURNAL) {
      const push = Option.getOrUndefined(decodePushProj(row.line));
      if (push !== undefined) {
        yield* projectPush(sql, row.run, row.seq, push);
      }
    } else if (Option.isSome(decodeDispositionProj(row.line))) {
      yield* projectDisposition(sql, row.run, row.seq, row.line);
    }
  }
});

const MetricProjectionJson = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.optionalKey(Schema.String),
    at: Schema.optionalKey(Schema.String),
    park: Schema.optionalKey(Schema.String),
    recoveryId: Schema.optionalKey(Schema.String),
  }),
);
const decodeMetricProj = Schema.decodeOption(MetricProjectionJson);
const RecentArrayJson = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const decodeRecentArray = Schema.decodeOption(RecentArrayJson);
const decodeUnknownJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const LineMetaJson = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.Unknown),
    key: Schema.optionalKey(Schema.String),
  }),
);
const decodeLineMeta = Schema.decodeOption(LineMetaJson);
const IntentGoalJson = Schema.fromJsonString(
  Schema.Struct({ goal: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
);
const decodeIntentGoal = Schema.decodeUnknownOption(IntentGoalJson);
const UsageEntryJson = Schema.fromJsonString(UsageEntry);
const decodeUsageEntry = Schema.decodeUnknownOption(UsageEntryJson);
const encodeUsageEntry = flow(Schema.encodeResult(UsageEntryJson), Result.getOrThrow);
const JsonRecordCodec = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const decodeJsonRecord = Schema.decodeOption(JsonRecordCodec);
const encodeJsonRecord = flow(Schema.encodeResult(JsonRecordCodec), Result.getOrThrow);
const encodeJsonValue = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Json)),
  Result.getOrThrow,
);

const reattachTail = (line: string, tailJson: string | null) => {
  if (tailJson === null) {
    return line;
  }
  const trimmed = Str.trimEnd(line);
  if (!Str.endsWith("}")(trimmed)) {
    return line;
  }
  return trimmed === "{}"
    ? `{"tail":${tailJson}}`
    : `${Str.slice(0, -1)(trimmed)},"tail":${tailJson}}`;
};

const prepareLine = (journal: string, raw: string) => {
  const meta = Option.getOrUndefined(decodeLineMeta(raw));
  const resultKind =
    meta?.result !== undefined && Predicate.isString(meta.result) ? meta.result : undefined;
  const kind =
    journal === VERIFICATIONS_JOURNAL
      ? (resultKind ?? meta?.kind ?? meta?.operation ?? null)
      : (meta?.kind ?? meta?.operation ?? null);
  const key = meta?.key ?? null;
  if (BLOB_JOURNALS.has(journal)) {
    return { kind, key, line: "", blob: raw };
  }
  if (journal === VERIFICATIONS_JOURNAL) {
    const parsed = decodeJsonRecord(raw);
    if (Option.isSome(parsed)) {
      const { tail, ...rest } = parsed.value;
      if (tail !== undefined && tail !== null && tail !== "") {
        return { kind, key, line: encodeJsonRecord(rest), blob: encodeJsonValue(tail) };
      }
    }
  }
  return { kind, key, line: raw, blob: null };
};

export const LEGACY_FACTS: ReadonlyArray<string> = [
  "intent.json",
  "step-steering.json",
  "landing.json",
  "terminal.json",
  "merge-request",
  "nothing-to-land",
  "recovery-parent",
  "steering/judged.json",
  "evidence/approved.json",
];

export const LEGACY_FACT_PREFIXES: ReadonlyArray<string> = [
  "steering/progress/",
  "steering/externals.",
];

export const LEGACY_CONTROLS: ReadonlyArray<string> = [
  "hold",
  "stop",
  "parked",
  "park-info",
  "park-cause",
  "awaiting",
  "usage",
];
export const NOTIFIED = "notified";
export const AWAITED = "awaited";
export const RELAUNCH = "relaunch";
export const RUNNING_CHECK = "running-check";
export const FINISHED_CHECK = "finished-check";

export const addressOf = (dir: string) => {
  const run = runOfDir(dir);
  const parent = runOfDir(parentOf(dir));
  return { run, prefix: parent === "runs" || parent === "" ? "" : `${parent}/` };
};

export const STEPS = "steps.jsonl";

export const RUN_RECORDS = "collie/run-records";

const lastSlash = (path: string) => Option.getOrElse(Str.lastIndexOf("/")(path), () => -1);

export const runOfDir = (dir: string) => Str.slice(lastSlash(dir) + 1)(dir);

export const parentOf = (path: string) => Str.slice(0, Math.max(0, lastSlash(path)))(path);

export interface RunRecordsApi {
  readonly lines: (run: string, journal: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly linesOf: (
    runs: ReadonlyArray<string>,
    journal: string,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>>;
  readonly lastOf: (
    runs: ReadonlyArray<string>,
    journal: string,
    kinds: ReadonlyArray<string> | null,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>>;
  readonly briefsOf: (
    runs: ReadonlyArray<string>,
    journal: string,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>>;
  readonly append: (
    run: string,
    journal: string,
    lines: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly fact: (run: string, name: string) => Effect.Effect<string | null>;
  readonly factsOf: (
    runs: ReadonlyArray<string>,
    name: string,
  ) => Effect.Effect<ReadonlyMap<string, string>>;
  readonly factsUnder: (
    run: string,
    prefix: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly data: string }>>;
  readonly put: (run: string, name: string, value: string | null) => Effect.Effect<void>;
  // WARNING: one transaction: no other write lands between the read and the write.
  readonly update: <E, R>(
    run: string,
    name: string,
    change: (value: string | null) => Effect.Effect<string | null, E, R>,
  ) => Effect.Effect<string | null, E, R>;
  readonly activity: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, number>>;
  readonly stepSamples: Effect.Effect<
    ReadonlyArray<{ readonly workflow: string; readonly step: string; readonly ms: number }>
  >;
  readonly touch: (run: string) => Effect.Effect<void>;
  readonly control: (control: string, run: string, key?: string) => Effect.Effect<string | null>;
  readonly controlsOf: (
    control: string,
    run: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly data: string }>>;
  readonly everyControl: (
    control: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly run: string; readonly key: string; readonly data: string }>
  >;
  readonly controlsIn: (
    runs: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<ControlRow>>>;
  readonly setControl: (
    control: string,
    run: string,
    data: string | null,
    key?: string,
    moves?: string,
  ) => Effect.Effect<void>;
  readonly untilControl: (run: string, controls: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly runTold: (run: string) => Stream.Stream<void>;
  readonly latestVerifications?: (
    run: string,
  ) => Effect.Effect<ReadonlyArray<VerificationLatestRow>>;
  readonly stepState?: (run: string) => Effect.Effect<StepStateRow | null>;
  readonly cardLatest?: (run: string) => Effect.Effect<CardLatestRow | null>;
  readonly dispositionsOf: (
    runs: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Disposition>>;
  readonly recoveryState?: (run: string) => Effect.Effect<RecoveryStateRow | null>;
  readonly familyMrsOf?: (run: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly usageEvents?: (run: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly usageTotals?: (run: string) => Effect.Effect<ReadonlyArray<UsageTotalRow>>;
  readonly recordUsageEntries?: (
    run: string,
    entries: ReadonlyArray<UsageEntry>,
    healAgent?: string,
  ) => Effect.Effect<void>;
  readonly pruneUsageEvents?: (runs: ReadonlyArray<string>) => Effect.Effect<number>;
  readonly usageEventsPrunable?: (
    runs: ReadonlyArray<string>,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<{ readonly run: string; readonly bytes: number }>>;
  readonly clusterPrunable?: (
    runs: ReadonlyArray<string>,
    limit: number,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly run: string; readonly execution: string; readonly bytes: number }>
  >;
  readonly pruneClusterExecution?: (execution: string) => Effect.Effect<number>;
  readonly reclaimSpace?: (pages?: number) => Effect.Effect<void>;
}

export interface ControlRow {
  readonly control: string;
  readonly key: string;
  readonly data: string;
}

export class RunRecords extends Context.Service<RunRecords, RunRecordsApi>()("collie/RunRecords") {}

// WARNING: writing one of these does not make the Run active: it is not work the Run did.
export const BOOKKEEPING: ReadonlySet<string> = new Set([
  "open-findings",
  "blocking-findings",
  "finding-dispositions",
  "operations.jsonl",
  "steering/disposition.jsonl",
  "steering/seen.jsonl",
]);

export const STEP_SAMPLES = 10;

export const stepSamplesOf = (run: string | null) => `WITH leaves AS (
    SELECT l.run, l.key, json_extract(l.line, '$.at') AS at,
      coalesce(json_extract(l.line, '$.waited'), 0) AS waited,
      r.workflow,
      row_number() OVER (PARTITION BY l.run, l.key ORDER BY json_extract(l.line, '$.at') DESC) AS nth
    FROM collie_run_lines l JOIN collie_runs r ON r.run = l.run
    WHERE l.journal = '${STEPS}' AND l.kind = 'leave' ${run === null ? "" : "AND l.run = ?1"}
  ), entered AS (
    SELECT run, key, min(seq) AS seq FROM collie_run_lines
    WHERE journal = '${STEPS}' AND kind = 'enter' ${run === null ? "" : "AND run = ?1"} GROUP BY run, key
  ), timed AS (
    SELECT leaves.run, leaves.key, leaves.workflow, json_extract(e.line, '$.step.id') AS step, leaves.at,
      leaves.waited,
      CAST(round((julianday(leaves.at) - julianday(json_extract(e.line, '$.at'))) * 86400000) AS INTEGER) AS ms
    FROM leaves
    JOIN entered ON entered.run = leaves.run AND entered.key = leaves.key
    JOIN collie_run_lines e ON e.run = entered.run AND e.journal = '${STEPS}' AND e.seq = entered.seq
    WHERE leaves.nth = 1
  ), samples AS (SELECT run, key, workflow, step, at, ms FROM timed WHERE ms >= 0 AND waited = 0)`;

export const readAhead: (records: RunRecordsApi, runs: ReadonlyArray<string>) => RunRecordsApi = (
  records,
  runs,
) => {
  const ids = new Set(runs);
  const once = <A>(read: (name: string) => Effect.Effect<A>) => {
    const reads = new Map<string, Effect.Effect<A>>();
    return (name: string) =>
      Effect.suspend(() => {
        const known = reads.get(name);
        if (known !== undefined) {
          return known;
        }
        return Effect.flatMap(Effect.cached(read(name)), (read) => {
          reads.set(name, read);
          return read;
        });
      });
  };
  const journal = once((name) => records.linesOf(runs, name));
  const brief = once((name) => records.briefsOf(runs, name));
  const fact = once((name) => records.factsOf(runs, name));
  const last = once((key) => {
    const [name, ...kinds] = Str.split(key, "\u0000");
    return records.lastOf(runs, name, kinds.length === 0 ? null : kinds);
  });
  const activity = once(() => records.activity(runs));
  const controls = once((name) =>
    Effect.map(records.everyControl(name), (rows) => Arr.groupBy(rows, (row) => row.run)),
  );
  const only = <A>(all: ReadonlyMap<string, A>, some: ReadonlyArray<string>) =>
    new Map(Arr.flatMap(some, (run) => (all.has(run) ? [[run, all.get(run)!] as const] : [])));
  return {
    ...records,
    lines: (run, name) =>
      ids.has(run)
        ? Effect.map(journal(name), (all) => all.get(run) ?? [])
        : records.lines(run, name),
    briefsOf: (some, name) =>
      Arr.every(some, (run) => ids.has(run))
        ? Effect.map(brief(name), (all) => only(all, some))
        : records.briefsOf(some, name),
    lastOf: (some, name, kinds) =>
      Arr.every(some, (run) => ids.has(run))
        ? Effect.map(last(Arr.join([name, ...(kinds ?? [])], "\u0000")), (all) => only(all, some))
        : records.lastOf(some, name, kinds),
    fact: (run, name) =>
      ids.has(run)
        ? Effect.map(fact(name), (all) => all.get(run) ?? null)
        : records.fact(run, name),
    controlsOf: (control, run) =>
      ids.has(run)
        ? Effect.map(controls(control), (all) => all[run] ?? [])
        : records.controlsOf(control, run),
    activity: (some) =>
      Arr.every(some, (run) => ids.has(run))
        ? Effect.map(activity(""), (all) => only(all, some))
        : records.activity(some),
  };
};

const STEP_TRIM_EVERY = 10;

// WARNING: step times outlive the Run, so forgetting a Run must not drop them.
export const keepStepTimes = (run: string | null, opts?: { readonly trim?: boolean }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `${stepSamplesOf(run)} INSERT OR REPLACE INTO collie_step_times (run, key, workflow, step, at, ms)
        SELECT run, key, workflow, step, at, ms FROM samples`,
      run === null ? [] : [run],
    );
    if (opts?.trim !== false) {
      yield* trimStepTimes;
    }
  });

export const trimStepTimes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    DELETE FROM collie_step_times WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, row_number() OVER (PARTITION BY workflow, step ORDER BY at DESC) AS nth
        FROM collie_step_times
      ) WHERE nth > ${STEP_SAMPLES}
    )
  `;
});

export const markWorked = (run: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO collie_run_activity (run, at) VALUES (${run}, ${now})
      ON CONFLICT (run) DO UPDATE SET at = max(at, excluded.at)
    `;
  });

// WARNING: maps an incrementally extended journal array to the prior prefix array so Journal can decode only newly appended lines.
export const linePrefixOf = new WeakMap<ReadonlyArray<string>, ReadonlyArray<string>>();

interface KeptJournalLines {
  readonly lastSeq: number;
  readonly lines: ReadonlyArray<string>;
}

export const runRecordsLayer = Layer.effect(RunRecords)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const told = Option.getOrUndefined(yield* Effect.serviceOption(StoreWrites));
    const held = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
    let stepLeavesSinceTrim = 0;
    let stepSampleWrites = 0;
    let stepSamplesCache:
      | {
          readonly version: number;
          readonly writes: number;
          readonly rows: ReadonlyArray<{
            readonly workflow: string;
            readonly step: string;
            readonly ms: number;
          }>;
        }
      | undefined;
    const versionNow =
      held?.versionOf !== undefined
        ? held.versionOf(sql)
        : dataVersion(sql, held?.published).pipe(Effect.orDie);
    // WARNING: trim bloated/seeded collie_step_times once at startup so stepSamples stays bounded even when few leaves land.
    yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM collie_step_times`.pipe(
      Effect.flatMap(([row]) =>
        (row?.n ?? 0) > STEP_SAMPLES
          ? trimStepTimes.pipe(Effect.provideService(SqlClient.SqlClient, sql))
          : Effect.void,
      ),
      Effect.ignore,
    );
    // WARNING: "" owns rows written for another Run, and no write names it.
    const keeps = (run: string) => run !== "" && (held?.keeps(run) ?? false);
    const keptLines = held?.kept<KeptJournalLines>(sql, (journal) => journalTopic(journal));
    const keptBriefs = held?.kept<KeptJournalLines>(sql, (journal) => journalTopic(journal));
    const keptFacts = held?.kept<{
      readonly rows: ReadonlyArray<{ readonly name: string; readonly data: string }>;
      readonly byName: ReadonlyMap<string, string>;
    }>(sql, "facts");
    const keptCounts = held?.kept<string | null>(sql, "facts");
    const keptControls = held?.kept<ReadonlyArray<ControlRow>>(sql, "controls");
    const keptVerificationsLatest = held?.kept<ReadonlyArray<VerificationLatestRow>>(
      sql,
      journalTopic(VERIFICATIONS_JOURNAL),
    );
    const keptStepState = held?.kept<StepStateRow | null>(sql, journalTopic(STEPS));
    const keptCardLatest = held?.kept<CardLatestRow | null>(sql, journalTopic(CARDS_JOURNAL));
    const keptDispositions = held?.kept<Disposition | null>(sql, journalTopic(DISPOSITION_JOURNAL));
    const keptRecoveryState = held?.kept<RecoveryStateRow | null>(
      sql,
      journalTopic(METRICS_JOURNAL),
    );
    const inBatch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      held?.batch === undefined ? effect : held.batch(sql, effect);
    const routed = <A>(run: string, kept: Effect.Effect<A>, plain: Effect.Effect<A>) =>
      Effect.suspend(() => (keeps(run) ? kept : plain));
    const factsOfRun = (run: string) => {
      const read = sql<{ readonly name: string; readonly data: string }>`
        SELECT name, data FROM collie_run_facts WHERE run = ${run} ORDER BY name
      `.pipe(
        Effect.map((rows) => ({
          rows,
          byName: new Map(Arr.map(rows, (row) => [row.name, row.data] as const)),
        })),
        Effect.orDie,
      );
      return keptFacts === undefined ? read : keptFacts(run, "", read);
    };
    const controlsOfRun = (run: string) => {
      const read = sql<ControlRow>`
        SELECT control, key, data FROM collie_controls WHERE run = ${run} ORDER BY control, key
      `.pipe(Effect.orDie);
      return keptControls === undefined ? read : keptControls(run, "", read);
    };
    const touched = (run: string) =>
      touchCardsOf(run === "" ? [] : [run]).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const revived = (run: string) =>
      reviveCardsOf(run === "" ? [] : [run]).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(Reactivity.Reactivity, reactivity),
      );
    const moved = (run: string, topic: RecordTopic) =>
      Effect.andThen(
        Effect.sync(() => told?.(run === "" ? [] : [run], topic)),
        Effect.andThen(
          reactivity.invalidate([RUN_RECORDS]),
          reactivity.invalidate({ [RUN_MOVED]: [run] }),
        ),
      );
    const worked = (run: string, topic: string) =>
      BOOKKEEPING.has(topic)
        ? Effect.void
        : markWorked(run).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const grouped = <R extends { readonly run: string }, A>(
      rows: ReadonlyArray<R>,
      value: (row: R) => A,
    ) => {
      const byRun = new Map<string, Array<A>>();
      for (const row of rows) {
        const list = byRun.get(row.run);
        if (list === undefined) {
          byRun.set(row.run, [value(row)]);
        } else {
          list.push(value(row));
        }
      }
      return byRun;
    };
    const readFact = (run: string, name: string) =>
      sql<{ readonly data: string }>`
        SELECT data FROM collie_run_facts WHERE run = ${run} AND name = ${name}
      `.pipe(Effect.map(([row]) => row?.data ?? null));
    const syncFactMrs = (run: string, name: string, value: string | null) =>
      Effect.gen(function* () {
        if (name === MERGE_REQUEST) {
          yield* sql`DELETE FROM collie_run_mrs WHERE run = ${run} AND source = 'fact'`;
          const key = value === null ? null : mrId(value);
          if (key !== null) {
            yield* sql`INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${key}, ${run}, 'fact')`;
          }
          return;
        }
        if (name === "intent.json") {
          yield* sql`DELETE FROM collie_run_mrs WHERE run = ${run} AND source = 'goal'`;
          const parsed =
            value === null ? undefined : Option.getOrUndefined(decodeIntentGoal(value));
          for (const key of mrsNamedIn(parsed?.goal ?? null)) {
            // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside writeFact's sql.withTransaction.
            yield* sql`INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${key}, ${run}, 'goal')`;
          }
        }
      });
    const writeFact = (run: string, name: string, value: string | null) =>
      (value === null
        ? sql`DELETE FROM collie_run_facts WHERE run = ${run} AND name = ${name}`
        : sql`
            INSERT INTO collie_run_facts (run, name, data) VALUES (${run}, ${name}, ${value})
            ON CONFLICT (run, name) DO UPDATE SET data = excluded.data
          `
      ).pipe(Effect.andThen(syncFactMrs(run, name, value)), Effect.andThen(worked(run, name)));
    const readJournalRows = (run: string, journal: string, afterSeq?: number) => {
      const since = afterSeq === undefined ? sql`1` : sql`l.seq > ${afterSeq}`;
      if (BLOB_JOURNALS.has(journal)) {
        return sql<{ readonly seq: number; readonly line: BlobValue }>`
          SELECT l.seq, COALESCE(b.body, l.line) AS line
          FROM collie_run_lines l
          LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
          WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
          ORDER BY l.seq
        `.pipe(
          Effect.map(Arr.map((row) => ({ seq: row.seq, line: decodeBlob(row.line) }))),
          Effect.orDie,
        );
      }
      if (journal === VERIFICATIONS_JOURNAL) {
        return sql<{
          readonly seq: number;
          readonly line: string;
          readonly tail: BlobValue | null;
        }>`
          SELECT l.seq, l.line, b.body AS tail
          FROM collie_run_lines l
          LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
          WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
          ORDER BY l.seq
        `.pipe(
          Effect.map(
            Arr.map((row) => ({
              seq: row.seq,
              line: reattachTail(row.line, decodeOptionalBlob(row.tail)),
            })),
          ),
          Effect.orDie,
        );
      }
      return sql<{ readonly seq: number; readonly line: string }>`
        SELECT l.seq, l.line FROM collie_run_lines l
        WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
        ORDER BY l.seq
      `.pipe(Effect.orDie);
    };
    const readBriefRows = (
      runs: ReadonlyArray<string>,
      deltas: ReadonlyArray<{ readonly run: string; readonly after: number }>,
    ) =>
      Effect.gen(function* () {
        type BriefRow = {
          readonly run: string;
          readonly seq: number;
          readonly line: string;
          readonly tail: BlobValue | null;
        };
        const found = new Map<string, Array<{ readonly seq: number; readonly line: string }>>();
        const collect = (rows: ReadonlyArray<BriefRow>) => {
          for (const row of rows) {
            const line = reattachTail(row.line, decodeOptionalBlob(row.tail));
            const list = found.get(row.run);
            if (list === undefined) {
              found.set(row.run, [{ seq: row.seq, line }]);
            } else {
              list.push({ seq: row.seq, line });
            }
          }
        };
        if (runs.length > 0) {
          const rows = yield* sql<BriefRow>`
            SELECT l.run, l.seq, l.line, CASE WHEN l.kind = 'fail' THEN b.body END AS tail
            FROM collie_run_lines l
            LEFT JOIN collie_run_blobs b
              ON l.kind = 'fail' AND b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
            WHERE l.journal = ${VERIFICATIONS_JOURNAL} AND l.run IN ${sql.in(runs)}
            ORDER BY l.run, l.seq
          `;
          collect(rows);
        }
        if (deltas.length > 0) {
          const branch = `SELECT l.run, l.seq, l.line, CASE WHEN l.kind = 'fail' THEN b.body END AS tail
            FROM collie_run_lines l
            LEFT JOIN collie_run_blobs b
              ON l.kind = 'fail' AND b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
            WHERE l.run = ? AND l.journal = ? AND l.seq > ?`;
          const ordered = [...deltas].sort((one, other) => Str.localeCompare(other.run)(one.run));
          const query = Arr.join(
            Arr.map(ordered, () => branch),
            "\nUNION ALL\n",
          );
          const params = Arr.flatMap(ordered, (one) => [one.run, VERIFICATIONS_JOURNAL, one.after]);
          const rows = yield* sql.unsafe<BriefRow>(query, params);
          collect(rows);
        }
        for (const list of found.values()) {
          list.sort((one, other) => one.seq - other.seq);
        }
        return found;
      }).pipe(Effect.orDie);
    const plainBriefs = (runs: ReadonlyArray<string>) =>
      readBriefRows(runs, []).pipe(
        Effect.map((byRun) => {
          const out = new Map<string, ReadonlyArray<string>>();
          for (const [run, rows] of byRun) {
            if (rows.length > 0) {
              out.set(
                run,
                Arr.map(rows, (row) => row.line),
              );
            }
          }
          return out;
        }),
      );
    const returned: RunRecordsApi = {
      lines: (run, journal) => {
        const readFull = readJournalRows(run, journal).pipe(
          Effect.map((rows) => ({
            lastSeq: rows.at(-1)?.seq ?? -1,
            lines: Arr.map(rows, (row) => row.line),
          })),
        );
        const readPlain = Effect.map(readFull, (entry) => entry.lines);
        if (keptLines === undefined) {
          return readPlain;
        }
        const readHeld =
          keptLines.extend !== undefined
            ? Effect.map(
                keptLines.extend(run, journal, (previous) => {
                  if (Option.isNone(previous)) {
                    return readFull;
                  }
                  const prev = previous.value;
                  return readJournalRows(run, journal, prev.lastSeq).pipe(
                    Effect.map((delta) => {
                      if (delta.length === 0) {
                        return prev;
                      }
                      const nextLines = [...prev.lines, ...Arr.map(delta, (row) => row.line)];
                      linePrefixOf.set(nextLines, prev.lines);
                      return { lastSeq: delta.at(-1)!.seq, lines: nextLines };
                    }),
                  );
                }),
                (entry) => entry.lines,
              )
            : Effect.map(keptLines(run, journal, readFull), (entry) => entry.lines);
        return routed(run, readHeld, readPlain);
      },
      linesOf: (runs, journal) =>
        runs.length === 0
          ? Effect.succeed(new Map())
          : inBatch(
              Effect.gen(function* () {
                const byRun = new Map<string, ReadonlyArray<string>>();
                const missing: Array<string> = [];
                const peek = keptLines?.peek;
                if (peek !== undefined) {
                  for (const run of runs) {
                    const hit = keeps(run) ? yield* peek(run, journal) : Option.none();
                    if (Option.isSome(hit)) {
                      if (hit.value.lines.length > 0) {
                        byRun.set(run, hit.value.lines);
                      }
                    } else {
                      missing.push(run);
                    }
                  }
                } else {
                  for (const run of runs) {
                    missing.push(run);
                  }
                }
                if (missing.length > 0) {
                  const rows = BLOB_JOURNALS.has(journal)
                    ? yield* sql<{ readonly run: string; readonly line: BlobValue }>`
                        SELECT l.run, COALESCE(b.body, l.line) AS line
                        FROM collie_run_lines l
                        LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                        WHERE l.journal = ${journal} AND l.run IN ${sql.in(missing)}
                        ORDER BY l.run, l.seq
                      `.pipe(
                        Effect.map(
                          Arr.map((row) => ({ run: row.run, line: decodeBlob(row.line) })),
                        ),
                        Effect.orDie,
                      )
                    : journal === VERIFICATIONS_JOURNAL
                      ? yield* sql<{
                          readonly run: string;
                          readonly line: string;
                          readonly tail: BlobValue | null;
                        }>`
                          SELECT l.run, l.line, b.body AS tail
                          FROM collie_run_lines l
                          LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                          WHERE l.journal = ${journal} AND l.run IN ${sql.in(missing)}
                          ORDER BY l.run, l.seq
                        `.pipe(
                          Effect.map(
                            Arr.map((row) => ({
                              run: row.run,
                              line: reattachTail(row.line, decodeOptionalBlob(row.tail)),
                            })),
                          ),
                          Effect.orDie,
                        )
                      : yield* sql<{ readonly run: string; readonly line: string }>`
                          SELECT run, line FROM collie_run_lines
                          WHERE journal = ${journal} AND run IN ${sql.in(missing)} ORDER BY run, seq
                        `.pipe(Effect.orDie);
                  for (const [run, lines] of grouped(rows, (row: { line: string }) => row.line)) {
                    byRun.set(run, lines);
                  }
                }
                return byRun;
              }),
            ),
      briefsOf: (runs, journal) => {
        if (runs.length === 0 || journal !== VERIFICATIONS_JOURNAL) {
          return Effect.succeed(new Map());
        }
        const ids = Arr.dedupe(runs);
        const extend = keptBriefs?.extendMany;
        if (extend === undefined) {
          return plainBriefs(ids);
        }
        return Effect.map(
          extend(ids, journal, (previous, changed) => {
            const cold: Array<string> = [];
            const deltas: Array<{ readonly run: string; readonly after: number }> = [];
            const before = new Map<string, KeptJournalLines>();
            for (const run of changed) {
              const prev = previous.get(run);
              if (prev !== undefined && Option.isSome(prev)) {
                before.set(run, prev.value);
                deltas.push({ run, after: prev.value.lastSeq });
              } else {
                cold.push(run);
              }
            }
            return readBriefRows(cold, deltas).pipe(
              Effect.map((byRun) => {
                const out = new Map<string, KeptJournalLines>();
                for (const run of changed) {
                  const prev = before.get(run);
                  const rows = byRun.get(run) ?? [];
                  if (prev !== undefined) {
                    if (rows.length === 0) {
                      out.set(run, prev);
                      continue;
                    }
                    const nextLines = [...prev.lines, ...Arr.map(rows, (row) => row.line)];
                    linePrefixOf.set(nextLines, prev.lines);
                    out.set(run, { lastSeq: rows.at(-1)!.seq, lines: nextLines });
                  } else {
                    out.set(run, {
                      lastSeq: rows.at(-1)?.seq ?? -1,
                      lines: Arr.map(rows, (row) => row.line),
                    });
                  }
                }
                return out;
              }),
            );
          }),
          (all) => {
            const out = new Map<string, ReadonlyArray<string>>();
            for (const [run, entry] of all) {
              if (entry.lines.length > 0) {
                out.set(run, entry.lines);
              }
            }
            return out;
          },
        );
      },
      lastOf: (runs, journal, kinds) => {
        if (runs.length === 0) {
          return Effect.succeed(new Map());
        }
        const read: Effect.Effect<
          ReadonlyArray<{ readonly run: string; readonly line: string }>,
          SqlError.SqlError
        > = kinds === null
          ? BLOB_JOURNALS.has(journal)
            ? sql
                .unsafe<{ readonly run: string; readonly line: BlobValue }>(
                  `WITH asked(run) AS (VALUES ${Arr.join(
                    Arr.map(runs, () => "(?)"),
                    ",",
                  )})
                    SELECT run, line FROM (
                      SELECT run, (
                        SELECT COALESCE(b.body, l.line)
                        FROM collie_run_lines l
                        LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                        WHERE l.run = asked.run AND l.journal = ? ORDER BY l.seq DESC LIMIT 1
                      ) AS line FROM asked
                    ) WHERE line IS NOT NULL`,
                  [...runs, journal],
                )
                .pipe(Effect.map(Arr.map((row) => ({ run: row.run, line: decodeBlob(row.line) }))))
            : journal === VERIFICATIONS_JOURNAL
              ? sql
                  .unsafe<{
                    readonly run: string;
                    readonly line: string;
                    readonly tail: BlobValue | null;
                  }>(
                    `WITH asked(run) AS (VALUES ${Arr.join(
                      Arr.map(runs, () => "(?)"),
                      ",",
                    )}),
                        latest AS (
                          SELECT run, (
                            SELECT max(seq) FROM collie_run_lines
                            WHERE run = asked.run AND journal = ?
                          ) AS seq FROM asked
                        )
                        SELECT l.run, l.line, b.body AS tail
                        FROM latest
                        JOIN collie_run_lines l ON l.run = latest.run AND l.journal = ? AND l.seq = latest.seq
                        LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq`,
                    [...runs, journal, journal],
                  )
                  .pipe(
                    Effect.map(
                      Arr.map((row) => ({
                        run: row.run,
                        line: reattachTail(row.line, decodeOptionalBlob(row.tail)),
                      })),
                    ),
                  )
              : sql.unsafe<{ readonly run: string; readonly line: string }>(
                  `WITH asked(run) AS (VALUES ${Arr.join(
                    Arr.map(runs, () => "(?)"),
                    ",",
                  )})
                      SELECT run, line FROM (
                        SELECT run, (
                          SELECT line FROM collie_run_lines
                          WHERE run = asked.run AND journal = ? ORDER BY seq DESC LIMIT 1
                        ) AS line FROM asked
                      ) WHERE line IS NOT NULL`,
                  [...runs, journal],
                )
          : BLOB_JOURNALS.has(journal)
            ? sql<{ readonly run: string; readonly line: BlobValue }>`
                  SELECT l.run, COALESCE(b.body, l.line) AS line
                  FROM collie_run_lines l
                  LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                  WHERE l.journal = ${journal} AND l.kind IN ${sql.in(kinds)} AND l.run IN ${sql.in(runs)}
                  ORDER BY l.run, l.seq DESC
                `.pipe(Effect.map(Arr.map((row) => ({ run: row.run, line: decodeBlob(row.line) }))))
            : journal === VERIFICATIONS_JOURNAL
              ? sql<{
                  readonly run: string;
                  readonly line: string;
                  readonly tail: BlobValue | null;
                }>`
                    SELECT l.run, l.line, b.body AS tail
                    FROM collie_run_lines l
                    LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                    WHERE l.journal = ${journal} AND l.kind IN ${sql.in(kinds)} AND l.run IN ${sql.in(runs)}
                    ORDER BY l.run, l.seq DESC
                  `.pipe(
                  Effect.map(
                    Arr.map((row) => ({
                      run: row.run,
                      line: reattachTail(row.line, decodeOptionalBlob(row.tail)),
                    })),
                  ),
                )
              : sql<{ readonly run: string; readonly line: string }>`
                    SELECT run, line FROM collie_run_lines
                    WHERE journal = ${journal} AND kind IN ${sql.in(kinds)} AND run IN ${sql.in(runs)}
                    ORDER BY run, seq DESC
                  `;
        return read.pipe(
          Effect.map((rows) => grouped(rows, (row) => row.line)),
          Effect.orDie,
        );
      },
      append: (run, journal, lines) =>
        lines.length === 0
          ? Effect.void
          : Effect.gen(function* () {
              const [last] = yield* sql<{ readonly seq: number | null }>`
                SELECT max(seq) AS seq FROM collie_run_lines WHERE run = ${run} AND journal = ${journal}
              `;
              let seq = last?.seq ?? -1;
              let stepLeaves = 0;
              let stepEntered = false;
              for (const raw of lines) {
                const nextSeq = ++seq;
                const prepared = prepareLine(journal, raw);
                if (journal === STEPS && prepared.kind === "leave") {
                  stepLeaves += 1;
                }
                if (journal === STEPS && prepared.kind === "enter") {
                  stepEntered = true;
                }
                // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                yield* sql`
                  INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
                  VALUES (${run}, ${journal}, ${nextSeq}, ${prepared.kind}, ${prepared.key}, ${prepared.line})
                `;
                if (prepared.blob !== null) {
                  // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                  yield* sql`
                    INSERT INTO collie_run_blobs (run, journal, seq, body)
                    VALUES (${run}, ${journal}, ${nextSeq}, ${encodeBlob(prepared.blob)})
                  `;
                }
                if (journal === VERIFICATIONS_JOURNAL) {
                  const v = Option.getOrUndefined(decodeVerificationProj(raw));
                  if (v !== undefined) {
                    const briefLine =
                      prepared.kind === "fail"
                        ? reattachTail(prepared.line, prepared.blob)
                        : prepared.line;
                    const placeJson =
                      v.place === undefined || v.place === null ? null : encodeUnknownJson(v.place);
                    // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                    yield* sql`
                      INSERT INTO collie_run_verifications_latest
                        (run, name, result, at, step, seconds, executable, place, seq, line)
                      VALUES (
                        ${run}, ${v.name}, ${v.result ?? ""}, ${v.at ?? ""}, ${v.step ?? null},
                        ${v.seconds ?? null}, ${v.executable ?? null}, ${placeJson}, ${nextSeq}, ${briefLine}
                      )
                      ON CONFLICT (run, name) DO UPDATE SET
                        result = excluded.result, at = excluded.at, step = excluded.step,
                        seconds = excluded.seconds, executable = excluded.executable,
                        place = excluded.place, seq = excluded.seq, line = excluded.line
                      WHERE excluded.seq >= collie_run_verifications_latest.seq
                    `;
                  }
                } else if (journal === STEPS) {
                  const s = Option.getOrUndefined(decodeStepProj(raw));
                  if (s !== undefined) {
                    const isEnter = s.kind === "enter";
                    // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                    yield* sql`
                      INSERT INTO collie_run_step_state
                        (run, current_step, current_key, entered_at, last_kind, last_at, step_count)
                      VALUES (
                        ${run},
                        ${isEnter ? (s.step?.id ?? null) : null},
                        ${isEnter ? (s.key ?? null) : null},
                        ${isEnter ? (s.at ?? null) : null},
                        ${s.kind ?? null},
                        ${s.at ?? null},
                        ${isEnter ? 1 : 0}
                      )
                      ON CONFLICT (run) DO UPDATE SET
                        current_step = CASE WHEN excluded.last_kind = 'enter' THEN excluded.current_step WHEN excluded.last_kind = 'leave' THEN NULL ELSE collie_run_step_state.current_step END,
                        current_key = CASE WHEN excluded.last_kind = 'enter' THEN excluded.current_key WHEN excluded.last_kind = 'leave' THEN NULL ELSE collie_run_step_state.current_key END,
                        entered_at = CASE WHEN excluded.last_kind = 'enter' THEN excluded.entered_at WHEN excluded.last_kind = 'leave' THEN NULL ELSE collie_run_step_state.entered_at END,
                        last_kind = excluded.last_kind,
                        last_at = excluded.last_at,
                        step_count = collie_run_step_state.step_count + excluded.step_count
                    `;
                  }
                } else if (journal === CARDS_JOURNAL) {
                  const c = Option.getOrUndefined(decodeCardProj(raw));
                  if (c !== undefined) {
                    const finalAt = c.kind === "final" ? (c.at ?? null) : null;
                    // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                    yield* sql`
                      INSERT INTO collie_run_card_latest
                        (run, seq, id, kind, step, readiness, summary, cross_run, at, final_at)
                      VALUES (
                        ${run}, ${nextSeq}, ${c.id ?? ""}, ${c.kind ?? ""},
                        ${c.step ?? null}, ${c.readiness ?? null}, ${c.summary ?? null},
                        ${c.cross_run ?? null}, ${c.at ?? ""}, ${finalAt}
                      )
                      ON CONFLICT (run) DO UPDATE SET
                        seq = excluded.seq, id = excluded.id, kind = excluded.kind,
                        step = excluded.step, readiness = excluded.readiness,
                        summary = excluded.summary, cross_run = excluded.cross_run,
                        at = excluded.at,
                        final_at = COALESCE(excluded.final_at, collie_run_card_latest.final_at)
                    `;
                  }
                } else if (journal === PUSHES_JOURNAL) {
                  const push = Option.getOrUndefined(decodePushProj(raw));
                  if (push !== undefined) {
                    yield* projectPush(sql, run, nextSeq, push);
                  }
                } else if (journal === DISPOSITION_JOURNAL) {
                  if (Option.isSome(decodeDispositionProj(raw))) {
                    yield* projectDisposition(sql, run, nextSeq, raw);
                  }
                } else if (
                  journal === METRICS_JOURNAL &&
                  (prepared.kind === "halt" || prepared.kind === "recovery")
                ) {
                  const m = Option.getOrUndefined(decodeMetricProj(raw));
                  if (m !== undefined) {
                    if (prepared.kind === "halt") {
                      // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                      yield* sql`
                        INSERT INTO collie_run_recovery_state
                          (run, last_halt_at, last_halt_park, recovery_count, recent_json)
                        VALUES (${run}, ${m.at ?? null}, ${m.park ?? null}, 0, '[]')
                        ON CONFLICT (run) DO UPDATE SET
                          last_halt_at = excluded.last_halt_at,
                          last_halt_park = excluded.last_halt_park
                      `;
                    } else {
                      // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction on rare recovery events.
                      const [existing] = yield* sql<{
                        readonly last_halt_at: string | null;
                        readonly last_halt_park: string | null;
                        readonly recent_json: string;
                      }>`
                        SELECT last_halt_at, last_halt_park, recent_json
                        FROM collie_run_recovery_state WHERE run = ${run}
                      `;
                      const emptyPrior: ReadonlyArray<unknown> = [];
                      const prior = Option.getOrElse(
                        decodeRecentArray(existing?.recent_json ?? "[]"),
                        () => emptyPrior,
                      );
                      const recKey = m.recoveryId ?? `seq:${nextSeq}`;
                      const decodedEntry = Option.getOrUndefined(decodeUnknownJson(raw));
                      const map = new Map<string, unknown>();
                      for (let i = 0; i < prior.length; i++) {
                        const item = prior[i];
                        const parsedItem = Option.getOrUndefined(
                          decodeMetricProj(encodeUnknownJson(item)),
                        );
                        map.set(parsedItem?.recoveryId ?? `prior:${i}`, item);
                      }
                      if (decodedEntry !== undefined) {
                        map.set(recKey, decodedEntry);
                      }
                      const nextList = [...map.values()];
                      const nextJson = encodeUnknownJson(nextList);
                      // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                      yield* sql`
                        INSERT INTO collie_run_recovery_state
                          (run, last_halt_at, last_halt_park, recovery_count, recent_json)
                        VALUES (
                          ${run},
                          ${existing?.last_halt_at ?? null},
                          ${existing?.last_halt_park ?? null},
                          ${nextList.length},
                          ${nextJson}
                        )
                        ON CONFLICT (run) DO UPDATE SET
                          recovery_count = excluded.recovery_count,
                          recent_json = excluded.recent_json
                      `;
                    }
                  }
                }
              }
              yield* worked(run, journal);
              yield* stepEntered ? revived(run) : touched(run);
              if (journal === STEPS && stepLeaves > 0) {
                stepSampleWrites += 1;
                stepLeavesSinceTrim += stepLeaves;
                const shouldTrim = stepLeavesSinceTrim >= STEP_TRIM_EVERY;
                if (shouldTrim) {
                  stepLeavesSinceTrim = 0;
                }
                yield* keepStepTimes(run, { trim: shouldTrim }).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
              }
            }).pipe(
              sql.withTransaction,
              Effect.andThen(moved(run, journalTopic(journal))),
              Effect.orDie,
            ),
      fact: (run, name) =>
        routed(
          run,
          Effect.map(factsOfRun(run), (entry) => entry.byName.get(name) ?? null),
          readFact(run, name).pipe(Effect.orDie),
        ),
      factsOf: (runs, name) =>
        runs.length === 0
          ? Effect.succeed(new Map())
          : inBatch(
              Effect.gen(function* () {
                const byRun = new Map<string, string>();
                const missing: Array<string> = [];
                const counts =
                  name === "open-findings" || name === "blocking-findings" ? keptCounts : undefined;
                const peek = keptFacts?.peek;
                if (peek !== undefined) {
                  for (const run of runs) {
                    const hit = keeps(run) ? yield* peek(run, "") : Option.none();
                    if (Option.isSome(hit)) {
                      const data = hit.value.byName.get(name);
                      if (data !== undefined) {
                        byRun.set(run, data);
                      }
                    } else {
                      const cached = yield* (
                        counts?.peek?.(run, name) ?? Effect.succeed(Option.none<string | null>())
                      );
                      if (Option.isNone(cached)) {
                        missing.push(run);
                      } else if (cached.value !== null) {
                        byRun.set(run, cached.value);
                      }
                    }
                  }
                } else {
                  for (const run of runs) {
                    missing.push(run);
                  }
                }
                if (missing.length > 0) {
                  const read = sql<{ readonly run: string; readonly data: string }>`
                    SELECT run, data FROM collie_run_facts WHERE name = ${name} AND run IN ${sql.in(missing)}
                  `.pipe(
                    Effect.map((rows) => {
                      const values = new Map<string, string | null>();
                      for (const row of rows) {
                        values.set(row.run, row.data);
                      }
                      if (counts) {
                        for (const id of missing) {
                          if (!values.has(id)) {
                            values.set(id, null);
                          }
                        }
                      }
                      return values;
                    }),
                    Effect.orDie,
                  );
                  const found = yield* counts?.readMany?.(missing, name, read) ?? read;
                  for (const [run, data] of found) {
                    if (data !== null) {
                      byRun.set(run, data);
                    }
                  }
                }
                return byRun;
              }),
            ),
      factsUnder: (run, prefix) =>
        routed(
          run,
          Effect.map(factsOfRun(run), (entry) =>
            Arr.filter(entry.rows, (row) => Str.startsWith(prefix)(row.name)),
          ),
          sql<{ readonly name: string; readonly data: string }>`
            SELECT name, data FROM collie_run_facts
            WHERE run = ${run} AND substr(name, 1, length(${prefix})) = ${prefix} ORDER BY name
          `.pipe(Effect.orDie),
        ),
      put: (run, name, value) =>
        writeFact(run, name, value).pipe(
          Effect.andThen(touched(run)),
          sql.withTransaction,
          Effect.andThen(moved(run, "facts")),
          Effect.orDie,
        ),
      update: (run, name, change) =>
        Effect.gen(function* () {
          const was = yield* readFact(run, name).pipe(Effect.orDie);
          const now = yield* change(was);
          if (now !== was) {
            yield* writeFact(run, name, now).pipe(Effect.andThen(touched(run)), Effect.orDie);
          }
          return now;
        }).pipe(
          sql.withTransaction,
          Effect.catchTag("SqlError", Effect.die),
          Effect.tap(() => moved(run, "facts")),
        ),
      activity: (runs) =>
        runs.length === 0
          ? Effect.succeed(new Map())
          : sql<{ readonly run: string; readonly at: number }>`
              SELECT run, at FROM collie_run_activity WHERE run IN ${sql.in(runs)}
            `.pipe(
              Effect.map((rows) => new Map(Arr.map(rows, (row) => [row.run, row.at] as const))),
              Effect.orDie,
            ),
      stepSamples: Effect.gen(function* () {
        const version = yield* versionNow;
        if (
          stepSamplesCache !== undefined &&
          stepSamplesCache.version === version &&
          stepSamplesCache.writes === stepSampleWrites
        ) {
          return stepSamplesCache.rows;
        }
        const writesAt = stepSampleWrites;
        const rows = yield* sql<{
          readonly workflow: string;
          readonly step: string;
          readonly ms: number;
        }>`
          SELECT workflow, step, ms FROM collie_step_times ORDER BY at DESC
        `.pipe(Effect.orDie);
        if (stepSampleWrites === writesAt) {
          stepSamplesCache = { version, writes: writesAt, rows };
        }
        return rows;
      }),
      touch: (run) =>
        worked(run, "").pipe(
          Effect.andThen(touched(run)),
          sql.withTransaction,
          Effect.andThen(moved(run, "activity")),
          Effect.orDie,
        ),
      control: (control, run, key = "") =>
        routed(
          run,
          Effect.map(controlsOfRun(run), (rows) =>
            Option.getOrNull(
              Option.map(
                Arr.findFirst(rows, (row) => row.control === control && row.key === key),
                (row) => row.data,
              ),
            ),
          ),
          sql<{ readonly data: string }>`
            SELECT data FROM collie_controls
            WHERE control = ${control} AND run = ${run} AND key = ${key}
          `.pipe(
            Effect.map(([row]) => row?.data ?? null),
            Effect.orDie,
          ),
        ),
      controlsOf: (control, run) =>
        routed(
          run,
          Effect.map(
            controlsOfRun(run),
            Arr.flatMap((row) =>
              row.control === control ? [{ key: row.key, data: row.data }] : [],
            ),
          ),
          sql<{ readonly key: string; readonly data: string }>`
            SELECT key, data FROM collie_controls WHERE control = ${control} AND run = ${run} ORDER BY key
          `.pipe(Effect.orDie),
        ),
      everyControl: (control) =>
        sql<{ readonly run: string; readonly key: string; readonly data: string }>`
          SELECT run, key, data FROM collie_controls WHERE control = ${control} ORDER BY run, key
        `.pipe(Effect.orDie),
      controlsIn: (runs) =>
        Effect.suspend(() => {
          const kept = Arr.filter(runs, keeps);
          const read = Arr.filter(runs, (run) => !keeps(run));
          const fromSql =
            read.length === 0
              ? Effect.sync(() => new Map<string, Array<ControlRow>>())
              : sql<ControlRow & { readonly run: string }>`
                SELECT run, control, key, data FROM collie_controls WHERE run IN ${sql.in(read)}
              `.pipe(
                  Effect.map((rows) =>
                    grouped(rows, (row) => ({
                      control: row.control,
                      key: row.key,
                      data: row.data,
                    })),
                  ),
                  Effect.orDie,
                );
          return Effect.tap(fromSql, (byRun) =>
            Effect.forEach(
              kept,
              (run) =>
                Effect.map(controlsOfRun(run), (rows) => {
                  if (rows.length > 0) {
                    byRun.set(run, [...rows]);
                  }
                }),
              { discard: true },
            ),
          );
        }),
      setControl: (control, run, data, key = "", moves = run) =>
        (data === null
          ? sql`DELETE FROM collie_controls WHERE control = ${control} AND run = ${run} AND key = ${key} RETURNING 1`
          : sql`
              INSERT INTO collie_controls (control, run, key, data) VALUES (${control}, ${run}, ${key}, ${data})
              ON CONFLICT (control, run, key) DO UPDATE SET data = excluded.data
              WHERE collie_controls.data IS NOT excluded.data
              RETURNING 1
            `
        ).pipe(
          Effect.tap((rows) =>
            rows.length === 0
              ? Effect.void
              : control === RUNNING_CHECK && data !== null
                ? revived(moves)
                : touched(moves),
          ),
          sql.withTransaction,
          Effect.flatMap((rows) =>
            rows.length === 0
              ? Effect.void
              : Effect.andThen(
                  Effect.andThen(
                    moved(moves, "controls"),
                    run === moves
                      ? Effect.void
                      : run === ""
                        ? reactivity.invalidate({ [RUN_MOVED]: [run] })
                        : moved(run, "controls"),
                  ),
                  reactivity.invalidate({ [CONTROL_MOVED]: [run] }),
                ),
          ),
          Effect.orDie,
        ),
      untilControl: (run, controls) => {
        const wanted = new Set(controls);
        const present = routed(
          run,
          Effect.map(controlsOfRun(run), (rows) =>
            Arr.some(rows, (row) => wanted.has(row.control)),
          ),
          sql<{ readonly n: number }>`
            SELECT count(*) AS n FROM collie_controls WHERE run = ${run} AND control IN ${sql.in(controls)}
          `.pipe(
            Effect.map(([row]) => (row?.n ?? 0) > 0),
            Effect.orDie,
          ),
        );
        return reactivity
          .stream({ [CONTROL_MOVED]: [run] }, present)
          .pipe(Stream.takeUntil(Boolean), Stream.runDrain, Effect.orDie);
      },
      runTold: (run) => reactivity.stream({ [RUN_MOVED]: [run] }, Effect.void),
      latestVerifications: (run) => {
        const read = sql<VerificationLatestRow>`
          SELECT run, name, result, at, step, seconds, executable, place, seq, line
          FROM collie_run_verifications_latest WHERE run = ${run} ORDER BY seq
        `.pipe(Effect.orDie);
        return keptVerificationsLatest === undefined
          ? read
          : routed(run, keptVerificationsLatest(run, "", read), read);
      },
      stepState: (run) => {
        const read = sql<StepStateRow>`
          SELECT run, current_step, current_key, entered_at, last_kind, last_at, step_count
          FROM collie_run_step_state WHERE run = ${run}
        `.pipe(
          Effect.map(([row]) => row ?? null),
          Effect.orDie,
        );
        return keptStepState === undefined ? read : routed(run, keptStepState(run, "", read), read);
      },
      cardLatest: (run) => {
        const read = sql<CardLatestRow>`
          SELECT run, seq, id, kind, step, readiness, summary, cross_run, at, final_at
          FROM collie_run_card_latest WHERE run = ${run}
        `.pipe(
          Effect.map(([row]) => row ?? null),
          Effect.orDie,
        );
        return keptCardLatest === undefined
          ? read
          : routed(run, keptCardLatest(run, "", read), read);
      },
      dispositionsOf: (runs) =>
        inBatch(
          Effect.gen(function* () {
            const byRun = new Map<string, Disposition>();
            const missing: Array<string> = [];
            const peek = keptDispositions?.peek;
            for (const run of Arr.dedupe(runs)) {
              const hit = peek !== undefined && keeps(run) ? yield* peek(run, "") : Option.none();
              if (Option.isNone(hit)) {
                missing.push(run);
              } else if (hit.value !== null) {
                byRun.set(run, hit.value);
              }
            }
            if (missing.length > 0) {
              const read = sql<{ readonly run: string; readonly line: string }>`
                SELECT run, line FROM collie_run_disposition_latest WHERE run IN ${sql.in(missing)}
              `.pipe(
                Effect.map((rows) => {
                  const lines = new Map(
                    Arr.map(rows, (row) => [row.run, decodeDispositionProj(row.line)] as const),
                  );
                  const answered: ReadonlyMap<string, Disposition | null> = new Map(
                    Arr.map(
                      missing,
                      (run) => [run, Option.getOrNull(lines.get(run) ?? Option.none())] as const,
                    ),
                  );
                  return answered;
                }),
                Effect.orDie,
              );
              const readMany = keptDispositions?.readMany;
              const answered = yield* readMany === undefined ? read : readMany(missing, "", read);
              for (const [run, line] of answered) {
                if (line !== null) {
                  byRun.set(run, line);
                }
              }
            }
            const returned: ReadonlyMap<string, Disposition> = byRun;
            return returned;
          }),
        ),
      recoveryState: (run) => {
        const read = sql<RecoveryStateRow>`
          SELECT run, last_halt_at, last_halt_park, recovery_count, recent_json
          FROM collie_run_recovery_state WHERE run = ${run}
        `.pipe(
          Effect.map(([row]) => row ?? null),
          Effect.orDie,
        );
        return keptRecoveryState === undefined
          ? read
          : routed(run, keptRecoveryState(run, "", read), read);
      },
      familyMrsOf: (run) =>
        Effect.gen(function* () {
          // WARNING: a push alone never makes a family, so `push` rows are read on neither side.
          const own = yield* sql<{ readonly mr: string; readonly source: string }>`
            SELECT mr, source FROM collie_run_mrs WHERE run = ${run} AND source != 'push'
          `;
          if (own.length === 0) {
            return [];
          }
          const factMrs = Arr.dedupe(
            Arr.flatMap(own, (row) => (row.source === "goal" ? [] : [row.mr])),
          );
          const allMrs = Arr.dedupe(Arr.map(own, (row) => row.mr));
          const matched =
            factMrs.length === 0
              ? yield* sql<{ readonly run: string }>`
                  SELECT DISTINCT run FROM collie_run_mrs
                  WHERE mr IN ${sql.in(allMrs)} AND source NOT IN ('goal', 'push')
                `
              : factMrs.length === allMrs.length
                ? yield* sql<{ readonly run: string }>`
                    SELECT DISTINCT run FROM collie_run_mrs
                    WHERE mr IN ${sql.in(factMrs)} AND source != 'push'
                  `
                : yield* sql<{ readonly run: string }>`
                    SELECT DISTINCT run FROM collie_run_mrs
                    WHERE mr IN ${sql.in(allMrs)} AND source != 'push'
                      AND (source != 'goal' OR mr IN ${sql.in(factMrs)})
                  `;
          return Arr.map(matched, (row) => row.run);
        }).pipe(Effect.orDie),
      usageEvents: (run) =>
        sql<{ readonly data: string }>`
          SELECT data FROM collie_run_usage_events WHERE run = ${run} ORDER BY id
        `.pipe(
          Effect.map((rows) => Arr.map(rows, (row) => row.data)),
          Effect.orDie,
        ),
      usageTotals: (run) =>
        sql<UsageTotalRow>`
          SELECT run, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                 reasoning_tokens, requests, cost_usd, updated_at
          FROM collie_run_usage_totals WHERE run = ${run} ORDER BY model
        `.pipe(Effect.orDie),
      recordUsageEntries: (run, entries, healAgent) =>
        entries.length === 0 && healAgent === undefined
          ? Effect.void
          : Effect.gen(function* () {
              const now = yield* nowIso;
              const batch = ledgerOf(entries);
              const deduped: ReadonlyArray<UsageEntry> = [
                ...batch.requests.values(),
                ...batch.happenings.values(),
                ...batch.sessions.values(),
              ];
              if (healAgent !== undefined) {
                const existingSessions = yield* sql<{
                  readonly entry_key: string;
                  readonly data: string;
                }>`
                  SELECT entry_key, data FROM collie_run_usage_events
                  WHERE run = ${run} AND kind = 'session' AND agent = ${healAgent}
                `;
                for (const row of existingSessions) {
                  const parsed = Option.getOrUndefined(decodeUsageEntry(row.data));
                  if (parsed?.what === "session" && !parsed.recovery) {
                    const updated = encodeUsageEntry({ ...parsed, recovery: true });
                    // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside recordUsageEntries' sql.withTransaction.
                    yield* sql`
                      UPDATE collie_run_usage_events SET data = ${updated}
                      WHERE run = ${run} AND entry_key = ${row.entry_key}
                    `;
                  }
                }
              }
              const deltas = new Map<
                string,
                {
                  input: number;
                  output: number;
                  cacheRead: number;
                  cacheWrite: number;
                  reasoning: number;
                  requests: number;
                  updatedAt: string;
                }
              >();
              const addDelta = (
                modelKey: string,
                delta: {
                  readonly input: number;
                  readonly output: number;
                  readonly cacheRead: number;
                  readonly cacheWrite: number;
                  readonly reasoning: number;
                  readonly requests: number;
                  readonly updatedAt: string;
                },
              ) => {
                if (
                  delta.input === 0 &&
                  delta.output === 0 &&
                  delta.cacheRead === 0 &&
                  delta.cacheWrite === 0 &&
                  delta.reasoning === 0 &&
                  delta.requests === 0
                ) {
                  return;
                }
                const prev = deltas.get(modelKey) ?? {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  reasoning: 0,
                  requests: 0,
                  updatedAt: now,
                };
                prev.input += delta.input;
                prev.output += delta.output;
                prev.cacheRead += delta.cacheRead;
                prev.cacheWrite += delta.cacheWrite;
                prev.reasoning += delta.reasoning;
                prev.requests += delta.requests;
                if (delta.updatedAt !== "") {
                  prev.updatedAt = delta.updatedAt;
                }
                deltas.set(modelKey, prev);
              };
              const conflicts: Array<{ readonly key: string; readonly entry: UsageEntry }> = [];
              for (const entry of deduped) {
                const key = entryKeyOf(entry);
                const at = entry.what === "session" ? "" : entry.at;
                const model = entry.what === "request" ? entry.model : null;
                const encoded = encodeUsageEntry(entry);
                // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside recordUsageEntries' sql.withTransaction.
                const inserted = yield* sql<{ readonly id: number }>`
                  INSERT OR IGNORE INTO collie_run_usage_events
                    (run, entry_key, kind, at, agent, model, data)
                  VALUES (${run}, ${key}, ${entry.what}, ${at}, ${entry.agent}, ${model}, ${encoded})
                  RETURNING id
                `;
                if (inserted.length > 0) {
                  if (entry.what === "request") {
                    addDelta(entry.model ?? "", {
                      input: entry.input ?? 0,
                      output: entry.output ?? 0,
                      cacheRead: entry.cacheRead ?? 0,
                      cacheWrite: entry.cacheCreation ?? 0,
                      reasoning: entry.reasoning ?? 0,
                      requests: entry.count ?? 1,
                      updatedAt: entry.at,
                    });
                  }
                } else {
                  conflicts.push({ key, entry });
                }
              }
              if (conflicts.length > 0) {
                const conflictKeys = Arr.map(conflicts, (one) => one.key);
                const existingRows = yield* sql<{
                  readonly entry_key: string;
                  readonly data: string;
                }>`
                  SELECT entry_key, data FROM collie_run_usage_events
                  WHERE run = ${run} AND entry_key IN ${sql.in(conflictKeys)}
                `;
                const byKey = new Map(
                  Arr.map(existingRows, (row) => [row.entry_key, row.data] as const),
                );
                for (const { key, entry } of conflicts) {
                  const prevRaw = byKey.get(key);
                  if (prevRaw === undefined) {
                    continue;
                  }
                  const prev = Option.getOrUndefined(decodeUsageEntry(prevRaw));
                  if (prev === undefined) {
                    continue;
                  }
                  const merged = mergeUsageEntry(prev, entry);
                  if (!usageEntryChanged(prev, merged)) {
                    continue;
                  }
                  const model = merged.what === "request" ? merged.model : null;
                  const encoded = encodeUsageEntry(merged);
                  // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside recordUsageEntries' sql.withTransaction for conflicting entries only.
                  yield* sql`
                    UPDATE collie_run_usage_events SET model = ${model}, data = ${encoded}
                    WHERE run = ${run} AND entry_key = ${key}
                  `;
                  if (prev.what === "request" && merged.what === "request") {
                    const prevModel = prev.model ?? "";
                    const nextModel = merged.model ?? "";
                    if (prevModel === nextModel) {
                      addDelta(nextModel, {
                        input: (merged.input ?? 0) - (prev.input ?? 0),
                        output: (merged.output ?? 0) - (prev.output ?? 0),
                        cacheRead: (merged.cacheRead ?? 0) - (prev.cacheRead ?? 0),
                        cacheWrite: (merged.cacheCreation ?? 0) - (prev.cacheCreation ?? 0),
                        reasoning: (merged.reasoning ?? 0) - (prev.reasoning ?? 0),
                        requests: 0,
                        updatedAt: merged.at,
                      });
                    } else {
                      addDelta(prevModel, {
                        input: -(prev.input ?? 0),
                        output: -(prev.output ?? 0),
                        cacheRead: -(prev.cacheRead ?? 0),
                        cacheWrite: -(prev.cacheCreation ?? 0),
                        reasoning: -(prev.reasoning ?? 0),
                        requests: -(prev.count ?? 1),
                        updatedAt: merged.at,
                      });
                      addDelta(nextModel, {
                        input: merged.input ?? 0,
                        output: merged.output ?? 0,
                        cacheRead: merged.cacheRead ?? 0,
                        cacheWrite: merged.cacheCreation ?? 0,
                        reasoning: merged.reasoning ?? 0,
                        requests: merged.count ?? 1,
                        updatedAt: merged.at,
                      });
                    }
                  }
                }
              }
              for (const [modelKey, delta] of deltas) {
                // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside recordUsageEntries' sql.withTransaction (1-3 models per Run).
                yield* sql`
                  INSERT INTO collie_run_usage_totals
                    (run, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, requests, cost_usd, updated_at)
                  VALUES (
                    ${run}, ${modelKey}, ${delta.input}, ${delta.output},
                    ${delta.cacheRead}, ${delta.cacheWrite}, ${delta.reasoning},
                    ${delta.requests}, 0, ${delta.updatedAt}
                  )
                  ON CONFLICT (run, model) DO UPDATE SET
                    input_tokens = input_tokens + excluded.input_tokens,
                    output_tokens = output_tokens + excluded.output_tokens,
                    cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                    cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
                    reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
                    requests = requests + excluded.requests,
                    updated_at = excluded.updated_at
                `;
              }
            }).pipe(sql.withTransaction, Effect.orDie),
      pruneUsageEvents: (runs) =>
        runs.length === 0
          ? Effect.succeed(0)
          : sql
              .withTransaction(
                sql`DELETE FROM collie_run_usage_events WHERE run IN ${sql.in(runs)}`.pipe(
                  Effect.andThen(sql<{ readonly n: number }>`SELECT changes() AS n`),
                  Effect.map(([row]) => row?.n ?? 0),
                ),
              )
              .pipe(Effect.orDie),
      usageEventsPrunable: (runs, limit) =>
        runs.length === 0 || limit <= 0
          ? Effect.succeed([])
          : Effect.gen(function* () {
              const found: Array<{ readonly run: string; readonly bytes: number }> = [];
              for (const chunk of Arr.chunksOf(runs, 400)) {
                const remaining = limit - found.length;
                if (remaining <= 0) {
                  break;
                }
                const rows = yield* sql<{ readonly run: string; readonly bytes: number }>`
                  SELECT run, sum(length(data)) AS bytes
                  FROM collie_run_usage_events
                  WHERE run IN ${sql.in(chunk)}
                  GROUP BY run
                  LIMIT ${remaining}
                `;
                for (const row of rows) {
                  found.push(row);
                }
              }
              return found;
            }).pipe(Effect.orDie),
      clusterPrunable: (runs, limit) =>
        runs.length === 0 || limit <= 0
          ? Effect.succeed([])
          : Effect.gen(function* () {
              const tables = yield* sql<{ readonly name: string }>`
                SELECT name FROM sqlite_master
                WHERE type = 'table' AND name = 'cluster_messages'
              `;
              if (tables.length === 0) {
                return [];
              }
              const found: Array<{
                readonly run: string;
                readonly execution: string;
                readonly bytes: number;
              }> = [];
              for (const chunk of Arr.chunksOf(runs, 400)) {
                const remaining = limit - found.length;
                if (remaining <= 0) {
                  break;
                }
                const pairs = yield* sql<{ readonly run: string; readonly execution: string }>`
                  SELECT run, execution FROM collie_runs WHERE run IN ${sql.in(chunk)}
                `;
                if (pairs.length === 0) {
                  continue;
                }
                const runByExec = new Map(
                  Arr.map(pairs, (pair) => [pair.execution, pair.run] as const),
                );
                const execs = Arr.dedupe(Arr.map(pairs, (pair) => pair.execution));
                const rows = yield* sql<{
                  readonly entity_id: string;
                  readonly bytes: number;
                }>`
                  SELECT entity_id, coalesce(sum(length(payload)), 0) AS bytes
                  FROM cluster_messages
                  WHERE entity_id IN ${sql.in(execs)}
                  GROUP BY entity_id
                  HAVING sum(CASE WHEN processed = 0 THEN 1 ELSE 0 END) = 0
                     AND sum(CASE WHEN processed = 1 THEN 1 ELSE 0 END) > 0
                  LIMIT ${remaining}
                `;
                for (const row of rows) {
                  const run = runByExec.get(row.entity_id);
                  if (run !== undefined) {
                    found.push({ run, execution: row.entity_id, bytes: row.bytes });
                  }
                }
              }
              return found;
            }).pipe(Effect.orDie),
      pruneClusterExecution: (execution) =>
        Effect.gen(function* () {
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name IN ('cluster_messages', 'cluster_replies')
          `;
          const hasMessages = Arr.some(tables, (table) => table.name === "cluster_messages");
          if (!hasMessages) {
            return 0;
          }
          const hasReplies = Arr.some(tables, (table) => table.name === "cluster_replies");
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const pending = yield* sql<{ readonly id: number }>`
                SELECT id FROM cluster_messages
                WHERE entity_id = ${execution} AND processed = 0
                LIMIT 1
              `;
              if (pending.length > 0) {
                return 0;
              }
              if (hasReplies) {
                yield* sql`
                  DELETE FROM cluster_replies
                  WHERE request_id IN (
                    SELECT id FROM cluster_messages
                    WHERE entity_id = ${execution} AND processed = 1
                  )
                `;
              }
              yield* sql`
                DELETE FROM cluster_messages
                WHERE entity_id = ${execution} AND processed = 1
              `;
              const [row] = yield* sql<{ readonly n: number }>`SELECT changes() AS n`;
              return row?.n ?? 0;
            }),
          );
        }).pipe(Effect.orDie),
      reclaimSpace: (pages = 2000) =>
        Effect.gen(function* () {
          const count = Math.max(1, Math.floor(pages));
          yield* sql.unsafe(`PRAGMA incremental_vacuum(${count})`).pipe(Effect.ignore);
          yield* sql`PRAGMA optimize`.pipe(Effect.ignore);
        }),
    };
    return returned;
  }),
);
