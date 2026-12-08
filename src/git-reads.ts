import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Clock, Effect, FileSystem, Path, pipe } from "effect";
import { stamp } from "./branches";
import type { Ran, Runner } from "./mr";

export const GIT_RECHECK_MS = 30 * 60_000;

interface Reads {
  readonly stamp: string;
  readonly at: number;
  readonly ran: Map<string, Ran>;
}

const known = new Map<string, Reads>();

const stampOf = (fs: FileSystem.FileSystem, path: Path.Path, cwd: string) =>
  Effect.gen(function* () {
    const text = (file: string) =>
      fs.readFileString(file).pipe(
        Effect.map(Str.trim),
        Effect.orElseSucceed(() => ""),
      );
    const pointer = yield* text(`${cwd}/.git`);
    const own = pipe(pointer, Str.startsWith("gitdir: "))
      ? path.resolve(cwd, pipe(pointer, Str.slice("gitdir: ".length)))
      : `${cwd}/.git`;
    const commondir = yield* text(`${own}/commondir`);
    const common = commondir === "" ? own : path.resolve(own, commondir);
    const head = yield* text(`${own}/HEAD`);
    const ref = pipe(head, Str.startsWith("ref: "))
      ? [`${common}/${pipe(head, Str.slice("ref: ".length))}`]
      : [];
    const stamps = yield* Effect.forEach(
      [
        cwd,
        `${cwd}/.git`,
        `${own}/HEAD`,
        `${own}/index`,
        ...ref,
        `${common}/packed-refs`,
        `${common}/FETCH_HEAD`,
        `${common}/worktrees`,
      ],
      (file) => stamp(fs, file),
    );
    return Arr.join([head, ...stamps], "|");
  });

// WARNING: only for commands that read: an answer is reused until the checkout's stamps move or GIT_RECHECK_MS passes, since git status and ls-remote move no stamp.
export const gitReads = <R>(run: Runner<R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;
    for (const [cwd, reads] of known) {
      if (now - reads.at >= GIT_RECHECK_MS) {
        known.delete(cwd);
      }
    }
    const reads: Runner<R> = (cmd, args, cwd, env) =>
      Effect.gen(function* () {
        const at = yield* stampOf(fs, path, cwd);
        const was = known.get(cwd);
        const kept =
          was !== undefined && was.stamp === at
            ? was
            : { stamp: at, at: yield* Clock.currentTimeMillis, ran: new Map<string, Ran>() };
        known.set(cwd, kept);
        const key = Arr.join([cmd, ...args], "\0");
        const answered = kept.ran.get(key);
        if (answered !== undefined) {
          return answered;
        }
        const ran = yield* run(cmd, args, cwd, env);
        kept.ran.set(key, ran);
        return ran;
      });
    return reads;
  });
