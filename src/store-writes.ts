import { Context } from "effect";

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
  readonly names: ReadonlySet<string>;
}
