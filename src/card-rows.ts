import * as Arr from "effect/Array";
import { Context, Effect, Layer, Option, Result, Schema, flow } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TaskView } from "./board-model";
import type { KeptCard, KeptCards } from "./board";
import { reviveCards } from "./archive";

export interface CardRow {
  readonly task: string;
  readonly view: TaskView;
  // WARNING: by content, so it holds across a host restart.
  readonly digest: string;
  readonly due: number;
  readonly at: number;
}

export interface Archived {
  readonly archived: number | null;
  readonly revived: number | null;
}

const ViewJson = Schema.fromJsonString(TaskView);
const encodeView = flow(Schema.encodeResult(ViewJson), Result.getOrThrow);
const decodeView = Schema.decodeUnknownOption(ViewJson);

interface Stored {
  readonly task: string;
  readonly view: string | null;
  readonly digest: string;
  readonly due: number | null;
  readonly at: number;
}

export interface CardRowsApi {
  // WARNING: a row whose view no longer decodes is left out.
  readonly all: Effect.Effect<ReadonlyArray<CardRow>>;
  // WARNING: an archived card's row goes in the transaction that records it archived.
  readonly write: (
    put: ReadonlyArray<CardRow>,
    drop: ReadonlyArray<string>,
    archive?: ReadonlyArray<{ readonly task: string; readonly at: number }>,
  ) => Effect.Effect<void>;
  readonly archive: Effect.Effect<ReadonlyMap<string, Archived>>;
  readonly revive: (cards: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly forget: (cards: ReadonlyArray<string>) => Effect.Effect<void>;
}

export class CardRows extends Context.Service<CardRows, CardRowsApi>()("collie/CardRows") {}

export const cardRowsLayer = Layer.effect(CardRows)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      all: sql<Stored>`SELECT task, view, digest, due, at FROM collie_cards`.pipe(
        Effect.map(
          Arr.flatMap((row) => {
            const view = row.view === null ? Option.none() : decodeView(row.view);
            const returned: ReadonlyArray<CardRow> = Option.isNone(view)
              ? []
              : [
                  {
                    task: row.task,
                    view: view.value,
                    digest: row.digest,
                    due: row.due ?? Infinity,
                    at: row.at,
                  },
                ];
            return returned;
          }),
        ),
        Effect.orDie,
      ),
      write: (put, drop, archive = []) =>
        put.length === 0 && drop.length === 0 && archive.length === 0
          ? Effect.void
          : sql
              .withTransaction(
                Effect.gen(function* () {
                  for (const row of put) {
                    yield* sql`
                      INSERT INTO collie_cards (task, view, digest, due, at)
                      VALUES (${row.task}, ${encodeView(row.view)},
                        ${row.digest}, ${Number.isFinite(row.due) ? row.due : null}, ${row.at})
                      ON CONFLICT (task) DO UPDATE SET view = excluded.view,
                        digest = excluded.digest, due = excluded.due, at = excluded.at
                    `;
                  }
                  for (const one of archive) {
                    yield* sql`
                      INSERT INTO collie_archive (task, archived_at) VALUES (${one.task}, ${one.at})
                      ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at
                    `;
                  }
                  const gone = [...drop, ...Arr.map(archive, (one) => one.task)];
                  for (const chunk of Arr.chunksOf(gone, 500)) {
                    yield* sql`DELETE FROM collie_cards WHERE task IN ${sql.in(chunk)}`;
                  }
                }),
              )
              .pipe(Effect.orDie),
      archive: sql<{
        readonly task: string;
        readonly archived_at: number | null;
        readonly revived_at: number | null;
      }>`SELECT task, archived_at, revived_at FROM collie_archive`.pipe(
        Effect.map(
          (rows) =>
            new Map(
              Arr.map(rows, (row) => [
                row.task,
                { archived: row.archived_at, revived: row.revived_at },
              ]),
            ),
        ),
        Effect.orDie,
      ),
      revive: (cards) =>
        reviveCards(cards).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
      forget: (cards) =>
        cards.length === 0
          ? Effect.void
          : sql`DELETE FROM collie_archive WHERE task IN ${sql.in(cards)}`.pipe(
              Effect.asVoid,
              Effect.orDie,
            ),
    } satisfies CardRowsApi;
  }),
);

// WARNING: kept so a pass writes only the cards that moved.
export type Written = Map<string, { readonly view: TaskView; readonly kept: KeptCard }>;

// WARNING: a card its pass folded is archived here, and dropped from the kept cards so it is never derived again.
export const cardWrites = (
  cards: KeptCards,
  written: Written,
  views: ReadonlyArray<TaskView>,
  at: number,
) => {
  const shown = new Map(Arr.map(views, (view) => [view.id, view] as const));
  const put: Array<CardRow> = [];
  const archive: Array<{ readonly task: string; readonly at: number }> = [];
  for (const [task, kept] of cards.kept) {
    if (kept.unconfirmed === true) {
      continue;
    }
    if (kept.view === null) {
      archive.push({ task, at });
      cards.kept.delete(task);
      written.delete(task);
      continue;
    }
    const view = shown.get(task);
    const was = written.get(task);
    if (
      view === undefined ||
      (was !== undefined &&
        was.view === view &&
        was.kept.digest === kept.digest &&
        was.kept.due === kept.due)
    ) {
      continue;
    }
    written.set(task, { view, kept });
    put.push({ task, view, digest: kept.digest, due: kept.due, at });
  }
  const drop = Arr.filter([...written.keys()], (task) => !cards.kept.has(task));
  for (const task of drop) {
    written.delete(task);
  }
  return { put, drop, archive };
};
