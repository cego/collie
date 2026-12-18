import { Duration, Effect, Option, Queue, Stream } from "effect";
import { syncer } from "../costs";

export const outboxBackoffMs = (
  attempts: number,
  base: Duration.Duration,
  max: Duration.Duration,
) => {
  const baseMs = Math.max(1, Duration.toMillis(base));
  const maxMs = Math.max(baseMs, Duration.toMillis(max));
  const shift = Math.min(Math.max(0, attempts - 1), 20);
  return Math.min(baseMs * 2 ** shift, maxMs);
};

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
