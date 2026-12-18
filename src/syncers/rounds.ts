import * as Arr from "effect/Array";
import { Cause, Duration, Effect, Schedule } from "effect";
import { syncer } from "../costs";

export const catchNonInterrupt =
  <E, B, E2, R2>(f: (cause: Cause.Cause<E>) => Effect.Effect<B, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, E, R>) =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(
            Cause.fromReasons<never>(Arr.filter(cause.reasons, Cause.isInterruptReason)),
          )
        : f(cause),
    );

const spacedTill = (every: Duration.Input, deadline: number | undefined) =>
  deadline === undefined
    ? Schedule.spaced(every)
    : Schedule.spaced(every).pipe(
        Schedule.while(({ now }) => now < deadline),
        Schedule.modifyDelay(({ duration, now }) =>
          Effect.succeed(Duration.min(duration, Duration.millis(deadline - now))),
        ),
      );

export const rereadUntil = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  until: (read: A) => boolean,
  every: Duration.Input,
  deadline?: number,
  times?: number,
) => {
  const schedule = spacedTill(every, deadline);
  return syncer(
    times === undefined
      ? Effect.repeat(read, { until, schedule })
      : Effect.repeat(read, { until, schedule, times }),
  );
};

export const retrySpaced = <A, E, R, R2 = never>(
  attempt: Effect.Effect<A, E, R>,
  every: Duration.Input,
  opts: {
    readonly times?: number;
    readonly while?: (error: E) => boolean | Effect.Effect<boolean, never, R2>;
  } = {},
) => {
  const schedule = Schedule.spaced(every);
  const going = opts.while ?? (() => true);
  return syncer(
    opts.times === undefined
      ? Effect.retry(attempt, { schedule, while: going })
      : Effect.retry(attempt, { schedule, times: opts.times, while: going }),
  );
};

export const lookAgainAfter = (every: Duration.Input) => syncer(Effect.sleep(every));

export const retrying =
  <R2 = never>(
    every: Duration.Input,
    opts: { readonly while?: () => boolean | Effect.Effect<boolean, never, R2> } = {},
  ) =>
  <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
    retrySpaced(attempt, every, opts);

export const spacedFor = (every: Duration.Input, duration: Duration.Input) =>
  Schedule.spaced(every).pipe(Schedule.upTo({ duration }));
