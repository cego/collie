import * as Arr from "effect/Array";
import { Context, Effect, Layer, Option } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { FactWrites, named } from "./store-writes";

export interface ModuleRevisionsApi {
  readonly all: Effect.Effect<ReadonlyMap<string, string>>;
  readonly of: (dir: string) => Effect.Effect<string | null>;
  // WARNING: a write that moves nothing invalidates nothing.
  readonly put: (dir: string, revision: string) => Effect.Effect<void>;
}

export class ModuleRevisions extends Context.Service<ModuleRevisions, ModuleRevisionsApi>()(
  "collie/ModuleRevisions",
) {}

export const RevisionRows = Context.Reference<{
  readonly rows: ModuleRevisionsApi;
  readonly synced: boolean;
} | null>("collie/RevisionRows", { defaultValue: () => null });

export const onSyncedRevisions = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.updateService(read, RevisionRows, (kept) =>
    kept === null ? null : { ...kept, synced: true },
  );

export const MODULE_REVISIONS = "collie/module-revisions";

export const moduleRevisionsLayer = Layer.effect(ModuleRevisions)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const toldFacts = Option.getOrUndefined(yield* Effect.serviceOption(FactWrites));
    return {
      all: sql<{ readonly dir: string; readonly revision: string }>`
        SELECT dir, revision FROM collie_module_revisions
      `.pipe(
        Effect.map((rows) => new Map(Arr.map(rows, (row) => [row.dir, row.revision] as const))),
        Effect.orDie,
      ),
      of: (dir) =>
        sql<{ readonly revision: string }>`
          SELECT revision FROM collie_module_revisions WHERE dir = ${dir}
        `.pipe(
          Effect.map((found) => found[0]?.revision ?? null),
          Effect.orDie,
        ),
      put: (dir, revision) =>
        sql<{ readonly revision: string }>`
          SELECT revision FROM collie_module_revisions WHERE dir = ${dir}
        `.pipe(
          Effect.flatMap((found) =>
            found[0]?.revision === revision
              ? Effect.void
              : sql`
                  INSERT INTO collie_module_revisions (dir, revision) VALUES (${dir}, ${revision})
                  ON CONFLICT (dir) DO UPDATE SET revision = excluded.revision
                `.pipe(
                  Effect.andThen(reactivity.invalidate([MODULE_REVISIONS])),
                  Effect.tap(() => Effect.sync(() => toldFacts?.([named.module(dir)]))),
                ),
          ),
          Effect.orDie,
        ),
    } satisfies ModuleRevisionsApi;
  }),
);
