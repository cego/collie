import * as Arr from "effect/Array";
import { Clock, Effect } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

// WARNING: invalidated whenever a card is archived or revived, so whatever holds only Live Runs reads them again.
export const ARCHIVE = ["collie/archive"];

export const archiveFlipped = Effect.flatMap(
  Effect.serviceOption(Reactivity.Reactivity),
  (reactivity) => (reactivity._tag === "Some" ? reactivity.value.invalidate(ARCHIVE) : Effect.void),
);

// WARNING: a card is a Task's, or a lone Run's when it has no Task, so a Run names its card by COALESCE(task, run).
// WARNING: `moved` takes the next of a counter no row owns, on every write about a card, so a pass that read before one never archives over it.
const moveCards = (cards: ReadonlyArray<string>, revive: boolean) =>
  Effect.gen(function* () {
    if (cards.length === 0) {
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const at = yield* Clock.currentTimeMillis;
    const archived = revive
      ? yield* sql`SELECT task FROM collie_archive WHERE archived_at IS NOT NULL AND task IN ${sql.in(cards)}`
      : [];
    yield* sql`UPDATE collie_archive_moves SET n = n + 1`;
    for (const card of cards) {
      yield* revive
        ? // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside caller's sql.withTransaction.
          sql`
            INSERT INTO collie_archive (task, moved) VALUES (${card}, (SELECT n FROM collie_archive_moves))
            ON CONFLICT (task) DO UPDATE SET archived_at = NULL, moved = excluded.moved,
              revived_at = CASE WHEN archived_at IS NULL THEN revived_at ELSE ${at} END
          `
        : // oxlint-disable-next-line collie/no-n-plus-one-query -- Executed inside caller's sql.withTransaction.
          sql`
            INSERT INTO collie_archive (task, moved) VALUES (${card}, (SELECT n FROM collie_archive_moves))
            ON CONFLICT (task) DO UPDATE SET moved = excluded.moved
          `;
    }
    if (archived.length > 0) {
      yield* archiveFlipped;
    }
  });

export const reviveCards = (cards: ReadonlyArray<string>) => moveCards(cards, true);

const cardsOf = (runs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (runs.length === 0) {
      return [];
    }
    const sql = yield* SqlClient.SqlClient;
    const cards = yield* sql<{ readonly card: string }>`
      SELECT DISTINCT COALESCE(task, run) AS card FROM collie_runs WHERE run IN ${sql.in(runs)}
    `;
    return Arr.map(cards, (row) => row.card);
  });

export const reviveCardsOf = (runs: ReadonlyArray<string>) =>
  Effect.flatMap(cardsOf(runs), (cards) => moveCards(cards, true));

export const touchCardsOf = (runs: ReadonlyArray<string>) =>
  Effect.flatMap(cardsOf(runs), (cards) => moveCards(cards, false));

// WARNING: a Run's end is its final card, else its last step line; steering and launches move its activity after it ended.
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
  yield* sql`CREATE TABLE IF NOT EXISTS collie_forgotten_tasks (task TEXT PRIMARY KEY) WITHOUT ROWID`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS collie_archive_moves (
      one INTEGER PRIMARY KEY CHECK (one = 1),
      n INTEGER NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO collie_archive_moves (one, n)
    VALUES (1, (SELECT coalesce(max(moved), 0) FROM collie_archive))
  `;
  const hasCardLatest = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'collie_run_card_latest'
  `.pipe(Effect.map((rows) => rows.length > 0));
  // oxlint-disable-next-line collie/no-json-extract-in-where -- One-time migration backfilling historical archive timestamps.
  const lineCardAt = sql`
    (
      SELECT max(CAST(round((julianday(json_extract(cards.line, '$.at')) - 2440587.5) * 86400000) AS INTEGER))
      FROM collie_run_lines cards
      WHERE cards.run = runs.run AND cards.journal = 'steering/cards.jsonl'
        AND json_valid(cards.line) AND json_extract(cards.line, '$.kind') = 'final'
    )
  `;
  const finalCardAt = hasCardLatest
    ? sql`
        COALESCE(
          (
            SELECT CAST(round((julianday(final_at) - 2440587.5) * 86400000) AS INTEGER)
            FROM collie_run_card_latest
            WHERE run = runs.run AND final_at IS NOT NULL
          ),
          ${lineCardAt}
        )
      `
    : lineCardAt;
  yield* sql`
    INSERT INTO collie_archive (task, archived_at)
    SELECT card.task, COALESCE((
      SELECT max(COALESCE(
        ${finalCardAt},
        (
          SELECT max(CAST(round((julianday(json_extract(steps.line, '$.at')) - 2440587.5) * 86400000) AS INTEGER))
          FROM collie_run_lines steps
          WHERE steps.run = runs.run AND steps.journal = 'steps.jsonl' AND json_valid(steps.line)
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
