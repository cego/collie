import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect } from "effect";
import { askOnce } from "./evaluator";
import type { BudgetedDeps } from "./evaluator";
import { projectHere, shell } from "./mr";
import { oneLine } from "./naming";
import { checkoutsUnder } from "./projects";

export interface Placeable {
  readonly path: string;
  readonly project: string | null;
}

export const placeableUnder = Effect.fn("Route.placeableUnder")(function* (root: string) {
  return yield* Effect.forEach(
    yield* checkoutsUnder(root),
    (path) => projectHere(path, shell).pipe(Effect.map((project) => ({ path, project }))),
    { concurrency: 8 },
  );
});

export function routePack(words: string, candidates: ReadonlyArray<Placeable>) {
  return Arr.join(
    [
      "## What the person wants",
      "",
      oneLine(words),
      "",
      "## The checkouts",
      "",
      ...Arr.map(candidates, (one) => `- ${one.path} (remote: ${one.project ?? "none"})`),
      "",
    ],
    "\n",
  );
}

// WARNING: an answer that is not exactly one shown checkout places nothing.
export const routed = Effect.fn("Route.routed")(function* (
  deps: BudgetedDeps | null,
  words: string,
  candidates: ReadonlyArray<Placeable>,
) {
  if (deps === null || candidates.length === 0) {
    return null;
  }
  const route = yield* askOnce(deps, "routing", routePack(words, candidates));
  if (route === null || !("answer" in route)) {
    return null;
  }
  if (route.answer !== "one" || route.checkouts.length !== 1) {
    return null;
  }
  return (
    Option.getOrUndefined(Arr.findFirst(candidates, (one) => one.path === route.checkouts[0])) ??
    null
  );
});
