import { Cause, Effect, Schedule, Stream } from "effect";
import type { Duration } from "effect";
import { syncer } from "../costs";
import { lookAgainAfter } from "./rounds";

export const everyOnGit = <E, R>(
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
            : Effect.logWarning("a Git round failed", cause),
        ),
        Effect.repeat(Schedule.spaced(spaced)),
      ),
    ),
  ).pipe(Effect.asVoid);

// WARNING: the backstop is the only way the host hears of a change made outside Collie.
export const BACKSTOP_EVERY = "5 minutes";

export const gitBackstop = Stream.fromEffectRepeat(lookAgainAfter(BACKSTOP_EVERY));
