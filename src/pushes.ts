import * as Str from "effect/String";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { appendRunJournal, readRunJournal, runJournal } from "./journal";
import { PUSHES_MIGRATION_ID } from "./run-records";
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

export const PUSHES = "pushes.jsonl";

export const recordPush = (runDir: string, line: Push) =>
  appendRunJournal(runJournal(runDir, PUSHES), PushJson, line);

export const readPushes = (runDir: string) => readRunJournal(runJournal(runDir, PUSHES), PushJson);

// WARNING: the push journal began when its migration ran; SQLite stamps that row in UTC without a zone.
export const journalBegan = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly created_at: string }>`
    SELECT created_at FROM collie_migrations WHERE migration_id = ${PUSHES_MIGRATION_ID}
  `;
  return row === undefined ? null : epochMs(`${Str.replace(" ", "T")(row.created_at)}Z`);
}).pipe(Effect.orDie);
