import { Clock, Effect, Option, Queue, Stream } from "effect";

export type WaitEnd = "clear" | "stopped" | "overrun";

type WaitOptions<R> = {
  readonly budget: number;
  readonly rosterBudget: number;
  readonly working: Effect.Effect<ReadonlyArray<string> | null, never, R>;
  readonly moved: Stream.Stream<void, never, R>;
  readonly untilStopped: Effect.Effect<void, never, R>;
  readonly tell: (
    working: ReadonlyArray<string>,
    unknown: boolean,
  ) => Effect.Effect<void, never, R>;
};

type WaitFor = <R>(opts: WaitOptions<R>) => Effect.Effect<WaitEnd, never, R>;

export const waitForAgents: WaitFor = (opts) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + opts.budget;
    const woken = yield* Queue.sliding<void>(1);
    yield* Stream.runForEach(opts.moved, () => Queue.offer(woken, undefined)).pipe(
      Effect.forkScoped,
    );
    let told = false;
    const looked = Effect.gen(function* () {
      for (;;) {
        const left = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
        const names = Option.getOrNull(
          yield* opts.working.pipe(Effect.timeoutOption(Math.min(opts.rosterBudget, left))),
        );
        if (names !== null && names.length === 0) {
          return "clear" as const;
        }
        if (!told) {
          told = true;
          yield* opts.tell(names ?? [], names === null);
        }
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) {
          return "overrun" as const;
        }
        yield* Queue.take(woken).pipe(Effect.timeoutOption(remaining));
      }
    });
    const ended: WaitEnd = yield* Effect.raceFirst(
      looked,
      opts.untilStopped.pipe(Effect.as("stopped" as const)),
    );
    return ended;
  }).pipe(Effect.scoped);
