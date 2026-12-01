import * as Arr from "effect/Array";

export interface Failure {
  readonly key: string;
  readonly files: ReadonlyArray<string> | null;
}

export interface Round {
  readonly head: string;
  readonly failures: ReadonlyArray<Failure>;
  readonly changedSinceLast: ReadonlyArray<string>;
}

export const ROUNDS = 3;

export const noProgress = (rounds: ReadonlyArray<Round>) => {
  const [before, last] = [rounds.at(-2), rounds.at(-1)];
  if (before !== undefined && last !== undefined) {
    const changed = new Set(last.changedSinceLast);
    for (const failure of last.failures) {
      const earlier = Arr.findFirst(before.failures, (other) => other.key === failure.key);
      if (earlier._tag === "None") {
        continue;
      }
      const named = Arr.dedupe([...(earlier.value.files ?? []), ...(failure.files ?? [])]);
      const untouched =
        named.length === 0 ? changed.size === 0 : Arr.every(named, (path) => !changed.has(path));
      if (untouched) {
        return named.length === 0
          ? `${failure.key} failed again at ${last.head}, and nothing changed since ${before.head}`
          : `${failure.key} failed again at ${last.head}, and nothing since ${before.head} changed ${Arr.join(named, ", ")}`;
      }
    }
  }
  return rounds.length >= ROUNDS
    ? `${rounds.length} rounds ended without the Slice accepted`
    : null;
};
