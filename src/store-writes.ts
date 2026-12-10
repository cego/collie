import { Clock, Context, Effect, Layer, Queue } from "effect";
import * as Arr from "effect/Array";
import type * as SqlClient from "effect/sql/SqlClient";

export class StoreWrites extends Context.Service<
  StoreWrites,
  (runs: ReadonlyArray<string>) => void
>()("collie/StoreWrites") {}

export class TaskWrites extends Context.Service<
  TaskWrites,
  (tasks: ReadonlyArray<string>) => void
>()("collie/TaskWrites") {}

export class FactWrites extends Context.Service<
  FactWrites,
  (names: ReadonlyArray<string>) => void
>()("collie/FactWrites") {}

// WARNING: a kept answer is current only while its Run's facts revision and its connection's data_version have not moved since its read began.
export interface HeldRecordsApi {
  readonly keeps: (run: string) => boolean;
  readonly kept: <A>(
    sql?: SqlClient.SqlClient,
  ) => (run: string, key: string, read: Effect.Effect<A>) => Effect.Effect<A>;
  readonly published: (version: number) => void;
}

export const dataVersion = (sql: SqlClient.SqlClient, publish?: (version: number) => void) =>
  sql<{ readonly data_version: number }>`PRAGMA data_version`.pipe(
    Effect.map(([row]) => row?.data_version ?? Number.NaN),
    Effect.tap((now) => Effect.sync(() => publish?.(now))),
  );

export class HeldRecords extends Context.Service<HeldRecords, HeldRecordsApi>()(
  "collie/HeldRecords",
) {}

export const named = {
  run: (id: string) => `run:${id}`,
  task: (id: string) => `task:${id}`,
  mr: (id: string) => `mr:${id}`,
  branch: (key: string) => `branch:${key}`,
  cwd: (path: string) => `cwd:${path}`,
  module: (dir: string) => `module:${dir}`,
};

export interface Moved {
  readonly all: boolean;
  readonly names: Set<string>;
}

export interface Named {
  readonly runs: ReadonlyArray<string>;
  readonly agents: ReadonlyArray<string>;
}

export class MovedFacts extends Context.Service<
  MovedFacts,
  { readonly tell: (moved: Named) => void; readonly taken: Effect.Effect<Named> }
>()("collie/MovedFacts") {}

export const movedFactsLayer = Layer.effect(MovedFacts)(
  Effect.map(Queue.unbounded<Named>(), (queue) => ({
    tell: (moved: Named) => {
      Queue.offerUnsafe(queue, moved);
    },
    taken: Effect.map(Queue.takeAll(queue), (all) => ({
      runs: Arr.dedupe(Arr.flatMap(all, (one) => one.runs)),
      agents: Arr.dedupe(Arr.flatMap(all, (one) => one.agents)),
    })),
  })),
);

export const tellAtGrace = (facts: MovedFacts["Service"]) => {
  const pending = new Map<number, Set<string>>();
  return (graced: { readonly at: number; readonly runs: ReadonlyArray<string> }) => {
    const joined = pending.get(graced.at);
    if (!Number.isFinite(graced.at) || joined !== undefined) {
      for (const run of graced.runs) {
        joined?.add(run);
      }
      return Effect.void;
    }
    const runs = new Set(graced.runs);
    pending.set(graced.at, runs);
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Effect.sleep(Math.max(0, graced.at - now))),
      Effect.andThen(
        Effect.sync(() => {
          pending.delete(graced.at);
          facts.tell({ runs: [...runs], agents: [] });
        }),
      ),
      Effect.forkScoped,
      Effect.asVoid,
    );
  };
};
