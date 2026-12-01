import * as Arr from "effect/Array";
import { Clock, Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";

// WARNING: a card is a Task's, or a lone Run's when it has no Task, so a Run names its card by COALESCE(task, run).
export const reviveCards = (cards: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (cards.length === 0) {
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const at = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE collie_archive SET archived_at = NULL, revived_at = ${at}
      WHERE archived_at IS NOT NULL AND task IN ${sql.in(cards)}
    `;
  });

export const reviveCardsOf = (runs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (runs.length === 0) {
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const cards = yield* sql<{ readonly card: string }>`
      SELECT DISTINCT COALESCE(task, run) AS card FROM collie_runs WHERE run IN ${sql.in(runs)}
    `;
    yield* reviveCards(Arr.map(cards, (row) => row.card));
  });

export const archiveMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_archive (
      task TEXT PRIMARY KEY,
      archived_at INTEGER,
      revived_at INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO collie_archive (task, archived_at)
    SELECT card.task, COALESCE((
      SELECT max(COALESCE(activity.at, CAST(strftime('%s', runs.admitted) AS INTEGER) * 1000))
      FROM collie_runs runs LEFT JOIN collie_run_activity activity ON activity.run = runs.run
      WHERE COALESCE(runs.task, runs.run) = card.task
    ), card.at)
    FROM collie_cards card WHERE card.view IS NULL
    ON CONFLICT (task) DO NOTHING
  `;
  yield* sql`DELETE FROM collie_cards WHERE view IS NULL`;
});
