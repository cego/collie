import { Clock, Deferred, Effect, Option, Order, Semaphore } from "effect";
import * as Arr from "effect/Array";

const BATCH_SIZE = 8;
type RefreshResult = boolean | "more";

export interface RefreshJob<R> {
  readonly key: string;
  readonly observed: number;
  readonly check: Effect.Effect<RefreshResult, never, R>;
}

export const refreshJobs = () => {
  const permits = Semaphore.makeUnsafe(2);
  const pending = new Map<string, Deferred.Deferred<RefreshResult>>();
  const checked = new Map<string, { at: number; due: number; failures: number; more: boolean }>();
  let cursor = "";
  const status = (job: Pick<RefreshJob<never>, "key" | "observed">, now: number) => ({
    pending: pending.has(job.key),
    stale: now - (checked.get(job.key)?.at ?? job.observed) >= 30_000,
  });
  const due = <R>(job: RefreshJob<R>, now: number, resume = false) => {
    const last = checked.get(job.key);
    return (resume && last?.more === true) || now >= (last?.due ?? job.observed + 30_000);
  };
  const refresh = <R>(job: RefreshJob<R>) =>
    Effect.gen(function* () {
      const running = pending.get(job.key);
      if (running !== undefined) {
        return yield* Deferred.await(running);
      }
      const done = yield* Deferred.make<RefreshResult>();
      pending.set(job.key, done);
      return yield* permits
        .withPermit(
          Effect.gen(function* () {
            const result = yield* job.check.pipe(
              Effect.timeoutOption("5 seconds"),
              Effect.map((value) => Option.getOrElse(value, () => false)),
            );
            const success = result !== false;
            const at = yield* Clock.currentTimeMillis;
            const failures = success ? 0 : (checked.get(job.key)?.failures ?? 0) + 1;
            checked.set(job.key, {
              at: success ? at : (checked.get(job.key)?.at ?? job.observed),
              due: at + Math.min(300_000, 30_000 * 2 ** Math.min(failures, 4)),
              failures,
              more: result === "more",
            });
            yield* Deferred.succeed(done, result);
            return result;
          }),
        )
        .pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              pending.delete(job.key);
              yield* Deferred.succeed(done, false);
            }),
          ),
        );
    });
  const batch = <R>(jobs: ReadonlyArray<RefreshJob<R>>, resume = false) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const ready = Arr.sortWith(
        Arr.filter(jobs, (job) => due(job, now, resume)),
        (job: RefreshJob<R>) => job.key,
        Order.String,
      );
      // WARNING: starts from the last source checked, so a failing one cannot hold the front.
      const rotated = Arr.take(
        [
          ...Arr.filter(ready, (job) => job.key > cursor),
          ...Arr.filter(ready, (job) => job.key <= cursor),
        ],
        BATCH_SIZE,
      );
      cursor = Option.match(Arr.last(rotated), { onNone: () => cursor, onSome: (job) => job.key });
      const results = yield* Effect.forEach(rotated, refresh, { concurrency: 2 });
      return Arr.filter(rotated, (_, index) => results[index] === "more");
    });
  const schedule = <R>(jobs: ReadonlyArray<RefreshJob<R>>) => batch(jobs).pipe(Effect.asVoid);
  const pass = <R>(jobs: ReadonlyArray<RefreshJob<R>>) =>
    Effect.gen(function* () {
      const keys = new Set(Arr.map(jobs, (job) => job.key));
      for (const key of checked.keys()) {
        if (!keys.has(key) && !pending.has(key)) {
          checked.delete(key);
        }
      }
      yield* schedule(jobs);
    });
  const drain = <R>(jobs: ReadonlyArray<RefreshJob<R>>) =>
    Effect.gen(function* () {
      let remaining = jobs;
      while (remaining.length > 0) {
        remaining = Arr.flatten(
          yield* Effect.forEach(Arr.chunksOf(remaining, BATCH_SIZE), (jobs) => batch(jobs, true)),
        );
      }
    });
  return { refresh, pass, schedule, drain, status, due };
};
