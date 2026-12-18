import * as Arr from "effect/Array";
import { pipe as pipe_ } from "effect/Function";
import * as Str from "effect/String";
import { Effect, FileSystem, Path } from "effect";
import { HostRefused } from "./board-model";
import { SESSIONS_CLOSED } from "./own-words";

export interface PathBoundary {
  readonly closed?: ReadonlyArray<string> | undefined;
  readonly stateDir?: string | undefined;
  readonly allowInState?: ReadonlyArray<string> | undefined;
  readonly allowed?: ReadonlyArray<string> | undefined;
}

export interface SearchFilter {
  readonly roots: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
}

const refused = (reason: string) => new HostRefused({ reason });

const trimTrailingSlash = (root: string) =>
  root.length > 1 && pipe_(root, Str.endsWith("/")) ? pipe_(root, Str.slice(0, -1)) : root;

export const within = (candidate: string, roots: ReadonlyArray<string>) =>
  Arr.some(roots, (root) => {
    const top = trimTrailingSlash(root);
    return top === "/"
      ? pipe_(candidate, Str.startsWith("/"))
      : candidate === top || pipe_(candidate, Str.startsWith(`${top}/`));
  });

export const lineWithin = (line: string, filter: SearchFilter, context = false) =>
  Arr.some(filter.dirs, (root) => {
    const top = trimTrailingSlash(root);
    return top === "/"
      ? pipe_(line, Str.startsWith("/"))
      : line === top || pipe_(line, Str.startsWith(`${top}/`));
  }) ||
  Arr.some(filter.files, (root) => {
    const top = trimTrailingSlash(root);
    return (
      line === top ||
      pipe_(line, Str.startsWith(`${top}/`)) ||
      pipe_(line, Str.startsWith(`${top}:`)) ||
      (context &&
        pipe_(line, Str.startsWith(`${top}-`)) &&
        /^\d+-/.test(pipe_(line, Str.slice(top.length + 1))))
    );
  });

export const absolutePath = Effect.fn("PathBoundaries.absolute")(function* (path: string) {
  const paths = yield* Path.Path;
  return paths.isAbsolute(path)
    ? paths.normalize(path)
    : yield* refused(`${path} is not absolute: a path on a Machine is named from its root`);
});

export const realOf: (
  path: string,
) => Effect.Effect<string, HostRefused, FileSystem.FileSystem | Path.Path> = Effect.fn(
  "PathBoundaries.realOf",
)(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  let existing = path;
  let rest = "";
  for (let links = 0; ;) {
    const real = yield* fs.realPath(existing).pipe(Effect.option);
    if (real._tag === "Some") {
      return rest === "" ? real.value : paths.join(real.value, rest);
    }
    // WARNING: A dangling link is where a write through it lands.
    const target = yield* fs.readLink(existing).pipe(Effect.option);
    if (target._tag === "Some") {
      if (++links > 40) {
        return yield* refused(`${path} has too many links to follow`);
      }
      existing = paths.resolve(yield* realOf(paths.dirname(existing)), target.value);
      continue;
    }
    const parent = paths.dirname(existing);
    if (parent === existing) {
      return path;
    }
    rest = rest === "" ? paths.basename(existing) : paths.join(paths.basename(existing), rest);
    existing = parent;
  }
});

const resolveRoots = Effect.fn("PathBoundaries.resolveRoots")(function* (
  roots: ReadonlyArray<string>,
) {
  const paths = yield* Path.Path;
  const normalized = Arr.map(roots, (root) => trimTrailingSlash(paths.normalize(root)));
  const resolved = yield* Effect.forEach(normalized, (root) =>
    Effect.map(realOf(root), trimTrailingSlash),
  );
  return Arr.dedupe([...normalized, ...resolved]);
});

export const checkPathBoundary = Effect.fn("PathBoundaries.check")(function* (
  asked: string,
  boundary: PathBoundary,
  mode: "read" | "write" | "artefact",
) {
  const path = yield* absolutePath(asked);
  const real = yield* realOf(path);

  const closed = boundary.closed ?? [];
  if (closed.length > 0) {
    const shut = yield* resolveRoots(closed);
    if (within(path, shut) || within(real, shut)) {
      return yield* refused(`${path} ${SESSIONS_CLOSED}`);
    }
  }

  if (boundary.allowed !== undefined) {
    const ok = yield* resolveRoots(boundary.allowed);
    if (!within(real, ok)) {
      return yield* refused(`${path} is outside the permitted root`);
    }
  }

  if (boundary.stateDir !== undefined) {
    const stateRoots = yield* resolveRoots([boundary.stateDir]);
    if (within(path, stateRoots) || within(real, stateRoots)) {
      const permitted =
        mode === "write" || (boundary.allowInState?.length ?? 0) === 0
          ? []
          : yield* resolveRoots(boundary.allowInState!);
      if (permitted.length === 0 || !within(real, permitted)) {
        return yield* refused(
          mode === "write"
            ? `${path} is inside the host's state directory ${boundary.stateDir}, which only its operations change`
            : `${path} is inside the host's state directory ${boundary.stateDir}`,
        );
      }
    }
  }

  return { path, real };
});

export const searchFilter = Effect.fn("PathBoundaries.searchFilter")(function* (
  boundary: PathBoundary,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = [
    ...(boundary.closed ?? []),
    ...(boundary.stateDir === undefined ? [] : [boundary.stateDir]),
  ];
  if (raw.length === 0) {
    return { roots: [], dirs: [], files: [] } satisfies SearchFilter;
  }
  const roots = yield* resolveRoots(raw);
  const dirs: Array<string> = [];
  const files: Array<string> = [];
  for (const root of roots) {
    const info = yield* fs.stat(root).pipe(Effect.option);
    if (info._tag === "Some" && info.value.type !== "Directory") {
      files.push(root);
    } else {
      dirs.push(root);
    }
  }
  return { roots, dirs, files } satisfies SearchFilter;
});

export const hasBoundary = (boundary: PathBoundary) =>
  (boundary.closed?.length ?? 0) > 0 ||
  boundary.stateDir !== undefined ||
  boundary.allowed !== undefined;
