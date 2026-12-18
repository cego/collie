import * as Struct from "effect/Struct";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import type { FileSystem, Path, Stream } from "effect";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Order,
  Queue,
  Schema,
  Semaphore,
  flow,
  Result,
} from "effect";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Migrator from "effect/sql/Migrator";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { AuditLine, whoActed } from "./audit";
import {
  importLaunches,
  importReports,
  importLedgers,
  importProposals,
  importRegisters,
  importTasks,
  importRunRecords,
} from "./records-import";
import { HeldRecords, MovedFacts, StoreWrites } from "./store-writes";
import type { RecordTopic } from "./store-writes";
import { SLOTS_PER_MS } from "./artefact-model";
import { HOLD, STOP } from "./controls";
import { asJsonText, canonical } from "./canonical";
import {
  PROJECTIONS_MIGRATION,
  projectPushesAndDispositions,
  PUSHES_MIGRATION,
  RUN_RECORDS_MIGRATION,
} from "./run-records";
import { ARCHIVE, archiveMigration, reviveCards, reviveCardsOf, touchCardsOf } from "./archive";
import { importMrStates } from "./merge-requests";
import { decodeTaskOption } from "./task";
import type { TaskRecord } from "./task";
import { mrId, mrsNamedIn, RequestConflict, RunReport } from "./board-model";
import type { Solution } from "./board-model";
import { nowIso } from "./time";
import { factMoved } from "./costs";
import { Observed, WatchCursor, Woke } from "./mr-watch-model";
import { encodeBlob } from "./blob-codec";
import { entryKeyOf, ledgerOf, UsageEntry } from "./usage-ledger-model";
import { ShipGrant, ShippingGo } from "./shipping";
import { PROOF_SQL } from "./verify-model";

const decodeTaskPostKind = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.String })),
);

const Run = Schema.Struct({
  run: Schema.String,
  request: Schema.String,
  workflow: Schema.String,
  project: Schema.String,
  input: Schema.String,
  generation: Schema.String,
  execution: Schema.String,
  task: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.String),
  provenance: Schema.NullOr(Schema.String),
  options: Schema.NullOr(Schema.String),
  checkout: Schema.NullOr(Schema.String),
  asked: Schema.NullOr(Schema.String),
  // WARNING: so a placement a crash cut short is made again.
  placing: Schema.NullOr(Schema.String),
  report: Schema.NullOr(Schema.String),
  admitted: Schema.String,
  accepted: Schema.NullOr(Schema.String),
});
export type RunRow = typeof Run.Type;

const cardOf = (row: RunRow) => row.task ?? row.run;

export interface LiveMoved {
  readonly left: ReadonlyArray<RunRow>;
  readonly joined: ReadonlyArray<RunRow>;
}

const RUN_FIELDS = Struct.keys(Run.fields);

const byAdmission = Order.mapInput(
  Order.Tuple([Order.String, Order.String]),
  (row: RunRow) => [row.admitted, row.run] as const,
);

export const sameRow = (one: RunRow, other: RunRow) =>
  one === other || Arr.every(RUN_FIELDS, (field) => one[field] === other[field]);

const Decision = Schema.Struct({
  run: Schema.String,
  decision: Schema.String,
  prompt: Schema.String,
  options: Schema.String,
  answer: Schema.NullOr(Schema.String),
  request: Schema.NullOr(Schema.String),
  asker: Schema.NullOr(Schema.String),
  answerer: Schema.NullOr(Schema.fromJsonString(AuditLine.fields.actor)),
  asked: Schema.String,
  answered: Schema.NullOr(Schema.String),
  superseded: Schema.NullOr(Schema.String),
  cause: Schema.NullOr(Schema.String),
  superseder: Schema.NullOr(Schema.fromJsonString(AuditLine.fields.actor)),
  messaged: Schema.NullOr(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ agent: Schema.String, at: Schema.String }))),
  ),
  revises: Schema.NullOr(Schema.String),
  reached: Schema.NullOr(Schema.String),
  shortfall: Schema.NullOr(Schema.String),
  shipping: Schema.NullOr(Schema.fromJsonString(ShippingGo)),
  humans_say: Schema.NullOr(ShipGrant),
});
export type DecisionRow = typeof Decision.Type;

export const isUnanswered = (one: {
  readonly answer: string | null;
  readonly superseded?: string | null | undefined;
}) => one.answer === null && (one.superseded ?? null) === null;

export const isSuperseded = (one: {
  readonly answer: string | null;
  readonly superseded?: string | null | undefined;
}) => one.answer === null && (one.superseded ?? null) !== null;

export const isSetAside = <
  A extends {
    readonly name: string;
    readonly answer: string | null;
    readonly superseded?: string | null | undefined;
    readonly asker?: string | null | undefined;
    readonly revises?: string | null | undefined;
  },
>(
  all: ReadonlyArray<A>,
  one: A,
) =>
  isSuperseded(one) &&
  (one.asker ?? null) === null &&
  !Arr.some(all, (r) => r.revises === one.name);

export const supersededReason = (one: {
  readonly name: string;
  readonly superseded?: string | null | undefined;
  readonly cause?: string | null | undefined;
}) => `"${one.name}" was superseded at ${one.superseded} by ${one.cause}`;

export type Superseded =
  | { readonly _tag: "accepted"; readonly row: DecisionRow }
  | { readonly _tag: "refused"; readonly reason: string };

export type Answered =
  | { readonly _tag: "accepted"; readonly row: DecisionRow }
  | { readonly _tag: "repeat"; readonly row: DecisionRow }
  | { readonly _tag: "refused"; readonly reason: string };

const Generation = Schema.Struct({
  name: Schema.String,
  workflow: Schema.String,
  entry: Schema.String,
  hints: Schema.NullOr(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))),
});
export type GenerationRow = typeof Generation.Type;

export interface StillArchived {
  readonly card: string;
  readonly archived: number;
}

export interface Admission {
  readonly request: string;
  readonly run: string;
  readonly workflow: string;
  readonly project: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly provenance: Readonly<Record<string, string>>;
  readonly options: Readonly<Record<string, string>>;
  readonly generation: string;
  readonly execution: string;
  readonly task: string | null;
  readonly parent: string | null;
  readonly placing?: string;
  readonly attachments?: ReadonlyArray<string>;
}

type AskedFor = {
  readonly options: Readonly<Record<string, string>>;
  readonly task: string | null;
  readonly parent: string | null;
  attachments?: ReadonlyArray<string>;
};

export interface WatchRow {
  readonly run: string;
  readonly mr: string;
  readonly name: string;
  readonly cursor: WatchCursor;
  readonly observed: Observed | null;
  readonly woke: Woke | null;
}

export interface HistoryScope {
  readonly task?: string;
}

export interface StoreApi {
  readonly remember: (generation: GenerationRow) => Effect.Effect<void>;
  // WARNING: replaying the wait says it again and changes nothing.
  readonly asking: (question: {
    readonly run: string;
    readonly decision: string;
    readonly prompt: string;
    readonly options: ReadonlyArray<string | Solution>;
    readonly asker?: string;
    readonly revises?: string;
    readonly shortfall?: string;
    readonly shipping?: ShippingGo;
    readonly humansSay?: ShipGrant | undefined;
  }) => Effect.Effect<void>;
  readonly asked: (run: string) => Effect.Effect<ReadonlyArray<DecisionRow>>;
  readonly askedOf: (
    runs: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<DecisionRow>>>;
  readonly settle: (answer: {
    readonly run: string;
    readonly decision: string;
    readonly value: string;
    readonly request: string;
    readonly answerer?: AuditLine["actor"] | undefined;
  }) => Effect.Effect<Answered>;
  readonly supersede: (superseding: {
    readonly run: string;
    readonly decision: string;
    readonly cause: string;
    readonly actor: AuditLine["actor"];
    readonly agent: string;
  }) => Effect.Effect<Superseded>;
  // WARNING: the guard is the database's: ordered against the messaged agent's answer and any newer message.
  readonly revise: (revising: {
    readonly run: string;
    readonly decision: string;
    readonly name: string;
    readonly messaged: NonNullable<DecisionRow["messaged"]>;
  }) => Effect.Effect<boolean>;
  readonly setAside: (runs?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<DecisionRow>>;
  readonly supersedable: (
    runs?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<DecisionRow>>;
  readonly alsoMessaged: (messaging: {
    readonly run: string;
    readonly decision: string;
    readonly agent: string;
  }) => Effect.Effect<DecisionRow | undefined>;
  readonly generations: Effect.Effect<ReadonlyArray<GenerationRow>>;
  readonly admit: (
    admission: Admission,
  ) => Effect.Effect<{ readonly row: RunRow; readonly fresh: boolean }, RequestConflict>;
  readonly place: (
    run: string,
    placed: { readonly checkout: string; readonly task: string | null },
  ) => Effect.Effect<RunRow>;
  readonly recordPlacing: (run: string, placing: string) => Effect.Effect<void>;
  readonly forget: (run: string) => Effect.Effect<void>;
  readonly forgotten: (task: string) => Effect.Effect<boolean>;
  // WARNING: a row the engine never accepted is left, for recovery to hand over; null is a card made Live since `still` was read.
  readonly retire: <E>(
    runs: ReadonlyArray<string>,
    clear: (row: RunRow) => Effect.Effect<void, E>,
    still?: StillArchived,
  ) => Effect.Effect<ReadonlyArray<string> | null, E>;
  // WARNING: the engine has this work; a crash before this receipt is what recovery looks for.
  readonly accepted: (run: string) => Effect.Effect<void>;
  readonly pending: Effect.Effect<ReadonlyArray<RunRow>>;
  readonly reportsPending: Effect.Effect<ReadonlyArray<RunRow>>;
  readonly reported: (run: string, report: RunReport) => Effect.Effect<void>;
  readonly run: (run: string) => Effect.Effect<RunRow | null>;
  readonly requested: (request: string) => Effect.Effect<RunRow | null>;
  readonly releaseClaim: (row: RunRow) => Effect.Effect<void>;
  readonly requestedEnding: (suffix: string) => Effect.Effect<RunRow | null>;
  // WARNING: Live Runs only; a History Run is read by id, Task or relation.
  readonly runs: Effect.Effect<ReadonlyArray<RunRow>>;
  readonly moved: (told: (moved: LiveMoved) => void) => Effect.Effect<void>;
  readonly revive: (runs: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly related: (
    run: string,
    also: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly inTask: (task: string) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly inTasks: (tasks: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly children: (parent: string) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly descendants: (run: string) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly ofRuns: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly live: Effect.Effect<ReadonlyArray<RunRow>>;
  readonly liveOf: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunRow>>;
  // WARNING: newest first, strictly before `after`, so a page's last row is the next page's key.
  readonly history: (
    after: { readonly admitted: string; readonly run: string } | null,
    limit: number,
    scope?: HistoryScope,
  ) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly mrsUnread: (limit: number) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly mrsRead: (run: string, mrs: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly syncRunMrs: (
    run: string,
    source: "fact" | "goal" | "placement",
    mrs: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly onBranch: (branches: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunRow>>;
  // WARNING: a Run that only pushed to the merge request is not on it, so a new Run never joins its Task by a push.
  readonly onMergeRequest: (mr: string) => Effect.Effect<ReadonlyArray<RunRow>>;
  readonly noteMergeRequest: (
    run: string,
    mr: string,
    source?: "fact" | "placement",
  ) => Effect.Effect<void>;
  readonly watching: <A, E>(read: Effect.Effect<A, E>) => Stream.Stream<A, E>;
  readonly changes: Stream.Stream<ReadonlyArray<RunRow>>;
  readonly announce: Effect.Effect<void>;
  readonly decided: Effect.Effect<(run: string) => number>;
  readonly watch: (row: {
    readonly run: string;
    readonly mr: string;
    readonly name: string;
    readonly cursor: WatchCursor;
  }) => Effect.Effect<void>;
  readonly watches: (mrs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<WatchRow>>;
  readonly outstanding: Effect.Effect<ReadonlyArray<WatchRow>>;
  readonly waitingOn: (run: string, name: string) => Effect.Effect<boolean>;
  readonly observe: (run: string, name: string, observed: Observed) => Effect.Effect<void>;
  readonly wake: (run: string, name: string, woke: Woke) => Effect.Effect<boolean>;
  readonly readTasks: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly unwatch: (run: string, name?: string) => Effect.Effect<boolean>;
  readonly releaseClaims: (
    mrs: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<ReleaseClaimRow>>;
  readonly releaseClaimsByRun: (runId: string) => Effect.Effect<ReadonlyArray<ReleaseClaimRow>>;
  readonly pendingReleaseClaims: Effect.Effect<ReadonlyArray<ReleaseClaimRow>>;
  readonly claimRelease: (
    rows: ReadonlyArray<ReleaseClaimRow>,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly bindReleaseClaim: (request: string, runId: string) => Effect.Effect<void>;
  readonly deletePendingReleaseClaim: (request: string) => Effect.Effect<void>;
  readonly replaceReleaseClaim: (
    previousRequest: string,
    row: ReleaseClaimRow,
  ) => Effect.Effect<boolean>;
  readonly reconcileReleaseClaim: (rows: ReadonlyArray<ReleaseClaimRow>) => Effect.Effect<void>;
}

export interface ReleaseClaimRow {
  readonly mr: string;
  readonly project: string;
  readonly task: string;
  readonly request: string;
  readonly run_id: string | null;
  readonly policy: string;
  readonly created_at: string;
}

export class Store extends Context.Service<Store, StoreApi>()("collie/Store") {}

export const storeLayer = (stateDir?: string) => Layer.effect(Store)(makeStore(stateDir));

export const RUNS = ["collie/runs"];

const WORD_FIELDS = ["title", "description", "url", "source", "export.source"];
const fieldWords = (data: string, field: string) =>
  `coalesce(json_extract(${data}, '$.${field}'), '')`;
const artefactWords = (data: string) =>
  Arr.join(
    Arr.map(WORD_FIELDS, (field) => fieldWords(data, field)),
    " || ' ' || ",
  );
// WARNING: a slot orders by detection time to the millisecond, so a page is read newest first off the word index alone.
const detectedMs = (data: string) =>
  `coalesce(CAST(round(unixepoch(json_extract(${data}, '$.detectedAt'), 'subsec') * 1000) AS INTEGER), 0)`;
const freeSlot = (ms: string) =>
  `(SELECT coalesce(max(slot) + 1, ${ms} * ${SLOTS_PER_MS}) FROM collie_artefact_slots WHERE slot >= ${ms} * ${SLOTS_PER_MS} AND slot < (${ms} + 1) * ${SLOTS_PER_MS})`;
const artefactFacets = (data: string, run: string) =>
  `'all r' || hex(${run}) || ' k' || hex(coalesce(json_extract(${data}, '$.kind'), '')) || ' o' || hex(coalesce(json_extract(${data}, '$.role'), '')) || CASE WHEN coalesce(json_extract(${data}, '$.seen.revision'), 0) < json_extract(${data}, '$.revision') THEN ' unseen' ELSE '' END`;
const decodePlacingMeta = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      requestedBy: Schema.optionalKey(Schema.Struct({ run: Schema.optionalKey(Schema.String) })),
      closes: Schema.optionalKey(Schema.String),
    }),
  ),
);
const decodeCheckoutMeta = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ branch: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
);
const decodeReportMeta = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ closed: Schema.optionalKey(Schema.Boolean) })),
);

const branchOfCheckout = (checkout: string | null | undefined) =>
  checkout == null ? null : (Option.getOrUndefined(decodeCheckoutMeta(checkout))?.branch ?? null);

const placingMetaOf = (placing: string | null | undefined, report: string | null | undefined) => {
  const parsed = placing == null ? undefined : Option.getOrUndefined(decodePlacingMeta(placing));
  const requesterRun = parsed?.requestedBy?.run ?? null;
  const wantsReport = parsed?.requestedBy !== undefined || parsed?.closes === "reported";
  const parsedReport = report == null ? undefined : Option.getOrUndefined(decodeReportMeta(report));
  const reportPending =
    wantsReport &&
    (report == null || (parsed?.closes === "reported" && parsedReport?.closed === false))
      ? 1
      : 0;
  return { requesterRun, reportPending };
};

const REQUESTER =
  "CASE WHEN json_valid(placing) THEN json_extract(placing, '$.requestedBy.run') END";
const BRANCH = "CASE WHEN json_valid(checkout) THEN json_extract(checkout, '$.branch') END";

const field = (name: string) =>
  `CASE WHEN json_valid(line) THEN json_extract(line, '$.${name}') END`;

type ImportError = Effect.Error<
  ReturnType<
    | typeof importLedgers
    | typeof importTasks
    | typeof importRegisters
    | typeof importProposals
    | typeof importLaunches
    | typeof importReports
    | typeof importRunRecords
    | typeof importMrStates
  >
>;

const dropArtefactWords = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const trigger of ["insert", "update", "delete"]) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS collie_artefact_words_${trigger}`);
  }
  yield* sql`DROP TABLE IF EXISTS collie_artefact_words`;
});

const indexArtefactWords = (
  columns: ReadonlyArray<readonly [string, (data: string) => string]>,
  updateOnly = false,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const names = Arr.join([...Arr.map(columns, ([name]) => name), "facets"], ", ");
    const values = (data: string, run: string) =>
      Arr.join([...Arr.map(columns, ([, value]) => value(data)), artefactFacets(data, run)], ", ");
    const slotOf = (run: string, id: string) =>
      `(SELECT slot FROM collie_artefact_slots WHERE run = ${run} AND id = ${id})`;
    const indexed = (row: string) =>
      `INSERT INTO collie_artefact_words (rowid, ${names}) VALUES (${slotOf(`${row}.run`, `${row}.id`)}, ${values(`${row}.data`, `${row}.run`)})`;
    const unindexed = `DELETE FROM collie_artefact_words WHERE rowid = ${slotOf("old.run", "old.id")}`;
    yield* sql`DROP TRIGGER IF EXISTS collie_artefact_words_update`;
    yield* sql.unsafe(
      `CREATE TRIGGER collie_artefact_words_update AFTER UPDATE OF data ON collie_artefacts
       WHEN CASE WHEN json_valid(old.data) AND json_valid(new.data)
         THEN json_remove(old.data, '$.observedAt') IS NOT json_remove(new.data, '$.observedAt')
         ELSE 1 END
       BEGIN ${unindexed}; UPDATE collie_artefact_slots SET slot = ${freeSlot(detectedMs("new.data"))} WHERE run = old.run AND id = old.id AND slot / ${SLOTS_PER_MS} != ${detectedMs("new.data")}; ${indexed("new")}; END`,
    );
    if (updateOnly) {
      return;
    }
    yield* sql.unsafe(`CREATE VIRTUAL TABLE collie_artefact_words USING fts5(${names})`);
    yield* sql.unsafe(
      `CREATE TRIGGER collie_artefact_words_insert AFTER INSERT ON collie_artefacts BEGIN INSERT INTO collie_artefact_slots (slot, run, id) VALUES (${freeSlot(detectedMs("new.data"))}, new.run, new.id); ${indexed("new")}; END`,
    );
    yield* sql.unsafe(
      `CREATE TRIGGER collie_artefact_words_delete AFTER DELETE ON collie_artefacts BEGIN ${unindexed}; DELETE FROM collie_artefact_slots WHERE run = old.run AND id = old.id; END`,
    );
    yield* sql.unsafe(
      `INSERT INTO collie_artefact_words (rowid, ${names}) SELECT slot, ${values("data", "collie_artefacts.run")} FROM collie_artefact_slots JOIN collie_artefacts USING (run, id)`,
    );
  });

const artefactWordFields = Arr.map(
  WORD_FIELDS,
  (field) => [Str.replace(".", "_")(field), (data: string) => fieldWords(data, field)] as const,
);

export const migrations = (imports: {
  readonly ledgers: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly tasks: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly registers: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly proposals: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly launches: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly reports: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly runRecords: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
  readonly mrStates: Effect.Effect<void, ImportError, SqlClient.SqlClient>;
}) => ({
  "1_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_generations (
        name TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        entry TEXT NOT NULL,
        at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE collie_runs (
        run TEXT PRIMARY KEY,
        request TEXT NOT NULL UNIQUE,
        workflow TEXT NOT NULL,
        project TEXT NOT NULL,
        input TEXT NOT NULL,
        generation TEXT NOT NULL,
        execution TEXT NOT NULL,
        admitted TEXT NOT NULL,
        accepted TEXT
      )
    `;
  }),
  "2_belongs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN task TEXT`;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN parent TEXT`;
  }),
  "3_settled": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN provenance TEXT`;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN options TEXT`;
  }),
  "6_checkout": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN checkout TEXT`;
  }),
  "7_asked": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN asked TEXT`;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN placing TEXT`;
  }),
  "8_asker": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN asker TEXT`;
  }),
  "9_answerer": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN answerer TEXT`;
  }),
  "10_superseded": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN superseded TEXT`;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN cause TEXT`;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN superseder TEXT`;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN messaged TEXT`;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN revises TEXT`;
  }),
  "11_reached": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN reached TEXT`;
  }),
  "4_decisions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_decisions (
        run TEXT NOT NULL,
        decision TEXT NOT NULL,
        prompt TEXT NOT NULL,
        options TEXT NOT NULL,
        asked TEXT NOT NULL,
        answer TEXT,
        request TEXT,
        answered TEXT,
        PRIMARY KEY (run, decision)
      )
    `;
  }),
  "12_deliveries": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`
      CREATE TABLE collie_deliveries (
        seq INTEGER PRIMARY KEY,
        ledger TEXT NOT NULL,
        line TEXT NOT NULL,
        id TEXT AS (${field("id")}),
        run TEXT AS (${field("run")}),
        state TEXT AS (${field("state")}),
        kind TEXT AS (${field("kind")}),
        human INTEGER AS (${field("human")} IS NOT NULL),
        causal_key TEXT AS (${field("causal_key")})
      )
    `);
    yield* sql`CREATE INDEX collie_deliveries_ledger ON collie_deliveries (ledger, seq)`;
    yield* sql`CREATE INDEX collie_deliveries_run ON collie_deliveries (run, ledger, id)`;
    yield* sql`CREATE INDEX collie_deliveries_kind ON collie_deliveries (ledger, seq) WHERE kind IS NOT NULL`;
    yield* sql`CREATE INDEX collie_deliveries_human ON collie_deliveries (id, seq) WHERE human = 1`;
    yield* sql`CREATE INDEX collie_deliveries_causal ON collie_deliveries (ledger, causal_key, id)`;
    yield* imports.ledgers;
  }),
  "13_tasks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_tasks (
        id TEXT PRIMARY KEY,
        record TEXT NOT NULL,
        workspace TEXT AS (json_extract(record, '$.workspace')),
        created_at TEXT AS (json_extract(record, '$.created_at'))
      )
    `;
    yield* sql`CREATE INDEX collie_tasks_workspace ON collie_tasks (workspace)`;
    yield* imports.tasks;
  }),
  "14_agents": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_agents (
        register TEXT NOT NULL,
        agent TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (register, agent)
      )
    `;
    yield* imports.registers;
  }),
  "15_proposals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_proposals (
        seq INTEGER PRIMARY KEY,
        journal TEXT NOT NULL,
        line TEXT NOT NULL,
        kind TEXT AS (json_extract(line, '$.kind')),
        proposal TEXT AS (coalesce(json_extract(line, '$.proposal'), json_extract(line, '$.id')))
      )
    `;
    yield* sql`CREATE INDEX collie_proposals_journal ON collie_proposals (journal)`;
    yield* sql`CREATE INDEX collie_proposals_proposal ON collie_proposals (proposal)`;
    yield* sql`
      CREATE TABLE collie_proposal_runs (
        run TEXT NOT NULL,
        proposal TEXT NOT NULL,
        PRIMARY KEY (run, proposal)
      )
    `;
    yield* sql`
      CREATE TRIGGER collie_proposal_runs_of AFTER INSERT ON collie_proposals
      WHEN NEW.kind = 'proposal'
      BEGIN
        INSERT OR IGNORE INTO collie_proposal_runs (run, proposal)
        SELECT json_extract(value, '$.run'), NEW.proposal FROM json_each(NEW.line, '$.targets');
      END
    `;
    yield* imports.proposals;
  }),
  "16_shortfall": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN shortfall TEXT`;
  }),
  "17_launches": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_launches (
        run TEXT NOT NULL,
        stem TEXT NOT NULL,
        record TEXT NOT NULL,
        ordered INTEGER,
        ordered_at INTEGER,
        agent TEXT AS (json_extract(record, '$.agent')),
        PRIMARY KEY (run, stem)
      )
    `;
    yield* sql`CREATE INDEX collie_launches_agent ON collie_launches (agent)`;
    yield* imports.launches;
  }),
  "18_shipping_go": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_decisions ADD COLUMN shipping TEXT`;
  }),
  "19_reports": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN report TEXT`;
    yield* imports.reports;
    yield* sql`ALTER TABLE collie_runs ADD COLUMN report_pending INTEGER AS (
      CASE WHEN json_valid(placing) THEN
        (json_extract(placing, '$.requestedBy') IS NOT NULL OR json_extract(placing, '$.closes') = 'reported')
        AND (report IS NULL OR (json_extract(placing, '$.closes') = 'reported' AND json_extract(report, '$.closed') = 0))
      ELSE 0 END
    )`;
    yield* sql`CREATE INDEX collie_runs_reports ON collie_runs (admitted, run) WHERE report_pending = 1`;
  }),
  "20_artefacts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_artefacts (run TEXT NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run, id), UNIQUE (run, origin))`;
    yield* sql`CREATE TABLE collie_artefact_revisions (run TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (run, id, revision))`;
    yield* sql`CREATE TABLE collie_artefact_receipts (run TEXT NOT NULL, request TEXT NOT NULL, asked TEXT NOT NULL, data TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (run, request))`;
  }),
  "21_artefact_registration": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_artefact_registrations (run TEXT NOT NULL, request TEXT NOT NULL, asked TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run, request))`;
  }),
  "22_artefact_index": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_artefact_index (run TEXT PRIMARY KEY, cursor TEXT NOT NULL, done INTEGER NOT NULL)`;
  }),
  "23_narrative_reports": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_narratives (run TEXT NOT NULL, key TEXT NOT NULL, ordinal INTEGER NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run, key))`;
    yield* sql`CREATE TABLE collie_narrative_work (run TEXT PRIMARY KEY, cursor TEXT NOT NULL)`;
  }),
  "24_watches": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_watches (
        run TEXT PRIMARY KEY,
        mr TEXT NOT NULL,
        name TEXT NOT NULL,
        cursor TEXT NOT NULL,
        observed TEXT,
        woke TEXT
      )
    `;
    yield* sql`CREATE INDEX collie_watches_mr ON collie_watches (mr)`;
  }),
  "30_connections": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_connections (
        id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        reading TEXT,
        read INTEGER NOT NULL,
        PRIMARY KEY (id, cwd)
      ) WITHOUT ROWID
    `;
  }),
  "29_branches": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_branches (key TEXT PRIMARY KEY, row TEXT NOT NULL) WITHOUT ROWID`;
  }),
  "28_module_revisions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_module_revisions (dir TEXT PRIMARY KEY, revision TEXT NOT NULL) WITHOUT ROWID`;
  }),
  "27_merge_requests": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE collie_merge_requests (id TEXT PRIMARY KEY, entry TEXT NOT NULL) WITHOUT ROWID`;
    yield* sql`CREATE TABLE collie_forge_logins (host TEXT PRIMARY KEY, login TEXT, read INTEGER NOT NULL) WITHOUT ROWID`;
    yield* imports.mrStates;
  }),
  "26_cards": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE collie_cards (
        task TEXT PRIMARY KEY,
        view TEXT,
        digest TEXT NOT NULL,
        due REAL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID
    `;
  }),
  "33_archive": archiveMigration,
  // WARNING: a rollback keeps these, so each is made only where it is missing.
  "34_run_relations": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_runs_task ON collie_runs (task, admitted, run)`;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_runs_parent ON collie_runs (parent, admitted, run)`;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_runs_admitted ON collie_runs (admitted, run)`;
    yield* sql.unsafe(
      `CREATE INDEX IF NOT EXISTS collie_runs_requester ON collie_runs ((${REQUESTER}), admitted, run)`,
    );
    yield* sql.unsafe(
      `CREATE INDEX IF NOT EXISTS collie_runs_branch ON collie_runs ((${BRANCH}), admitted, run)`,
    );
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_mrs (
        mr TEXT NOT NULL,
        run TEXT NOT NULL,
        PRIMARY KEY (mr, run)
      ) WITHOUT ROWID
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_run_mrs_run ON collie_run_mrs (run)`;
    yield* sql`CREATE TABLE IF NOT EXISTS collie_run_mrs_unread (run TEXT PRIMARY KEY) WITHOUT ROWID`;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_run_mrs_forgotten AFTER DELETE ON collie_runs
      BEGIN
        DELETE FROM collie_run_mrs WHERE run = old.run;
        DELETE FROM collie_run_mrs_unread WHERE run = old.run;
      END
    `;
    // WARNING: which input is a Run's diff target is known only from its loaded module, so the engine reads these at its start.
    yield* sql`INSERT OR IGNORE INTO collie_run_mrs_unread (run) SELECT run FROM collie_runs`;
  }),
  "35_artefact_words": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* dropArtefactWords;
    yield* sql`DROP TABLE IF EXISTS collie_artefact_slots`;
    yield* sql`DROP INDEX IF EXISTS collie_artefacts_detected`;
    yield* sql`CREATE TABLE collie_artefact_slots (slot INTEGER PRIMARY KEY, run TEXT NOT NULL, id TEXT NOT NULL, UNIQUE (run, id))`;
    yield* sql.unsafe(
      `INSERT INTO collie_artefact_slots (slot, run, id) SELECT ms * ${SLOTS_PER_MS} + row_number() OVER (PARTITION BY ms ORDER BY run DESC, id DESC) - 1, run, id FROM (SELECT ${detectedMs("data")} AS ms, run, id FROM collie_artefacts)`,
    );
    yield* indexArtefactWords([["words", artefactWords]]);
  }),
  "36_generation_hints": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_generations)`;
    if (!Arr.some(columns, (column) => column.name === "hints")) {
      yield* sql`ALTER TABLE collie_generations ADD COLUMN hints TEXT`;
    }
  }),
  "39_agent_lookup": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_agents_name ON collie_agents (agent)`;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_agents_run ON collie_agents (json_extract(record, '$.runId'))`;
  }),
  "40_live_lookup": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO collie_archive (task)
      SELECT COALESCE(task, run) FROM collie_runs
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_archive_live ON collie_archive (task) WHERE archived_at IS NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_runs_pending ON collie_runs (admitted, run) WHERE accepted IS NULL
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_runs_card_moved AFTER UPDATE OF task ON collie_runs
      WHEN old.task IS NOT new.task
      BEGIN
        INSERT OR IGNORE INTO collie_archive (task) VALUES (COALESCE(new.task, new.run));
        DELETE FROM collie_archive WHERE task = old.run AND old.task IS NULL
          AND NOT EXISTS (SELECT 1 FROM collie_runs WHERE task = old.run);
      END
    `;
  }),
  "41_linear_intake": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_linear_claims (
        workspace TEXT NOT NULL,
        installation TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        PRIMARY KEY (workspace, installation)
      ) WITHOUT ROWID
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_linear_intake (
        workspace TEXT NOT NULL,
        issue TEXT NOT NULL,
        seq INTEGER NOT NULL,
        installation TEXT NOT NULL,
        task TEXT NOT NULL,
        intent TEXT NOT NULL UNIQUE,
        identifier TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace, issue, seq)
      ) WITHOUT ROWID
    `;
  }),
  // WARNING: a Task is published once, and its issue id is fixed before Linear is asked.
  "42_linear_publish": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_linear_publications (
        task TEXT PRIMARY KEY,
        issue TEXT NOT NULL UNIQUE,
        record TEXT NOT NULL
      ) WITHOUT ROWID
    `;
  }),
  // WARNING: one comment per issue and event, its id fixed before Linear is asked.
  "43_linear_progress": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_linear_progress (
        issue TEXT NOT NULL,
        event TEXT NOT NULL,
        comment TEXT NOT NULL UNIQUE,
        record TEXT NOT NULL,
        PRIMARY KEY (issue, event)
      ) WITHOUT ROWID
    `;
  }),
  "44_artefact_fields": Effect.gen(function* () {
    yield* dropArtefactWords;
    yield* indexArtefactWords(artefactWordFields);
  }),
  "45_artefact_observed_at": indexArtefactWords(artefactWordFields, true),
  "53_archive_ending": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_archive)`;
    for (const column of ["ending", "mr", "archived_by"]) {
      if (!Arr.some(columns, (one) => one.name === column)) {
        yield* sql.unsafe(`ALTER TABLE collie_archive ADD COLUMN ${column} TEXT`);
      }
    }
  }),
  "59_archive_merged_into": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_archive)`;
    for (const column of ["merged_into", "merged_into_shared"]) {
      if (!Arr.some(columns, (one) => one.name === column)) {
        yield* sql.unsafe(`ALTER TABLE collie_archive ADD COLUMN ${column} TEXT`);
      }
    }
  }),
  // WARNING: the tombstone filter looks a removed artefact up by its primary key, so it needs no index of its own.
  "56_artefact_removed_at": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const artCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_artefacts)`;
    const hasArtCol = (name: string) => Arr.some(artCols, (col) => col.name === name);
    if (!hasArtCol("removed_at")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN removed_at TEXT`;
    }
    yield* sql`
      UPDATE collie_artefacts SET removed_at = json_extract(data, '$.removed.at')
      WHERE json_valid(data)
    `;
  }),
  "60_proposal_manager": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_proposals)`;
    if (!Arr.some(cols, (col) => col.name === "manager")) {
      yield* sql`
        ALTER TABLE collie_proposals ADD COLUMN manager TEXT AS (json_extract(line, '$.manager'))
      `;
    }
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_proposals_manager ON collie_proposals (manager)
      WHERE manager IS NOT NULL
    `;
  }),
  "67_release_claims": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_release_claims (
        mr TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        task TEXT NOT NULL,
        request TEXT NOT NULL,
        run_id TEXT,
        policy TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_release_claims_project ON collie_release_claims (project)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_release_claims_run ON collie_release_claims (run_id)
      WHERE run_id IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_release_claims_request ON collie_release_claims (request)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_release_claims_pending ON collie_release_claims (request)
      WHERE run_id IS NULL
    `;
  }),
  "66_manager_pending_undos": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_manager_pending_undos (
        project TEXT NOT NULL,
        entry TEXT NOT NULL,
        undone TEXT NOT NULL,
        PRIMARY KEY (project, entry)
      )
    `;
  }),
  "65_manager_pending": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_manager_pending (
        project TEXT NOT NULL,
        request TEXT NOT NULL,
        asker TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (project, request, asker)
      )
    `;
  }),
  "64_manager_claims": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_manager_log)`;
    if (!Arr.some(cols, (col) => col.name === "at")) {
      yield* sql`ALTER TABLE collie_manager_log ADD COLUMN at TEXT NOT NULL DEFAULT ''`;
      yield* sql`UPDATE collie_manager_log SET at = json_extract(record, '$.at')`;
    }
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_manager_log_at ON collie_manager_log (project, at, seq)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_manager_claims (
        project TEXT NOT NULL,
        request TEXT NOT NULL,
        asker TEXT NOT NULL,
        act TEXT NOT NULL,
        result TEXT,
        holder TEXT NOT NULL,
        PRIMARY KEY (project, request, asker)
      )
    `;
  }),
  "63_manager_log_revised": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_manager_log)`;
    if (!Arr.some(cols, (col) => col.name === "revised")) {
      yield* sql`ALTER TABLE collie_manager_log ADD COLUMN revised INTEGER NOT NULL DEFAULT 0`;
    }
  }),
  "62_manager_log": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_manager_log (
        seq INTEGER PRIMARY KEY,
        project TEXT NOT NULL,
        request TEXT NOT NULL,
        record TEXT NOT NULL,
        UNIQUE (project, request)
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_manager_log_newest ON collie_manager_log (project, seq)`;
  }),
  "61_decision_humans_say": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_decisions)`;
    if (!Arr.some(cols, (col) => col.name === "humans_say")) {
      yield* sql`ALTER TABLE collie_decisions ADD COLUMN humans_say TEXT`;
    }
  }),
  // WARNING: a rollback keeps these rows for the next upgrade, which runs this again over them.
  "32_task_context": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_task_specs (
        task TEXT NOT NULL,
        revision INTEGER NOT NULL,
        record TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (task, revision)
      ) WITHOUT ROWID
    `;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_task_pins (
        run TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        revision INTEGER NOT NULL,
        record TEXT NOT NULL
      ) WITHOUT ROWID
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_task_pins_task ON collie_task_pins (task, revision)`;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_task_posts (
        task TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        at TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (task, seq),
        UNIQUE (task, id)
      ) WITHOUT ROWID
    `;
  }),
  // WARNING: a rollback keeps these rows for the next upgrade, which runs this again over them.
  "37_commitments": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_commitments (
        project TEXT NOT NULL,
        seq INTEGER NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (project, seq)
      ) WITHOUT ROWID
    `;
  }),
  "38_archived_newest": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_archive_archived ON collie_archive (archived_at)
      WHERE archived_at IS NOT NULL
    `;
  }),
  "54_suggestion_dismissals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_suggestion_dismissals (
        key TEXT PRIMARY KEY,
        by TEXT NOT NULL,
        at TEXT NOT NULL
      ) WITHOUT ROWID
    `;
  }),
  // WARNING: a rollback keeps these rows for the next upgrade, which runs this again over them.
  "31_projects": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_projects (
        id TEXT PRIMARY KEY,
        record TEXT NOT NULL,
        created_at TEXT AS (json_extract(record, '$.created_at'))
      )
    `;
  }),
  [RUN_RECORDS_MIGRATION]: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; rebuilt as ROWID in Wave 2.
    yield* sql.unsafe(`
      CREATE TABLE collie_run_lines (
        run TEXT NOT NULL,
        journal TEXT NOT NULL,
        seq INTEGER NOT NULL,
        line TEXT NOT NULL,
        kind TEXT AS (coalesce(${field("kind")}, ${field("operation")})),
        key TEXT AS (${field("key")}),
        brief TEXT AS (${PROOF_SQL}) STORED,
        PRIMARY KEY (run, journal, seq)
      ) WITHOUT ROWID
    `);
    yield* sql`CREATE INDEX collie_run_lines_kind ON collie_run_lines (journal, kind, run, key) WHERE kind IS NOT NULL`;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE collie_run_facts (
        run TEXT NOT NULL,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run, name)
      ) WITHOUT ROWID
    `;
    yield* sql`CREATE TABLE collie_run_activity (run TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID`;
    // oxlint-disable-next-line collie/no-wide-without-rowid -- Historical migration; predates ROWID guardrail.
    yield* sql`
      CREATE TABLE collie_controls (
        control TEXT NOT NULL,
        run TEXT NOT NULL,
        key TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (control, run, key)
      ) WITHOUT ROWID
    `;
    yield* sql`CREATE INDEX collie_controls_run ON collie_controls (run)`;
    yield* sql`
      CREATE TABLE collie_step_times (
        run TEXT NOT NULL,
        key TEXT NOT NULL,
        workflow TEXT NOT NULL,
        step TEXT NOT NULL,
        at TEXT NOT NULL,
        ms INTEGER NOT NULL,
        PRIMARY KEY (run, key)
      )
    `;
    yield* imports.runRecords;
  }),
  "46_relational_run_lines": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_blobs (
        id INTEGER PRIMARY KEY,
        run TEXT NOT NULL,
        journal TEXT NOT NULL,
        seq INTEGER NOT NULL,
        body TEXT NOT NULL,
        UNIQUE (run, journal, seq)
      )
    `;
    yield* sql`
      CREATE TABLE collie_run_lines_v2 (
        id INTEGER PRIMARY KEY,
        run TEXT NOT NULL,
        journal TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT,
        key TEXT,
        line TEXT NOT NULL,
        UNIQUE (run, journal, seq)
      )
    `;
    yield* sql`
      INSERT OR REPLACE INTO collie_run_blobs (run, journal, seq, body)
      SELECT run, journal, seq, line
      FROM collie_run_lines
      WHERE journal IN ('steering/cards.jsonl', 'operations.jsonl', 'reviews.jsonl')
    `;
    yield* sql`
      INSERT INTO collie_run_lines_v2 (run, journal, seq, kind, key, line)
      SELECT
        run,
        journal,
        seq,
        CASE WHEN json_valid(line) THEN coalesce(json_extract(line, '$.kind'), json_extract(line, '$.operation')) END,
        CASE WHEN json_valid(line) THEN json_extract(line, '$.key') END,
        ''
      FROM collie_run_lines
      WHERE journal IN ('steering/cards.jsonl', 'operations.jsonl', 'reviews.jsonl')
    `;
    yield* sql`
      INSERT OR REPLACE INTO collie_run_blobs (run, journal, seq, body)
      SELECT run, journal, seq, line -> '$.tail'
      FROM collie_run_lines
      WHERE journal = 'evidence/steering/verifications.jsonl'
        AND json_valid(line)
        AND line -> '$.tail' IS NOT NULL
        AND line -> '$.tail' <> '""'
        AND line -> '$.tail' <> 'null'
    `;
    yield* sql`
      INSERT INTO collie_run_lines_v2 (run, journal, seq, kind, key, line)
      SELECT
        run,
        journal,
        seq,
        CASE WHEN json_valid(line) THEN coalesce(json_extract(line, '$.result'), json_extract(line, '$.kind'), json_extract(line, '$.operation')) END,
        CASE WHEN json_valid(line) THEN json_extract(line, '$.key') END,
        CASE
          WHEN json_valid(line) AND line -> '$.tail' IS NOT NULL AND line -> '$.tail' <> '""' AND line -> '$.tail' <> 'null'
          THEN json_remove(line, '$.tail')
          ELSE line
        END
      FROM collie_run_lines
      WHERE journal = 'evidence/steering/verifications.jsonl'
    `;
    yield* sql`
      INSERT INTO collie_run_lines_v2 (run, journal, seq, kind, key, line)
      SELECT
        run,
        journal,
        seq,
        CASE WHEN json_valid(line) THEN coalesce(json_extract(line, '$.kind'), json_extract(line, '$.operation')) END,
        CASE WHEN json_valid(line) THEN json_extract(line, '$.key') END,
        line
      FROM collie_run_lines
      WHERE journal NOT IN ('steering/cards.jsonl', 'operations.jsonl', 'reviews.jsonl', 'evidence/steering/verifications.jsonl')
    `;
    yield* sql`DROP TABLE collie_run_lines`;
    yield* sql`ALTER TABLE collie_run_lines_v2 RENAME TO collie_run_lines`;
    yield* sql`CREATE INDEX collie_run_lines_kind ON collie_run_lines (journal, kind, run, key) WHERE kind IS NOT NULL`;
  }),
  "47_hot_journal_projections": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_verifications_latest (
        run TEXT NOT NULL,
        name TEXT NOT NULL,
        result TEXT NOT NULL,
        at TEXT NOT NULL,
        step TEXT,
        seconds REAL,
        executable TEXT,
        place TEXT,
        seq INTEGER NOT NULL,
        line TEXT NOT NULL,
        PRIMARY KEY (run, name)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_step_state (
        run TEXT PRIMARY KEY,
        current_step TEXT,
        current_key TEXT,
        entered_at TEXT,
        last_kind TEXT,
        last_at TEXT,
        step_count INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_card_latest (
        run TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        step TEXT,
        readiness TEXT,
        summary TEXT,
        cross_run TEXT,
        at TEXT NOT NULL,
        final_at TEXT
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_recovery_state (
        run TEXT PRIMARY KEY,
        last_halt_at TEXT,
        last_halt_park TEXT,
        recovery_count INTEGER NOT NULL,
        recent_json TEXT NOT NULL
      )
    `;
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 47 backfill.
    yield* sql`
      WITH ranked AS (
        SELECT
          l.run,
          json_extract(l.line, '$.name') AS name,
          coalesce(json_extract(l.line, '$.result'), '') AS result,
          coalesce(json_extract(l.line, '$.at'), '') AS at,
          json_extract(l.line, '$.step') AS step,
          json_extract(l.line, '$.seconds') AS seconds,
          json_extract(l.line, '$.executable') AS executable,
          CASE WHEN json_extract(l.line, '$.place') IS NOT NULL THEN json(l.line -> '$.place') END AS place,
          l.seq,
          CASE
            WHEN l.kind = 'fail' AND b.body IS NOT NULL AND substr(rtrim(l.line), -1) = '}'
            THEN substr(rtrim(l.line), 1, length(rtrim(l.line)) - 1) || ',"tail":' || b.body || '}'
            ELSE l.line
          END AS line,
          row_number() OVER (PARTITION BY l.run, json_extract(l.line, '$.name') ORDER BY l.seq DESC) AS nth
        FROM collie_run_lines l
        LEFT JOIN collie_run_blobs b
          ON l.kind = 'fail' AND b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
        WHERE l.journal = 'evidence/steering/verifications.jsonl'
          AND json_valid(l.line)
          AND json_extract(l.line, '$.name') IS NOT NULL
      )
      INSERT OR REPLACE INTO collie_run_verifications_latest
        (run, name, result, at, step, seconds, executable, place, seq, line)
      SELECT run, name, result, at, step, seconds, executable, place, seq, line
      FROM ranked WHERE nth = 1
    `;
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 47 backfill.
    yield* sql`
      WITH latest AS (
        SELECT
          run,
          kind AS last_kind,
          CASE WHEN json_valid(line) THEN json_extract(line, '$.at') END AS last_at,
          row_number() OVER (PARTITION BY run ORDER BY seq DESC) AS nth
        FROM collie_run_lines
        WHERE journal = 'steps.jsonl'
      ),
      entered AS (
        SELECT
          run,
          CASE WHEN json_valid(line) THEN json_extract(line, '$.step.id') END AS current_step,
          key AS current_key,
          CASE WHEN json_valid(line) THEN json_extract(line, '$.at') END AS entered_at,
          row_number() OVER (PARTITION BY run ORDER BY seq DESC) AS nth
        FROM collie_run_lines
        WHERE journal = 'steps.jsonl' AND kind = 'enter'
      ),
      counts AS (
        SELECT run, count(*) AS step_count
        FROM collie_run_lines
        WHERE journal = 'steps.jsonl' AND kind = 'enter'
        GROUP BY run
      )
      INSERT OR REPLACE INTO collie_run_step_state
        (run, current_step, current_key, entered_at, last_kind, last_at, step_count)
      SELECT
        latest.run,
        CASE WHEN latest.last_kind = 'enter' THEN entered.current_step END,
        CASE WHEN latest.last_kind = 'enter' THEN entered.current_key END,
        CASE WHEN latest.last_kind = 'enter' THEN entered.entered_at END,
        latest.last_kind,
        latest.last_at,
        coalesce(counts.step_count, 0)
      FROM latest
      LEFT JOIN entered ON entered.run = latest.run AND entered.nth = 1
      LEFT JOIN counts ON counts.run = latest.run
      WHERE latest.nth = 1
    `;
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 47 backfill.
    yield* sql`
      WITH cards AS (
        SELECT
          l.run,
          l.seq,
          COALESCE(b.body, l.line) AS raw
        FROM collie_run_lines l
        LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq
        WHERE l.journal = 'steering/cards.jsonl'
      ),
      valid AS (
        SELECT
          run,
          seq,
          coalesce(json_extract(raw, '$.id'), '') AS id,
          coalesce(json_extract(raw, '$.kind'), '') AS kind,
          json_extract(raw, '$.step') AS step,
          json_extract(raw, '$.readiness') AS readiness,
          json_extract(raw, '$.summary') AS summary,
          json_extract(raw, '$.cross_run') AS cross_run,
          coalesce(json_extract(raw, '$.at'), '') AS at,
          row_number() OVER (PARTITION BY run ORDER BY seq DESC) AS nth
        FROM cards
        WHERE json_valid(raw)
      ),
      finals AS (
        SELECT
          run,
          json_extract(raw, '$.at') AS final_at,
          row_number() OVER (PARTITION BY run ORDER BY seq DESC) AS nth
        FROM cards
        WHERE json_valid(raw) AND json_extract(raw, '$.kind') = 'final'
      )
      INSERT OR REPLACE INTO collie_run_card_latest
        (run, seq, id, kind, step, readiness, summary, cross_run, at, final_at)
      SELECT
        v.run, v.seq, v.id, v.kind, v.step, v.readiness, v.summary, v.cross_run, v.at, f.final_at
      FROM valid v
      LEFT JOIN finals f ON f.run = v.run AND f.nth = 1
      WHERE v.nth = 1
    `;
    const metricRows = yield* sql<{
      readonly run: string;
      readonly seq: number;
      readonly kind: string;
      readonly line: string;
    }>`
      SELECT run, seq, kind, line FROM collie_run_lines
      WHERE journal = 'evidence/metrics.jsonl' AND kind IN ('halt', 'recovery')
      ORDER BY run, seq
    `;
    const byRun = new Map<
      string,
      {
        lastHaltAt: string | null;
        lastHaltPark: string | null;
        recoveries: Map<string, string>;
      }
    >();
    const decodeMetricMeta = Schema.decodeOption(
      Schema.fromJsonString(
        Schema.Struct({
          at: Schema.optionalKey(Schema.String),
          park: Schema.optionalKey(Schema.String),
          recoveryId: Schema.optionalKey(Schema.String),
        }),
      ),
    );
    for (const row of metricRows) {
      let state = byRun.get(row.run);
      if (state === undefined) {
        state = { lastHaltAt: null, lastHaltPark: null, recoveries: new Map() };
        byRun.set(row.run, state);
      }
      const parsed = Option.getOrUndefined(decodeMetricMeta(row.line));
      if (row.kind === "halt") {
        state.lastHaltAt = parsed?.at ?? null;
        state.lastHaltPark = parsed?.park ?? null;
      } else if (row.kind === "recovery") {
        state.recoveries.set(parsed?.recoveryId ?? `seq:${row.seq}`, row.line);
      }
    }
    for (const [run, state] of byRun) {
      const recentJson = `[${Arr.join([...state.recoveries.values()], ",")}]`;
      // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time backfill inside migration 47 transaction.
      yield* sql`
        INSERT OR REPLACE INTO collie_run_recovery_state
          (run, last_halt_at, last_halt_park, recovery_count, recent_json)
        VALUES (${run}, ${state.lastHaltAt}, ${state.lastHaltPark}, ${state.recoveries.size}, ${recentJson})
      `;
    }
  }),
  "48_typed_hot_columns": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const xinfo = (table: string) =>
      sql<{ readonly name: string; readonly hidden: number }>`
        SELECT name, hidden FROM pragma_table_xinfo(${table})
      `;
    const runCols = yield* xinfo("collie_runs");
    const runCol = (name: string) => Arr.findFirst(runCols, (col) => col.name === name);
    yield* sql`DROP TRIGGER IF EXISTS collie_runs_sync_insert`;
    yield* sql`DROP TRIGGER IF EXISTS collie_runs_sync_checkout`;
    yield* sql`DROP INDEX IF EXISTS collie_runs_reports`;
    yield* sql`DROP INDEX IF EXISTS collie_runs_branch`;
    yield* sql`DROP INDEX IF EXISTS collie_runs_requester`;
    const pendingCol = runCol("report_pending");
    if (Option.isSome(pendingCol) && pendingCol.value.hidden !== 0) {
      yield* sql`ALTER TABLE collie_runs DROP COLUMN report_pending`;
      yield* sql`ALTER TABLE collie_runs ADD COLUMN report_pending INTEGER NOT NULL DEFAULT 0`;
    } else if (Option.isNone(pendingCol)) {
      yield* sql`ALTER TABLE collie_runs ADD COLUMN report_pending INTEGER NOT NULL DEFAULT 0`;
    }
    if (Option.isNone(runCol("branch"))) {
      yield* sql`ALTER TABLE collie_runs ADD COLUMN branch TEXT`;
    }
    if (Option.isNone(runCol("requester_run"))) {
      yield* sql`ALTER TABLE collie_runs ADD COLUMN requester_run TEXT`;
    }
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 48 backfill.
    yield* sql`
      UPDATE collie_runs SET
        branch = CASE WHEN json_valid(checkout) THEN json_extract(checkout, '$.branch') END,
        requester_run = CASE WHEN json_valid(placing) THEN json_extract(placing, '$.requestedBy.run') END,
        report_pending = CASE
          WHEN json_valid(placing) AND (json_extract(placing, '$.requestedBy') IS NOT NULL OR json_extract(placing, '$.closes') = 'reported')
            AND (report IS NULL OR (json_extract(placing, '$.closes') = 'reported' AND json_extract(report, '$.closed') = 0))
          THEN 1 ELSE 0
        END
    `;
    yield* sql`CREATE INDEX collie_runs_branch ON collie_runs (branch, admitted, run)`;
    yield* sql`CREATE INDEX collie_runs_requester ON collie_runs (requester_run, admitted, run)`;
    yield* sql`CREATE INDEX collie_runs_reports ON collie_runs (admitted, run) WHERE report_pending = 1`;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_runs_sync_insert AFTER INSERT ON collie_runs
      WHEN (NEW.checkout IS NOT NULL AND NEW.branch IS NULL)
        OR (NEW.placing IS NOT NULL AND NEW.requester_run IS NULL AND NEW.report_pending = 0)
      BEGIN
        UPDATE collie_runs SET
          branch = CASE WHEN json_valid(NEW.checkout) THEN json_extract(NEW.checkout, '$.branch') ELSE NEW.branch END,
          requester_run = CASE WHEN json_valid(NEW.placing) THEN json_extract(NEW.placing, '$.requestedBy.run') ELSE NEW.requester_run END,
          report_pending = CASE
            WHEN json_valid(NEW.placing) AND (json_extract(NEW.placing, '$.requestedBy') IS NOT NULL OR json_extract(NEW.placing, '$.closes') = 'reported')
              AND (NEW.report IS NULL OR (json_extract(NEW.placing, '$.closes') = 'reported' AND json_extract(NEW.report, '$.closed') = 0))
            THEN 1 ELSE 0
          END
        WHERE run = NEW.run;
      END
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_runs_sync_checkout AFTER UPDATE OF checkout ON collie_runs
      WHEN OLD.branch IS NEW.branch AND NEW.checkout IS NOT OLD.checkout
      BEGIN
        UPDATE collie_runs
        SET branch = CASE WHEN json_valid(NEW.checkout) THEN json_extract(NEW.checkout, '$.branch') END
        WHERE run = NEW.run;
      END
    `;

    const artCols = yield* xinfo("collie_artefacts");
    const hasArtCol = (name: string) => Arr.some(artCols, (col) => col.name === name);
    yield* sql`DROP INDEX IF EXISTS collie_artefacts_tracked`;
    if (!hasArtCol("tracking")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN tracking TEXT`;
    }
    if (!hasArtCol("provider")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN provider TEXT`;
    }
    if (!hasArtCol("observed_at")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN observed_at TEXT`;
    }
    if (!hasArtCol("availability")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN availability TEXT`;
    }
    if (!hasArtCol("installation")) {
      yield* sql`ALTER TABLE collie_artefacts ADD COLUMN installation TEXT`;
    }
    yield* sql`
      UPDATE collie_artefacts SET
        tracking = CASE WHEN json_valid(data) THEN json_extract(data, '$.tracking') END,
        provider = CASE WHEN json_valid(data) THEN json_extract(data, '$.provider.name') END,
        observed_at = CASE WHEN json_valid(data) THEN json_extract(data, '$.observedAt') END,
        availability = CASE WHEN json_valid(data) THEN json_extract(data, '$.sourceAvailability') END,
        installation = CASE WHEN json_valid(data) THEN json_extract(data, '$.installation') END
    `;
    yield* sql`
      CREATE INDEX collie_artefacts_tracked ON collie_artefacts (run, observed_at)
      WHERE tracking = 'local' OR provider IS NOT NULL
    `;

    const taskCols = yield* xinfo("collie_tasks");
    const taskCol = (name: string) => Arr.findFirst(taskCols, (col) => col.name === name);
    yield* sql`DROP TRIGGER IF EXISTS collie_tasks_sync_insert`;
    yield* sql`DROP INDEX IF EXISTS collie_tasks_workspace`;
    yield* sql`DROP INDEX IF EXISTS collie_tasks_project`;
    const wsCol = taskCol("workspace");
    if (Option.isSome(wsCol) && wsCol.value.hidden !== 0) {
      yield* sql`ALTER TABLE collie_tasks DROP COLUMN workspace`;
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN workspace TEXT`;
    } else if (Option.isNone(wsCol)) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN workspace TEXT`;
    }
    const createdCol = taskCol("created_at");
    if (Option.isSome(createdCol) && createdCol.value.hidden !== 0) {
      yield* sql`ALTER TABLE collie_tasks DROP COLUMN created_at`;
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN created_at TEXT`;
    } else if (Option.isNone(createdCol)) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN created_at TEXT`;
    }
    if (Option.isNone(taskCol("project_installation"))) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN project_installation TEXT`;
    }
    if (Option.isNone(taskCol("project_id"))) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN project_id TEXT`;
    }
    if (Option.isNone(taskCol("status"))) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN status TEXT`;
    }
    if (Option.isNone(taskCol("archived_at"))) {
      yield* sql`ALTER TABLE collie_tasks ADD COLUMN archived_at INTEGER`;
    }
    yield* sql`DROP TRIGGER IF EXISTS collie_tasks_archive_live`;
    yield* sql`DROP TRIGGER IF EXISTS collie_archive_sync_task_insert`;
    yield* sql`DROP TRIGGER IF EXISTS collie_archive_sync_task_update`;
    yield* sql`DROP TRIGGER IF EXISTS collie_archive_sync_task_delete`;
    yield* sql`DROP INDEX IF EXISTS collie_tasks_live`;
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 48 backfill.
    yield* sql`
      UPDATE collie_tasks SET
        workspace = CASE WHEN json_valid(record) THEN json_extract(record, '$.workspace') END,
        created_at = CASE WHEN json_valid(record) THEN json_extract(record, '$.created_at') END,
        project_installation = CASE WHEN json_valid(record) THEN json_extract(record, '$.project.installation') END,
        project_id = CASE WHEN json_valid(record) THEN json_extract(record, '$.project.id') END,
        status = CASE WHEN json_valid(record) AND json_extract(record, '$.queued_at') IS NOT NULL THEN 'queued' ELSE 'active' END,
        archived_at = (SELECT archived_at FROM collie_archive WHERE task = collie_tasks.id)
    `;
    yield* sql`CREATE INDEX collie_tasks_workspace ON collie_tasks (workspace)`;
    yield* sql`CREATE INDEX collie_tasks_project ON collie_tasks (project_installation, project_id, created_at DESC)`;
    yield* sql`CREATE INDEX collie_tasks_live ON collie_tasks (created_at DESC) WHERE archived_at IS NULL`;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_tasks_sync_insert AFTER INSERT ON collie_tasks
      WHEN NEW.created_at IS NULL
      BEGIN
        UPDATE collie_tasks SET
          workspace = CASE WHEN json_valid(NEW.record) THEN json_extract(NEW.record, '$.workspace') END,
          created_at = CASE WHEN json_valid(NEW.record) THEN json_extract(NEW.record, '$.created_at') END,
          project_installation = CASE WHEN json_valid(NEW.record) THEN json_extract(NEW.record, '$.project.installation') END,
          project_id = CASE WHEN json_valid(NEW.record) THEN json_extract(NEW.record, '$.project.id') END,
          status = CASE WHEN json_valid(NEW.record) AND json_extract(NEW.record, '$.queued_at') IS NOT NULL THEN 'queued' ELSE 'active' END,
          archived_at = (SELECT archived_at FROM collie_archive WHERE task = NEW.id)
        WHERE id = NEW.id;
      END
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_archive_sync_task_insert AFTER INSERT ON collie_archive
      BEGIN
        UPDATE collie_tasks SET archived_at = NEW.archived_at WHERE id = NEW.task;
      END
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_archive_sync_task_update AFTER UPDATE OF archived_at ON collie_archive
      BEGIN
        UPDATE collie_tasks SET archived_at = NEW.archived_at WHERE id = NEW.task;
      END
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_archive_sync_task_delete AFTER DELETE ON collie_archive
      BEGIN
        UPDATE collie_tasks SET archived_at = NULL WHERE id = OLD.task;
      END
    `;
  }),
  "49_run_mrs_sources": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('collie_run_mrs')
    `;
    const hasSource = Arr.some(cols, (col) => col.name === "source");
    if (!hasSource) {
      yield* sql`DROP TRIGGER IF EXISTS collie_run_mrs_forgotten`;
      yield* sql`DROP INDEX IF EXISTS collie_run_mrs_run`;
      yield* sql`
        CREATE TABLE collie_run_mrs_v2 (
          mr TEXT NOT NULL,
          run TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'fact',
          PRIMARY KEY (mr, run, source)
        ) WITHOUT ROWID
      `;
      yield* sql`
        INSERT OR IGNORE INTO collie_run_mrs_v2 (mr, run, source)
        SELECT mr, run, 'fact' FROM collie_run_mrs
      `;
      yield* sql`DROP TABLE collie_run_mrs`;
      yield* sql`ALTER TABLE collie_run_mrs_v2 RENAME TO collie_run_mrs`;
    }
    yield* sql`DROP INDEX IF EXISTS collie_run_mrs_run`;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_run_mrs_run ON collie_run_mrs (run, source)`;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_run_mrs_forgotten AFTER DELETE ON collie_runs
      BEGIN
        DELETE FROM collie_run_mrs WHERE run = old.run;
        DELETE FROM collie_run_mrs_unread WHERE run = old.run;
      END
    `;
    const factRows = yield* sql<{
      readonly run: string;
      readonly name: string;
      readonly data: string;
    }>`
      SELECT run, name, data FROM collie_run_facts
      WHERE name IN ('merge-request', 'intent.json')
    `;
    const decodeIntentGoal = Schema.decodeUnknownOption(
      Schema.fromJsonString(Schema.Struct({ goal: Schema.NullOr(Schema.String) })),
    );
    for (const row of factRows) {
      if (row.name === "merge-request") {
        const key = mrId(row.data);
        if (key !== null) {
          // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time backfill inside migration 49 transaction.
          yield* sql`
            INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${key}, ${row.run}, 'fact')
          `;
        }
      } else {
        const parsed = Option.getOrUndefined(decodeIntentGoal(row.data));
        for (const key of mrsNamedIn(parsed?.goal ?? null)) {
          // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time backfill inside migration 49 transaction.
          yield* sql`
            INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${key}, ${row.run}, 'goal')
          `;
        }
      }
    }
    yield* sql`INSERT OR IGNORE INTO collie_run_mrs_unread (run) SELECT run FROM collie_runs`;
  }),
  "50_token_ledger": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_usage_events (
        id INTEGER PRIMARY KEY,
        run TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        agent TEXT,
        model TEXT,
        data TEXT NOT NULL,
        UNIQUE (run, entry_key)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_run_usage_events_run
      ON collie_run_usage_events (run, id)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_run_usage_events_session
      ON collie_run_usage_events (run, kind, agent)
      WHERE kind = 'session'
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_run_usage_totals (
        run TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run, model)
      )
    `;
    const runs = yield* sql<{ readonly run: string }>`
      SELECT DISTINCT run FROM collie_run_lines WHERE journal = 'evidence/usage.jsonl'
    `;
    if (runs.length > 0) {
      const UsageJson = Schema.fromJsonString(UsageEntry);
      const decodeUsage = Schema.decodeUnknownOption(UsageJson);
      const encodeUsage = flow(Schema.encodeResult(UsageJson), Result.getOrThrow);
      const now = yield* nowIso;
      for (const { run } of runs) {
        // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time per-run migration 50 read to bound memory across hundreds of thousands of legacy usage rows.
        const lines = yield* sql<{ readonly line: string }>`
          SELECT line FROM collie_run_lines
          WHERE run = ${run} AND journal = 'evidence/usage.jsonl'
          ORDER BY seq
        `;
        const decoded: Array<UsageEntry> = [];
        for (const row of lines) {
          const parsed = decodeUsage(row.line);
          if (Option.isSome(parsed)) {
            decoded.push(parsed.value);
          }
        }
        const ledger = ledgerOf(decoded);
        const deduped: ReadonlyArray<UsageEntry> = [
          ...ledger.requests.values(),
          ...ledger.happenings.values(),
          ...ledger.sessions.values(),
        ];
        const totals = new Map<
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
        for (const entry of deduped) {
          const entryKey = entryKeyOf(entry);
          const at = entry.what === "session" ? "" : entry.at;
          const model = entry.what === "request" ? entry.model : null;
          // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time backfill inside migration 50 transaction.
          yield* sql`
            INSERT OR IGNORE INTO collie_run_usage_events
              (run, entry_key, kind, at, agent, model, data)
            VALUES (${run}, ${entryKey}, ${entry.what}, ${at}, ${entry.agent}, ${model}, ${encodeUsage(entry)})
          `;
          if (entry.what === "request") {
            const modelKey = entry.model ?? "";
            const prev = totals.get(modelKey) ?? {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              reasoning: 0,
              requests: 0,
              updatedAt: now,
            };
            prev.input += entry.input ?? 0;
            prev.output += entry.output ?? 0;
            prev.cacheRead += entry.cacheRead ?? 0;
            prev.cacheWrite += entry.cacheCreation ?? 0;
            prev.reasoning += entry.reasoning ?? 0;
            prev.requests += entry.count ?? 1;
            if (entry.at !== "") {
              prev.updatedAt = entry.at;
            }
            totals.set(modelKey, prev);
          }
        }
        for (const [modelKey, sum] of totals) {
          // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time backfill inside migration 50 transaction.
          yield* sql`
            INSERT INTO collie_run_usage_totals
              (run, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, requests, cost_usd, updated_at)
            VALUES (
              ${run}, ${modelKey}, ${sum.input}, ${sum.output},
              ${sum.cacheRead}, ${sum.cacheWrite}, ${sum.reasoning},
              ${sum.requests}, 0, ${sum.updatedAt}
            )
            ON CONFLICT (run, model) DO UPDATE SET
              input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cache_write_tokens = excluded.cache_write_tokens,
              reasoning_tokens = excluded.reasoning_tokens,
              requests = excluded.requests,
              updated_at = excluded.updated_at
          `;
        }
      }
      yield* sql`DELETE FROM collie_run_lines WHERE journal = 'evidence/usage.jsonl'`;
    }
  }),
  "51_compress_run_blobs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let lastId = 0;
    for (;;) {
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Keyset-paged one-time zstd compression batch inside migration 51 transaction.
      const rows = yield* sql<{ readonly id: number; readonly body: string }>`
        SELECT id, body FROM collie_run_blobs
        WHERE id > ${lastId} AND typeof(body) = 'text'
        ORDER BY id
        LIMIT 500
      `;
      if (rows.length === 0) {
        break;
      }
      for (const row of rows) {
        // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside migration 51 transaction.
        yield* sql`
          UPDATE collie_run_blobs SET body = ${encodeBlob(row.body)} WHERE id = ${row.id}
        `;
      }
      lastId = rows.at(-1)!.id;
    }
  }),
  "55_criterion_ticks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_criterion_ticks (
        seq INTEGER PRIMARY KEY,
        task TEXT NOT NULL,
        request TEXT NOT NULL,
        ticket TEXT NOT NULL,
        criterion TEXT NOT NULL,
        key TEXT NOT NULL,
        ticked INTEGER NOT NULL,
        name TEXT NOT NULL,
        origin TEXT NOT NULL,
        at TEXT NOT NULL,
        UNIQUE (task, request)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_criterion_ticks_latest
      ON collie_criterion_ticks (task, ticket, key, seq)
    `;
  }),
  [PUSHES_MIGRATION]: Effect.void,
  [PROJECTIONS_MIGRATION]: projectPushesAndDispositions,
  "58_guidance_waiting": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_guidance_waiting (
        proposal TEXT PRIMARY KEY,
        project TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS collie_guidance_waiting_project ON collie_guidance_waiting (project)`;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_guidance_proposed AFTER INSERT ON collie_proposals
      WHEN NEW.kind = 'proposal'
        AND json_array_length(NEW.line, '$.actions') = 1
        AND json_extract(NEW.line, '$.actions[0].kind') = 'guidance'
      BEGIN
        INSERT OR IGNORE INTO collie_guidance_waiting (proposal, project)
        VALUES (NEW.proposal, json_extract(NEW.line, '$.actions[0].project'));
      END
    `;
    yield* sql`
      CREATE TRIGGER IF NOT EXISTS collie_guidance_answered AFTER INSERT ON collie_proposals
      WHEN NEW.kind IN ('confirmed', 'declined')
      BEGIN
        DELETE FROM collie_guidance_waiting WHERE proposal = NEW.proposal;
      END
    `;
    // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration 58 backfill.
    yield* sql`
      INSERT OR IGNORE INTO collie_guidance_waiting (proposal, project)
      SELECT asked.proposal, json_extract(asked.line, '$.actions[0].project')
      FROM collie_proposals asked
      WHERE asked.kind = 'proposal'
        AND json_array_length(asked.line, '$.actions') = 1
        AND json_extract(asked.line, '$.actions[0].kind') = 'guidance'
        AND NOT EXISTS (
          SELECT 1 FROM collie_proposals answer
          WHERE answer.proposal = asked.proposal AND answer.kind IN ('confirmed', 'declined')
        )
    `;
  }),
  "68_collaboration_threads": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_threads (
        id TEXT PRIMARY KEY,
        task TEXT,
        project TEXT,
        subject TEXT,
        status TEXT NOT NULL,
        delivery_state TEXT NOT NULL,
        owner TEXT NOT NULL,
        requester_origin TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        requester_run TEXT,
        requester_agent TEXT,
        waiting_run TEXT,
        waiting_agent TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        hop_count INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_status_updated
      ON collie_threads (status, updated_at, id)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_status_last_seq
      ON collie_threads (status, last_seq, id)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_task_status
      ON collie_threads (task, status, last_seq)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_project_status
      ON collie_threads (project, status, last_seq)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_owner_status
      ON collie_threads (owner, status, updated_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_waiting_run
      ON collie_threads (waiting_run, waiting_agent)
      WHERE waiting_run IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_last_seq
      ON collie_threads (last_seq, id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_thread_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        thread TEXT NOT NULL,
        turn INTEGER NOT NULL,
        kind TEXT NOT NULL,
        from_origin TEXT NOT NULL,
        from_name TEXT NOT NULL,
        from_run TEXT,
        from_agent TEXT,
        to_target TEXT NOT NULL,
        body TEXT NOT NULL,
        request TEXT,
        decision TEXT,
        spec_revision INTEGER,
        at TEXT NOT NULL,
        UNIQUE (thread, request)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_thread_messages_thread_seq
      ON collie_thread_messages (thread, seq)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_thread_messages_request
      ON collie_thread_messages (request, kind, from_origin, from_name)
      WHERE request IS NOT NULL
    `;
  }),
  "69_collaboration_routing": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_threads)`;
    const existing = new Set(Arr.map(cols, (c) => c.name));
    if (!existing.has("owner_rung")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN owner_rung TEXT NOT NULL DEFAULT 'peer'`;
    }
    if (!existing.has("owner_agent")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN owner_agent TEXT`;
    }
    if (!existing.has("reminded_turn")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN reminded_turn INTEGER NOT NULL DEFAULT 0`;
    }
    if (!existing.has("decision")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN decision TEXT`;
    }
    if (!existing.has("grant_kind")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN grant_kind TEXT`;
    }
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_threads_owner_agent_delivery
      ON collie_threads (owner_agent, delivery_state, status, updated_at)
      WHERE owner_agent IS NOT NULL
    `;
  }),
  "70_collaboration_task_room": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_task_room_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        ref_seq INTEGER NOT NULL,
        at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_task_room_events_task_seq
      ON collie_task_room_events (task, seq)
    `;
    const existing = yield* sql<{ readonly n: number }>`
      SELECT 1 AS n FROM collie_task_room_events LIMIT 1
    `;
    if (existing.length > 0) {
      return;
    }
    const postRows = yield* sql<{
      readonly task: string;
      readonly seq: number;
      readonly id: string;
      readonly at: string;
      readonly record: string;
    }>`SELECT task, seq, id, at, record FROM collie_task_posts`;
    const specRows = yield* sql<{
      readonly task: string;
      readonly revision: number;
      readonly at: string;
    }>`SELECT task, revision, at FROM collie_task_specs`;
    const messageRows = yield* sql<{
      readonly task: string;
      readonly thread: string;
      readonly seq: number;
      readonly at: string;
    }>`
      SELECT t.task, m.thread, m.seq, m.at
      FROM collie_thread_messages m
      INNER JOIN collie_threads t ON t.id = m.thread
      WHERE t.task IS NOT NULL
    `;
    interface BackfillEvent {
      readonly task: string;
      readonly kind: string;
      readonly refId: string;
      readonly refSeq: number;
      readonly at: string;
    }
    const events: Array<BackfillEvent> = [];
    for (const row of postRows) {
      const parsed = decodeTaskPostKind(row.record);
      if (Option.isNone(parsed)) {
        continue;
      }
      if (parsed.value.kind === "decision") {
        events.push({
          task: row.task,
          kind: "decision",
          refId: row.id,
          refSeq: row.seq,
          at: row.at,
        });
      } else if (parsed.value.kind === "run_started" || parsed.value.kind === "run_ended") {
        events.push({
          task: row.task,
          kind: "run_milestone",
          refId: row.id,
          refSeq: row.seq,
          at: row.at,
        });
      }
    }
    for (const row of specRows) {
      events.push({
        task: row.task,
        kind: "spec_revision",
        refId: String(row.revision),
        refSeq: row.revision,
        at: row.at,
      });
    }
    for (const row of messageRows) {
      events.push({
        task: row.task,
        kind: "thread_message",
        refId: row.thread,
        refSeq: row.seq,
        at: row.at,
      });
    }
    const ordered = Arr.sort(
      events,
      Order.combineAll<BackfillEvent>([
        Order.mapInput(Order.String, (ev) => ev.at),
        Order.mapInput(Order.Number, (ev) => ev.refSeq),
        Order.mapInput(Order.String, (ev) => ev.refId),
      ]),
    );
    if (ordered.length > 0) {
      yield* sql.withTransaction(
        Effect.forEach(
          ordered,
          (ev) =>
            sql`
              INSERT INTO collie_task_room_events (task, kind, ref_id, ref_seq, at)
              VALUES (${ev.task}, ${ev.kind}, ${ev.refId}, ${ev.refSeq}, ${ev.at})
            `,
          { discard: true },
        ),
      );
    }
  }),
  "71_collaboration_peer_sync": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_threads)`;
    const existing = new Set(Arr.map(cols, (c) => c.name));
    if (!existing.has("requester_machine")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN requester_machine TEXT`;
    }
    if (!existing.has("waiting_machine")) {
      yield* sql`ALTER TABLE collie_threads ADD COLUMN waiting_machine TEXT`;
    }
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_thread_routes (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        peer_installation TEXT NOT NULL,
        peer_name TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (kind, target_id)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS collie_thread_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request TEXT NOT NULL UNIQUE,
        peer_installation TEXT NOT NULL,
        peer_name TEXT NOT NULL,
        operation TEXT NOT NULL,
        thread TEXT,
        task TEXT,
        sender_origin TEXT NOT NULL,
        sender_run TEXT,
        sender_agent TEXT,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_thread_outbox_status_peer_seq
      ON collie_thread_outbox (status, peer_installation, seq)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS collie_thread_outbox_status_next_seq
      ON collie_thread_outbox (status, next_attempt_at, seq)
    `;
  }),
});

export const migrate = (stateDir: string | undefined) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const imported = (
      read: (
        stateDir: string,
      ) => Effect.Effect<
        void,
        ImportError,
        SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
      >,
    ) => (stateDir === undefined ? Effect.void : Effect.provideContext(read(stateDir), files));
    const hadMigration = (id: number) =>
      sql<{ readonly n: number }>`
        SELECT 1 AS n FROM collie_migrations WHERE migration_id = ${id} LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      );
    const had46 = yield* hadMigration(46);
    const had50 = yield* hadMigration(50);
    const had51 = yield* hadMigration(51);
    const bytesOf = sql<{ readonly page_count: number }>`PRAGMA page_count`.pipe(
      Effect.flatMap(([pages]) =>
        Effect.map(
          sql<{ readonly page_size: number }>`PRAGMA page_size`,
          ([size]) => (pages?.page_count ?? 0) * (size?.page_size ?? 4096),
        ),
      ),
      Effect.orElseSucceed(() => 0),
    );
    const beforeBytes = had46 && had50 && had51 ? 0 : yield* bytesOf;
    const beganAt = yield* Clock.currentTimeMillis;
    // WARNING: a database that will not migrate is a broken host, not a request that failed.
    yield* SqliteMigrator.run({
      loader: Migrator.fromRecord(
        migrations({
          ledgers: imported(importLedgers),
          tasks: imported(importTasks),
          registers: imported(importRegisters),
          proposals: imported(importProposals),
          launches: imported(importLaunches),
          reports: imported(importReports),
          runRecords: imported(importRunRecords),
          mrStates: imported(importMrStates),
        }),
      ),
      table: "collie_migrations",
    }).pipe(Effect.orDie);
    yield* sql`CREATE INDEX IF NOT EXISTS collie_run_facts_name ON collie_run_facts (name, run)`.pipe(
      Effect.orDie,
    );
    yield* sql`CREATE INDEX IF NOT EXISTS collie_narratives_run_ordinal ON collie_narratives (run, ordinal)`.pipe(
      Effect.orDie,
    );
    if (!had46 || !had50 || !had51) {
      const migratedRows = yield* sql<{ readonly n: number }>`
        SELECT (SELECT count(*) FROM collie_run_lines) + (SELECT count(*) FROM collie_run_usage_events) AS n
      `.pipe(
        Effect.map(([row]) => row?.n ?? 0),
        Effect.orElseSucceed(() => 0),
      );
      if (migratedRows > 0) {
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`.pipe(Effect.ignore);
        yield* sql`VACUUM`.pipe(Effect.ignore);
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(Effect.ignore);
        const afterBytes = yield* bytesOf;
        const tookMs = (yield* Clock.currentTimeMillis) - beganAt;
        yield* Effect.logInfo(
          `storage migration vacuumed ${migratedRows} rows in ${tookMs} ms, reclaimed ${Math.max(0, beforeBytes - afterBytes)} bytes`,
        );
      }
    }
  });

function makeStore(stateDir: string | undefined) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    yield* migrate(stateDir);
    let written = 0;
    let dirty: Set<string> | "all" = "all";
    const told = Option.getOrUndefined(yield* Effect.serviceOption(StoreWrites));
    const facts = Option.getOrUndefined(yield* Effect.serviceOption(MovedFacts));
    const held = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
    const keptDecisions = held?.kept<ReadonlyArray<DecisionRow>>(sql, "decisions");
    const keptRun = held?.kept<RunRow | null>(sql, "row");
    const wrote = (runs: ReadonlyArray<string>, topic: RecordTopic = "row") =>
      Effect.sync(() => {
        written++;
        told?.(runs, topic);
        if (dirty !== "all") {
          for (const run of runs) {
            dirty.add(run);
          }
        }
      });
    const mutation = <A, E, R>(
      runs: ReadonlyArray<string>,
      effect: Effect.Effect<A, E, R>,
      topic: RecordTopic = "row",
    ) =>
      reactivity.mutation(
        RUNS,
        Effect.ensuring(
          sql.withTransaction(
            Effect.tap(effect, () =>
              touchCardsOf(runs).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            ),
          ),
          wrote(runs, topic),
        ),
      );
    const decisions = new Map<string, number>();
    const decide = (run: string) =>
      Effect.sync(() => {
        decisions.set(run, (decisions.get(run) ?? 0) + 1);
        told?.([run], "decisions");
      });

    const columns = sql`run, request, workflow, project, input, generation, execution, task, parent, provenance, options, checkout, asked, placing, report, admitted, accepted`;

    const byRequest = SqlSchema.findAll({
      Request: Schema.String,
      Result: Run,
      execute: (request) => sql`SELECT ${columns} FROM collie_runs WHERE request = ${request}`,
    });

    const byRequestEnding = SqlSchema.findAll({
      Request: Schema.String,
      Result: Run,
      execute: (suffix) =>
        sql`SELECT ${columns} FROM collie_runs WHERE substr(request, ${-suffix.length}) = ${suffix}`,
    });

    const byRun = SqlSchema.findAll({
      Request: Schema.String,
      Result: Run,
      execute: (run) => sql`SELECT ${columns} FROM collie_runs WHERE run = ${run}`,
    });

    const unarchived = sql`NOT EXISTS (
      SELECT 1 FROM collie_archive archive
      WHERE archive.task = COALESCE(runs.task, runs.run) AND archive.archived_at IS NOT NULL
    )`;
    const liveRuns = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Run,
      execute: () => sql`
        SELECT ${columns} FROM collie_runs WHERE run IN (
          SELECT runs.run FROM collie_archive live CROSS JOIN collie_runs runs
          WHERE live.archived_at IS NULL AND runs.task = live.task
          UNION ALL
          SELECT runs.run FROM collie_archive live CROSS JOIN collie_runs runs
          WHERE live.archived_at IS NULL AND runs.run = live.task AND runs.task IS NULL
        ) ORDER BY admitted, run
      `,
    });
    // WARNING: a written Run is read with its whole card, since an admission can revive the card's other Runs.
    const liveCardsOf = SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: Run,
      execute: (written) => sql`
        SELECT ${columns} FROM collie_runs runs
        WHERE (run IN ${sql.in(written)} OR task IN (
          SELECT task FROM collie_runs WHERE run IN ${sql.in(written)} AND task IS NOT NULL
        )) AND ${unarchived}
      `,
    });

    const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(Run));
    const selected = <E>(rows: Effect.Effect<ReadonlyArray<unknown>, E>) =>
      rows.pipe(Effect.flatMap(decodeRuns), Effect.orDie);
    const requester = sql.literal("requester_run");
    const branch = sql.literal("branch");

    const unaccepted = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Run,
      execute: () =>
        sql`SELECT ${columns} FROM collie_runs WHERE accepted IS NULL ORDER BY admitted, run`,
    });

    const reportsPending = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Run,
      execute: () =>
        sql`SELECT ${columns} FROM collie_runs WHERE report_pending = 1 ORDER BY admitted, run`,
    });
    const encodeReport = flow(
      Schema.encodeResult(Schema.fromJsonString(RunReport)),
      Result.getOrThrow,
    );

    const decisionColumns = sql`run, decision, prompt, options, answer, request, asker, answerer, asked, answered, superseded, cause, superseder, messaged, revises, reached, shortfall, shipping, humans_say`;

    const decisionsOf = SqlSchema.findAll({
      Request: Schema.String,
      Result: Decision,
      execute: (run) =>
        sql`SELECT ${decisionColumns} FROM collie_decisions WHERE run = ${run} ORDER BY asked, decision`,
    });

    const decisionsOfRuns = SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: Decision,
      execute: (runs) =>
        sql`SELECT ${decisionColumns} FROM collie_decisions WHERE run IN ${sql.in(runs)} ORDER BY run, asked, decision`,
    });

    const decodeDecisions = Schema.decodeUnknownEffect(Schema.Array(Decision));

    const decisionRow = SqlSchema.findAll({
      Request: Schema.Struct({ run: Schema.String, decision: Schema.String }),
      Result: Decision,
      execute: (key) =>
        sql`SELECT ${decisionColumns} FROM collie_decisions WHERE run = ${key.run} AND decision = ${key.decision}`,
    });

    const amongRuns = (runs: ReadonlyArray<string> | undefined) =>
      runs === undefined ? sql.literal("") : sql`AND run IN ${sql.in(runs)}`;

    const setAsideRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(Schema.Array(Schema.String)),
      Result: Decision,
      execute: (runs) =>
        sql`SELECT ${decisionColumns} FROM collie_decisions
          WHERE asker IS NULL AND answer IS NULL AND superseded IS NOT NULL ${amongRuns(runs)}
            AND NOT EXISTS (
              SELECT 1 FROM collie_decisions revision
              WHERE revision.run = collie_decisions.run AND revision.revises = collie_decisions.decision
            )
          ORDER BY run, asked`,
    });

    const supersedableRows = SqlSchema.findAll({
      Request: Schema.UndefinedOr(Schema.Array(Schema.String)),
      Result: Decision,
      execute: (runs) =>
        sql`SELECT ${decisionColumns} FROM collie_decisions
          WHERE answer IS NULL ${amongRuns(runs)} AND (superseded IS NULL OR (asker IS NULL AND NOT EXISTS (
            SELECT 1 FROM collie_decisions revision
            WHERE revision.run = collie_decisions.run AND revision.revises = collie_decisions.decision
          )))
          ORDER BY run, asked`,
    });

    const whyClosed = Effect.fn("Store.whyClosed")(function* (row: DecisionRow) {
      if (row.answer !== null) {
        return `"${row.decision}" was already answered "${row.answer}"${row.answerer === null ? "" : ` by ${whoActed(row.answerer)}`}`;
      }
      const rows = yield* decisionsOf(row.run).pipe(Effect.orDie);
      let newest: DecisionRow | undefined;
      let next = Arr.findFirst(rows, (one) => one.revises === row.decision);
      while (Option.isSome(next)) {
        const revision = next.value;
        newest = revision;
        next = Arr.findFirst(rows, (one) => one.revises === revision.decision);
      }
      const why = supersededReason({ ...row, name: row.decision });
      return newest === undefined ? why : `${why}; answer "${newest.decision}" instead`;
    });

    const everyGeneration = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Generation,
      execute: () =>
        sql`SELECT name, workflow, entry, hints FROM collie_generations ORDER BY rowid`,
    });

    let readAt: number | null = null;
    const liveRow = new Map<string, RunRow>();
    const ofCard = new Map<string, Set<string>>();
    let rows: ReadonlyArray<RunRow> | null = null;
    let reorder = false;
    const place = (row: RunRow) => {
      liveRow.set(row.run, row);
      const card = ofCard.get(cardOf(row));
      if (card === undefined) {
        ofCard.set(cardOf(row), new Set([row.run]));
      } else {
        card.add(row.run);
      }
    };
    const unplace = (row: RunRow) => {
      liveRow.delete(row.run);
      const card = ofCard.get(cardOf(row));
      card?.delete(row.run);
      if (card?.size === 0) {
        ofCard.delete(cardOf(row));
      }
    };
    const refreshing = Semaphore.makeUnsafe(1);
    const refresh = Effect.suspend(() => {
      if (readAt === written) {
        return Effect.void;
      }
      const at = written;
      const had = readAt !== null;
      const which = dirty;
      dirty = new Set();
      const whole = which === "all" || !had;
      const fresh = whole
        ? liveRuns()
        : Effect.map(
            Effect.forEach(Arr.chunksOf([...which], 500), (chunk) => liveCardsOf(chunk)),
            (read) => read.flat(),
          );
      return fresh.pipe(
        Effect.orDie,
        Effect.map((fresh) => {
          const now = new Map(Arr.map(fresh, (row) => [row.run, row] as const));
          const cards = whole
            ? new Set(ofCard.keys())
            : new Set(
                Arr.flatMap([...which, ...now.keys()], (run) => {
                  const row = now.get(run);
                  const was = liveRow.get(run);
                  return [
                    ...(row === undefined ? [] : [cardOf(row)]),
                    ...(was === undefined ? [] : [cardOf(was)]),
                  ];
                }),
              );
          const previous = new Map<string, RunRow>();
          for (const card of cards) {
            for (const run of ofCard.get(card) ?? []) {
              previous.set(run, liveRow.get(run)!);
            }
          }
          for (const row of previous.values()) {
            unplace(row);
          }
          const joined: Array<RunRow> = [];
          for (const row of fresh) {
            const was = previous.get(row.run);
            if (was === undefined) {
              joined.push(row);
            }
            place(was !== undefined && sameRow(was, row) ? was : row);
          }
          const gone = Arr.filter([...previous.values()], (row) => !now.has(row.run));
          readAt = at;
          if (whole) {
            rows = Arr.map(fresh, (row) => liveRow.get(row.run)!);
            reorder = false;
          } else if (gone.length > 0 || joined.length > 0) {
            rows = null;
          } else {
            reorder = rows !== null;
          }
          if (had && (gone.length > 0 || joined.length > 0)) {
            for (const told of moving) {
              told({ left: gone, joined });
            }
          }
        }),
        Effect.onError(() =>
          Effect.sync(() => {
            if (which === "all") {
              dirty = "all";
            } else if (dirty !== "all") {
              for (const run of which) {
                dirty.add(run);
              }
            }
          }),
        ),
      );
    });
    const refreshed = Effect.suspend(() =>
      readAt === written ? Effect.void : refreshing.withPermit(refresh),
    );
    const all = Effect.map(refreshed, () => {
      if (rows === null) {
        rows = Arr.sort([...liveRow.values()], byAdmission);
      } else if (reorder) {
        const was = rows;
        rows = Arr.map(was, (row) => liveRow.get(row.run)!);
      }
      reorder = false;
      return rows;
    });
    const liveOf = (runs: ReadonlyArray<string>) =>
      Effect.map(refreshed, () =>
        Arr.flatMap(runs, (run) => {
          const row = liveRow.get(run);
          return row === undefined ? [] : [row];
        }),
      );
    const moving = new Set<(moved: LiveMoved) => void>();
    const flips = yield* Queue.sliding<void>(1);
    const unregister = reactivity.registerUnsafe(ARCHIVE, () => {
      written++;
      dirty = "all";
      Queue.offerUnsafe(flips, undefined);
    });
    yield* Effect.addFinalizer(() => Effect.sync(unregister));
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Queue.take(flips), all)));

    const returned: StoreApi = {
      remember: (generation: GenerationRow) =>
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* sql`
            INSERT INTO collie_generations (name, workflow, entry, at, hints)
            VALUES (${generation.name}, ${generation.workflow}, ${generation.entry}, ${at}, ${generation.hints === null ? null : asJsonText(generation.hints)})
            ON CONFLICT(name) DO UPDATE SET hints = excluded.hints WHERE collie_generations.hints IS NULL
          `;
        }).pipe(Effect.orDie),

      generations: everyGeneration().pipe(Effect.orDie),

      asking: (question) =>
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO collie_decisions (run, decision, prompt, options, asked, asker, revises, reached, shortfall, shipping, humans_say)
                VALUES (
                  ${question.run}, ${question.decision}, ${question.prompt},
                  ${asJsonText([...question.options])}, ${at}, ${question.asker ?? null},
                  ${question.revises ?? null}, ${question.asker === undefined ? at : null},
                  ${question.shortfall ?? null}, ${question.shipping === undefined ? null : asJsonText(question.shipping)},
                  ${question.humansSay ?? null}
                )
                ON CONFLICT(run, decision) DO UPDATE SET reached = excluded.reached
                  WHERE excluded.reached IS NOT NULL
              `;
              yield* reviveCardsOf([question.run]).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.provideService(Reactivity.Reactivity, reactivity),
              );
            }),
          );
          yield* decide(question.run);
          yield* wrote([question.run]);
          yield* reactivity.invalidate(RUNS);
        }).pipe(Effect.orDie),

      asked: (run: string) => {
        const read = decisionsOf(run).pipe(Effect.orDie);
        return keptDecisions === undefined ? read : keptDecisions(run, "", read);
      },
      askedOf: (runs) =>
        runs.length === 0
          ? Effect.succeed(new Map())
          : decisionsOfRuns(runs).pipe(
              Effect.map((rows) => {
                const byRun = new Map<string, Array<DecisionRow>>();
                for (const row of rows) {
                  byRun.set(row.run, [...(byRun.get(row.run) ?? []), row]);
                }
                return byRun;
              }),
              Effect.orDie,
            ),

      settle: Effect.fn("Store.settle")(function* (answer) {
        const at = yield* nowIso;
        const messaged =
          answer.answerer?.origin === "agent" && answer.answerer.from?.run === answer.run
            ? (answer.answerer.from.agent ?? null)
            : null;
        yield* decide(answer.run);
        // WARNING: a superseded workflow question with no revision still takes the messaged agent's answer.
        const settled = yield* mutation(
          [answer.run],
          // oxlint-disable-next-line collie/no-json-extract-in-where -- Filters a tiny per-row json_each array on a primary-key lookup.
          sql`
              UPDATE collie_decisions
              SET answer = ${answer.value}, request = ${answer.request}, answered = ${at},
                answerer = ${answer.answerer === undefined ? null : answererText(answer.answerer)}
              WHERE run = ${answer.run} AND decision = ${answer.decision} AND answer IS NULL
                AND (superseded IS NULL OR (
                  asker IS NULL AND EXISTS (
                    SELECT 1 FROM json_each(collie_decisions.messaged)
                    WHERE json_extract(value, '$.agent') = ${messaged}
                  ) AND NOT EXISTS (
                    SELECT 1 FROM collie_decisions revision
                    WHERE revision.run = collie_decisions.run
                      AND revision.revises = collie_decisions.decision
                  )
                ))
              RETURNING decision
            `,
          "decisions",
        ).pipe(Effect.orDie);
        const [row] = yield* decisionRow({ run: answer.run, decision: answer.decision }).pipe(
          Effect.orDie,
        );
        if (row === undefined) {
          return {
            _tag: "refused" as const,
            reason: `run "${answer.run}" is not waiting on a decision called "${answer.decision}"`,
          };
        }
        if (settled.length > 0) {
          factMoved("decision");
          facts?.tell({ runs: [answer.run], agents: [] });
          return { _tag: "accepted" as const, row };
        }
        if (row.request === answer.request && row.answer === answer.value) {
          return { _tag: "repeat" as const, row };
        }
        return { _tag: "refused" as const, reason: yield* whyClosed(row) };
      }),

      supersede: Effect.fn("Store.supersede")(function* (superseding) {
        const at = yield* nowIso;
        yield* decide(superseding.run);
        const written = yield* mutation(
          [superseding.run],
          sql`
            UPDATE collie_decisions
            SET superseded = ${at}, cause = ${superseding.cause},
              superseder = ${answererText(superseding.actor)},
              messaged = ${asJsonText([{ agent: superseding.agent, at }])}
            WHERE run = ${superseding.run} AND decision = ${superseding.decision}
              AND answer IS NULL AND superseded IS NULL
            RETURNING decision
          `,
          "decisions",
        ).pipe(Effect.orDie);
        const [row] = yield* decisionRow({
          run: superseding.run,
          decision: superseding.decision,
        }).pipe(Effect.orDie);
        if (row === undefined) {
          return {
            _tag: "refused" as const,
            reason: `run "${superseding.run}" is not waiting on a decision called "${superseding.decision}"`,
          };
        }
        if (written.length === 0) {
          return { _tag: "refused" as const, reason: yield* whyClosed(row) };
        }
        facts?.tell({ runs: [superseding.run], agents: [] });
        return { _tag: "accepted" as const, row };
      }),

      revise: Effect.fn("Store.revise")(function* (revising) {
        const at = yield* nowIso;
        yield* decide(revising.run);
        const opened = yield* mutation(
          [revising.run],
          Effect.gen(function* () {
            const rows = yield* sql`
              INSERT INTO collie_decisions (run, decision, prompt, options, asked, revises, shortfall, shipping, humans_say)
              SELECT run, ${revising.name}, prompt, options, ${at}, decision, shortfall, shipping, humans_say
              FROM collie_decisions
              WHERE run = ${revising.run} AND decision = ${revising.decision}
                AND asker IS NULL AND answer IS NULL AND superseded IS NOT NULL
                AND json(messaged) = json(${asJsonText(revising.messaged)})
                AND NOT EXISTS (
                  SELECT 1 FROM collie_decisions revision
                  WHERE revision.run = ${revising.run} AND revision.revises = ${revising.decision}
                )
              ON CONFLICT(run, decision) DO NOTHING
              RETURNING decision
            `;
            if (rows.length > 0) {
              yield* reviveCardsOf([revising.run]).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.provideService(Reactivity.Reactivity, reactivity),
              );
            }
            return rows;
          }),
          "decisions",
        ).pipe(Effect.orDie);
        return opened.length > 0;
      }),

      setAside: (runs) =>
        runs?.length === 0 ? Effect.succeed([]) : setAsideRows(runs).pipe(Effect.orDie),

      supersedable: (runs) =>
        runs?.length === 0 ? Effect.succeed([]) : supersedableRows(runs).pipe(Effect.orDie),

      alsoMessaged: Effect.fn("Store.alsoMessaged")(function* (messaging) {
        const at = yield* nowIso;
        yield* decide(messaging.run);
        const written = yield* mutation(
          [messaging.run],
          // oxlint-disable-next-line collie/no-json-extract-in-where -- Filters a tiny per-row json_each array on a primary-key lookup.
          sql`
            UPDATE collie_decisions
            SET messaged = json_insert(
              (SELECT json_group_array(json(value)) FROM json_each(collie_decisions.messaged)
                WHERE json_extract(value, '$.agent') <> ${messaging.agent}),
              '$[#]', json_object('agent', ${messaging.agent}, 'at', ${at})
            )
            WHERE run = ${messaging.run} AND decision = ${messaging.decision}
              AND asker IS NULL AND answer IS NULL AND superseded IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM collie_decisions revision
                WHERE revision.run = ${messaging.run} AND revision.revises = ${messaging.decision}
              )
            RETURNING ${decisionColumns}
          `,
          "decisions",
        ).pipe(Effect.flatMap(decodeDecisions), Effect.orDie);
        return written[0];
      }),

      admit: Effect.fn("Store.admit")(function* (admission: Admission) {
        const input = canonical(admission.input);
        const askedFor: AskedFor = {
          options: { ...admission.options },
          task: admission.task,
          parent: admission.parent,
        };
        if (admission.attachments?.length) {
          askedFor.attachments = [...admission.attachments];
        }
        const asked = canonical(askedFor);
        const at = yield* nowIso;
        // WARNING: the claim is the insert: the database, not a read, decides which caller made it.
        const placingMeta = placingMetaOf(admission.placing, null);
        const claimed = yield* mutation(
          [admission.run],
          sql`
              INSERT INTO collie_runs
                (run, request, workflow, project, input, generation, execution,
                 task, parent, provenance, options, asked, placing, admitted,
                 requester_run, report_pending)
              VALUES (
                ${admission.run}, ${admission.request}, ${admission.workflow},
                ${admission.project}, ${input}, ${admission.generation},
                ${admission.execution}, ${admission.task}, ${admission.parent},
                ${asJsonText(admission.provenance)}, ${asJsonText(admission.options)},
                ${asked}, ${admission.placing ?? null}, ${at},
                ${placingMeta.requesterRun}, ${placingMeta.reportPending}
              )
              ON CONFLICT(request) DO NOTHING
              RETURNING run
            `,
        ).pipe(Effect.orDie);

        const [row] = yield* byRequest(admission.request).pipe(Effect.orDie);
        if (row === undefined) {
          return yield* Effect.die(new Error(`request "${admission.request}" claimed nothing`));
        }
        if (claimed.length > 0) {
          yield* Effect.all([
            reviveCards(admission.task === null ? [] : [admission.task]),
            reviveCardsOf(admission.parent === null ? [] : [admission.parent]),
          ]).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
          return { row, fresh: true };
        }
        if (
          row.workflow !== admission.workflow ||
          row.project !== admission.project ||
          row.input !== input ||
          (row.asked !== null && row.asked !== asked)
        ) {
          return yield* new RequestConflict({
            request: admission.request,
            reason: `request "${admission.request}" is already ${row.run}, started for "${row.workflow}" in ${row.project} with other arguments`,
          });
        }
        return { row, fresh: false };
      }),

      accepted: (run: string) =>
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* mutation([run], sql`UPDATE collie_runs SET accepted = ${at} WHERE run = ${run}`);
        }).pipe(Effect.orDie),

      place: Effect.fn("Store.place")(function* (run, placed) {
        const branchName = branchOfCheckout(placed.checkout);
        yield* mutation(
          [run],
          sql`
              UPDATE collie_runs
              SET checkout = ${placed.checkout}, branch = ${branchName}, task = COALESCE(${placed.task}, task)
              WHERE run = ${run}
            `,
        ).pipe(Effect.orDie);
        yield* reviveCards(placed.task === null ? [] : [placed.task]).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orDie,
        );
        const [row] = yield* byRun(run).pipe(Effect.orDie);
        if (row === undefined) {
          return yield* Effect.die(new Error(`run "${run}" is not admitted`));
        }
        return row;
      }),

      recordPlacing: (run, placing) => {
        const placingMeta = placingMetaOf(placing, null);
        return mutation(
          [run],
          sql`
            UPDATE collie_runs
            SET placing = ${placing},
                requester_run = ${placingMeta.requesterRun},
                report_pending = ${placingMeta.reportPending}
            WHERE run = ${run} AND checkout IS NULL
          `,
        ).pipe(Effect.asVoid, Effect.orDie);
      },

      forget: (run: string) =>
        mutation([run], sql`DELETE FROM collie_runs WHERE run = ${run} AND accepted IS NULL`).pipe(
          Effect.asVoid,
          Effect.orDie,
        ),
      retire: <E>(
        runs: ReadonlyArray<string>,
        clear: (row: RunRow) => Effect.Effect<void, E>,
        still?: StillArchived,
      ) =>
        mutation(
          runs,
          sql.withTransaction(
            Effect.gen(function* () {
              if (still !== undefined) {
                const [row] = yield* sql<{ readonly archived_at: number | null }>`
                  SELECT archived_at FROM collie_archive WHERE task = ${still.card}
                `.pipe(Effect.orDie);
                if (row?.archived_at !== still.archived) {
                  return null;
                }
              }
              const clusterTables = yield* sql<{ readonly name: string }>`
                SELECT name FROM sqlite_master
                WHERE type = 'table' AND name IN ('cluster_messages', 'cluster_replies')
              `.pipe(Effect.orDie);
              const hasClusterMessages = Arr.some(
                clusterTables,
                (table) => table.name === "cluster_messages",
              );
              const hasClusterReplies = Arr.some(
                clusterTables,
                (table) => table.name === "cluster_replies",
              );
              const gone: Array<string> = [];
              for (const run of runs) {
                const row = (yield* byRun(run).pipe(Effect.orDie))[0];
                if (row === undefined || row.accepted === null) {
                  continue;
                }
                yield* clear(row);
                yield* decide(run);
                if (hasClusterMessages && hasClusterReplies) {
                  yield* sql`
                    DELETE FROM cluster_replies
                    WHERE request_id IN (
                      SELECT id FROM cluster_messages WHERE entity_id = ${row.execution}
                    )
                  `.pipe(Effect.orDie);
                }
                if (hasClusterMessages) {
                  yield* sql`
                    DELETE FROM cluster_messages WHERE entity_id = ${row.execution}
                  `.pipe(Effect.orDie);
                }
                yield* sql`DELETE FROM collie_decisions WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_launches WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_artefact_receipts WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_artefact_revisions WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_artefacts WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_artefact_registrations WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_artefact_index WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_narratives WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_narrative_work WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_watches WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_verifications_latest WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_step_state WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_card_latest WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_mr_pushes WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_push_latest WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_disposition_latest WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_recovery_state WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_usage_events WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_usage_totals WHERE run = ${run}`.pipe(
                  Effect.orDie,
                );
                yield* sql`DELETE FROM collie_run_blobs WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_lines WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_facts WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_run_activity WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_controls WHERE run = ${run}`.pipe(Effect.orDie);
                yield* sql`DELETE FROM collie_runs WHERE run = ${run}`.pipe(Effect.orDie);
                gone.push(run);
              }
              return gone;
            }),
          ),
          "all",
        ).pipe(Effect.catchTag("SqlError", Effect.die)),
      forgotten: (task: string) =>
        sql<{
          readonly task: string;
        }>`SELECT task FROM collie_forgotten_tasks WHERE task = ${task}`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      pending: unaccepted().pipe(Effect.orDie),
      reportsPending: reportsPending().pipe(Effect.orDie),
      reported: (run, report) => {
        const encoded = encodeReport(report);
        return mutation(
          [run],
          // oxlint-disable-next-line collie/no-json-extract-in-where -- Single-row PK update by run; json_extract is in SET, not WHERE.
          sql`
            UPDATE collie_runs
            SET report = ${encoded},
                report_pending = CASE
                  WHEN report_pending = 1 AND ${report.closed ? 1 : 0} = 0
                    AND json_valid(placing) AND json_extract(placing, '$.closes') = 'reported'
                  THEN 1 ELSE 0
                END
            WHERE run = ${run}
          `,
        ).pipe(Effect.asVoid, Effect.orDie);
      },
      runs: all,
      moved: (told) => Effect.sync(() => void moving.add(told)),
      liveOf,
      revive: (runs) =>
        reviveCardsOf(runs).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
      related: (run, also) =>
        selected(sql`
          WITH own AS MATERIALIZED (
            SELECT run, parent FROM collie_runs
            WHERE task = (SELECT task FROM collie_runs WHERE run = ${run})
            UNION ALL
            SELECT run, parent FROM collie_runs WHERE run = ${run} AND task IS NULL
          ), connected AS MATERIALIZED (
            SELECT run FROM own
            UNION SELECT parent FROM own WHERE parent IS NOT NULL
            UNION SELECT child.run FROM own CROSS JOIN collie_runs child ON child.parent = own.run
            UNION SELECT asked.run FROM own CROSS JOIN collie_runs asked ON ${requester} = own.run
          )
          SELECT ${columns} FROM collie_runs
          WHERE run IN (SELECT run FROM connected UNION SELECT run FROM collie_runs WHERE run IN ${sql.in(also.length === 0 ? [""] : also)})
            AND EXISTS (SELECT 1 FROM own)
          ORDER BY CASE WHEN run IN (SELECT run FROM connected) THEN 0 ELSE 1 END, admitted, run
        `),
      inTask: (task) =>
        selected(
          sql`SELECT ${columns} FROM collie_runs WHERE task = ${task} ORDER BY admitted, run`,
        ),
      inTasks: (tasks) =>
        tasks.length === 0
          ? Effect.succeed([])
          : selected(
              sql`SELECT ${columns} FROM collie_runs WHERE task IN ${sql.in(tasks)} ORDER BY admitted, run`,
            ),
      children: (parent) =>
        selected(
          sql`SELECT ${columns} FROM collie_runs WHERE parent = ${parent} ORDER BY admitted, run`,
        ),
      descendants: (run) =>
        selected(sql`
          WITH RECURSIVE below(run) AS (
            SELECT run FROM collie_runs WHERE parent = ${run}
            UNION SELECT child.run FROM collie_runs AS child JOIN below ON child.parent = below.run
          )
          SELECT ${columns} FROM collie_runs WHERE run IN (SELECT run FROM below) ORDER BY admitted, run
        `),
      ofRuns: (runs) =>
        runs.length === 0
          ? Effect.succeed([])
          : selected(
              sql`SELECT ${columns} FROM collie_runs WHERE run IN ${sql.in(runs)} ORDER BY admitted, run`,
            ),
      live: all,
      history: (after, limit, scope = {}) =>
        selected(sql`
          SELECT ${columns} FROM collie_runs WHERE ${sql.and([
            after === null ? sql`1` : sql`(admitted, run) < (${after.admitted}, ${after.run})`,
            scope.task === undefined ? sql`1` : sql`task = ${scope.task}`,
          ])}
          ORDER BY admitted DESC, run DESC LIMIT ${limit}
        `),
      mrsUnread: (limit) =>
        sql`DELETE FROM collie_run_mrs_unread WHERE run NOT IN (SELECT run FROM collie_runs)`.pipe(
          Effect.andThen(
            selected(sql`
              SELECT ${columns} FROM collie_runs
              WHERE run IN (SELECT run FROM collie_run_mrs_unread LIMIT ${limit})
            `),
          ),
          Effect.orDie,
        ),
      mrsRead: (run, mrs) =>
        sql
          .withTransaction(
            Effect.forEach(
              mrs,
              (mr) =>
                sql`INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${mr}, ${run}, 'fact')`,
            ).pipe(Effect.andThen(sql`DELETE FROM collie_run_mrs_unread WHERE run = ${run}`)),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      syncRunMrs: (run, source, mrs) =>
        sql
          .withTransaction(
            sql`DELETE FROM collie_run_mrs WHERE run = ${run} AND source = ${source}`.pipe(
              Effect.andThen(
                Effect.forEach(
                  Arr.dedupe(mrs),
                  (mr) =>
                    sql`INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${mr}, ${run}, ${source})`,
                ),
              ),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      onBranch: (branches) =>
        branches.length === 0
          ? Effect.succeed([])
          : selected(
              sql`SELECT ${columns} FROM collie_runs WHERE ${branch} IN ${sql.in(branches)} ORDER BY admitted, run`,
            ),
      onMergeRequest: (mr) =>
        selected(sql`
          SELECT ${columns} FROM collie_runs
          WHERE run IN (SELECT DISTINCT run FROM collie_run_mrs WHERE mr = ${mr} AND source NOT IN ('goal', 'push')) ORDER BY admitted, run
        `),
      noteMergeRequest: (run, mr, source = "fact") =>
        sql`INSERT OR IGNORE INTO collie_run_mrs (mr, run, source) VALUES (${mr}, ${run}, ${source})`.pipe(
          Effect.asVoid,
          Effect.orDie,
        ),
      run: (run: string) => {
        const read = byRun(run).pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orDie,
        );
        return keptRun === undefined ? read : keptRun(run, "", read);
      },
      requested: (request: string) =>
        byRequest(request).pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orDie,
        ),
      releaseClaim: (row) =>
        mutation(
          [row.run],
          sql`UPDATE collie_runs SET request = ${`${row.request}:finished:${row.run}`} WHERE run = ${row.run} AND request = ${row.request}`,
        ).pipe(Effect.asVoid, Effect.orDie),
      requestedEnding: (suffix: string) =>
        byRequestEnding(suffix).pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orDie,
        ),
      watching: (read) => reactivity.stream(RUNS, read),
      changes: sql.reactive(RUNS, all),
      announce: reactivity.invalidate(RUNS),
      decided: Effect.succeed((run: string) => decisions.get(run) ?? 0),
      watch: (row) =>
        sql`
          INSERT INTO collie_watches (run, mr, name, cursor) VALUES (
            ${row.run}, ${row.mr}, ${row.name}, ${cursorText(row.cursor)}
          )
          ON CONFLICT (run) DO UPDATE SET
            mr = excluded.mr, name = excluded.name, cursor = excluded.cursor,
            observed = NULL, woke = NULL
          WHERE collie_watches.name != excluded.name
        `.pipe(Effect.asVoid, Effect.orDie),
      watches: (mrs) =>
        mrs.length === 0
          ? Effect.succeed([])
          : sql<{
              readonly run: string;
              readonly mr: string;
              readonly name: string;
              readonly cursor: string;
              readonly observed: string | null;
              readonly woke: string | null;
            }>`SELECT * FROM collie_watches WHERE mr IN ${sql.in(mrs)}`.pipe(
              Effect.flatMap(Effect.forEach(watchRowOf)),
              Effect.orDie,
            ),
      outstanding: sql<{
        readonly run: string;
        readonly mr: string;
        readonly name: string;
        readonly cursor: string;
        readonly observed: string | null;
        readonly woke: string | null;
      }>`SELECT * FROM collie_watches`.pipe(
        Effect.flatMap(Effect.forEach(watchRowOf)),
        Effect.orDie,
      ),
      waitingOn: (run, name) =>
        sql<{ readonly run: string }>`
          SELECT run FROM collie_watches WHERE run = ${run} AND name = ${name}
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      // WARNING: asked in the write itself: a Hold or Stop landing after a round's last check still beats its answer.
      observe: (run, name, observed) =>
        sql`
          UPDATE collie_watches SET observed = ${observedText(observed)}
          WHERE run = ${run} AND name = ${name} AND NOT EXISTS (
            SELECT 1 FROM collie_controls
            WHERE run = ${run} AND key = '' AND control IN (${HOLD}, ${STOP})
          )
        `.pipe(Effect.asVoid, Effect.orDie),
      wake: (run, name, woke) =>
        sql<{ readonly run: string }>`
          UPDATE collie_watches SET woke = ${wokeText(woke)}
          WHERE run = ${run} AND name = ${name} AND woke IS NULL
          RETURNING run
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      readTasks: (ids) => {
        const unique = [...new Set(ids)];
        if (unique.length === 0) {
          return Effect.succeed([]);
        }
        const chunks: Array<ReadonlyArray<string>> = [];
        for (let at = 0; at < unique.length; at += 500) {
          chunks.push(unique.slice(at, at + 500));
        }
        return Effect.forEach(
          chunks,
          (chunk) =>
            sql<{ readonly record: string; readonly archived_at: number | null }>`
            SELECT record, archived_at FROM collie_tasks WHERE id IN ${sql.in(chunk)}
          `,
        ).pipe(
          Effect.map((batches) =>
            Arr.flatMap(Arr.flatten(batches), (row) =>
              Option.toArray(
                Option.map(decodeTaskOption(row.record), (task) =>
                  row.archived_at === null
                    ? task
                    : {
                        ...task,
                        archived_at: DateTime.formatIso(DateTime.makeUnsafe(row.archived_at)),
                      },
                ),
              ),
            ),
          ),
          Effect.orDie,
        );
      },
      unwatch: (run, name) =>
        sql<{ readonly run: string }>`
          DELETE FROM collie_watches
          WHERE run = ${run} AND (${name ?? null} IS NULL OR name = ${name ?? null})
          RETURNING run
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      releaseClaims: (mrs) =>
        mrs.length === 0
          ? Effect.succeed([])
          : sql<ReleaseClaimRow>`
              SELECT mr, project, task, request, run_id, policy, created_at
              FROM collie_release_claims
              WHERE mr IN ${sql.in(Arr.dedupe(mrs))}
            `.pipe(Effect.orDie),
      releaseClaimsByRun: (runId) =>
        sql<ReleaseClaimRow>`
          SELECT mr, project, task, request, run_id, policy, created_at
          FROM collie_release_claims
          WHERE run_id = ${runId}
        `.pipe(Effect.orDie),
      pendingReleaseClaims: sql<ReleaseClaimRow>`
        SELECT mr, project, task, request, run_id, policy, created_at
        FROM collie_release_claims
        WHERE run_id IS NULL
      `.pipe(Effect.orDie),
      claimRelease: (rows) =>
        rows.length === 0
          ? Effect.succeed([])
          : sql
              .withTransaction(
                Effect.gen(function* () {
                  const existing = new Set(
                    Arr.map(
                      yield* sql<{ readonly mr: string }>`
                        SELECT mr FROM collie_release_claims
                        WHERE mr IN ${sql.in(Arr.dedupe(Arr.map(rows, (row) => row.mr)))}
                      `,
                      (row) => row.mr,
                    ),
                  );
                  const claimed: Array<string> = [];
                  for (const row of rows) {
                    if (existing.has(row.mr)) {
                      continue;
                    }
                    yield* sql`
                      INSERT OR IGNORE INTO collie_release_claims
                        (mr, project, task, request, run_id, policy, created_at)
                      VALUES
                        (${row.mr}, ${row.project}, ${row.task}, ${row.request}, ${row.run_id}, ${row.policy}, ${row.created_at})
                    `;
                    existing.add(row.mr);
                    claimed.push(row.mr);
                  }
                  return claimed;
                }),
              )
              .pipe(Effect.orDie),
      bindReleaseClaim: (request, runId) =>
        sql`
          UPDATE collie_release_claims
          SET run_id = ${runId}
          WHERE request = ${request} AND run_id IS NULL
        `.pipe(Effect.asVoid, Effect.orDie),
      deletePendingReleaseClaim: (request) =>
        sql`
          DELETE FROM collie_release_claims
          WHERE request = ${request} AND run_id IS NULL
        `.pipe(Effect.asVoid, Effect.orDie),
      replaceReleaseClaim: (previousRequest, row) =>
        sql<{ readonly mr: string }>`
          UPDATE collie_release_claims
          SET project = ${row.project},
            task = ${row.task},
            request = ${row.request},
            run_id = ${row.run_id},
            policy = ${row.policy},
            created_at = ${row.created_at}
          WHERE mr = ${row.mr} AND request = ${previousRequest}
          RETURNING mr
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      reconcileReleaseClaim: (rows) =>
        rows.length === 0
          ? Effect.void
          : sql
              .withTransaction(
                Effect.forEach(rows, (row) =>
                  sql`
                    INSERT OR IGNORE INTO collie_release_claims
                      (mr, project, task, request, run_id, policy, created_at)
                    VALUES
                      (${row.mr}, ${row.project}, ${row.task}, ${row.request}, ${row.run_id}, ${row.policy}, ${row.created_at})
                  `.pipe(Effect.asVoid),
                ),
              )
              .pipe(Effect.asVoid, Effect.orDie),
    };
    return returned;
  });
}

const cursorText = flow(Schema.encodeResult(Schema.fromJsonString(WatchCursor)), Result.getOrThrow);
const observedText = flow(Schema.encodeResult(Schema.fromJsonString(Observed)), Result.getOrThrow);
const wokeText = flow(Schema.encodeResult(Schema.fromJsonString(Woke)), Result.getOrThrow);
const watchRowOf = (row: {
  readonly run: string;
  readonly mr: string;
  readonly name: string;
  readonly cursor: string;
  readonly observed: string | null;
  readonly woke: string | null;
}) =>
  Effect.all({
    cursor: Schema.decodeEffect(Schema.fromJsonString(WatchCursor))(row.cursor),
    observed:
      row.observed === null
        ? Effect.succeed(null)
        : Schema.decodeEffect(Schema.fromJsonString(Observed))(row.observed),
    woke:
      row.woke === null
        ? Effect.succeed(null)
        : Schema.decodeEffect(Schema.fromJsonString(Woke))(row.woke),
  }).pipe(Effect.map((decoded) => ({ run: row.run, mr: row.mr, name: row.name, ...decoded })));

const answererText = flow(
  Schema.encodeResult(Schema.fromJsonString(AuditLine.fields.actor)),
  Result.getOrThrow,
);
