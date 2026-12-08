import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Clock, Effect, FileSystem, Path, pipe } from "effect";
import { stamp } from "./branches";
import type { Ran, Runner } from "./mr";

export const GIT_RECHECK_MS = 3 * 60_000;

interface Reads {
  readonly stamp: string;
  readonly at: number;
  readonly ran: Map<string, Ran>;
}

const known = new Map<string, Reads>();

const textOf = (fs: FileSystem.FileSystem, file: string) =>
  fs.readFileString(file).pipe(
    Effect.map(Str.trim),
    Effect.orElseSucceed(() => ""),
  );

const dirsOf = (fs: FileSystem.FileSystem, path: Path.Path, cwd: string) =>
  Effect.gen(function* () {
    const pointer = yield* textOf(fs, `${cwd}/.git`);
    const own = pipe(pointer, Str.startsWith("gitdir: "))
      ? path.resolve(cwd, pipe(pointer, Str.slice("gitdir: ".length)))
      : `${cwd}/.git`;
    const commondir = yield* textOf(fs, `${own}/commondir`);
    return { own, common: commondir === "" ? own : path.resolve(own, commondir) };
  });

const stampOf = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  every: boolean,
  checkout = true,
) =>
  Effect.gen(function* () {
    const text = (file: string) => textOf(fs, file);
    const { own, common } = yield* dirsOf(fs, path, cwd);
    const headOf = (dir: string) =>
      Effect.gen(function* () {
        const head = yield* text(`${dir}/HEAD`);
        const ref = pipe(head, Str.startsWith("ref: "))
          ? [`${common}/${pipe(head, Str.slice("ref: ".length))}`]
          : [];
        return { head, files: [`${dir}/HEAD`, ...ref] };
      });
    const linked = every
      ? Arr.map(
          yield* fs.readDirectory(`${common}/worktrees`).pipe(Effect.orElseSucceed(() => [])),
          (name) => `${common}/worktrees/${name}`,
        )
      : [];
    const heads = yield* Effect.forEach(every ? [common, ...linked] : [own], headOf);
    const remotes = Arr.map(
      yield* fs
        .readDirectory(`${common}/refs/remotes`, { recursive: true })
        .pipe(Effect.orElseSucceed(() => [])),
      (name) => `${common}/refs/remotes/${name}`,
    );
    const stamps = yield* Effect.forEach(
      [
        ...(checkout ? [cwd, `${cwd}/.git`, `${own}/index`] : []),
        `${own}/locked`,
        `${common}/packed-refs`,
        `${common}/refs/remotes`,
        ...remotes,
        `${common}/FETCH_HEAD`,
        ...Arr.flatMap(heads, (one) => one.files),
        ...(every
          ? [
              `${common}/worktrees`,
              ...Arr.flatMap(linked, (dir) => [`${dir}/gitdir`, `${dir}/locked`]),
            ]
          : []),
      ],
      (file) => stamp(fs, file),
    );
    return Arr.join([...Arr.map(heads, (one) => one.head), ...stamps], "|");
  });

// WARNING: leaves out the index and the checkout's directories, which a git status may rewrite.
export const nominationOf = (cwd: string) =>
  Effect.gen(function* () {
    return yield* stampOf(yield* FileSystem.FileSystem, yield* Path.Path, cwd, false, false);
  });

export const linkedOf = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { common } = yield* dirsOf(fs, yield* Path.Path, cwd);
    return yield* Effect.forEach(
      yield* fs.readDirectory(`${common}/worktrees`).pipe(Effect.orElseSucceed(() => [])),
      (name) =>
        Effect.map(textOf(fs, `${common}/worktrees/${name}/gitdir`), (to) => `${name}\0${to}`),
    );
  });

// WARNING: only for commands that read; a status is always asked, since a file changed below a checkout's root moves no stamp.
export const gitReads = <R>(run: Runner<R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;
    for (const [at, reads] of known) {
      if (now - reads.at >= GIT_RECHECK_MS) {
        known.delete(at);
      }
    }
    const reads: Runner<R> = (cmd, args, cwd, env) =>
      Effect.gen(function* () {
        if (args[0] === "status") {
          return yield* run(cmd, args, cwd, env);
        }
        const key = Arr.join([cmd, ...args], "\0");
        const every = args[0] === "worktree";
        const where = `${cwd}\0${every ? "every" : "own"}`;
        const at = yield* stampOf(fs, path, cwd, every);
        const was = known.get(where);
        const kept: Reads =
          was !== undefined && was.stamp === at
            ? was
            : { stamp: at, at: yield* Clock.currentTimeMillis, ran: new Map<string, Ran>() };
        known.set(where, kept);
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
