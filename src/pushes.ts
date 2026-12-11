import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Option, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { appendRunJournal, readRunJournal, runJournal } from "./journal";
import { PUSHES_JOURNAL, PUSHES_MIGRATION_ID, RunRecords } from "./run-records";
import { epochMs } from "./time";

export const Push = Schema.Struct({
  at: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  mr: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  opened: Schema.Boolean,
});
export type Push = typeof Push.Type;

const PushJson = Schema.fromJsonString(Push);

export const PUSHES = PUSHES_JOURNAL;

// WARNING: appending a line that names a merge request also records it as a `push` row in collie_run_mrs, in one transaction.
export const recordPush = (runDir: string, line: Push) =>
  appendRunJournal(runJournal(runDir, PUSHES), PushJson, line);

export const readPushes = (runDir: string) => readRunJournal(runJournal(runDir, PUSHES), PushJson);

const decodePush = Schema.decodeUnknownOption(PushJson);

export const lastPushOf = (runs: ReadonlyArray<string>, branch: string) =>
  Effect.gen(function* () {
    const byRun = yield* (yield* RunRecords).linesOf(runs, PUSHES);
    let newest: Push | undefined;
    for (const lines of byRun.values()) {
      for (const line of lines) {
        const push = Option.getOrUndefined(decodePush(line));
        if (push?.branch === branch && (newest === undefined || push.at > newest.at)) {
          newest = push;
        }
      }
    }
    return newest?.head ?? null;
  });

const NOBODY: ReadonlyMap<string, ReadonlySet<string>> = new Map();

// WARNING: which merge requests each Run pushed to, read from collie_run_mrs in one statement.
export const pushedBy = (runs: ReadonlyArray<string>) =>
  runs.length === 0
    ? Effect.succeed(NOBODY)
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly run: string; readonly mr: string }>`
          SELECT run, mr FROM collie_run_mrs WHERE run IN ${sql.in(Arr.dedupe(runs))} AND source = 'push'
        `;
        const byRun = new Map<string, Set<string>>();
        for (const row of rows) {
          const mrs = byRun.get(row.run) ?? new Set<string>();
          mrs.add(row.mr);
          byRun.set(row.run, mrs);
        }
        const read: ReadonlyMap<string, ReadonlySet<string>> = byRun;
        return read;
      }).pipe(Effect.orDie);

// WARNING: the push journal began when its migration ran; SQLite stamps that row in UTC without a zone.
export const journalBegan = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly created_at: string }>`
    SELECT created_at FROM collie_migrations WHERE migration_id = ${PUSHES_MIGRATION_ID}
  `;
  return row === undefined ? null : epochMs(`${Str.replace(" ", "T")(row.created_at)}Z`);
}).pipe(Effect.orDie);
