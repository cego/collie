import { Effect, Schedule } from "effect";
import type { Duration } from "effect";
import { syncer } from "../costs";
import { catchNonInterrupt } from "./rounds";

export const everyOnModules = <E, R>(
  spaced: Duration.Input,
  round: Effect.Effect<unknown, E, R>,
  opts: { readonly waitFirst?: boolean } = {},
) =>
  syncer(
    Effect.andThen(
      opts.waitFirst === true ? Effect.sleep(spaced) : Effect.void,
      round.pipe(
        catchNonInterrupt((cause) => Effect.logWarning("a workflow modules' round failed", cause)),
        Effect.repeat(Schedule.spaced(spaced)),
      ),
    ),
  ).pipe(Effect.asVoid);
