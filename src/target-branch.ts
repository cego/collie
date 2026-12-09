import * as Str from "effect/String";
import { Effect, Schema } from "effect";
import { mrRefOf } from "./board-model";
import { forgeOf } from "./forge/forge";
import type { Runner } from "./mr";

export class TargetUnreadable extends Schema.TaggedError<
  TargetUnreadable,
  { readonly brand: unique symbol }
>()("TargetUnreadable", { reason: Schema.String }) {}

export const forgeTargetOf = <R>(mr: string, cwd: string, run: Runner<R>) =>
  Effect.gen(function* () {
    const ref = mrRefOf(mr);
    if (ref === null) {
      const none: string | null = null;
      return none;
    }
    const panel = yield* forgeOf(ref).details(ref, cwd, run);
    if (panel._tag !== "Details") {
      return yield* new TargetUnreadable({
        reason: `the branch ${mr} merges into could not be read: ${panel.reason}`,
      });
    }
    const named = Str.trim(panel.targetBranch ?? "");
    const returned: string | null = named === "" ? null : named;
    return returned;
  });

// WARNING: null is the default branch; a merge request whose target cannot be read fails instead, so nothing is judged against the default branch by mistake.
export const chosenTargetOf = <E, R>(
  asked: { readonly onto: string | null; readonly mr: string | null },
  mergesInto: (mr: string) => Effect.Effect<string | null, E, R>,
) => (asked.onto !== null || asked.mr === null ? Effect.succeed(asked.onto) : mergesInto(asked.mr));
