import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Option, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { appendRunJournal, runJournal } from "./journal";
import { Push, PUSHES_JOURNAL, PUSHES_MIGRATION_ID, RunRecords } from "./run-records";
import { epochMs } from "./time";

const PushJson = Schema.fromJsonString(Push);

export const PUSHES = PUSHES_JOURNAL;

export { Push };

// WARNING: appending a line also records it as the Run's latest push, and in collie_run_mr_pushes and as a `push` row in collie_run_mrs when it names a merge request, in one transaction.
export const recordPush = (runDir: string, line: Push) =>
  appendRunJournal(runJournal(runDir, PUSHES), PushJson, line);

const NO_PUSHES: ReadonlyMap<string, ReadonlyArray<Push>> = new Map();

// WARNING: each Run's pushes to a merge request and its latest push, in one statement that reads no branch-only history.
export const pushesOf = (runs: ReadonlyArray<string>) =>
  runs.length === 0
    ? Effect.succeed(NO_PUSHES)
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          readonly run: string;
          readonly seq: number;
          readonly at: string;
          readonly branch: string;
          readonly head: string;
          readonly mr: string | null;
          readonly url: string | null;
          readonly opened: number;
        }>`
          SELECT run, seq, at, branch, head, mr, url, opened FROM collie_run_mr_pushes
          WHERE run IN ${sql.in(Arr.dedupe(runs))}
          UNION
          SELECT run, seq, at, branch, head, mr, url, opened FROM collie_run_push_latest
          WHERE run IN ${sql.in(Arr.dedupe(runs))}
          ORDER BY run, seq
        `;
        const byRun = new Map<string, Array<Push>>();
        for (const { run, seq: _seq, opened, ...push } of rows) {
          const lines = byRun.get(run) ?? [];
          lines.push({ ...push, opened: opened === 1 });
          byRun.set(run, lines);
        }
        const read: ReadonlyMap<string, ReadonlyArray<Push>> = byRun;
        return read;
      }).pipe(Effect.orDie);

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
