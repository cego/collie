import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Clock, Context, Effect, Layer, Option, Result, Schema, Semaphore, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { LANDED_STATES, TaskView, mrWords, readMrRef } from "./board-model";
import type { KeptCard, KeptCards } from "./board";
import { archiveFlipped, reviveCards } from "./archive";

export interface CardRow {
  readonly task: string;
  readonly view: TaskView;
  // WARNING: by content, so it holds across a host restart.
  readonly digest: string;
  readonly due: number;
  readonly at: number;
}

export interface Archiving {
  readonly task: string;
  readonly at: number;
  // WARNING: a pass gives the `moved` it read before its facts; without it the card is archived whatever moved since.
  readonly moved?: number;
  // WARNING: checked at the write, so an agent turning after eligibility was read still stops the archive.
  readonly turns?: number;
  readonly by?: "hand";
}

export interface Archived {
  readonly archived: number | null;
  readonly revived: number | null;
}

const ViewJson = Schema.fromJsonString(TaskView);

// WARNING: the order is the precedence ADR-draft-a-done-task-is-archived-by-hand-or-by-its-age D4 gives.
const endingOf = (view: TaskView) => {
  const mrs = view.mrs ?? [];
  const states = [view.mrState, ...Arr.map(mrs, (one) => one.state)];
  const settled = (kind: "merged" | "abandoned" | "superseded") =>
    Arr.some(mrs, (one) => one.settled === kind) || Str.startsWith(kind)(view.disposition ?? "");
  const ending = states.includes("in-prod")
    ? "released"
    : Arr.some(states, (state) => state !== null && LANDED_STATES.has(state)) || settled("merged")
      ? "merged"
      : settled("superseded")
        ? "superseded"
        : settled("abandoned")
          ? "abandoned"
          : view.state === "stopped"
            ? "stopped"
            : "finished";
  const ref = view.mr === null ? null : readMrRef(view.mr);
  return {
    ending,
    mergedInto: ending === "merged" ? (view.target ?? null) : null,
    mr: Option.getOrElse(
      Option.map(
        Arr.findFirst(mrs, (one) => one.mr === view.mr),
        (one) => one.short,
      ),
      () => (ref === null ? view.mr : mrWords(ref).short),
    ),
  };
};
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
    archive?: ReadonlyArray<Archiving>,
    drew?: number,
    turns?: number,
  ) => Effect.Effect<void>;
  readonly viewOf: (task: string) => Effect.Effect<TaskView | undefined>;
  // WARNING: the `moved` the last pass read before its facts; archiving with it loses to any steer or admission since that pass.
  readonly drawn: Effect.Effect<{ readonly moved: number; readonly turns: number } | null>;
  // WARNING: an agent's status is drawn, never written, so only this tells an archive the card it checked is stale.
  readonly agentTurned: Effect.Effect<void>;
  readonly agentTurns: Effect.Effect<number>;
  readonly archive: Effect.Effect<ReadonlyMap<string, Archived>>;
  readonly archiveOf: (
    cards: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Archived>>;
  // WARNING: read before a pass reads its facts; an archive written with it loses to any revival since.
  readonly moved: Effect.Effect<number>;
  readonly revive: (cards: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly forget: (cards: ReadonlyArray<string>) => Effect.Effect<void>;
}

export class CardRows extends Context.Service<CardRows, CardRowsApi>()("collie/CardRows") {}

export const cardRowsLayer = Layer.effect(CardRows)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = Option.getOrUndefined(yield* Effect.serviceOption(Reactivity.Reactivity));
    const withReactivity = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      reactivity === undefined
        ? effect
        : Effect.provideService(effect, Reactivity.Reactivity, reactivity);
    let turned = 0;
    // WARNING: a turn and a card write never interleave, so an archive's roster check holds until its INSERT.
    const turning = yield* Semaphore.make(1);
    let drawn: { readonly moved: number; readonly turns: number } | null = null;
    const drew = (moved: number | undefined, turns: number | undefined) =>
      Effect.sync(() => {
        if (moved !== undefined) {
          drawn = { moved, turns: turns ?? turned };
        }
      });
    return {
      drawn: Effect.sync(() => drawn),
      agentTurned: turning.withPermits(1)(
        Effect.sync(() => {
          turned++;
        }),
      ),
      agentTurns: Effect.sync(() => turned),
      viewOf: (task) =>
        sql<{
          readonly view: string | null;
        }>`SELECT view FROM collie_cards WHERE task = ${task}`.pipe(
          Effect.map(([row]) =>
            row?.view == null ? undefined : Option.getOrUndefined(decodeView(row.view)),
          ),
          Effect.orDie,
        ),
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
      write: (put, drop, archive = [], moved, turns) =>
        put.length === 0 && drop.length === 0 && archive.length === 0
          ? drew(moved, turns)
          : turning
              .withPermits(1)(
                sql.withTransaction(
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
                    const archiving = Arr.filter(
                      archive,
                      (one) => one.turns === undefined || one.turns === turned,
                    );
                    const lastViews = new Map<string, string | null>();
                    for (const chunk of Arr.chunksOf(
                      Arr.map(archiving, (one) => one.task),
                      500,
                    )) {
                      const rows = yield* sql<{
                        readonly task: string;
                        readonly view: string | null;
                      }>`SELECT task, view FROM collie_cards WHERE task IN ${sql.in(chunk)}`;
                      for (const row of rows) {
                        lastViews.set(row.task, row.view);
                      }
                    }
                    for (const one of archiving) {
                      const ended = Option.map(
                        Option.flatMap(Option.fromNullishOr(lastViews.get(one.task)), decodeView),
                        endingOf,
                      );
                      yield* sql`
                      INSERT INTO collie_archive (task, archived_at, ending, mr, archived_by,
                        merged_into, merged_into_shared)
                      VALUES (${one.task}, ${one.at}, ${Option.getOrNull(Option.map(ended, (end) => end.ending))},
                        ${Option.getOrNull(Option.flatMapNullishOr(ended, (end) => end.mr))}, ${one.by ?? "age"},
                        ${Option.getOrNull(Option.flatMapNullishOr(ended, (end) => end.mergedInto?.branch))},
                        ${Option.getOrNull(Option.flatMapNullishOr(ended, (end) => end.mergedInto?.shared))})
                      ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at,
                        ending = excluded.ending, mr = excluded.mr, archived_by = excluded.archived_by,
                        merged_into = excluded.merged_into, merged_into_shared = excluded.merged_into_shared
                      WHERE collie_archive.archived_at IS NULL AND (${one.moved ?? null} IS NULL
                        OR coalesce(collie_archive.moved, 0) <= ${one.moved ?? null})
                    `;
                    }
                    for (const chunk of Arr.chunksOf(drop, 500)) {
                      yield* sql`DELETE FROM collie_cards WHERE task IN ${sql.in(chunk)}`;
                    }
                    for (const chunk of Arr.chunksOf(
                      Arr.map(archive, (one) => one.task),
                      500,
                    )) {
                      yield* sql`
                      DELETE FROM collie_cards WHERE task IN (
                        SELECT task FROM collie_archive
                        WHERE archived_at IS NOT NULL AND task IN ${sql.in(chunk)}
                      )
                    `;
                    }
                  }),
                ),
              )
              .pipe(
                Effect.andThen(archive.length === 0 ? Effect.void : withReactivity(archiveFlipped)),
                Effect.orDie,
                Effect.andThen(drew(moved, turns)),
              ),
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
      archiveOf: (cards) =>
        Effect.map(
          Effect.forEach(
            Arr.chunksOf(cards, 500),
            (chunk) =>
              sql<{
                readonly task: string;
                readonly archived_at: number | null;
                readonly revived_at: number | null;
              }>`SELECT task, archived_at, revived_at FROM collie_archive WHERE task IN ${sql.in(chunk)}`,
          ),
          (chunks) =>
            new Map(
              Arr.map(Arr.flatten(chunks), (row) => [
                row.task,
                { archived: row.archived_at, revived: row.revived_at },
              ]),
            ),
        ).pipe(Effect.orDie),
      moved: sql<{
        readonly moved: number | null;
      }>`SELECT n AS moved FROM collie_archive_moves`.pipe(
        Effect.map((rows) => rows[0]?.moved ?? 0),
        Effect.orDie,
      ),
      revive: (cards) =>
        reviveCards(cards).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          withReactivity,
          Effect.orDie,
        ),
      forget: (cards) =>
        cards.length === 0
          ? Effect.void
          : sql`DELETE FROM collie_archive WHERE task IN ${sql.in(cards)}`.pipe(
              Effect.andThen(withReactivity(archiveFlipped)),
              Effect.orDie,
            ),
    } satisfies CardRowsApi;
  }),
);

// WARNING: kept so a pass writes only the cards that moved.
export type Written = Map<string, { readonly view: TaskView; readonly kept: KeptCard }>;

export const writeCards =
  (cards: KeptCards, written: Written) =>
  (views: ReadonlyArray<TaskView>, moved: number, turns?: number) =>
    Effect.gen(function* () {
      const { put, drop, archive } = cardWrites(
        cards,
        written,
        views,
        yield* Clock.currentTimeMillis,
        moved,
        turns,
      );
      yield* CardRows.use((rows) => rows.write(put, drop, archive, moved, turns));
    });

export const cardWrites = (
  cards: KeptCards,
  written: Written,
  views: ReadonlyArray<TaskView>,
  at: number,
  moved: number,
  turns?: number,
) => {
  const shown = new Map(Arr.map(views, (view) => [view.id, view] as const));
  const put: Array<CardRow> = [];
  const archive: Array<Archiving> = [];
  for (const [task, kept] of cards.kept) {
    if (kept.unconfirmed === true) {
      continue;
    }
    if (kept.view === null) {
      archive.push(turns === undefined ? { task, at, moved } : { task, at, moved, turns });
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
