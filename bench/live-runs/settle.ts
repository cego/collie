import { Effect } from "effect";

export const settled = <A>(read: Effect.Effect<A>, steady: (earlier: A, later: A) => boolean) => {
  const from = (earlier: A): Effect.Effect<A> =>
    Effect.andThen(Effect.sleep("1 second"), read).pipe(
      Effect.filterOrElse((later) => steady(earlier, later), from),
    );
  return Effect.flatMap(read, from).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail("the host's moved facts and board did not settle within 30 s"),
    }),
  );
};
