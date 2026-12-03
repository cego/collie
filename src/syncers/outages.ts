import { Effect, Schedule } from "effect";
import type { Duration } from "effect";
import { syncer } from "../costs";

// WARNING: a Run parks on an outage (a forge, a harness, a network) that does not tell when it ends, so its recovery re-checks on this clock.
export const outageRounds =
  (every: Duration.Input, waitFirst = false) =>
  <A, E, R>(round: Effect.Effect<A, E, R>) =>
    syncer(
      Effect.andThen(
        waitFirst ? Effect.sleep(every) : Effect.void,
        round.pipe(Effect.repeat(Schedule.spaced(every))),
      ),
    );
