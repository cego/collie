import * as Arr from "effect/Array";
import { Context, Effect, Layer, Option, Result, Schema, Semaphore, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { Action } from "./actions";
import { ManagerLogEntry } from "./board-model";
import type { ManagerLogMarker, ManagerLogPage } from "./board-model";
import type { ExecutionResult } from "./executors";
import type { ProjectRef } from "./project";

const EntryJson = Schema.fromJsonString(ManagerLogEntry);
const encode = flow(Schema.encodeResult(EntryJson), Result.getOrThrow);
const decode = Schema.decodeOption(EntryJson);

export const MANAGER_LOG = "collie/manager-log";
export const LOG_PAGE = 20;

const NOT_LOGGED: ReadonlySet<string> = new Set([
  "task_post",
  "commitment_open",
  "commitment_check",
  "commitment_close",
  "task_follow",
  "task_unfollow",
  "manager_undo",
]);
export const isLogged = (kind: string) => !NOT_LOGGED.has(kind);

const idOf = (seq: number) => `log-${seq}`;
const seqOf = (id: string) => {
  const found = /^log-(\d+)$/.exec(id);
  return found === null ? null : Number(found[1]);
};

type Unwritten = Omit<ManagerLogEntry, "id">;

export interface ManagerLogApi {
  readonly put: (
    project: string,
    request: string,
    entry: Unwritten,
  ) => Effect.Effect<ManagerLogEntry>;
  readonly page: (
    project: string,
    before: string | undefined,
    limit: number,
  ) => Effect.Effect<ManagerLogPage>;
  readonly entry: (project: string, id: string) => Effect.Effect<ManagerLogEntry | null>;
  readonly replace: (project: string, entry: ManagerLogEntry) => Effect.Effect<void>;
  readonly markers: Effect.Effect<ReadonlyMap<string, ManagerLogMarker>>;
}

export class ManagerLog extends Context.Service<ManagerLog, ManagerLogApi>()("collie/ManagerLog") {}

export const managerLogLayer = Layer.effect(ManagerLog)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const writes = yield* Semaphore.make(1);
    // WARNING: read once per host, then kept by the writes, so a board build reads no log.
    let markers: Map<string, ManagerLogMarker> | null = null;
    const markersNow = Effect.gen(function* () {
      if (markers === null) {
        const rows = yield* sql<{
          readonly project: string;
          readonly latest: number;
          readonly count: number;
        }>`
          SELECT project, max(seq) AS latest, count(*) AS count FROM collie_manager_log GROUP BY project
        `;
        markers = new Map(
          Arr.map(
            rows,
            (row) => [row.project, { latest: idOf(row.latest), count: row.count }] as const,
          ),
        );
      }
      return markers;
    });
    const recordAt = (project: string, seq: number) =>
      sql<{ readonly record: string }>`
        SELECT record FROM collie_manager_log WHERE seq = ${seq} AND project = ${project}
      `.pipe(
        Effect.map((rows) =>
          Option.getOrNull(Option.flatMap(Arr.head(rows), (row) => decode(row.record))),
        ),
      );
    return {
      put: (project, request, entry) =>
        writes
          .withPermits(1)(
            Effect.gen(function* () {
              const kept = Option.getOrUndefined(
                Arr.head(
                  yield* sql<{ readonly seq: number; readonly record: string }>`
                  SELECT seq, record FROM collie_manager_log WHERE project = ${project} AND request = ${request}
                `,
                ),
              );
              if (kept !== undefined) {
                const was = Option.getOrUndefined(decode(kept.record));
                const again: ManagerLogEntry = {
                  ...entry,
                  id: idOf(kept.seq),
                  at: was?.at ?? entry.at,
                  ...(was?.undone !== undefined && { undone: was.undone }),
                };
                yield* sql`UPDATE collie_manager_log SET record = ${encode(again)} WHERE seq = ${kept.seq}`;
                yield* reactivity.invalidate([MANAGER_LOG]);
                return again;
              }
              const [top] = yield* sql<{ readonly seq: number | null }>`
              SELECT max(seq) AS seq FROM collie_manager_log
            `;
              const seq = (top?.seq ?? 0) + 1;
              const written: ManagerLogEntry = { ...entry, id: idOf(seq) };
              const known = yield* markersNow;
              yield* sql`
              INSERT INTO collie_manager_log (seq, project, request, record)
              VALUES (${seq}, ${project}, ${request}, ${encode(written)})
            `;
              known.set(project, {
                latest: written.id,
                count: (known.get(project)?.count ?? 0) + 1,
              });
              yield* reactivity.invalidate([MANAGER_LOG]);
              return written;
            }),
          )
          .pipe(Effect.orDie),
      page: (project, before, limit) =>
        Effect.gen(function* () {
          const from = before === undefined ? null : seqOf(before);
          const rows = yield* sql<{ readonly seq: number; readonly record: string }>`
            SELECT seq, record FROM collie_manager_log
            WHERE project = ${project} AND seq < ${from ?? Number.MAX_SAFE_INTEGER}
            ORDER BY seq DESC LIMIT ${limit + 1}
          `;
          const [counted] = yield* sql<{ readonly count: number }>`
            SELECT count(*) AS count FROM collie_manager_log WHERE project = ${project}
          `;
          const shown = rows.slice(0, limit);
          const entries = Arr.flatMap(shown, (row) => Option.toArray(decode(row.record)));
          const last = shown.at(-1);
          const page: ManagerLogPage = {
            entries,
            count: counted?.count ?? 0,
            ...(rows.length > limit && last !== undefined && { next: idOf(last.seq) }),
          };
          return page;
        }).pipe(Effect.orDie),
      entry: (project, id) => {
        const seq = seqOf(id);
        return seq === null ? Effect.succeed(null) : recordAt(project, seq).pipe(Effect.orDie);
      },
      replace: (project, entry) =>
        writes
          .withPermits(1)(
            sql`
            UPDATE collie_manager_log SET record = ${encode(entry)}
            WHERE seq = ${seqOf(entry.id) ?? -1} AND project = ${project}
          `.pipe(Effect.andThen(reactivity.invalidate([MANAGER_LOG]))),
          )
          .pipe(Effect.orDie),
      markers: markersNow.pipe(Effect.orDie),
    } satisfies ManagerLogApi;
  }),
);

export const logPut = (project: string, request: string, entry: Unwritten) =>
  ManagerLog.use((log) => log.put(project, request, entry));
export const logPage = (project: string, before?: string, limit = LOG_PAGE) =>
  ManagerLog.use((log) => log.page(project, before, Math.max(1, Math.min(limit, 100))));
export const logEntry = (project: string, id: string) =>
  ManagerLog.use((log) => log.entry(project, id));
export const logReplace = (project: string, entry: ManagerLogEntry) =>
  ManagerLog.use((log) => log.replace(project, entry));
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

export const inverseOf = (action: Action, outcome: ExecutionResult, manager: ProjectRef) => {
  if (outcome.state !== "applied") {
    return undefined;
  }
  const inverse = (label: string, undone: Action) => ({ label, action: undone });
  switch (action.kind) {
    case "start":
    case "take_offer":
    case "followup":
      return outcome.run === undefined || ("run" in action && outcome.run === action.run)
        ? undefined
        : inverse("Stop the Run", { kind: "stop", run: outcome.run });
    case "stop":
      return inverse("Resume it", { kind: "resume", run: action.run });
    case "hold":
      return inverse("Lift the hold", { kind: "release", run: action.run });
    case "release":
      return inverse("Hold it again", { kind: "hold", run: action.run });
    case "task_file": {
      const moved = Arr.filter(outcome.filed ?? [], (one) => one.result === "filed");
      return moved.length === 0
        ? undefined
        : inverse("File it back", {
            kind: "task_file",
            filings: Arr.map(moved, (one) => ({
              task: one.task,
              project: manager,
              expected: one.membership.seq,
            })),
          });
    }
    case "schedule_add":
      return inverse("Remove the Schedule", {
        kind: "schedule_remove",
        name: action.name,
        ...(action.machine !== undefined && { machine: action.machine }),
      });
    case "schedule_pause":
      return inverse("Resume the Schedule", { ...action, kind: "schedule_resume" });
    case "schedule_resume":
      return inverse("Pause it again", { ...action, kind: "schedule_pause" });
    case "project_star":
      return inverse("Unstar it", { kind: "project_unstar", project: action.project });
    case "project_unstar":
      return inverse("Star it again", { kind: "project_star", project: action.project });
    default:
      return undefined;
  }
};

export const NO_REASON = "No reason given";

export const entryLines = (project: string, entry: ManagerLogEntry) => {
  const act = entry.act?.kind ?? entry.kind;
  const facts = [
    entry.at,
    entry.grant === undefined ? act : `${act} (${entry.grant} grant)`,
    ...(entry.task === undefined ? [] : [`task ${entry.task}`]),
    ...(entry.run === undefined ? [] : [`run ${entry.run}`]),
    ...(entry.receipt === undefined
      ? []
      : [
          `${entry.receipt.state}${entry.receipt.note === "" ? "" : `: ${entry.receipt.note}`} (request ${entry.receipt.request})`,
        ]),
  ];
  const undo =
    entry.undone !== undefined
      ? `Undone by ${entry.undone.by} at ${entry.undone.at}: ${entry.undone.receipt.note}`
      : entry.undo !== undefined
        ? `undo: ${entry.undo.label}, with manager_undo {"project": "${project}", "entry": "${entry.id}"}`
        : "Cannot be undone: it already happened";
  return [
    `- ${entry.id} · ${Arr.join(facts, " · ")}`,
    `  why: ${entry.why ?? NO_REASON}${entry.evidence.length === 0 ? "" : `; evidence: ${Arr.join(entry.evidence, ", ")}`}`,
    `  ${undo}`,
  ];
};

export const logText = (project: string, page: ManagerLogPage) => {
  const left = page.count - page.entries.length;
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
