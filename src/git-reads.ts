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

const clean = (args: ReadonlyArray<string>, ran: Ran) =>
  args[0] === "status" && ran.code === 0 && Str.trim(ran.stdout) === "";

// WARNING: only for commands that read. Within one gitReads every answer is reused; across them only while the checkout's stamps hold and for GIT_RECHECK_MS, and never a clean status, since a file edited or added below the root moves no stamp.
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
    const asked = new Map<string, Ran>();
    const reads: Runner<R> = (cmd, args, cwd, env) =>
      Effect.gen(function* () {
        const key = Arr.join([cmd, ...args], "\0");
        const mine = asked.get(`${cwd}\0${key}`);
        if (mine !== undefined) {
          return mine;
        }
        const every = args[0] === "worktree";
        const where = `${cwd}\0${every ? "every" : "own"}`;
        const at = yield* stampOf(fs, path, cwd, every);
        const was = known.get(where);
        const kept =
          was !== undefined && was.stamp === at
            ? was
            : { stamp: at, at: yield* Clock.currentTimeMillis, ran: new Map<string, Ran>() };
        known.set(where, kept);
        const ran = kept.ran.get(key) ?? (yield* run(cmd, args, cwd, env));
        asked.set(`${cwd}\0${key}`, ran);
        if (!clean(args, ran)) {
          kept.ran.set(key, ran);
        }
        return ran;
      });
    return reads;
  });
