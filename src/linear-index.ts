// WARNING: one Machine per Linear workspace admits its issues, so two Machines selecting one issue open one Task.
import * as Arr from "effect/Array";
import { Context, Effect, Layer, Option, Result, Schema, flow } from "effect";
import * as SqlClient from "effect/sql/SqlClient";

export const LinearClaim = Schema.Struct({
  installation: Schema.String,
  claimed_at: Schema.String,
});
export type LinearClaim = typeof LinearClaim.Type;

export const LinearReceipt = Schema.Struct({
  installation: Schema.String,
  task: Schema.String,
  seq: Schema.Finite,
  // WARNING: true for the intent that made the row, so a retried request is told the same as its first try.
  made: Schema.Boolean,
});
export type LinearReceipt = typeof LinearReceipt.Type;

export const LinearAdmission = Schema.Struct({
  workspace: Schema.String,
  issue: Schema.String,
  identifier: Schema.String,
  installation: Schema.String,
  task: Schema.String,
  intent: Schema.String,
  distinct: Schema.Boolean,
});
export type LinearAdmission = typeof LinearAdmission.Type;

// WARNING: written before Linear is asked to create anything, so a lost reply or a restart reuses the same id.
export const LinearPublication = Schema.Struct({
  task: Schema.String,
  intent: Schema.String,
  workspace: Schema.String,
  workspace_name: Schema.String,
  viewer: Schema.String,
  team: Schema.String,
  team_key: Schema.String,
  issue: Schema.String,
  project: Schema.NullOr(Schema.String),
  title: Schema.String,
  description: Schema.String,
  started_at: Schema.String,
  linked: Schema.NullOr(
    Schema.Struct({ identifier: Schema.String, url: Schema.String, at: Schema.String }),
  ),
});
export type LinearPublication = typeof LinearPublication.Type;

// WARNING: one row per issue and event, written before Linear is asked, so a replayed event reuses its comment id.
export const LinearProgress = Schema.Struct({
  task: Schema.String,
  workspace: Schema.String,
  issue: Schema.String,
  identifier: Schema.String,
  event: Schema.String,
  kind: Schema.Literals(["decision", "blocker", "delivered"]),
  text: Schema.String,
  comment: Schema.String,
  intent: Schema.String,
  viewer: Schema.NullOr(Schema.String),
  // WARNING: failed means Linear provably has nothing; pending means a create went out and its outcome is not known.
  state: Schema.Literals(["failed", "pending", "linked"]),
  attempted: Schema.Boolean,
  failure: Schema.NullOr(Schema.Struct({ message: Schema.String, fix: Schema.String })),
  linked: Schema.NullOr(Schema.Struct({ url: Schema.String, at: Schema.String })),
  at: Schema.String,
});
export type LinearProgress = typeof LinearProgress.Type;

const ProgressJson = Schema.fromJsonString(LinearProgress);
const encodeProgress = flow(Schema.encodeResult(ProgressJson), Result.getOrThrow);
const decodeProgress = Schema.decodeOption(ProgressJson);

const PublicationJson = Schema.fromJsonString(LinearPublication);
const encodePublication = flow(Schema.encodeResult(PublicationJson), Result.getOrThrow);
const decodePublication = Schema.decodeOption(PublicationJson);

export interface LinearIndexApi {
  readonly claim: (claim: LinearClaim & { readonly workspace: string }) => Effect.Effect<void>;
  readonly authority: (workspace: string) => Effect.Effect<LinearClaim | null>;
  readonly admit: (asked: LinearAdmission) => Effect.Effect<LinearReceipt>;
  readonly taken: (
    workspace: string,
    issues: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly issue: string; readonly installation: string; readonly task: string }>
  >;
  readonly publication: (task: string) => Effect.Effect<LinearPublication | null>;
  readonly publish: (publication: LinearPublication) => Effect.Effect<LinearPublication>;
  readonly progress: (issue: string, event: string) => Effect.Effect<LinearProgress | null>;
  readonly note: (progress: LinearProgress) => Effect.Effect<LinearProgress>;
  readonly journal: (
    issue: string,
    task: string,
  ) => Effect.Effect<{
    readonly progress: ReadonlyArray<LinearProgress>;
    readonly unreadable: number;
  }>;
}

export class LinearIndex extends Context.Service<LinearIndex, LinearIndexApi>()(
  "collie/LinearIndex",
) {}

type Row = {
  readonly installation: string;
  readonly task: string;
  readonly seq: number;
  readonly intent: string;
};

export const linearIndexLayer = Layer.effect(LinearIndex)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      claim: ({ workspace, installation, claimed_at }) =>
        sql`
          INSERT OR IGNORE INTO collie_linear_claims (workspace, installation, claimed_at)
          VALUES (${workspace}, ${installation}, ${claimed_at})
        `.pipe(Effect.asVoid, Effect.orDie),
      authority: (workspace) =>
        sql<LinearClaim>`
          SELECT installation, claimed_at FROM collie_linear_claims WHERE workspace = ${workspace}
          ORDER BY claimed_at, installation LIMIT 1
        `.pipe(
          Effect.map((rows) => rows.at(0) ?? null),
          Effect.orDie,
        ),
      // WARNING: one statement decides, so no two selections can both see the issue as new.
      admit: (asked) =>
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO collie_linear_intake
              (workspace, issue, seq, installation, task, intent, identifier, created_at)
            SELECT ${asked.workspace}, ${asked.issue}, coalesce(max(seq), 0) + 1,
              ${asked.installation}, ${asked.task}, ${asked.intent}, ${asked.identifier},
              strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            FROM collie_linear_intake WHERE workspace = ${asked.workspace} AND issue = ${asked.issue}
            HAVING ${asked.distinct ? 1 : 0}
              OR NOT EXISTS (
                SELECT 1 FROM collie_linear_intake live
                WHERE live.workspace = ${asked.workspace}
                  AND live.issue = ${asked.issue}
                  AND live.task NOT IN (SELECT task FROM collie_forgotten_tasks)
              )
            ON CONFLICT DO NOTHING
          `;
          const rows = yield* sql<Row>`
            SELECT installation, task, seq, intent FROM collie_linear_intake
            WHERE workspace = ${asked.workspace} AND issue = ${asked.issue}
              AND (
                intent = ${asked.intent}
                OR task NOT IN (SELECT task FROM collie_forgotten_tasks)
              )
            ORDER BY intent = ${asked.intent} DESC, seq ASC LIMIT 1
          `;
          const [row] = rows;
          if (row === undefined) {
            return yield* Effect.die(new Error(`no intake row for ${asked.issue}`));
          }
          return {
            installation: row.installation,
            task: row.task,
            seq: row.seq,
            made: row.intent === asked.intent,
          } satisfies LinearReceipt;
        }).pipe(Effect.orDie),
      taken: (workspace, issues) =>
        issues.length === 0
          ? Effect.succeed([])
          : sql<{ readonly issue: string; readonly installation: string; readonly task: string }>`
              SELECT i.issue, i.installation, i.task
              FROM collie_linear_intake i
              LEFT JOIN collie_archive a ON a.task = i.task
              WHERE i.workspace = ${workspace}
                AND i.issue IN ${sql.in(issues)}
                AND i.task NOT IN (SELECT task FROM collie_forgotten_tasks)
              ORDER BY
                i.issue,
                (a.archived_at IS NULL) DESC,
                CASE WHEN a.archived_at IS NULL THEN i.seq ELSE -i.seq END ASC
            `.pipe(
              Effect.map((rows) => {
                const seen = new Set<string>();
                const latest: Array<{
                  readonly issue: string;
                  readonly installation: string;
                  readonly task: string;
                }> = [];
                for (const row of rows) {
                  if (!seen.has(row.issue)) {
                    seen.add(row.issue);
                    latest.push(row);
                  }
                }
                return latest;
              }),
              Effect.orDie,
            ),
      publication: (task) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_linear_publications WHERE task = ${task}
        `.pipe(
          Effect.orDie,
          Effect.flatMap((rows) => {
            const [row] = rows;
            if (row === undefined) {
              return Effect.succeed(null);
            }
            // WARNING: an unreadable journal is never taken as none, or a second issue id would be made.
            return Option.match(decodePublication(row.record), {
              onNone: () => Effect.die(new Error(`unreadable Linear publication for ${task}`)),
              onSome: Effect.succeed,
            });
          }),
        ),
      publish: (publication) =>
        sql`
          INSERT INTO collie_linear_publications (task, issue, record)
          VALUES (${publication.task}, ${publication.issue}, ${encodePublication(publication)})
          ON CONFLICT (task) DO UPDATE SET record = excluded.record
        `.pipe(Effect.as(publication), Effect.orDie),
      progress: (issue, event) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_linear_progress WHERE issue = ${issue} AND event = ${event}
        `.pipe(
          Effect.orDie,
          Effect.flatMap((rows) => {
            const [row] = rows;
            if (row === undefined) {
              return Effect.succeed(null);
            }
            // WARNING: an unreadable row is never taken as none, or the event would get a second comment id.
            return Option.match(decodeProgress(row.record), {
              onNone: () =>
                Effect.die(new Error(`unreadable Linear progress ${event} on ${issue}`)),
              onSome: Effect.succeed,
            });
          }),
        ),
      note: (progress) =>
        sql`
          INSERT INTO collie_linear_progress (issue, event, comment, record)
          VALUES (${progress.issue}, ${progress.event}, ${progress.comment}, ${encodeProgress(progress)})
          ON CONFLICT (issue, event) DO UPDATE SET record = excluded.record
        `.pipe(Effect.as(progress), Effect.orDie),
      journal: (issue, task) =>
        // oxlint-disable-next-line collie/no-json-extract-in-where -- Ordered within one issue's small primary-key slice.
        sql<{ readonly record: string }>`
          SELECT record FROM collie_linear_progress WHERE issue = ${issue}
          ORDER BY CASE WHEN json_valid(record) THEN json_extract(record, '$.at') END, event
        `.pipe(
          Effect.orDie,
          Effect.map((rows) => {
            const read = Arr.map(rows, (row) => decodeProgress(row.record));
            return {
              progress: Arr.filter(Arr.getSomes(read), (one) => one.task === task),
              unreadable: Arr.filter(read, Option.isNone).length,
            };
          }),
        ),
    } satisfies LinearIndexApi;
  }),
);
