import { Duration, Effect, Schedule, Stream } from "effect";
import { syncer } from "../costs";
import { lookAgainAfter } from "./rounds";

const resubscribeAfter = (failures: number) =>
  failures === 0 ? 0 : Math.min(100 * 2 ** (failures - 1), 30_000);

export const resubscribingToCore = <A, E, R>(
  subscription: Stream.Stream<A, E, R>,
  failures: () => number,
) =>
  Stream.concat(
    subscription,
    Stream.fromEffectDrain(
      Effect.suspend(() => lookAgainAfter(Duration.millis(resubscribeAfter(failures())))),
    ),
  ).pipe(Stream.forever);

const keepAgainAfter = (failures: number) =>
  Math.min(1000 * 2 ** Math.max(failures - 1, 0), 5 * 60_000);

export const keepingOnCore = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    let failures = 0;
    return syncer(
      attempt.pipe(
        Effect.retry(
          Schedule.forever.pipe(
            Schedule.modifyDelay(() =>
              Effect.sync(() => Duration.millis(keepAgainAfter(++failures))),
            ),
          ),
        ),
      ),
    );
  });
