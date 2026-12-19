import { Duration, Effect, Option, Queue, Schedule, Stream } from "effect";
import { syncer } from "../costs";

export const outboxBackoffSchedule = (base: Duration.Duration, max: Duration.Duration) =>
  Schedule.exponential(base).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, max))),
  );

export const outboxBackoffDelay = (
  attempts: number,
  base: Duration.Duration,
  max: Duration.Duration,
) =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(outboxBackoffSchedule(base, max));
    const capped = Math.min(Math.max(1, attempts), 20);
    let delay = Duration.min(base, max);
    for (let i = 0; i < capped; i += 1) {
      const [, nextDelay] = yield* step(0, undefined).pipe(
        Effect.orElseSucceed(() => [max, max] as const),
      );
      delay = nextDelay;
    }
    return delay;
  });

export const waitForOutboxTrigger = <A>(triggers: Queue.Dequeue<A>, nextDueMs: number | null) =>
  nextDueMs === null
    ? Queue.take(triggers).pipe(Effect.asSome)
    : syncer(
        Queue.take(triggers).pipe(Effect.timeoutOption(Duration.millis(Math.max(1, nextDueMs)))),
      );

export const outboxTriggerStream = <A>(
  triggers: Queue.Dequeue<A>,
  nextWaitMs: Effect.Effect<number | null>,
) =>
  Stream.fromEffect(
    nextWaitMs.pipe(
      Effect.flatMap((waitMs) => waitForOutboxTrigger(triggers, waitMs)),
      Effect.map((item) => (Option.isSome(item) ? item.value : null)),
    ),
  ).pipe(Stream.forever);
