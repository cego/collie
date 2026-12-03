// WARNING: one Machine per Linear workspace admits its issues, so two Machines selecting one issue open one Task.
import { Context, Effect, Layer, Schema } from "effect";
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

export interface LinearIndexApi {
  readonly claim: (claim: LinearClaim & { readonly workspace: string }) => Effect.Effect<void>;
  readonly authority: (workspace: string) => Effect.Effect<LinearClaim | null>;
  readonly admit: (asked: LinearAdmission) => Effect.Effect<LinearReceipt>;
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
            HAVING ${asked.distinct ? 1 : 0} OR count(*) = 0
            ON CONFLICT DO NOTHING
          `;
          const rows = yield* sql<Row>`
            SELECT installation, task, seq, intent FROM collie_linear_intake
            WHERE workspace = ${asked.workspace} AND issue = ${asked.issue}
              AND (intent = ${asked.intent} OR seq = 1)
            ORDER BY intent = ${asked.intent} DESC, seq LIMIT 1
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
    } satisfies LinearIndexApi;
  }),
);
