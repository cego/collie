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
export const MAX_ROUNDS = 6;

const returned = (before: Round, last: Round) =>
  Arr.some(last.failures, (failure) =>
    Arr.some(before.failures, (other) => other.key === failure.key),
  );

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
  // WARNING: a fresh reviewer raises new blockers each round, so only a blocker that comes back counts.
  const back = Arr.filter(rounds, (one, at) => at > 0 && returned(rounds[at - 1]!, one)).length;
  if (back >= ROUNDS) {
    return `${back} rounds brought back a failure from the round before without the Slice accepted`;
  }
  return rounds.length >= MAX_ROUNDS
    ? `${rounds.length} rounds ended without the Slice accepted`
    : null;
};
