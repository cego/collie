import { Effect, FileSystem, Option, Path } from "effect";
import * as Str from "effect/String";
import { fileURLToPath, pathToFileURL } from "node:url";
import { urlScheme, webUrl } from "./url";

export type LinkDeps = {
  readonly opener: string;
  readonly which: (command: string) => string | null;
  readonly spawn: (argv: ReadonlyArray<string>, detached: boolean) => void;
  readonly external: (url: string) => void;
  readonly appWindow: (
    url: string,
  ) => Effect.Effect<ReadonlyArray<string> | null, never, FileSystem.FileSystem>;
  readonly evidenceDir: string | undefined;
};

export const openerArgv = (opener: string, target: string) =>
  Str.startsWith("-")(target) ? null : [opener, target];

const privateRoot = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const canonical = yield* fs.realPath(root).pipe(Effect.option);
    if (Option.isNone(canonical)) {
      return null;
    }
    const info = yield* fs.stat(canonical.value).pipe(Effect.option);
    if (Option.isNone(info)) {
      return null;
    }
    const owner = Option.getOrUndefined(info.value.uid);
    const euid = process.geteuid?.();
    if (
      info.value.type !== "Directory" ||
      (info.value.mode & 0o077) !== 0 ||
      euid === undefined ||
      owner !== euid
    ) {
      return null;
    }
    return canonical.value;
  }).pipe(Effect.orElseSucceed(() => null));

const evidenceFile = (url: string, root: string | undefined) =>
  Effect.gen(function* () {
    if (root === undefined || root === "" || urlScheme(url) !== "file:") {
      return null;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!path.isAbsolute(root)) {
      return null;
    }
    const decoded = yield* Effect.try(() => fileURLToPath(url)).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      return null;
    }
    const canonicalRoot = yield* privateRoot(root);
    if (canonicalRoot === null) {
      return null;
    }
    const canonicalFile = yield* fs.realPath(decoded.value).pipe(Effect.option);
    if (Option.isNone(canonicalFile)) {
      return null;
    }
    const info = yield* fs.stat(canonicalFile.value).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") {
      return null;
    }
    const relative = path.relative(canonicalRoot, canonicalFile.value);
    if (
      relative === "" ||
      relative === ".." ||
      Str.startsWith(`..${path.sep}`)(relative) ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    return canonicalFile.value;
  }).pipe(Effect.orElseSucceed(() => null));

export const linkHandlers = (deps: LinkDeps) => {
  const launch = (argv: ReadonlyArray<string>, detached: boolean) =>
    Effect.try(() => deps.spawn(argv, detached)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const openWith = (url: string) =>
    Effect.gen(function* () {
      const argv = openerArgv(deps.opener, url);
      if (argv === null) {
        return false;
      }
      if (deps.which(deps.opener) === null) {
        return yield* Effect.try(() => deps.external(url)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      return yield* launch(argv, false);
    });

  const openUrl = (url: string) => {
    const web = webUrl(url);
    return web === null ? Effect.succeed(false) : openWith(web);
  };

  const openLink = (url: string) =>
    Effect.gen(function* () {
      const web = webUrl(url);
      if (web !== null) {
        const command = yield* deps.appWindow(web).pipe(Effect.orElseSucceed(() => null));
        if (command !== null && command.length > 0) {
          const opened = yield* launch(command, true);
          if (opened) {
            return true;
          }
        }
        return yield* openWith(web);
      }
      const file = yield* evidenceFile(url, deps.evidenceDir);
      if (file === null) {
        return false;
      }
      return yield* openWith(pathToFileURL(file).href);
    });

  return { openUrl, openLink };
};
