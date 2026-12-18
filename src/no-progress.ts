import * as Arr from "effect/Array";
import * as Str from "effect/String";

export interface Failure {
  readonly key: string;
  readonly files: ReadonlyArray<string> | null;
  readonly tests?: ReadonlyArray<string>;
  readonly count?: number;
  readonly digest?: string;
}

export interface Round {
  readonly head: string;
  readonly failures: ReadonlyArray<Failure>;
  readonly changedSinceLast: ReadonlyArray<string>;
}

export const ROUNDS = 3;
export const MAX_ROUNDS = 6;

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+$|[._](?:test|spec)\.[^/]+$/i;
const isTestFile = (path: string) => TEST_FILE.test(path);
const isReviewKey = (key: string) =>
  Str.startsWith("review:")(key) || Str.startsWith("ruled:")(key);

const failureProgressed = (earlier: Failure, current: Failure): boolean => {
  const prevTests =
    earlier.tests !== undefined && earlier.tests.length > 0 ? new Set(earlier.tests) : null;
  const currTests =
    current.tests !== undefined && current.tests.length > 0 ? new Set(current.tests) : null;
  if (prevTests !== null && currTests !== null) {
    if (currTests.size < prevTests.size) {
      return true;
    }
    if (currTests.size <= prevTests.size) {
      for (const test of prevTests) {
        if (!currTests.has(test)) {
          return true;
        }
      }
    }
    return false;
  }
  if (earlier.count !== undefined && current.count !== undefined && current.count < earlier.count) {
    return true;
  }
  if (
    earlier.digest !== undefined &&
    current.digest !== undefined &&
    earlier.digest !== current.digest
  ) {
    return true;
  }
  return false;
};

const reviewSetStagnated = (
  before: ReadonlyArray<Failure>,
  last: ReadonlyArray<Failure>,
): boolean => {
  if (before.length === 0 || last.length === 0) {
    return false;
  }
  const prevKeys = new Set(Arr.map(before, (one) => one.key));
  const currKeys = new Set(Arr.map(last, (one) => one.key));
  if (currKeys.size < prevKeys.size) {
    return false;
  }
  if (currKeys.size <= prevKeys.size) {
    for (const key of prevKeys) {
      if (!currKeys.has(key)) {
        return false;
      }
    }
  }
  return Arr.some(last, (one) => prevKeys.has(one.key));
};

const returned = (before: Round, last: Round) => {
  const nonReviewStagnated = Arr.some(last.failures, (failure) => {
    if (isReviewKey(failure.key)) {
      return false;
    }
    const earlier = Arr.findFirst(before.failures, (other) => other.key === failure.key);
    return earlier._tag === "Some" && !failureProgressed(earlier.value, failure);
  });
  if (nonReviewStagnated) {
    return true;
  }
  return reviewSetStagnated(
    Arr.filter(before.failures, (one) => isReviewKey(one.key)),
    Arr.filter(last.failures, (one) => isReviewKey(one.key)),
  );
};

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
      const workspaceCounts =
        named.length === 0 ||
        Arr.every(named, isTestFile) ||
        (earlier.value.tests !== undefined && earlier.value.tests.length > 0) ||
        (failure.tests !== undefined && failure.tests.length > 0) ||
        (isReviewKey(failure.key) && named.length === 1);
      const untouched = workspaceCounts
        ? changed.size === 0
        : Arr.every(named, (path) => !changed.has(path));
      if (untouched) {
        return named.length === 0
          ? `${failure.key} failed again at ${last.head}, and nothing changed since ${before.head}`
          : `${failure.key} failed again at ${last.head}, and nothing since ${before.head} changed ${Arr.join(named, ", ")}`;
      }
    }
  }
  // WARNING: a fresh reviewer raises new blockers each round, so only a stagnant repeat counts.
  let streak = 0;
  for (let at = 1; at < rounds.length; at++) {
    streak = returned(rounds[at - 1]!, rounds[at]!) ? streak + 1 : 0;
    if (streak >= ROUNDS) {
      return `${streak} rounds brought back a failure from the round before without the Slice accepted`;
    }
  }
  return rounds.length >= MAX_ROUNDS
    ? `${rounds.length} rounds ended without the Slice accepted`
    : null;
};
