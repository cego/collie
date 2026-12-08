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
  readonly watched: Map<string, string>;
}

const known = new Map<string, Reads>();

const stampOf = (fs: FileSystem.FileSystem, path: Path.Path, cwd: string, every: boolean) =>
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
    const stamps = yield* Effect.forEach(
      [
        cwd,
        `${cwd}/.git`,
        `${own}/index`,
        `${common}/packed-refs`,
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

const named = (path: Path.Path, args: ReadonlyArray<string>, cwd: string, ran: Ran) =>
  args[0] === "status"
    ? Arr.flatMap(
        Arr.filter(Str.split(ran.stdout, "\n"), (line) => line.length > 3),
        (line: string) => {
          const file = path.join(
            cwd,
            Arr.lastNonEmpty(Str.split(pipe(line, Str.slice(3), Str.replaceAll('"', "")), " -> ")),
          );
          return [file, path.dirname(file)];
        },
      )
    : [];

// WARNING: only for commands that read; a file changed below a clean checkout's root is seen only after GIT_RECHECK_MS.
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
    const stamps = (files: Iterable<string>) =>
      Effect.forEach(files, (file) => Effect.map(stamp(fs, file), (at) => [file, at] as const));
    const reads: Runner<R> = (cmd, args, cwd, env) =>
      Effect.gen(function* () {
        const key = Arr.join([cmd, ...args], "\0");
        const every = args[0] === "worktree";
        const where = `${cwd}\0${every ? "every" : "own"}`;
        const at = yield* stampOf(fs, path, cwd, every);
        const was = known.get(where);
        const held =
          was !== undefined &&
          was.stamp === at &&
          Arr.every(
            yield* stamps(was.watched.keys()),
            ([file, current]) => was.watched.get(file) === current,
          );
        const kept: Reads = held
          ? was
          : {
              stamp: at,
              at: yield* Clock.currentTimeMillis,
              ran: new Map<string, Ran>(),
              watched: new Map<string, string>(),
            };
        known.set(where, kept);
        const answered = kept.ran.get(key);
        if (answered !== undefined) {
          return answered;
        }
        const ran = yield* run(cmd, args, cwd, env);
        for (const [file, current] of yield* stamps(named(path, args, cwd, ran))) {
          kept.watched.set(file, current);
        }
        kept.ran.set(key, ran);
        return ran;
      });
    return reads;
  });
