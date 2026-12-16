import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  flow,
} from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { ForgeChecks, Mergeability } from "./board-model";
import { FactWrites, named } from "./store-writes";
import { MERGE_POLL_MS } from "./shipping";
import { epochMs } from "./time";

// WARNING: an older host's file, read once and left in place for a downgrade.
export const MR_STATES_FILE = "board/mr-states.json";

const StateSchema = Schema.Literals(["open", "merged", "closed", "on-stage", "in-prod"]);
export const MrEntry = Schema.Struct({
  fork: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(StateSchema),
  checks: Schema.optionalKey(ForgeChecks),
  head: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  mergeable: Schema.optionalKey(Mergeability),
  source: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  approvals: Schema.optionalKey(Schema.String),
  unresolved: Schema.optionalKey(Schema.Boolean),
  read: Schema.optionalKey(Schema.String),
  asked: Schema.optionalKey(Schema.String),
});
export type MrEntry = typeof MrEntry.Type;

const EntryJson = Schema.fromJsonString(MrEntry);
const encodeEntry = flow(Schema.encodeResult(EntryJson), Result.getOrThrow);
const decodeEntry = Schema.decodeUnknownOption(EntryJson);
const StatesJson = Schema.fromJsonString(Schema.Record(Schema.String, MrEntry));
// WARNING: the shape written before checks were kept, a bare state per merge request.
const OldStatesJson = Schema.fromJsonString(Schema.Record(Schema.String, StateSchema));

const failedRead = (entry: MrEntry) =>
  entry.asked !== undefined &&
  (entry.read === undefined || epochMs(entry.asked) > epochMs(entry.read));

const reading = ({ asked: _, read: _read, ...entry }: MrEntry) => encodeEntry(entry);

const freshRead = (entry: MrEntry, now: number) => {
  const at = epochMs(entry.read ?? "");
  return !failedRead(entry) && at <= now && now - at <= 2 * MERGE_POLL_MS;
};

const movedReading = (prior: MrEntry, next: MrEntry, now: number) =>
  failedRead(prior) !== failedRead(next) ||
  reading(prior) !== reading(next) ||
  (prior.read !== next.read && !(freshRead(prior, now) && freshRead(next, now)));

export const newerEntry = (known: MrEntry | undefined, incoming: MrEntry) => {
  const read = epochMs(known?.read ?? "") || -Infinity;
  const next = epochMs(incoming.read ?? "") || -Infinity;
  const kept = read > next ? known! : incoming;
  const asked =
    (epochMs(known?.asked ?? "") || 0) > (epochMs(incoming.asked ?? "") || 0)
      ? known?.asked
      : (incoming.asked ?? known?.asked);
  const returned: MrEntry = asked === undefined ? kept : { ...kept, asked };
  return returned;
};

export interface ForgeLogin {
  readonly login: string | null;
  readonly read: number;
}

export interface MergeRequestsApi {
  readonly entries: Effect.Effect<ReadonlyMap<string, MrEntry>>;
  readonly entriesOf: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, MrEntry>>;
  readonly merge: (entries: ReadonlyMap<string, MrEntry>) => Effect.Effect<void>;
  readonly login: (host: string) => Effect.Effect<ForgeLogin | null>;
  readonly putLogin: (host: string, login: ForgeLogin) => Effect.Effect<void>;
}

export class MergeRequests extends Context.Service<MergeRequests, MergeRequestsApi>()(
  "collie/MergeRequests",
) {}

export const MERGE_REQUESTS = "collie/merge-requests";

export const mergeRequestsLayer = Layer.effect(MergeRequests)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const toldFacts = Option.getOrUndefined(yield* Effect.serviceOption(FactWrites));
    const rows = sql<{ readonly id: string; readonly entry: string }>`
      SELECT id, entry FROM collie_merge_requests
    `;
    const decoded = (found: ReadonlyArray<{ readonly id: string; readonly entry: string }>) =>
      new Map(
        Arr.flatMap(found, (row) =>
          Option.match(decodeEntry(row.entry), {
            onNone: () => [],
            onSome: (entry) => [[row.id, entry] as const],
          }),
        ),
      );
    return {
      entries: rows.pipe(Effect.map(decoded), Effect.orDie),
      entriesOf: (ids) =>
        Effect.forEach(
          Arr.chunksOf(ids, 500),
          (chunk) => sql<{ readonly id: string; readonly entry: string }>`
            SELECT id, entry FROM collie_merge_requests WHERE id IN ${sql.in(chunk)}
          `,
        ).pipe(
          Effect.map((found) => decoded(Arr.flatten(found))),
          Effect.orDie,
        ),
      merge: (entries) =>
        entries.size === 0
          ? Effect.void
          : sql
              .withTransaction(
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  const ids = [...entries.keys()];
                  const known = new Map<string, MrEntry>();
                  for (const chunk of Arr.chunksOf(ids, 500)) {
                    for (const [id, entry] of decoded(
                      yield* sql<{ readonly id: string; readonly entry: string }>`
                        SELECT id, entry FROM collie_merge_requests WHERE id IN ${sql.in(chunk)}
                      `,
                    )) {
                      known.set(id, entry);
                    }
                  }
                  const moved: Array<string> = [];
                  let latestMerge: number | undefined;
                  for (const [id, entry] of entries) {
                    const prior = known.get(id);
                    const next = newerEntry(prior, entry);
                    const encoded = encodeEntry(next);
                    if (prior !== undefined && encodeEntry(prior) === encoded) {
                      continue;
                    }
                    yield* sql`
                      INSERT INTO collie_merge_requests (id, entry)
                      VALUES (${id}, ${encoded})
                      ON CONFLICT (id) DO UPDATE SET entry = excluded.entry
                    `;
                    if (prior === undefined || movedReading(prior, next, now)) {
                      moved.push(id);
                    } else if (next.state === "open" && prior.read !== next.read) {
                      // WARNING: a newer open answer can overturn a recorded merge even when its payload repeats.
                      latestMerge ??=
                        // oxlint-disable-next-line collie/no-n-plus-one-query, collie/no-json-extract-in-where -- Memoized once via ??= across the loop; replaced by projection in Wave 2.
                        (yield* sql<{ readonly at: number | null }>`
                        WITH live AS (
                          SELECT runs.run FROM collie_archive archive CROSS JOIN collie_runs runs
                          WHERE archive.archived_at IS NULL AND runs.task = archive.task
                          UNION ALL
                          SELECT runs.run FROM collie_archive archive CROSS JOIN collie_runs runs
                          WHERE archive.archived_at IS NULL AND runs.run = archive.task AND runs.task IS NULL
                        )
                        SELECT max(round(unixepoch(json_extract(line, '$.at'), 'subsec') * 1000)) AS at
                        FROM live CROSS JOIN collie_run_lines
                        WHERE collie_run_lines.run = live.run
                          AND journal = 'steering/disposition.jsonl' AND kind = 'merged'
                      `)[0]?.at ?? -Infinity;
                      if (latestMerge >= epochMs(prior.read ?? "")) {
                        moved.push(id);
                      }
                    }
                  }
                  return moved;
                }),
              )
              .pipe(
                Effect.flatMap((moved) =>
                  moved.length === 0
                    ? Effect.void
                    : Effect.andThen(
                        reactivity.invalidate([MERGE_REQUESTS]),
                        Effect.sync(() => toldFacts?.(Arr.map(moved, named.mr))),
                      ),
                ),
                Effect.orDie,
              ),
      login: (host) =>
        sql<{ readonly login: string | null; readonly read: number }>`
          SELECT login, read FROM collie_forge_logins WHERE host = ${host}
        `.pipe(
          Effect.map((found) => found[0] ?? null),
          Effect.orDie,
        ),
      putLogin: (host, { login, read }) =>
        sql`
          INSERT INTO collie_forge_logins (host, login, read) VALUES (${host}, ${login}, ${read})
          ON CONFLICT (host) DO UPDATE SET login = excluded.login, read = excluded.read
        `.pipe(Effect.orDie),
    } satisfies MergeRequestsApi;
  }),
);

export const importMrStates = Effect.fn("RecordsImport.mrStates")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const text = yield* fs
    .readFileString(path.join(stateDir, MR_STATES_FILE))
    .pipe(Effect.orElseSucceed(() => "{}"));
  const entries: Readonly<Record<string, MrEntry>> = Option.getOrElse(
    Option.orElse(Schema.decodeOption(StatesJson)(text), () => {
      const old: Option.Option<Readonly<Record<string, MrEntry>>> = Option.map(
        Schema.decodeOption(OldStatesJson)(text),
        Rec.map((state) => ({ state })),
      );
      return old;
    }),
    () => ({}),
  );
  for (const [id, entry] of Rec.toEntries(entries)) {
    // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time migration import inside caller's transaction.
    yield* sql`INSERT OR REPLACE INTO collie_merge_requests (id, entry) VALUES (${id}, ${encodeEntry(entry)})`;
  }
});
