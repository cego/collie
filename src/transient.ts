import { Duration, Effect, Schedule } from "effect";

export const TRANSIENT = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
  Schedule.upTo({ duration: "1 hour" }),
);
