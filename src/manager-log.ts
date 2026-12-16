import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Context, Effect, Layer, Option, Result, Schema, Semaphore, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { Action } from "./actions";
import {
  Answered,
  Controlled,
  LoggedAction,
  ManagerLogEntry,
  ManagerOpened,
  ManagerUndone,
  optionLine,
  RunRevision,
  Started,
  TaskChatOpened,
} from "./board-model";
import { Steered } from "./delivery-queue";
import { stringifyJson } from "./json";
import { FilingSchema, sameProject } from "./task";
import type { ManagerLogMarker, ManagerLogPage } from "./board-model";
import type { ExecutionResult } from "./executors";
import type { ProjectRef } from "./project";

const EntryJson = Schema.fromJsonString(ManagerLogEntry);
const encode = flow(Schema.encodeResult(EntryJson), Result.getOrThrow);
const decode = Schema.decodeOption(EntryJson);
const UndoneJson = Schema.fromJsonString(ManagerUndone);
const encodeUndone = flow(Schema.encodeResult(UndoneJson), Result.getOrThrow);
const decodeUndone = Schema.decodeOption(UndoneJson);

const DoorReply = Schema.Struct({
  key: Schema.String,
  answer: Schema.Union([Answered, Controlled, Started, Steered]),
});
export type DoorReply = typeof DoorReply.Type;

export const ActResult = Schema.Struct({
  reply: Schema.optionalKey(DoorReply),
  state: Schema.Literals(["applied", "failed", "skipped"]),
  note: Schema.optionalKey(Schema.String),
  task: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  filed: Schema.optionalKey(Schema.Array(FilingSchema)),
  outcome: Schema.optionalKey(Schema.String),
  receipt: Schema.optionalKey(Schema.Struct({ installation: Schema.String, task: Schema.String })),
  chat: Schema.optionalKey(TaskChatOpened),
  manager: Schema.optionalKey(ManagerOpened),
  run: Schema.optionalKey(Schema.String),
  unchanged: Schema.optionalKey(Schema.Literal(true)),
  mark: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(RunRevision),
  grants: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type ActResult = typeof ActResult.Type;
const ResultJson = Schema.fromJsonString(
  Schema.Struct({ ...ActResult.fields, pending: Schema.optionalKey(ManagerLogEntry) }),
);
const encodeResult = flow(Schema.encodeResult(ResultJson), Result.getOrThrow);
const decodeResult = flow(Schema.decodeResult(ResultJson), Result.getOrThrow);
const ActJson = Schema.fromJsonString(LoggedAction);
const encodeAct = flow(Schema.encodeResult(ActJson), Result.getOrThrow);
const decodeAct = Schema.decodeOption(ActJson);

export type Claimed =
  | { readonly state: "fresh" }
  | { readonly state: "reused"; readonly kind: string }
  | { readonly state: "running" }
  | { readonly state: "unknown" }
  | { readonly state: "done"; readonly result: ActResult };

export const MANAGER_LOG = "collie/manager-log";
export const LOG_PAGE = 20;

const NOT_LOGGED: ReadonlySet<string> = new Set([
  "task_post",
  "commitment_open",
  "commitment_check",
  "commitment_close",
  "task_follow",
  "task_unfollow",
]);
export const isLogged = (kind: string) => !NOT_LOGGED.has(kind);

const idOf = (seq: number) => `log-${seq}`;
const seqOf = (id: string) => {
  const found = /^log-(\d+)$/.exec(id);
  return found === null ? null : Number(found[1]);
};

type Unwritten = Omit<ManagerLogEntry, "id">;

export interface ClaimAsk {
  readonly request: string;
  readonly act: Action;
  readonly key?: string;
}

export interface PendingUndo {
  readonly undone: ManagerUndone;
  readonly persisted: boolean;
}

export interface ManagerLogApi {
  readonly put: (
    project: string,
    request: string,
    entry: Unwritten,
  ) => Effect.Effect<ManagerLogEntry>;
  readonly claim: (
    project: string,
    asker: string,
    asks: ReadonlyArray<ClaimAsk>,
  ) => Effect.Effect<ReadonlyMap<string, Claimed>>;
  // WARNING: settles the claim and adds the entry together, so an act is answered as done only once its entry is kept.
  readonly record: (
    project: string,
    request: string,
    asker: string,
    result: ActResult,
    entry: Unwritten | null,
  ) => Effect.Effect<void>;
  readonly release: (
    project: string,
    asker: string,
    requests: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly page: (
    project: string,
    before: string | undefined,
    limit: number,
  ) => Effect.Effect<ManagerLogPage>;
  readonly entry: (project: string, id: string) => Effect.Effect<ManagerLogEntry | null>;
  readonly replace: (project: string, entry: ManagerLogEntry) => Effect.Effect<void>;
  readonly pendingUndo: (project: string, entry: string) => Effect.Effect<PendingUndo | null>;
  readonly keepPendingUndo: (
    project: string,
    entry: string,
    undone: ManagerUndone,
  ) => Effect.Effect<void>;
  readonly clearPendingUndo: (
    project: string,
    entry: string,
    persisted: boolean,
  ) => Effect.Effect<void>;
  readonly markers: Effect.Effect<ReadonlyMap<string, ManagerLogMarker>>;
}

export class ManagerLog extends Context.Service<ManagerLog, ManagerLogApi>()("collie/ManagerLog") {}

const sameJson = Schema.toEquivalence(Schema.Json);
export const sameAct = (one: ManagerLogEntry["act"], other: ManagerLogEntry["act"]) =>
  sameJson(one ?? null, other ?? null);

export const managerLogLayer = Layer.effect(ManagerLog)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const writes = yield* Semaphore.make(1);
    const active = new Map<string, { prior: string | null; executed: boolean }>();
    const unreleased = new Map<string, string | null>();
    const unsaved = new Map<string, string>();
    const unsavedUndos = new Map<string, ManagerUndone>();
    const claimKey = (project: string, asker: string, request: string) =>
      stringifyJson([project, asker, request]);
    const undoKey = (project: string, entry: string) => stringifyJson([project, entry]);
    const clearUnused = (
      project: string,
      asker: string,
      unused: ReadonlyArray<string>,
      retries: ReadonlyArray<string>,
    ) =>
      unused.length === 0 && retries.length === 0
        ? Effect.void
        : sql
            .withTransaction(
              Effect.gen(function* () {
                if (unused.length > 0) {
                  const deleted = yield* sql`
                    DELETE FROM collie_manager_claims
                    WHERE project = ${project} AND asker = ${asker} AND result IS NULL
                      AND request IN ${sql.in(unused)}
                    RETURNING request
                  `;
                  if (deleted.length !== unused.length) {
                    return yield* Effect.die(
                      new Error("Could not delete every unused Manager claim"),
                    );
                  }
                }
                if (retries.length > 0) {
                  const updated = yield* sql`
                    UPDATE collie_manager_claims SET holder = ''
                    WHERE project = ${project} AND asker = ${asker}
                      AND request IN ${sql.in(retries)} AND result IS NOT NULL
                    RETURNING request
                  `;
                  if (updated.length !== retries.length) {
                    return yield* Effect.die(
                      new Error("Could not release every retried Manager claim"),
                    );
                  }
                }
              }),
            )
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  for (const request of unused) {
                    unreleased.delete(claimKey(project, asker, request));
                  }
                  for (const request of retries) {
                    unreleased.delete(claimKey(project, asker, request));
                  }
                }),
              ),
            );
    // WARNING: read once per host, then kept by the writes, so a board build and a new entry read no log.
    let known: {
      readonly markers: Map<string, ManagerLogMarker>;
      readonly newest: Map<string, { readonly at: string; readonly seq: number }>;
      top: number;
      revised: number;
    } | null = null;
    const knownNow = Effect.gen(function* () {
      if (known === null) {
        const rows = yield* sql<{
          readonly project: string;
          readonly latest: number;
          readonly latestAt: string;
          readonly top: number;
          readonly count: number;
          readonly revised: number;
        }>`
          SELECT project, count(*) AS count, max(revised) AS revised, max(seq) AS top,
            (SELECT seq FROM collie_manager_log AS n WHERE n.project = l.project
              ORDER BY at DESC, seq DESC LIMIT 1) AS latest,
            (SELECT at FROM collie_manager_log AS n WHERE n.project = l.project
              ORDER BY at DESC, seq DESC LIMIT 1) AS latestAt
          FROM collie_manager_log AS l GROUP BY project
        `;
        known = {
          markers: new Map(
            Arr.map(
              rows,
              (row) =>
                [
                  row.project,
                  { latest: idOf(row.latest), count: row.count, revision: row.revised },
                ] as const,
            ),
          ),
          newest: new Map(
            Arr.map(rows, (row) => [row.project, { at: row.latestAt, seq: row.latest }] as const),
          ),
          top: Arr.reduce(rows, 0, (top, row) => Math.max(top, row.top)),
          revised: Arr.reduce(rows, 0, (top, row) => Math.max(top, row.revised)),
        };
      }
      return known;
    });
    const revise = (project: string, added?: { readonly at: string; readonly seq: number }) =>
      Effect.gen(function* () {
        const now = yield* knownNow;
        now.revised += 1;
        const was = now.markers.get(project);
        const newest = now.newest.get(project);
        const newer =
          added !== undefined &&
          (newest === undefined ||
            added.at > newest.at ||
            (added.at === newest.at && added.seq > newest.seq));
        if (newer) {
          now.newest.set(project, added);
        }
        now.markers.set(project, {
          latest: newer ? idOf(added.seq) : (was?.latest ?? ""),
          count: (was?.count ?? 0) + (added === undefined ? 0 : 1),
          revision: now.revised,
        });
      });
    const rewrite = (project: string, entry: ManagerLogEntry) =>
      Effect.gen(function* () {
        const now = yield* knownNow;
        const updated = yield* sql`
          UPDATE collie_manager_log SET record = ${encode(entry)}, revised = ${now.revised + 1}
          WHERE seq = ${seqOf(entry.id) ?? -1} AND project = ${project}
          RETURNING 1
        `;
        if (updated.length !== 1) {
          return yield* Effect.die(new Error(`Could not update Manager log entry ${entry.id}`));
        }
        yield* revise(project);
        yield* reactivity.invalidate([MANAGER_LOG]);
      });
    const recordOf = (project: string, request: string) =>
      sql<{ readonly record: string }>`
        SELECT record FROM collie_manager_log WHERE project = ${project} AND request = ${request}
      `.pipe(
        Effect.map((rows) =>
          Option.getOrUndefined(Option.flatMap(Arr.head(rows), (row) => decode(row.record))),
        ),
      );
    const recordAt = (project: string, seq: number) =>
      sql<{ readonly record: string }>`
        SELECT record FROM collie_manager_log WHERE seq = ${seq} AND project = ${project}
      `.pipe(
        Effect.map((rows) =>
          Option.getOrNull(Option.flatMap(Arr.head(rows), (row) => decode(row.record))),
        ),
      );
    const claimedOf = (
      ask: ClaimAsk,
      row:
        | { readonly act: string; readonly result: string | null; readonly holder: string }
        | undefined,
      running: boolean,
      pendingResult: string | undefined,
    ) => {
      if (row === undefined) {
        return undefined;
      }
      const act = Option.getOrUndefined(decodeAct(row.act));
      const raw = pendingResult ?? row.result;
      const saved = raw === null ? undefined : decodeResult(raw);
      const matches =
        ask.key !== undefined && saved?.reply !== undefined
          ? saved.reply.key === ask.key
          : sameAct(act, ask.act);
      if (!matches) {
        const reused: Claimed = { state: "reused", kind: act?.kind ?? "another act" };
        return reused;
      }
      if (running && saved?.state !== "applied") {
        return { state: "running" as const };
      }
      if (saved === undefined || (pendingResult === undefined && row.holder === "running")) {
        return { state: "unknown" as const };
      }
      const { pending, ...result } = saved;
      return { state: "done" as const, result, pending };
    };
    const putNow = (project: string, request: string, entry: Unwritten) =>
      Effect.gen(function* () {
        const now = yield* knownNow;
        const seq = now.top + 1;
        const written: ManagerLogEntry = { ...entry, id: idOf(seq) };
        const inserted = yield* sql<{ readonly seq: number }>`
          INSERT INTO collie_manager_log (seq, project, request, record, revised, at)
          VALUES (
            ${seq}, ${project}, ${request}, ${encode(written)}, ${now.revised + 1}, ${entry.at}
          )
          ON CONFLICT (project, request) DO NOTHING
          RETURNING seq
        `;
        if (inserted.length > 0) {
          now.top = seq;
          yield* revise(project, { at: entry.at, seq });
          yield* reactivity.invalidate([MANAGER_LOG]);
          return written;
        }
        const was = yield* recordOf(project, request);
        if (was === undefined) {
          return yield* Effect.die(new Error(`No Manager log entry was kept for ${request}`));
        }
        // WARNING: a retry keeps what was first asked; only an attempt that failed before may take a later attempt's outcome.
        if (
          was.receipt?.state !== "failed" ||
          entry.receipt?.state !== "applied" ||
          !sameAct(was.act, entry.act)
        ) {
          return was;
        }
        const settled: ManagerLogEntry = {
          ...was,
          receipt: entry.receipt,
          ...(entry.run !== undefined && { run: entry.run }),
          ...(entry.task !== undefined && { task: entry.task }),
          ...(entry.ran !== undefined && { ran: entry.ran }),
          ...(entry.undo !== undefined && { undo: entry.undo }),
        };
        yield* rewrite(project, settled);
        return settled;
      });
    const saveResult = (
      project: string,
      request: string,
      asker: string,
      result: string,
      prior: string | null,
      recovery = false,
    ) =>
      Effect.gen(function* () {
        const match = sql`WHERE project = ${project} AND request = ${request} AND asker = ${asker}
          AND result IS ${prior}`;
        const saved = yield* recovery
          ? sql`
              INSERT INTO collie_manager_pending (project, request, asker, result)
              SELECT project, request, asker, ${result} FROM collie_manager_claims
              ${match} RETURNING 1
            `
          : sql`UPDATE collie_manager_claims SET result = ${result}, holder = '' ${match} RETURNING 1`;
        if (saved.length !== 1) {
          return yield* Effect.die(new Error(`No Manager claim was settled for ${request}`));
        }
      });
    const settle = (
      project: string,
      request: string,
      asker: string,
      result: ActResult,
      entry: Unwritten | null,
      prior: string | null,
      clearPending = false,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* saveResult(project, request, asker, encodeResult(result), prior);
            if (clearPending) {
              const cleared = yield* sql`
                DELETE FROM collie_manager_pending
                WHERE project = ${project} AND request = ${request} AND asker = ${asker}
                RETURNING 1
              `;
              if (cleared.length !== 1) {
                return yield* Effect.die(
                  new Error(`Could not clear the pending result for ${request}`),
                );
              }
            }
            if (entry !== null) {
              yield* putNow(project, request, entry);
            }
          }),
        )
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              known = null;
            }),
          ),
        );
    return {
      put: (project, request, entry) =>
        writes
          .withPermits(1)(putNow(project, request, entry))
          .pipe(Effect.orDie),
      record: (project, request, asker, result, entry) =>
        writes
          .withPermits(1)(
            Effect.gen(function* () {
              const key = claimKey(project, asker, request);
              const claim = active.get(key);
              if (claim === undefined || claim.executed) {
                return yield* Effect.die(new Error(`No open Manager claim for ${request}`));
              }
              claim.executed = true;
              const { prior } = claim;
              yield* settle(project, request, asker, result, entry, prior).pipe(
                Effect.onError(() =>
                  Effect.gen(function* () {
                    const pending = encodeResult(
                      entry === null ? result : { ...result, pending: { ...entry, id: "" } },
                    );
                    unsaved.set(key, pending);
                    yield* saveResult(project, request, asker, pending, prior, true).pipe(
                      Effect.orDie,
                    );
                    unsaved.delete(key);
                  }),
                ),
              );
            }),
          )
          .pipe(Effect.orDie),
      claim: (project, asker, asks) =>
        asks.length === 0
          ? Effect.succeed(new Map())
          : writes
              .withPermits(1)(
                Effect.gen(function* () {
                  const staleUnused: Array<string> = [];
                  const staleRetries: Array<string> = [];
                  for (const request of Arr.dedupe(Arr.map(asks, (ask) => ask.request))) {
                    const key = claimKey(project, asker, request);
                    if (unreleased.has(key)) {
                      (unreleased.get(key) === null ? staleUnused : staleRetries).push(request);
                    }
                  }
                  yield* clearUnused(project, asker, staleUnused, staleRetries);
                  const rows = yield* sql<{
                    readonly request: string;
                    readonly act: string;
                    readonly result: string | null;
                    readonly holder: string;
                    readonly pending: string | null;
                  }>`
                    SELECT c.request, c.act, c.result, c.holder, p.result AS pending FROM collie_manager_claims c
                    LEFT JOIN collie_manager_pending p USING (project, request, asker)
                    WHERE c.project = ${project} AND c.asker = ${asker}
                      AND c.request IN ${sql.in(Arr.map(asks, (ask) => ask.request))}
                  `;
                  const had = new Map(Arr.map(rows, (row) => [row.request, row] as const));
                  const answers = new Map<string, Claimed>();
                  const taken: Array<{ readonly request: string; readonly act: string }> = [];
                  const reserved = new Map<string, string | null>();
                  for (const ask of asks) {
                    const row = had.get(ask.request);
                    const key = claimKey(project, asker, ask.request);
                    const pending = row?.pending ?? unsaved.get(key);
                    const claimed = claimedOf(ask, row, active.has(key), pending);
                    let prior = row?.result ?? null;
                    if (
                      claimed?.state === "done" &&
                      (pending !== undefined || claimed.pending !== undefined)
                    ) {
                      yield* settle(
                        project,
                        ask.request,
                        asker,
                        claimed.result,
                        claimed.pending ?? null,
                        prior,
                        row?.pending != null,
                      );
                      unsaved.delete(key);
                      prior = encodeResult(claimed.result);
                    }
                    if (
                      claimed !== undefined &&
                      (claimed.state !== "done" || claimed.result.state === "applied")
                    ) {
                      answers.set(ask.request, claimed);
                      continue;
                    }
                    answers.set(ask.request, { state: "fresh" });
                    reserved.set(key, prior);
                    taken.push({ request: ask.request, act: encodeAct(ask.act) });
                  }
                  if (taken.length > 0) {
                    yield* sql.withTransaction(
                      Effect.gen(function* () {
                        const inserted = yield* sql`
                          INSERT INTO collie_manager_claims (project, request, asker, act, holder)
                          SELECT ${project}, value ->> 'request', ${asker}, value ->> 'act', 'running'
                          FROM json_each(${stringifyJson(taken)}) WHERE true
                          ON CONFLICT (project, request, asker) DO UPDATE
                            SET holder = excluded.holder WHERE holder <> 'running'
                          RETURNING 1
                        `;
                        if (inserted.length !== taken.length) {
                          return yield* Effect.die(
                            new Error("Could not claim every Manager request"),
                          );
                        }
                      }),
                    );
                  }
                  for (const [key, prior] of reserved) {
                    active.set(key, { prior, executed: false });
                  }
                  return answers;
                }),
              )
              .pipe(Effect.orDie),
      release: (project, asker, requests) =>
        requests.length === 0
          ? Effect.void
          : writes
              .withPermits(1)(
                Effect.gen(function* () {
                  const unused: Array<string> = [];
                  const retries: Array<string> = [];
                  for (const request of Arr.dedupe(requests)) {
                    const key = claimKey(project, asker, request);
                    const claim = active.get(key);
                    active.delete(key);
                    if (claim !== undefined && !claim.executed) {
                      unreleased.set(key, claim.prior);
                      (claim.prior === null ? unused : retries).push(request);
                    }
                  }
                  yield* clearUnused(project, asker, unused, retries);
                }),
              )
              .pipe(Effect.orDie),
      page: (project, before, limit) =>
        Effect.gen(function* () {
          const from = before === undefined ? null : seqOf(before);
          const [cursor] =
            from === null
              ? []
              : yield* sql<{ readonly at: string }>`
                  SELECT at FROM collie_manager_log WHERE seq = ${from} AND project = ${project}
                `;
          const rows = yield* sql<{
            readonly seq: number;
            readonly at: string;
            readonly record: string;
          }>`
            SELECT seq, at, record FROM collie_manager_log
            WHERE project = ${project}
              AND (at, seq) < (${cursor?.at ?? "~"}, ${cursor === undefined ? Number.MAX_SAFE_INTEGER : (from ?? 0)})
            ORDER BY at DESC, seq DESC LIMIT ${limit + 1}
          `;
          const shown = rows.slice(0, limit);
          const last = shown.at(-1);
          const [counted] = yield* sql<{ readonly count: number; readonly older: number }>`
            SELECT count(*) AS count,
              coalesce(sum((at, seq) < (${last?.at ?? ""}, ${last?.seq ?? 0})), 0) AS older
            FROM collie_manager_log WHERE project = ${project}
          `;
          const entries = Arr.flatMap(shown, (row) => Option.toArray(decode(row.record)));
          const page: ManagerLogPage = {
            entries,
            count: counted?.count ?? 0,
            ...(rows.length > limit &&
              last !== undefined && { next: idOf(last.seq), older: counted?.older ?? 0 }),
          };
          return page;
        }).pipe(Effect.orDie),
      entry: (project, id) => {
        const seq = seqOf(id);
        return seq === null ? Effect.succeed(null) : recordAt(project, seq).pipe(Effect.orDie);
      },
      replace: (project, entry) =>
        writes.withPermits(1)(rewrite(project, entry)).pipe(Effect.orDie),
      pendingUndo: (project, entry) =>
        Effect.gen(function* () {
          const mem = unsavedUndos.get(undoKey(project, entry));
          if (mem !== undefined) {
            return { undone: mem, persisted: false };
          }
          const rows = yield* sql<{ readonly undone: string }>`
            SELECT undone FROM collie_manager_pending_undos
            WHERE project = ${project} AND entry = ${entry}
          `;
          const saved = Option.getOrUndefined(
            Option.flatMap(Arr.head(rows), (row) => decodeUndone(row.undone)),
          );
          return saved === undefined ? null : { undone: saved, persisted: true };
        }).pipe(Effect.orDie),
      keepPendingUndo: (project, entry, undone) =>
        writes
          .withPermits(1)(
            Effect.gen(function* () {
              const key = undoKey(project, entry);
              unsavedUndos.set(key, undone);
              const saved = yield* sql`
                INSERT OR REPLACE INTO collie_manager_pending_undos (project, entry, undone)
                VALUES (${project}, ${entry}, ${encodeUndone(undone)})
                RETURNING 1
              `;
              if (saved.length !== 1) {
                return yield* Effect.die(
                  new Error(`Could not save pending Manager undo for ${entry}`),
                );
              }
              unsavedUndos.delete(key);
            }),
          )
          .pipe(Effect.orDie),
      clearPendingUndo: (project, entry, persisted) =>
        writes
          .withPermits(1)(
            Effect.gen(function* () {
              const key = undoKey(project, entry);
              if (persisted) {
                const deleted = yield* sql`
                  DELETE FROM collie_manager_pending_undos
                  WHERE project = ${project} AND entry = ${entry}
                  RETURNING 1
                `;
                if (deleted.length !== 1) {
                  return yield* Effect.die(
                    new Error(`Could not clear pending Manager undo for ${entry}`),
                  );
                }
              }
              unsavedUndos.delete(key);
            }),
          )
          .pipe(Effect.orDie),
      markers: knownNow.pipe(
        Effect.map((now) => now.markers),
        Effect.orDie,
      ),
    } satisfies ManagerLogApi;
  }),
);

export const logPut = (project: string, request: string, entry: Unwritten) =>
  ManagerLog.use((log) => log.put(project, request, entry));
export const logClaim = (project: string, asker: string, asks: ReadonlyArray<ClaimAsk>) =>
  ManagerLog.use((log) => log.claim(project, asker, asks));
export const logRecord = (
  project: string,
  request: string,
  asker: string,
  result: ActResult,
  entry: Unwritten | null,
) => ManagerLog.use((log) => log.record(project, request, asker, result, entry));
export const logRelease = (project: string, asker: string, requests: ReadonlyArray<string>) =>
  ManagerLog.use((log) => log.release(project, asker, requests));
export const logPage = (project: string, before?: string, limit = LOG_PAGE) =>
  ManagerLog.use((log) => log.page(project, before, Math.max(1, Math.min(limit, 100))));
export const logEntry = (project: string, id: string) =>
  ManagerLog.use((log) => log.entry(project, id));
export const logReplace = (project: string, entry: ManagerLogEntry) =>
  ManagerLog.use((log) => log.replace(project, entry));
export const logPendingUndo = (project: string, entry: string) =>
  ManagerLog.use((log) => log.pendingUndo(project, entry));
export const logKeepPendingUndo = (project: string, entry: string, undone: ManagerUndone) =>
  ManagerLog.use((log) => log.keepPendingUndo(project, entry, undone));
export const logClearPendingUndo = (project: string, entry: string, persisted: boolean) =>
  ManagerLog.use((log) => log.clearPendingUndo(project, entry, persisted));
export const logMarkers = ManagerLog.use((log) => log.markers);

const undoLocks = new Map<string, Semaphore.Semaphore>();
// WARNING: one undo at a time per Project, so two asked together apply it once.
export const undoLock = (project: string) => {
  let lock = undoLocks.get(project);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    undoLocks.set(project, lock);
  }
  return lock;
};

export const inverseOf = (
  action: Action,
  outcome: ExecutionResult,
  manager: ProjectRef,
  request: string,
) => {
  if (outcome.state !== "applied" || outcome.unchanged === true) {
    return undefined;
  }
  const inverse = (label: string, undone: Action, expect?: string) => ({
    label,
    action: undone,
    ...(expect !== undefined && { expect }),
  });
  const before = "before" in action && action.before !== undefined ? { before: action.before } : {};
  const schedule = (
    kind: "schedule_remove" | "schedule_pause" | "schedule_resume",
    named: { readonly name: string; readonly machine?: string | undefined },
  ) => {
    const undone: Action | undefined =
      outcome.mark === undefined
        ? undefined
        : {
            kind,
            name: named.name,
            ...(named.machine !== undefined && { machine: named.machine }),
            added: outcome.mark,
            ...(kind !== "schedule_remove" && { toggled: request }),
          };
    return undone;
  };
  switch (action.kind) {
    case "start":
    case "take_offer":
    case "followup":
      return outcome.run === undefined || ("run" in action && outcome.run === action.run)
        ? undefined
        : inverse("Stop the Run", { kind: "stop", run: outcome.run });
    case "stop":
      return inverse("Resume it", { kind: "resume", run: action.run }, request);
    case "hold":
      return inverse("Lift the hold", { kind: "release", run: action.run, ...before }, request);
    case "release":
      return inverse("Hold it again", { kind: "hold", run: action.run, ...before }, request);
    case "task_file": {
      const moved = Arr.filter(outcome.filed ?? [], (one) => one.result === "filed");
      const tasks = Arr.dedupe(Arr.map(moved, (one) => one.task));
      const filings = Arr.flatMap(tasks, (task) => {
        const mine = Arr.filter(moved, (one) => one.task === task);
        const first = mine[0];
        const last = mine.at(-1);
        if (first === undefined || last === undefined) {
          return [];
        }
        const was = first.was === undefined ? manager : first.was;
        if (sameProject(was, last.membership.project)) {
          return [];
        }
        return [
          {
            task,
            ...(was !== null && { project: was }),
            expected: last.membership.seq,
          },
        ];
      });
      return filings.length === 0
        ? undefined
        : inverse("File it back", { kind: "task_file", filings });
    }
    case "schedule_add": {
      const undone = schedule("schedule_remove", action);
      return undone === undefined ? undefined : inverse("Remove the Schedule", undone);
    }
    case "schedule_pause": {
      const undone = schedule("schedule_resume", action);
      return undone === undefined ? undefined : inverse("Resume the Schedule", undone);
    }
    case "schedule_resume": {
      const undone = schedule("schedule_pause", action);
      return undone === undefined ? undefined : inverse("Pause it again", undone);
    }
    case "project_star":
      return inverse(
        "Unstar it",
        { kind: "project_unstar", project: action.project },
        outcome.mark,
      );
    case "project_unstar":
      return inverse(
        "Star it again",
        { kind: "project_star", project: action.project },
        outcome.mark,
      );
    default:
      return undefined;
  }
};

export const NO_REASON = "No reason given";

const DETAIL = 200;
const encodeDetail = Schema.encodeOption(Schema.fromJsonString(Schema.Json));
const detailOf = (value: Schema.Json) => Option.getOrElse(encodeDetail(value), () => "");
const actDetails = (act: ManagerLogEntry["act"]) => {
  if (act === undefined) {
    return "";
  }
  const { kind: _kind, ...rest } = act;
  const shown = Arr.map(Rec.toEntries(rest), ([key, value]) => {
    const said = detailOf(value);
    return `${key}: ${said.length > DETAIL ? `${Str.slice(0, DETAIL)(said)}…` : said}`;
  });
  return Arr.join(shown, "; ");
};

export const entryLines = (project: string, entry: ManagerLogEntry) => {
  const act = entry.title ?? entry.act?.kind ?? entry.kind;
  const facts = [
    entry.at,
    ...(entry.by === undefined ? [] : [`by ${entry.by}`]),
    entry.grant === undefined ? act : `${act} (${entry.grant} grant)`,
    ...(entry.task === undefined ? [] : [`task ${entry.task}`]),
    ...(entry.run === undefined ? [] : [`run ${entry.run}`]),
    ...(entry.receipt === undefined
      ? []
      : [
          `${entry.receipt.state}${entry.receipt.note === "" ? "" : `: ${entry.receipt.note}`}${entry.receipt.sha === undefined ? "" : ` · sha ${entry.receipt.sha}`}${entry.receipt.head === undefined ? "" : ` · head ${entry.receipt.head}`} (request ${entry.receipt.request})`,
        ]),
  ];
  const escalation = entry.escalation;
  const answer = escalation?.answered;
  const undo =
    entry.undone !== undefined
      ? `Undone by ${entry.undone.by} at ${entry.undone.at}: ${entry.undone.receipt.note}`
      : entry.undo !== undefined
        ? `undo: ${entry.undo.label}, with manager_undo {"project": "${project}", "entry": "${entry.id}"}`
        : "Cannot be undone: it already happened";
  const asked = actDetails(entry.act);
  return [
    `- ${entry.id} · ${Arr.join(facts, " · ")}`,
    ...(asked === "" ? [] : [`  asked: ${asked}`]),
    `  why: ${entry.why ?? NO_REASON}${entry.evidence.length === 0 ? "" : `; evidence: ${Arr.join(entry.evidence, ", ")}`}`,
    ...(escalation === undefined
      ? [`  ${undo}`]
      : [
          `  ${answer === undefined ? "Open Escalation" : "Answered Escalation"} ${escalation.proposal}: ${escalation.question}`,
          ...Arr.map(escalation.options, optionLine),
          answer === undefined
            ? `  hash: ${escalation.hash}`
            : `  ${answer.by}: ${answer.option ?? "Declined"}${answer.words === undefined ? "" : ` — ${answer.words}`}`,
        ]),
  ];
};

export const logText = (project: string, page: ManagerLogPage) => {
  const left = page.older ?? 0;
  return Arr.join(
    [
      `Manager log: ${page.count} entr${page.count === 1 ? "y" : "ies"}, newest first.`,
      ...Arr.flatMap(page.entries, (entry) => entryLines(project, entry)),
      ...(page.next === undefined
        ? []
        : [`(${left} older entries not shown; read on with log_before "${page.next}")`]),
    ],
    "\n",
  );
};
