import { Effect, Schedule } from "effect";
import type { Duration } from "effect";

export const untilUsageRoom = <E, R>(
  hasRoom: Effect.Effect<boolean, E, R>,
  every: Duration.Input,
) =>
  hasRoom.pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced(every) }), Effect.asVoid);
