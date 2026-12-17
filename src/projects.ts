import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Clock, Deferred, Effect, Exit, FileSystem, Path, Result } from "effect";
import { configValue, gitlabHostOf, readConfig } from "./config";
import type { PluginEnv } from "./env";
import { forgeOfProject, projectFromRemote, shell } from "./mr";
import type { ProjectRecord } from "./project";
import { isString } from "./schema";

export type ProjectsRootSource = "config" | "gitte" | "home";

export const PROJECTS_ROOT_OPTION = "projects-root";

export const CHECKOUTS_CACHE_TTL_MS = 15_000;

export interface ProjectsRoot {
  path: string;
  source: ProjectsRootSource;
}

export const projectsRoot = Effect.fn("Projects.projectsRoot")(function* (env: PluginEnv) {
  const configured = configValue(yield* readConfig(env.userDir), "projects.root");
  if (isString(configured) && configured !== "") {
    const returned: ProjectsRoot = { path: configured, source: "config" };
    return returned;
  }
  const gitte = env.raw["GITTE_CWD"];
  if (gitte) {
    const returned: ProjectsRoot = { path: gitte, source: "gitte" };
    return returned;
  }
  const returned: ProjectsRoot = { path: env.home, source: "home" };
  return returned;
});

// WARNING: CEGO's deepest checkouts sit seven levels below a Projects root; one deeper is never found.
export const CHECKOUT_DEPTH = 7;
const SKIPPED = "node_modules";
const WALK_AT_ONCE = 32;
const REMOTES_CONCURRENCY = 16;

interface CheckoutsCacheEntry {
  readonly value: ReadonlyArray<string>;
  readonly expiresAt: number;
}

export interface GitCheckoutInfo {
  readonly gitDir: string;
  readonly commonDir: string;
  readonly head: string | null;
  readonly origin: ReadonlyArray<string>;
  readonly upstream: ReadonlyArray<string>;
  readonly needsFallback: boolean;
}

interface RemotesCacheEntry {
  readonly stamp: string;
  readonly info: GitCheckoutInfo;
}

const checkoutsCache = new Map<string, CheckoutsCacheEntry>();
const checkoutsInFlight = new Map<string, Deferred.Deferred<ReadonlyArray<string>>>();
const remotesCache = new Map<string, RemotesCacheEntry>();

export const clearProjectsCache = () => {
  checkoutsCache.clear();
  checkoutsInFlight.clear();
  remotesCache.clear();
};

function parseGitConfigValue(raw: string) {
  let inQuotes = false;
  let escaped = false;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    out += ch;
  }
  return Str.trim(out);
}

export function parseGitConfigRemotes(content: string) {
  const origin: Array<string> = [];
  const upstream: Array<string> = [];
  let section: "origin" | "upstream" | null = null;
  let needsFallback = false;

  for (const rawLine of Str.split(content, /\r?\n/)) {
    const line = Str.trimStart(rawLine);
    if (line === "" || pipe_(line, Str.startsWith("#")) || pipe_(line, Str.startsWith(";"))) {
      continue;
    }
    if (pipe_(line, Str.startsWith("["))) {
      const header = /^\[([a-zA-Z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\]/.exec(line);
      if (header === null) {
        section = null;
        continue;
      }
      const name = Str.toLowerCase(header[1] ?? "");
      const subsection = header[2];
      if (name === "include" || name === "includeif" || name === "url") {
        needsFallback = true;
        section = null;
      } else if (name === "remote" && (subsection === "origin" || subsection === "upstream")) {
        section = subsection;
      } else {
        section = null;
      }
      continue;
    }
    if (section === null) {
      continue;
    }
    const match = /^url\s*=\s*(.*)$/i.exec(line);
    if (match === null) {
      continue;
    }
    const value = parseGitConfigValue(match[1] ?? "");
    if (value === "") {
      continue;
    }
    if (section === "origin") {
      origin.push(value);
    } else {
      upstream.push(value);
    }
  }

  return { origin, upstream, needsFallback };
}

const statStamp = (info: FileSystem.File.Info) => {
  const mtime = Option.isSome(info.mtime) ? info.mtime.value.getTime() : 0;
  return `${info.type}:${String(info.size)}:${mtime}`;
};

const hasParentSegment = (value: string) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);

// WARNING: FileSystem.realPath and path.join collapse symlink/.. lexically; resolve symlinks before each "..".
const resolveRealDir = (checkoutDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!hasParentSegment(checkoutDir)) {
      return yield* fs.realPath(checkoutDir);
    }
    let current = path.isAbsolute(checkoutDir) ? path.parse(checkoutDir).root : ".";
    for (const segment of Str.split(checkoutDir, /[\\/]+/)) {
      if (segment === "" || segment === ".") {
        continue;
      }
      if (segment === "..") {
        current = path.dirname(yield* fs.realPath(current));
      } else {
        current = path.join(current, segment);
      }
    }
    return yield* fs.realPath(current);
  });

export const readGitCheckoutInfo = Effect.fn("Projects.readGitCheckoutInfo")(function* (
  checkoutDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realDir = yield* resolveRealDir(checkoutDir).pipe(Effect.result);
  if (Result.isFailure(realDir)) {
    return null;
  }
  const baseDir = hasParentSegment(checkoutDir) ? realDir.success : checkoutDir;
  const dotGit = path.join(baseDir, ".git");
  const dotGitStat = yield* fs.stat(dotGit).pipe(Effect.result);
  if (Result.isFailure(dotGitStat)) {
    return null;
  }

  let gitDir: string;
  if (dotGitStat.success.type === "Directory") {
    gitDir = dotGit;
  } else if (dotGitStat.success.type === "File") {
    const pointer = yield* fs.readFileString(dotGit).pipe(Effect.result);
    if (Result.isFailure(pointer)) {
      return null;
    }
    const firstLine = Str.trim(Str.split(pointer.success, /\r?\n/)[0] ?? "");
    const match = /^gitdir:\s*(.+)$/i.exec(firstLine);
    if (match === null) {
      return null;
    }
    gitDir = path.resolve(baseDir, Str.trim(match[1] ?? ""));
  } else {
    return null;
  }

  const commonDirFile = path.join(gitDir, "commondir");
  const commonDirRaw = yield* fs.readFileString(commonDirFile).pipe(Effect.result);
  const commonDir =
    Result.isSuccess(commonDirRaw) && Str.trim(commonDirRaw.success) !== ""
      ? path.resolve(gitDir, Str.trim(commonDirRaw.success))
      : gitDir;

  const configPath = path.join(commonDir, "config");
  const headPath = path.join(gitDir, "HEAD");
  const [configStat, headStat] = yield* Effect.all(
    [fs.stat(configPath).pipe(Effect.result), fs.stat(headPath).pipe(Effect.result)],
    { concurrency: 2 },
  );
  if (Result.isFailure(configStat)) {
    return null;
  }

  const stamp = `${baseDir}|${gitDir}|${commonDir}|${statStamp(configStat.success)}|${
    Result.isSuccess(headStat) ? statStamp(headStat.success) : "missing"
  }`;
  const cached = remotesCache.get(realDir.success);
  if (cached !== undefined && cached.stamp === stamp) {
    return cached.info;
  }

  const [configText, headText] = yield* Effect.all(
    [
      fs.readFileString(configPath).pipe(Effect.result),
      Result.isSuccess(headStat)
        ? fs.readFileString(headPath).pipe(Effect.result)
        : Effect.succeed(Result.fail(null)),
    ],
    { concurrency: 2 },
  );
  if (Result.isFailure(configText)) {
    return null;
  }

  const parsed = parseGitConfigRemotes(configText.success);
  const info: GitCheckoutInfo = {
    gitDir,
    commonDir,
    head: Result.isSuccess(headText) ? Str.trim(headText.success) : null,
    origin: parsed.origin,
    upstream: parsed.upstream,
    needsFallback: parsed.needsFallback,
  };
  remotesCache.set(realDir.success, { stamp, info });
  return info;
});

const scanCheckoutsUnder = Effect.fn("Projects.scanCheckoutsUnder")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<string> = [];
  const isDirectory = (dir: string) =>
    fs.stat(dir).pipe(
      Effect.result,
      Effect.map((info) => Result.isSuccess(info) && info.success.type === "Directory"),
    );
  // WARNING: a level at a time, its directories read together: one stat after another took seconds over a projects root of dozens of checkouts.
  let level = [root];
  for (let depth = 0; level.length > 0; depth += 1) {
    const at = depth;
    const below = yield* Effect.forEach(
      level,
      (dir) =>
        Effect.gen(function* () {
          if (yield* isDirectory(path.join(dir, ".git"))) {
            found.push(dir);
            return [];
          }
          if (at === CHECKOUT_DEPTH) {
            return [];
          }
          const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
          const children = Arr.map(
            Arr.filter(names, (name) => !pipe_(name, Str.startsWith(".")) && name !== SKIPPED),
            (name) => path.join(dir, name),
          );
          return yield* Effect.filter(children, isDirectory, { concurrency: WALK_AT_ONCE });
        }),
      { concurrency: WALK_AT_ONCE },
    );
    level = Arr.flatten(below);
  }
  return found.sort();
});

// WARNING: a .git file is a worktree, not a checkout, and nothing below a checkout is searched.
export const checkoutsUnder = Effect.fn("Projects.checkoutsUnder")(function* (root: string) {
  const path = yield* Path.Path;
  const key = path.resolve(root);
  const now = yield* Clock.currentTimeMillis;
  const cached = checkoutsCache.get(key);
  if (cached !== undefined && now < cached.expiresAt) {
    return [...cached.value];
  }

  const existing = checkoutsInFlight.get(key);
  if (existing !== undefined) {
    return [...(yield* Deferred.await(existing))];
  }

  const deferred = yield* Deferred.make<ReadonlyArray<string>>();
  checkoutsInFlight.set(key, deferred);
  return yield* scanCheckoutsUnder(root).pipe(
    Effect.tap((found) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((doneAt) => {
          checkoutsCache.set(key, {
            value: found,
            expiresAt: doneAt + CHECKOUTS_CACHE_TTL_MS,
          });
        }),
      ),
    ),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        checkoutsInFlight.delete(key);
      }).pipe(
        Effect.andThen(
          Exit.isSuccess(exit)
            ? Deferred.succeed(deferred, exit.value)
            : Deferred.done(deferred, exit),
        ),
        Effect.ignore,
      ),
    ),
    Effect.map((found) => [...found]),
  );
});

const remoteUrlsViaGit = (checkoutDir: string, remote: "origin" | "upstream") =>
  Effect.all(
    [
      shell("git", ["remote", "get-url", remote], checkoutDir),
      shell("git", ["config", "--get", `remote.${remote}.url`], checkoutDir),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.map((results) =>
      Arr.map(
        Arr.filter(results, (one) => one.code === 0),
        (one) => one.stdout,
      ),
    ),
  );

const matchingRemoteFor = (checkoutDir: string, named: string, project: string | null) =>
  Effect.gen(function* () {
    const wanted = Str.toLowerCase(project ?? named);
    const matches = (urls: ReadonlyArray<string>) =>
      Arr.some(
        Arr.map(urls, projectFromRemote),
        (actual) =>
          actual !== null &&
          (project === null
            ? Str.toLowerCase(
                pipe_(
                  actual,
                  Str.slice(Option.getOrElse(pipe_(actual, Str.indexOf("/")), () => -1) + 1),
                ),
              ) === wanted
            : Str.toLowerCase(actual) === wanted),
      );

    const info = yield* readGitCheckoutInfo(checkoutDir);
    for (const remote of ["origin", "upstream"] as const) {
      if (info !== null && !info.needsFallback) {
        const directUrls = remote === "origin" ? info.origin : info.upstream;
        if (matches(directUrls)) {
          return { path: checkoutDir, remote };
        }
        const hasUnparsedUrl = Arr.some(directUrls, (url) => projectFromRemote(url) === null);
        if (!hasUnparsedUrl) {
          continue;
        }
      }
      const gitUrls = yield* remoteUrlsViaGit(checkoutDir, remote);
      if (matches(gitUrls)) {
        return { path: checkoutDir, remote };
      }
    }
    return null;
  });

export const repositoryCheckout = Effect.fn("Projects.repositoryCheckout")(function* (
  env: PluginEnv,
  named: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const expanded = pipe_(named, Str.startsWith("~/"))
    ? path.join(env.home, pipe_(named, Str.slice(2)))
    : named;
  const local = yield* fs.stat(path.resolve(env.cwd, expanded)).pipe(Effect.result);
  if (
    (Result.isSuccess(local) && local.success.type === "Directory") ||
    pipe_(named, Str.startsWith("/")) ||
    pipe_(named, Str.startsWith(".")) ||
    pipe_(named, Str.startsWith("~"))
  ) {
    return null;
  }
  const trimmed = pipe_(named, Str.replace(/\/+$/, ""));
  const project = projectFromRemote(trimmed);
  const bare = project === null && /^[^/:\s]+(?:\/[^/:\s]+)+$/.test(trimmed);
  if (project === null && !bare) {
    return null;
  }
  const root = yield* projectsRoot(env);
  const checkouts = yield* checkoutsUnder(root.path);
  const matched = yield* Effect.forEach(
    checkouts,
    (checkout) => matchingRemoteFor(checkout, trimmed, project),
    { concurrency: REMOTES_CONCURRENCY },
  );
  const found = Arr.filter(
    matched,
    (one): one is { path: string; remote: "origin" | "upstream" } => one !== null,
  );
  if (found.length === 1) {
    return found[0]!;
  }
  return {
    error:
      found.length === 0
        ? `No checkout whose origin or upstream names "${named}" within ${CHECKOUT_DEPTH} directories of the Projects root ${root.path}: clone it there, or if it is deeper, set projects.root closer to it.`
        : `"${named}" names ${found.length} checkouts under ${root.path} (${Arr.join(
            Arr.map(found, (one) => one.path),
            ", ",
          )}); name its path.`,
  };
});

// WARNING: the configured URL too, as repositoryCheckout reads it: an insteadOf can rewrite a forge's URL to one that names no forge.
const originOf = (checkout: string) =>
  Effect.gen(function* () {
    const info = yield* readGitCheckoutInfo(checkout);
    if (info !== null && !info.needsFallback) {
      for (const raw of info.origin) {
        const named = projectFromRemote(raw);
        if (named !== null) {
          return named;
        }
      }
      if (info.origin.length === 0) {
        return null;
      }
    }
    for (const args of [
      ["remote", "get-url", "origin"],
      ["config", "--get", "remote.origin.url"],
    ]) {
      const url = yield* shell("git", ["-C", checkout, ...args]);
      const named = url.code === 0 ? projectFromRemote(url.stdout) : null;
      if (named !== null) {
        return named;
      }
    }
    return null;
  });

const onForge = (repository: string, gitlabHost: string) => {
  const here = forgeOfProject(Str.toLowerCase(repository), gitlabHost);
  return here.ok ? { repository: here.project, forge: here.forge.name } : { error: here.reason };
};

export const forgeIdentity = Effect.fn("Projects.forgeIdentity")(function* (
  env: PluginEnv,
  given: string,
) {
  const named = pipe_(Str.trim(given), Str.replace(/\/+$/, ""));
  const url = URL.parse(named);
  if (
    url !== null &&
    (url.password !== "" ||
      ((url.protocol === "https:" || url.protocol === "http:") && url.username !== ""))
  ) {
    return { error: "Use a repository URL without credentials" };
  }
  const gitlabHost = yield* gitlabHostOf(env);
  if (pipe_(named, Str.startsWith("/")) || pipe_(named, Str.startsWith("~"))) {
    const checkout = pipe_(named, Str.startsWith("~/"))
      ? `${env.home}/${pipe_(named, Str.slice(2))}`
      : named;
    const origin = yield* originOf(checkout);
    return origin === null
      ? { error: `${named} is not a checkout with an origin remote` }
      : onForge(origin, gitlabHost);
  }
  if (/[?#]/.test(named)) {
    return { error: "Use a repository URL without a query string or fragment" };
  }
  const remote = projectFromRemote(named);
  return remote === null
    ? { error: "Give a remote URL, host/path or a checkout path" }
    : onForge(remote, gitlabHost);
});

export const projectRepositories = Effect.fn("Projects.projectRepositories")(function* (
  env: PluginEnv,
  projects: ReadonlyArray<ProjectRecord>,
) {
  const gitlabHost = yield* gitlabHostOf(env);
  const naming = [
    ...Arr.filter(projects, (one) => one.archived_at === undefined),
    ...Arr.filter(projects, (one) => one.archived_at !== undefined),
  ];
  const found = yield* Effect.forEach(
    yield* checkoutsUnder((yield* projectsRoot(env)).path),
    (checkout) =>
      Effect.map(originOf(checkout), (origin) => {
        const read = origin === null ? null : onForge(origin, gitlabHost);
        if (read === null || "error" in read) {
          return [];
        }
        const listed = { path: checkout, repository: read.repository, forge: read.forge };
        return Option.match(
          Arr.findFirst(naming, (one) => one.repository === read.repository),
          {
            onNone: () => [listed],
            onSome: (one) => [{ ...listed, project: { id: one.id, name: one.name } }],
          },
        );
      }),
    { concurrency: WALK_AT_ONCE },
  );
  return Arr.flatten(found);
});
