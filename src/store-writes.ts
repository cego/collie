import { Context, Effect, Layer, Queue } from "effect";
import * as Arr from "effect/Array";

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
