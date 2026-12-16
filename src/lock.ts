import * as Cause from "effect/Cause";
import { Duration, Effect, Path } from "effect";
import { withLock } from "./file-lock";

export {
  LOCK_CLAIM_SPACING_MS,
  breakStaleLock,
  currentPid,
  ensureLockDir,
  holderLives,
  holdsLock,
  lockHolder,
  lockWriteIsFresh,
  processStartTime,
  releaseOwnLock,
  signalProcess,
  withLock,
} from "./file-lock";
export type { LockHolder } from "./file-lock";

export const hostLockOf = (stateDir: string) => `${stateDir}/host.lock`;

// WARNING: A loser waits out the winner, then reads what it wrote, rather than failing as busy.
export const READ_WRITE_LOCK_BUDGET = Duration.seconds(30);

// WARNING: Every writer of a Run's files takes it, so two amendments cannot both write.
export function withDirLock<A, E, R>(
  dir: string,
  effect: Effect.Effect<A, E, R>,
  budget: Duration.Duration = READ_WRITE_LOCK_BUDGET,
) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const lock = path.join(dir, "run.json.lock");
    return yield* withLock(
      lock,
      Effect.fail(new Cause.TimeoutError(`${lock} could not be acquired; not writing unlocked`)),
      effect,
      budget,
    );
  });
}
