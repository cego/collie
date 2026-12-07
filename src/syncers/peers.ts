import { Effect, Queue } from "effect";
import { syncer } from "../costs";

// WARNING: a linked peer does not tell when its host starts serving calls, so a report owed to it is offered again on this clock.
export const nextLinked = <A>(linked: Queue.Dequeue<A>, owed: boolean) =>
  owed
    ? syncer(Queue.take(linked).pipe(Effect.timeoutOption("5 seconds")))
    : Effect.asSome(Queue.take(linked));
