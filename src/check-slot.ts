import { Context } from "effect";
import type { Effect } from "effect";

export interface CheckSlot {
  recorded: string | null;
  admit: Effect.Effect<boolean> | null;
}
// WARNING: links a slot the memory wait took to the registry row of the Check it starts, so the two are counted once.
export const CurrentCheckSlot = Context.Reference<CheckSlot | null>("collie/CurrentCheckSlot", {
  defaultValue: () => null,
});
