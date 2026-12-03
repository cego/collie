import { Effect, Schedule, Stream } from "effect";
import type { Duration } from "effect";

// WARNING: a harness writes its transcript, logs and server state without telling, so an agent's waits re-read them on this clock while they are open.
export const harnessReads = (every: Duration.Input) =>
  Stream.fromSchedule(Schedule.spaced(every)).pipe(Stream.as(undefined));

export const untilServerFails = <E, R>(
  failure: Effect.Effect<string | null, E, R>,
  every: Duration.Input,
) =>
  failure.pipe(
    Effect.repeat({ until: (why) => why !== null, schedule: Schedule.spaced(every) }),
    Effect.filterOrElse(
      (why): why is string => why !== null,
      () => Effect.never,
    ),
  );

export { lookAgainAfter as harnessAgainAfter, rereadUntil as untilHarness } from "./rounds";
