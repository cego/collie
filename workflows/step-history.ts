import { Context, Effect } from "effect";

export const HasLeftStep = Context.Reference<
  (runId: string, key: string) => Effect.Effect<boolean>
>("collie/internal/HasLeftStep", { defaultValue: () => () => Effect.succeed(false) });
