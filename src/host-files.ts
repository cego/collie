import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { mediaTypeOf } from "./attachments";
import { HostRefused, PART_BYTES } from "./board-model";
import type { HostFile } from "./board-model";
import { isString } from "./schema";
import {
  checkPathBoundary,
  hasBoundary,
  lineWithin,
  searchFilter,
  within,
} from "./path-boundaries";
import type { PathBoundary } from "./path-boundaries";

export const FOUND_LIMIT = 100;
export const SEARCH_LIMIT = 10_000;
const SEARCH_TIME = "20 seconds";
export const LINE_LIMIT = 500;

const refused = (reason: string) => new HostRefused({ reason });

const toBoundary = (input: PathBoundary | string) =>
  isString(input) ? ({ stateDir: input } satisfies PathBoundary) : input;

export const readPart = Effect.fn("HostFiles.read")(function* (
  asked: string,
  offset = 0,
  length = PART_BYTES,
  boundary: PathBoundary = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const { path } = yield* checkPathBoundary(asked, boundary, "read");
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const info = yield* fs.stat(path);
      if (info.type !== "File") {
        return yield* refused(`${path} is not a file`);
      }
      const size = Number(info.size);
      const from = Math.min(Math.max(0, offset), size);
      const handle = yield* fs.open(path, { flag: "r" });
      yield* handle.seek(BigInt(from), "start");
      const bytes = yield* handle.readAlloc(
        Math.min(Math.max(0, Math.min(length, PART_BYTES)), size - from),
      );
      const content = Base64.encode(Option.getOrElse(bytes, () => new Uint8Array()));
      return { path, size, mediaType: mediaTypeOf(path), content } satisfies HostFile;
    }),
  ).pipe(
    Effect.mapError((cause) => (Schema.is(HostRefused)(cause) ? cause : refused(String(cause)))),
  );
});

const expanded: (segment: string) => ReadonlyArray<string> = (segment) => {
  const braces = /\{([^{}]*)\}/.exec(segment);
  if (braces === null) {
    return [segment];
  }
  const [before, after] = [
    pipe_(segment, Str.slice(0, braces.index)),
    pipe_(segment, Str.slice(braces.index + braces[0].length)),
  ];
  return Arr.flatMap(Str.split(braces[1]!, ","), (one) => expanded(before + one + after));
};

const dotNames = (pattern: string) =>
  Arr.filter(Arr.flatMap(Str.split(pattern, "/"), expanded), (name) =>
    pipe_(name, Str.startsWith(".")),
  );

// WARNING: Unlike Effect Glob's `**`, named dot segments match at any depth.
const reaches = (pattern: string) => {
  const glob = new Bun.Glob(pattern);
  const dotted = Arr.map(dotNames(pattern), (segment) => new Bun.Glob(segment));
  return (relative: string) =>
    glob.match(relative) &&
    Arr.every(
      Str.split(relative, "/"),
      (segment) =>
        !pipe_(segment, Str.startsWith(".")) || Arr.some(dotted, (one) => one.match(segment)),
    );
};

export const globFiles = Effect.fn("HostFiles.glob")(function* (
  pattern: string,
  dir: string,
  bound = SEARCH_LIMIT,
  boundary: PathBoundary = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* searchRoot(dir, boundary);
  const shut = yield* searchFilter(boundary);
  const paths = yield* Path.Path;
  const matches = reaches(pattern);
  const keep = (line: string) => matches(paths.relative(root, line)) && !within(line, shut.roots);
  const dotted = dotNames(pattern);
  yield* fs
    .readDirectory(root)
    .pipe(Effect.mapError((cause) => refused(`${root} cannot be listed: ${String(cause)}`)));
  const rg = Bun.which("rg");
  // WARNING: Links below the root are not followed, and dot directories are entered only where the pattern names them.
  const listed = yield* (
    rg === null || dotted.length > 0
      ? searched(
          "find",
          [
            "-H",
            root,
            "-mindepth",
            "1",
            "-name",
            ".*",
            ...Arr.flatMap(dotted, (name) => ["!", "-name", name]),
            "-prune",
            "-o",
            "-type",
            "f",
            "-print",
          ],
          root,
          bound,
          bound,
          keep,
        )
      : searched(rg, ["--files", "--no-ignore", "--no-messages", root], root, bound, bound, keep)
  ).pipe(Effect.mapError((cause) => refused(`the search of ${root} failed: ${String(cause)}`)));
  const found = listed.lines;
  const matched: Array<{ readonly path: string; readonly at: number }> = [];
  for (const path of found) {
    const info = yield* fs.stat(path).pipe(Effect.option);
    if (info._tag === "Some") {
      matched.push({
        path,
        at: Option.match(info.value.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
      });
    }
  }
  matched.sort((a, b) => b.at - a.at || pipe_(a.path, Str.localeCompare(b.path)));
  return {
    paths: Arr.map(matched.slice(0, FOUND_LIMIT), ({ path }) => path),
    omitted: Math.max(0, matched.length - FOUND_LIMIT),
  };
});

export interface GrepAsked {
  readonly pattern: string;
  readonly path: string;
  readonly glob?: string | undefined;
  readonly type?: string | undefined;
  readonly outputMode?: "content" | "files_with_matches" | "count" | undefined;
  readonly ignoreCase?: boolean | undefined;
  readonly lineNumbers?: boolean | undefined;
  readonly before?: number | undefined;
  readonly after?: number | undefined;
  readonly context?: number | undefined;
  readonly headLimit?: number | undefined;
  readonly multiline?: boolean | undefined;
}

const count = (flag: string, value: number | undefined) =>
  value === undefined ? [] : [flag, String(value)];

const rgArgs = (asked: GrepAsked, mode: string, nullPrefix = false) => [
  "--with-filename",
  ...(nullPrefix ? ["--null"] : []),
  "--no-messages",
  "--max-columns",
  String(LINE_LIMIT),
  "--max-columns-preview",
  ...(mode === "files_with_matches"
    ? ["--files-with-matches"]
    : mode === "count"
      ? ["--count"]
      : []),
  ...(asked.ignoreCase ? ["-i"] : []),
  ...(mode === "content" && asked.lineNumbers ? ["-n"] : []),
  ...(mode === "content" ? [...count("-B", asked.before), ...count("-A", asked.after)] : []),
  ...(mode === "content" ? count("-C", asked.context) : []),
  ...(asked.glob === undefined ? [] : ["--glob", asked.glob]),
  ...(asked.type === undefined ? [] : ["--type", asked.type]),
  ...(asked.multiline ? ["-U", "--multiline-dotall"] : []),
  "--",
  asked.pattern,
];

const grepArgs = (asked: GrepAsked, mode: string, nullPrefix = false) => [
  "-r",
  "-s",
  "-H",
  "-E",
  ...(nullPrefix ? ["--null"] : []),
  ...(mode === "files_with_matches" ? ["-l"] : mode === "count" ? ["-c"] : []),
  ...(asked.ignoreCase ? ["-i"] : []),
  ...(mode === "content" && asked.lineNumbers ? ["-n"] : []),
  ...(mode === "content" ? [...count("-B", asked.before), ...count("-A", asked.after)] : []),
  ...(mode === "content" ? count("-C", asked.context) : []),
  ...(asked.glob === undefined ? [] : [`--include=${asked.glob}`]),
  "--",
  asked.pattern,
];

const searched = (
  cmd: string,
  args: ReadonlyArray<string>,
  cwd: string,
  limit: number,
  bound: number,
  keep: (line: string) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(cmd, args, { cwd, stdout: "pipe", stderr: "ignore", extendEnv: true }),
    );
    const lines: Array<string> = [];
    let seen = 0;
    const done = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line !== "" && keep(line)),
      Stream.take(bound),
      Stream.runForEach((line) =>
        Effect.sync(() => {
          if (seen++ < limit) {
            lines.push(line);
          }
        }),
      ),
      Effect.timeoutOption(SEARCH_TIME),
    );
    const code = seen >= bound || Option.isNone(done) ? 0 : Number(yield* handle.exitCode);
    return { lines, omitted: seen - lines.length, code };
  }).pipe(Effect.scoped);

export const grepFiles = Effect.fn("HostFiles.grep")(function* (
  asked: GrepAsked,
  bound = SEARCH_LIMIT,
  boundary: PathBoundary = {},
) {
  const root = yield* searchRoot(asked.path, boundary);
  const shut = yield* searchFilter(boundary);
  const mode = asked.outputMode ?? "files_with_matches";
  const hasContext =
    mode === "content" &&
    (asked.before !== undefined || asked.after !== undefined || asked.context !== undefined);
  const forceLineNumbers = hasContext && shut.files.length > 0 && !asked.lineNumbers;
  const searchAsked = forceLineNumbers ? { ...asked, lineNumbers: true } : asked;
  const splitNull = (line: string) =>
    Option.map(
      pipe_(line, Str.indexOf("\0")),
      (at) => [pipe_(line, Str.slice(0, at)), pipe_(line, Str.slice(at + 1))] as const,
    );
  // WARNING: A line names its file first, then a separator that varies with the mode.
  const keep = (line: string) =>
    forceLineNumbers
      ? Option.match(splitNull(line), {
          onNone: () => true,
          onSome: ([file]) => !within(file, shut.roots),
        })
      : !lineWithin(line, shut, hasContext);
  const rg = Bun.which("rg");
  // WARNING: A file is no working directory: a search of one file runs beside it.
  const cwd = (yield* (yield* FileSystem.FileSystem).stat(root).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  ))
    ? root
    : (yield* Path.Path).dirname(root);
  const limit = Math.min(asked.headLimit ?? FOUND_LIMIT, FOUND_LIMIT);
  const found = yield* (
    rg === null
      ? searched(
          "grep",
          [...grepArgs(searchAsked, mode, forceLineNumbers), root],
          cwd,
          limit,
          bound,
          keep,
        )
      : searched(
          rg,
          [...rgArgs(searchAsked, mode, forceLineNumbers), root],
          cwd,
          limit,
          bound,
          keep,
        )
  ).pipe(Effect.mapError((cause) => refused(`the search of ${root} failed: ${String(cause)}`)));
  // WARNING: Exit 1 is nothing matched; above it with matches, some files could not be read.
  if (found.code > 1 && found.lines.length === 0) {
    return yield* refused(`the search of ${root} failed (exit ${found.code})`);
  }
  const stripLineNumber = (line: string) =>
    Option.match(splitNull(line), {
      onNone: () => line,
      onSome: ([file, rest]) => {
        const matched = /^(\d+)([:-])([\s\S]*)$/.exec(rest);
        return matched === null ? `${file}:${rest}` : `${file}${matched[2]}${matched[3]}`;
      },
    });
  return {
    text: Arr.join(
      Arr.map(found.lines, (line) =>
        pipe_(forceLineNumbers ? stripLineNumber(line) : line, Str.slice(0, LINE_LIMIT)),
      ),
      "\n",
    ),
    omitted: found.omitted,
  };
});

const searchRoot = Effect.fn("HostFiles.searchRoot")(function* (
  asked: string,
  boundary: PathBoundary,
) {
  const { path, real } = yield* checkPathBoundary(asked, boundary, "read");
  return hasBoundary(boundary) ? real : path;
});

export const writeWhole = Effect.fn("HostFiles.write")(function* (
  asked: string,
  content: string,
  stateOrBoundary: string | PathBoundary,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { path } = yield* checkPathBoundary(asked, toBoundary(stateOrBoundary), "write");
  yield* fs.makeDirectory(paths.dirname(path), { recursive: true });
  yield* fs.writeFileString(path, content);
  return { path, bytes: new TextEncoder().encode(content).length };
});

export const editString = Effect.fn("HostFiles.edit")(function* (
  asked: {
    readonly path: string;
    readonly oldString: string;
    readonly newString: string;
    readonly replaceAll?: boolean | undefined;
  },
  stateOrBoundary: string | PathBoundary,
) {
  const fs = yield* FileSystem.FileSystem;
  const { path } = yield* checkPathBoundary(asked.path, toBoundary(stateOrBoundary), "write");
  if (asked.oldString === asked.newString) {
    return yield* refused("old_string and new_string are the same: there is nothing to change");
  }
  const text = yield* fs.readFile(path).pipe(
    Effect.flatMap((bytes) =>
      Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => refused(`${path} is not UTF-8 text, so it is not edited`),
      }),
    ),
  );
  const replaced = asked.oldString === "" ? 0 : Str.split(text, asked.oldString).length - 1;
  if (replaced === 0) {
    return yield* refused(`old_string is not in ${path}`);
  }
  if (replaced > 1 && !asked.replaceAll) {
    return yield* refused(
      `old_string is in ${path} ${replaced} times: give more of the text around it to make it unique, or set replace_all`,
    );
  }
  yield* fs.writeFileString(
    path,
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Replacement text is literal, including dollar sequences; Effect String only accepts replacement syntax.
    text.replaceAll(asked.oldString, () => asked.newString),
  );
  return { path, replaced };
});
