// WARNING: an unregistered kind is refused as executor_missing, never succeeded at nothing.
import type { PlatformServices } from "./platform";
import type { Records } from "./records";
import type { Effect } from "effect";
import type { Action, ActionKind } from "./actions";
import type { Actor } from "./proposals";
import type { PluginEnv } from "./env";
import type { Filing } from "./task";
import type { ManagerOpened, RepositoryMismatch, RunRevision, TaskChatOpened } from "./board-model";

export interface ExecutionResult {
  readonly state: "applied" | "failed" | "skipped";
  readonly note?: string;
  readonly task?: string;
  readonly project?: string;
  readonly filed?: ReadonlyArray<Filing>;
  readonly outcome?: string;
  readonly receipt?: { readonly installation: string; readonly task: string };
  readonly chat?: TaskChatOpened;
  readonly manager?: ManagerOpened;
  readonly run?: string;
  readonly joinedTask?: boolean;
  readonly mismatch?: RepositoryMismatch;
  // WARNING: the act found things already as it asked, so there is nothing of its to undo.
  readonly unchanged?: true;
  readonly mark?: string;
  readonly revision?: RunRevision;
}

export type Executor<K extends ActionKind> = (
  action: Extract<Action, { kind: K }>,
  // WARNING: record the confirmer, not this action's own request id, which says nothing about consent.
  by: Actor,
  env: PluginEnv,
) => Effect.Effect<ExecutionResult, never, PlatformServices | Records>;

type AnyExecutor = (
  action: Action,
  by: Actor,
  env: PluginEnv,
) => Effect.Effect<ExecutionResult, never, PlatformServices | Records>;

const registry = new Map<ActionKind, AnyExecutor>();

// WARNING: registering a kind twice is an error, not last-one-wins.
export function registerExecutor<K extends ActionKind>(kind: K, run: Executor<K>) {
  if (registry.has(kind)) {
    throw new Error(`two executors registered for "${kind}"`);
  }
  registry.set(kind, (action, by, env) => {
    // WARNING: `executorFor` is only ever asked for the kind an action carries, so the action reaching this executor is the one variant it was registered for.
    return run(action as Extract<Action, { kind: K }>, by, env);
  });
}

export function executorFor(kind: ActionKind) {
  return registry.get(kind);
}

export function registeredKinds() {
  return [...registry.keys()].sort();
}

export function resetExecutors() {
  registry.clear();
}
