import { Effect } from "effect";
import type { Duration } from "effect";
import { rereadUntil } from "./rounds";

export const untilUsageRoom = <E, R>(
  hasRoom: Effect.Effect<boolean, E, R>,
  every: Duration.Input,
) => rereadUntil(hasRoom, Boolean, every).pipe(Effect.asVoid);
