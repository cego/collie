import * as Arr from "effect/Array";
import { Context, Deferred, Effect, Exit } from "effect";

export interface CheckSlot {
  recorded: string | null;
  admit: ((claimed: boolean) => Effect.Effect<boolean>) | null;
}
// WARNING: links a slot the memory wait took to the registry row of the Check it starts, so the two are counted once.
export const CurrentCheckSlot = Context.Reference<CheckSlot | null>("collie/CurrentCheckSlot", {
  defaultValue: () => null,
});

// WARNING: counted in this process as well as in the registry, so Checks admitted together cannot pass the cap before either is recorded.
const slots = new Map<string, { taken: Set<CheckSlot>; freed: Deferred.Deferred<void> }>();
export const slotsOf = (stateDir: string) => {
  const found = slots.get(stateDir) ?? { taken: new Set(), freed: Deferred.makeUnsafe<void>() };
  slots.set(stateDir, found);
  return found;
};

export const slotsHeld = (rows: ReadonlySet<string>, taken: ReadonlySet<CheckSlot>) =>
  rows.size +
  Arr.filter([...taken], (one) => one.recorded === null || !rows.has(one.recorded)).length;

// WARNING: a Check with no slot of its own, such as a measurement run, is not yet in rows as it starts.
export const checksHeld = (
  rows: ReadonlySet<string>,
  taken: ReadonlySet<CheckSlot>,
  mine: CheckSlot | null,
) => slotsHeld(rows, taken) + (mine !== null && taken.has(mine) ? 0 : 1);

export const slotFreed = (stateDir: string) =>
  Effect.sync(() => {
    const own = slotsOf(stateDir);
    Deferred.doneUnsafe(own.freed, Exit.void);
    own.freed = Deferred.makeUnsafe<void>();
  });
