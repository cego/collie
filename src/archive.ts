import * as Arr from "effect/Array";
import { Clock, Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";

// WARNING: a card is a Task's, or a lone Run's when it has no Task, so a Run names its card by COALESCE(task, run).
// WARNING: `moved` counts every revival, Live cards' too, so a pass that read before one never archives over it.
export const reviveCards = (cards: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (cards.length === 0) {
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const at = yield* Clock.currentTimeMillis;
    for (const card of cards) {
      yield* sql`
        INSERT INTO collie_archive (task, moved)
        VALUES (${card}, (SELECT coalesce(max(moved), 0) + 1 FROM collie_archive))
        ON CONFLICT (task) DO UPDATE SET archived_at = NULL, moved = excluded.moved,
          revived_at = CASE WHEN archived_at IS NULL THEN revived_at ELSE ${at} END
      `;
    }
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

// WARNING: a Run's end is its last step line; steering and launches move its activity after it ended.
export const archiveMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_archive (
      task TEXT PRIMARY KEY,
      archived_at INTEGER,
      revived_at INTEGER,
      moved INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS collie_archive_moved ON collie_archive (moved)`;
  yield* sql`
    INSERT INTO collie_archive (task, archived_at)
    SELECT card.task, COALESCE((
      SELECT max(COALESCE(
        (
          SELECT max(CAST(round((julianday(json_extract(steps.line, '$.at')) - 2440587.5) * 86400000) AS INTEGER))
          FROM collie_run_lines steps WHERE steps.run = runs.run AND steps.journal = 'steps.jsonl'
        ),
        activity.at,
        CAST(round((julianday(runs.admitted) - 2440587.5) * 86400000) AS INTEGER)
      ))
      FROM collie_runs runs LEFT JOIN collie_run_activity activity ON activity.run = runs.run
      WHERE COALESCE(runs.task, runs.run) = card.task
    ), card.at)
    FROM collie_cards card WHERE card.view IS NULL
    ON CONFLICT (task) DO NOTHING
  `;
  yield* sql`DELETE FROM collie_cards WHERE view IS NULL`;
});
