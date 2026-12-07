import { Effect, Schedule } from "effect";
import { syncer } from "../costs";

// WARNING: the runtime writes the host's output without telling, so it is rotated on this clock.
export const rotatingOutput = <E, R>(rotate: Effect.Effect<unknown, E, R>) =>
  syncer(rotate.pipe(Effect.repeat(Schedule.spaced("1 minute"))));
