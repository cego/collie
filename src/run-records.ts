// WARNING: each record is named by the file an older build kept it in: the import reads and the rollback writes those names.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Clock, Context, Effect, Layer, Option, Result, Schema, Stream, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { HeldRecords, StoreWrites, journalTopic } from "./store-writes";
import type { RecordTopic } from "./store-writes";
import { touchCardsOf } from "./archive";

export const RUN_RECORDS_MIGRATION_ID = 25;
export const RUN_RECORDS_MIGRATION = `${RUN_RECORDS_MIGRATION_ID}_run_records`;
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

const LineMetaJson = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(Schema.String),
  }),
);
const decodeLineMeta = Schema.decodeOption(LineMetaJson);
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
  const kind =
    journal === VERIFICATIONS_JOURNAL
      ? (meta?.result ?? meta?.kind ?? meta?.operation ?? null)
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
}

export interface ControlRow {
  readonly control: string;
  readonly key: string;
  readonly data: string;
}

export class RunRecords extends Context.Service<RunRecords, RunRecordsApi>()("collie/RunRecords") {}

// WARNING: writing one of these does not make the Run active: it is not work the Run did.
export const BOOKKEEPING: ReadonlySet<string> = new Set([
  "operations.jsonl",
  "steering/disposition.jsonl",
  "steering/seen.jsonl",
]);

const STEP_SAMPLES = 10;

export const stepSamplesOf = (run: string | null) => `WITH leaves AS (
    SELECT l.run, l.key, json_extract(l.line, '$.at') AS at, r.workflow,
      row_number() OVER (PARTITION BY l.run, l.key ORDER BY json_extract(l.line, '$.at') DESC) AS nth
    FROM collie_run_lines l JOIN collie_runs r ON r.run = l.run
    WHERE l.journal = '${STEPS}' AND l.kind = 'leave' ${run === null ? "" : "AND l.run = ?1"}
  ), entered AS (
    SELECT run, key, min(seq) AS seq FROM collie_run_lines
    WHERE journal = '${STEPS}' AND kind = 'enter' ${run === null ? "" : "AND run = ?1"} GROUP BY run, key
  ), timed AS (
    SELECT leaves.run, leaves.key, leaves.workflow, json_extract(e.line, '$.step.id') AS step, leaves.at,
      CAST(round((julianday(leaves.at) - julianday(json_extract(e.line, '$.at'))) * 86400000) AS INTEGER) AS ms
    FROM leaves
    JOIN entered ON entered.run = leaves.run AND entered.key = leaves.key
    JOIN collie_run_lines e ON e.run = entered.run AND e.journal = '${STEPS}' AND e.seq = entered.seq
    WHERE leaves.nth = 1
  ), samples AS (SELECT run, key, workflow, step, at, ms FROM timed WHERE ms >= 0)`;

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

// WARNING: step times outlive the Run, so forgetting a Run must not drop them.
export const keepStepTimes = (run: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `${stepSamplesOf(run)} INSERT OR REPLACE INTO collie_step_times (run, key, workflow, step, at, ms)
        SELECT run, key, workflow, step, at, ms FROM samples`,
      run === null ? [] : [run],
    );
    yield* trimStepTimes;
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
    // WARNING: "" owns rows written for another Run, and no write names it.
    const keeps = (run: string) => run !== "" && (held?.keeps(run) ?? false);
    const keptLines = held?.kept<KeptJournalLines>(sql, (journal) => journalTopic(journal));
    const keptFacts = held?.kept<{
      readonly rows: ReadonlyArray<{ readonly name: string; readonly data: string }>;
      readonly byName: ReadonlyMap<string, string>;
    }>(sql, "facts");
    const keptControls = held?.kept<ReadonlyArray<ControlRow>>(sql, "controls");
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
    const writeFact = (run: string, name: string, value: string | null) =>
      (value === null
        ? sql`DELETE FROM collie_run_facts WHERE run = ${run} AND name = ${name}`
        : sql`
            INSERT INTO collie_run_facts (run, name, data) VALUES (${run}, ${name}, ${value})
            ON CONFLICT (run, name) DO UPDATE SET data = excluded.data
          `
      ).pipe(Effect.andThen(worked(run, name)));
    const readJournalRows = (run: string, journal: string, afterSeq?: number) => {
      const since = afterSeq === undefined ? sql`1` : sql`l.seq > ${afterSeq}`;
      if (BLOB_JOURNALS.has(journal)) {
        return sql<{ readonly seq: number; readonly line: string }>`
          SELECT l.seq, COALESCE(b.body, l.line) AS line
          FROM collie_run_lines l
          LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
          WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
          ORDER BY l.seq
        `.pipe(Effect.orDie);
      }
      if (journal === VERIFICATIONS_JOURNAL) {
        return sql<{ readonly seq: number; readonly line: string; readonly tail: string | null }>`
          SELECT l.seq, l.line, b.body AS tail
          FROM collie_run_lines l
          LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
          WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
          ORDER BY l.seq
        `.pipe(
          Effect.map(Arr.map((row) => ({ seq: row.seq, line: reattachTail(row.line, row.tail) }))),
          Effect.orDie,
        );
      }
      return sql<{ readonly seq: number; readonly line: string }>`
        SELECT l.seq, l.line FROM collie_run_lines l
        WHERE l.run = ${run} AND l.journal = ${journal} AND ${since}
        ORDER BY l.seq
      `.pipe(Effect.orDie);
    };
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
                    ? yield* sql<{ readonly run: string; readonly line: string }>`
                        SELECT l.run, COALESCE(b.body, l.line) AS line
                        FROM collie_run_lines l
                        LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                        WHERE l.journal = ${journal} AND l.run IN ${sql.in(missing)}
                        ORDER BY l.run, l.seq
                      `.pipe(Effect.orDie)
                    : journal === VERIFICATIONS_JOURNAL
                      ? yield* sql<{
                          readonly run: string;
                          readonly line: string;
                          readonly tail: string | null;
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
                              line: reattachTail(row.line, row.tail),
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
      briefsOf: (runs, journal) =>
        runs.length === 0
          ? Effect.succeed(new Map())
          : journal === VERIFICATIONS_JOURNAL
            ? sql<{
                readonly run: string;
                readonly line: string;
                readonly tail: string | null;
              }>`
                SELECT l.run, l.line, CASE WHEN l.kind = 'fail' THEN b.body END AS tail
                FROM collie_run_lines l
                LEFT JOIN collie_run_blobs b
                  ON l.kind = 'fail' AND b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                WHERE l.journal = ${journal} AND l.run IN ${sql.in(runs)}
                ORDER BY l.run, l.seq
              `.pipe(
                Effect.map((rows) => grouped(rows, (row) => reattachTail(row.line, row.tail))),
                Effect.orDie,
              )
            : Effect.succeed(new Map()),
      lastOf: (runs, journal, kinds) => {
        if (runs.length === 0) {
          return Effect.succeed(new Map());
        }
        const read: Effect.Effect<
          ReadonlyArray<{ readonly run: string; readonly line: string }>,
          unknown
        > = kinds === null
          ? BLOB_JOURNALS.has(journal)
            ? sql.unsafe<{ readonly run: string; readonly line: string }>(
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
            : journal === VERIFICATIONS_JOURNAL
              ? sql
                  .unsafe<{
                    readonly run: string;
                    readonly line: string;
                    readonly tail: string | null;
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
                        line: reattachTail(row.line, row.tail),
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
            ? sql<{ readonly run: string; readonly line: string }>`
                  SELECT l.run, COALESCE(b.body, l.line) AS line
                  FROM collie_run_lines l
                  LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
                  WHERE l.journal = ${journal} AND l.kind IN ${sql.in(kinds)} AND l.run IN ${sql.in(runs)}
                  ORDER BY l.run, l.seq DESC
                `
            : journal === VERIFICATIONS_JOURNAL
              ? sql<{
                  readonly run: string;
                  readonly line: string;
                  readonly tail: string | null;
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
                      line: reattachTail(row.line, row.tail),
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
              for (const raw of lines) {
                const nextSeq = ++seq;
                const prepared = prepareLine(journal, raw);
                // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                yield* sql`
                  INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
                  VALUES (${run}, ${journal}, ${nextSeq}, ${prepared.kind}, ${prepared.key}, ${prepared.line})
                `;
                if (prepared.blob !== null) {
                  // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside append()'s sql.withTransaction.
                  yield* sql`
                    INSERT INTO collie_run_blobs (run, journal, seq, body)
                    VALUES (${run}, ${journal}, ${nextSeq}, ${prepared.blob})
                  `;
                }
              }
              yield* worked(run, journal);
              yield* touched(run);
              if (journal === STEPS) {
                yield* keepStepTimes(run).pipe(Effect.provideService(SqlClient.SqlClient, sql));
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
                      missing.push(run);
                    }
                  }
                } else {
                  for (const run of runs) {
                    missing.push(run);
                  }
                }
                if (missing.length > 0) {
                  const rows = yield* sql<{ readonly run: string; readonly data: string }>`
                    SELECT run, data FROM collie_run_facts WHERE name = ${name} AND run IN ${sql.in(missing)}
                  `.pipe(Effect.orDie);
                  for (const row of rows) {
                    byRun.set(row.run, row.data);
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
      stepSamples: sql<{ readonly workflow: string; readonly step: string; readonly ms: number }>`
        SELECT workflow, step, ms FROM collie_step_times
      `.pipe(Effect.orDie),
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
          Effect.tap((rows) => (rows.length === 0 ? Effect.void : touched(moves))),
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
    };
    return returned;
  }),
);
