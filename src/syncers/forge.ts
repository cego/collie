import { Cause, Effect, Schedule } from "effect";
import type { Duration } from "effect";
import { syncer } from "../costs";

export const everyOnForge = <E, R>(
  spaced: Duration.Input,
  round: Effect.Effect<unknown, E, R>,
  opts: { readonly waitFirst?: boolean } = {},
) =>
  syncer(
    Effect.andThen(
      opts.waitFirst === true ? Effect.sleep(spaced) : Effect.void,
      round.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("a forge round failed", cause),
        ),
        Effect.repeat(Schedule.spaced(spaced)),
      ),
    ),
  ).pipe(Effect.asVoid);

export { lookAgainAfter as forgeAgainAfter } from "./rounds";
