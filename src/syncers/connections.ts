import { Effect, Schedule } from "effect";
import type { Duration } from "effect";
import { syncer } from "../costs";

export const CONNECTION_REFRESH_EVERY = "5 minutes";

export const everyOnConnections = <E, R>(
  spaced: Duration.Input,
  round: Effect.Effect<unknown, E, R>,
  opts: { readonly waitFirst?: boolean } = {},
) =>
  syncer(
    Effect.andThen(
      opts.waitFirst === true ? Effect.sleep(spaced) : Effect.void,
      round.pipe(
        Effect.catchCause((cause) => Effect.logWarning("a connection refresh round failed", cause)),
        Effect.repeat(Schedule.spaced(spaced)),
      ),
    ),
  ).pipe(Effect.asVoid);
