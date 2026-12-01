// WARNING: owns no engine state: deleting the tab loses nothing and the next Run recreates it.
import { Effect, FileSystem, Option, Path } from "effect";
import type { PendingChoice } from "./board";
import { openFindingsIn } from "./output";
import type { RunFacts } from "./runs";

export interface SessionKey {
  session: string | null;
  workspaceId: string | null;
  workspaceLabel: string | null;
  cwd: string;
}

export interface AgentRow {
  key: string;
  name: string;
  agent: string;
  status: string;
  run: string;
  now: string | null;
}

export interface RunRow {
  id: string;
  dir: string;
  glyph: string;
  title: string;
  detail: string;
  at: number;
  target: string | null;
  // WARNING: the fan-out's own record: an ordinary chain's parent ends early, so parentage would misplace live runs.
  children: ReadonlyArray<string>;
  fixable: boolean;
  choice: PendingChoice | null;
  needsYou: boolean;
  outcome: string | null;
  gaps: number;
  obstacle: string | null;
  next: string | null;
  delivered: string | null;
}

const mtimeOf = Effect.fn("mtimeOf")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.map((s) => (Option.isSome(s.mtime) ? s.mtime.value.getTime() : 0)),
    Effect.orElseSucceed(() => 0),
  );
});

// WARNING: a shallow scan: a run that writes only below its top is not seen.
export const touchedDirAt = Effect.fn("touchedDirAt")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  let newest = 0;
  for (const name of names) {
    const at = yield* mtimeOf(path.join(dir, name));
    if (at > newest) {
      newest = at;
    }
  }
  return newest;
});

export const fixableRun = (run: Pick<RunFacts, "dir">) =>
  openFindingsIn(run.dir).pipe(Effect.map((open) => open > 0));

export function commitsBehind(behind: number) {
  return `${behind} commit${behind === 1 ? "" : "s"} behind`;
}

export interface Asking {
  index: number;
  typed: string;
}
