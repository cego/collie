import { Effect, Stream } from "effect";
import type { Duration } from "effect";
import { lookAgainAfter, rereadUntil } from "./rounds";

// WARNING: a harness writes its transcript, logs and server state without telling, so an agent's waits re-read them on this clock while they are open.
export const harnessReads = (every: Duration.Input) =>
  Stream.fromEffectRepeat(lookAgainAfter(every));

export const untilServerFails = <E, R>(
  failure: Effect.Effect<string | null, E, R>,
  every: Duration.Input,
) =>
  rereadUntil(failure, (why) => why !== null, every).pipe(
    Effect.filterOrElse(
      (why): why is string => why !== null,
      () => Effect.never,
    ),
  );

export { lookAgainAfter as harnessAgainAfter, rereadUntil as untilHarness } from "./rounds";
