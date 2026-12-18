import { Clock, Deferred, Effect, Exit, Fiber } from "effect";

export interface SingleFlightCacheOptions<V> {
  readonly ttlMs?: number;
  readonly capacity?: number;
  readonly shouldCache?: (value: V) => boolean;
}

export interface SingleFlightGetOptions<V, VR = never> {
  readonly stamp?: string;
  readonly isValid?: (value: V) => Effect.Effect<boolean, never, VR>;
}

export interface SingleFlightCache<V, E = never> {
  readonly get: <R, VR = never>(
    key: string,
    compute: Effect.Effect<V, E, R>,
    options?: SingleFlightGetOptions<V, VR>,
  ) => Effect.Effect<V, E, R | VR>;
  readonly delete: (key: string) => void;
  readonly deleteWhere: (predicate: (key: string) => boolean) => void;
  readonly clear: () => void;
  readonly size: () => number;
}

interface CacheEntry<V> {
  readonly value: V;
  readonly stamp: string | undefined;
  readonly storedAt: number;
  readonly expiresAt: number;
}

interface Flight<V, E> {
  readonly generation: number;
  readonly stamp: string | undefined;
  readonly deferred: Deferred.Deferred<V, E>;
  fiber: Fiber.Fiber<void, never> | null;
  waiters: number;
  settled: boolean;
  invalidated: boolean;
}

export const singleFlightCache = <V, E = never>(options: SingleFlightCacheOptions<V> = {}) => {
  const ttlMs = options.ttlMs ?? Number.POSITIVE_INFINITY;
  const capacity = options.capacity;
  const shouldCache = options.shouldCache;

  let generation = 0;
  const entries = new Map<string, CacheEntry<V>>();
  const inFlight = new Map<string, Flight<V, E>>();

  const promote = (key: string, entry: CacheEntry<V>) => {
    if (capacity !== undefined) {
      entries.delete(key);
      entries.set(key, entry);
    }
  };

  const store = (key: string, value: V, doneAt: number, stamp: string | undefined) => {
    if (capacity !== undefined && capacity <= 0) {
      return;
    }
    entries.delete(key);
    entries.set(key, {
      value,
      stamp,
      storedAt: doneAt,
      expiresAt: Number.isFinite(ttlMs) ? doneAt + ttlMs : Number.POSITIVE_INFINITY,
    });
    if (capacity !== undefined && entries.size > capacity) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
      }
    }
  };

  const invalidateKey = (key: string) => {
    entries.delete(key);
    const flight = inFlight.get(key);
    if (flight !== undefined) {
      flight.invalidated = true;
      inFlight.delete(key);
    }
  };

  const get = <R, VR = never>(
    key: string,
    compute: Effect.Effect<V, E, R>,
    getOptions?: SingleFlightGetOptions<V, VR>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const stamp = getOptions?.stamp;
        if (ttlMs !== 0) {
          const cached = entries.get(key);
          if (cached !== undefined) {
            const now = Number.isFinite(ttlMs) ? yield* Clock.currentTimeMillis : 0;
            const fresh =
              (!Number.isFinite(ttlMs) || (now >= cached.storedAt && now < cached.expiresAt)) &&
              (stamp === undefined || cached.stamp === stamp);
            if (!fresh) {
              if (entries.get(key) === cached) {
                entries.delete(key);
              }
            } else if (getOptions?.isValid !== undefined) {
              const valid = yield* restore(getOptions.isValid(cached.value));
              if (valid) {
                if (entries.get(key) === cached) {
                  promote(key, cached);
                }
                return cached.value;
              }
              if (entries.get(key) === cached) {
                entries.delete(key);
              }
            } else {
              promote(key, cached);
              return cached.value;
            }
          }
        }

        let flight = inFlight.get(key);
        if (flight !== undefined && stamp !== undefined && flight.stamp !== stamp) {
          flight.invalidated = true;
          inFlight.delete(key);
          flight = undefined;
        }
        if (flight !== undefined) {
          flight.waiters += 1;
        } else {
          const flightGeneration = generation;
          const created: Flight<V, E> = {
            generation: flightGeneration,
            stamp,
            deferred: Deferred.makeUnsafe<V, E>(),
            fiber: null,
            waiters: 1,
            settled: false,
            invalidated: false,
          };
          inFlight.set(key, created);
          const fiber = yield* Effect.forkDetach(
            Effect.interruptible(compute).pipe(
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  created.settled = true;
                  if (inFlight.get(key) === created) {
                    inFlight.delete(key);
                  }
                  if (
                    Exit.isSuccess(exit) &&
                    !created.invalidated &&
                    created.generation === generation &&
                    ttlMs !== 0 &&
                    (shouldCache === undefined || shouldCache(exit.value))
                  ) {
                    const doneAt = Number.isFinite(ttlMs) ? yield* Clock.currentTimeMillis : 0;
                    if (!created.invalidated && created.generation === generation) {
                      store(key, exit.value, doneAt, created.stamp);
                    }
                  }
                  Deferred.doneUnsafe(created.deferred, exit);
                }),
              ),
              Effect.ignore,
            ),
          );
          created.fiber = fiber;
          if (created.settled && inFlight.get(key) === created) {
            inFlight.delete(key);
          }
          flight = created;
        }

        return yield* restore(Deferred.await(flight.deferred)).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              flight.waiters -= 1;
              if (flight.waiters === 0 && !flight.settled) {
                if (inFlight.get(key) === flight) {
                  inFlight.delete(key);
                }
                if (flight.fiber !== null) {
                  return Fiber.interrupt(flight.fiber);
                }
              }
              return Effect.void;
            }),
          ),
        );
      }),
    );

  return {
    get,
    delete: invalidateKey,
    deleteWhere: (predicate) => {
      for (const key of entries.keys()) {
        if (predicate(key)) {
          entries.delete(key);
        }
      }
      for (const [key, flight] of inFlight.entries()) {
        if (predicate(key)) {
          flight.invalidated = true;
          inFlight.delete(key);
        }
      }
    },
    clear: () => {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
    size: () => entries.size,
  } satisfies SingleFlightCache<V, E>;
};
