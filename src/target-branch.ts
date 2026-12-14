import * as Str from "effect/String";
import { Effect, Schema } from "effect";
import { mrId, mrRefOf, mrRefsIn, parseMrTarget } from "./board-model";
import { forgeOf } from "./forge/forge";
import { mrIdIn } from "./mr";
import type { Runner } from "./mr";

export class TargetUnreadable extends Schema.TaggedError<
  TargetUnreadable,
  { readonly brand: unique symbol }
>()("TargetUnreadable", { reason: Schema.String }) {}

export const unreadableTarget = (mr: string, reason: string) =>
  new TargetUnreadable({ reason: `the branch ${mr} merges into could not be read: ${reason}` });

export const mergeRequestIn = (value: string | null) => {
  const first = mrRefsIn(value ?? "")[0];
  return first !== undefined && (parseMrTarget(first) !== null || mrId(first) !== null)
    ? first
    : null;
};

export const forgeTargetOf = <R>(mr: string, cwd: string, run: Runner<R>) =>
  Effect.gen(function* () {
    const id = yield* mrIdIn(mr, cwd, run);
    const ref = id === null ? null : mrRefOf(`mr:${id}`);
    if (ref === null) {
      return yield* unreadableTarget(mr, "the merge request could not be identified");
    }
    const panel = yield* forgeOf(ref).details(ref, cwd, run);
    if (panel._tag !== "Details") {
      return yield* unreadableTarget(mr, panel.reason);
    }
    const named = Str.trim(panel.targetBranch ?? "");
    return named === "" ? yield* unreadableTarget(mr, "the forge supplied no target") : named;
  });

// WARNING: null is the default branch; a merge request whose target cannot be read fails instead, so nothing is judged against the default branch by mistake.
export const chosenTargetOf = <E, R>(
  asked: { readonly onto: string | null; readonly mr: string | null },
  mergesInto: (mr: string) => Effect.Effect<string, E, R>,
) => {
  const target: Effect.Effect<string | null, E, R> =
    asked.onto !== null || asked.mr === null ? Effect.succeed(asked.onto) : mergesInto(asked.mr);
  return target;
};
