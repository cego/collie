import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect, FileSystem, Path, Result } from "effect";
import { configValue, gitlabHostOf, readConfig } from "./config";
import type { PluginEnv } from "./env";
import { forgeOfProject, projectFromRemote, shell } from "./mr";
import type { ProjectRecord } from "./project";
import { isString } from "./schema";

export type ProjectsRootSource = "config" | "gitte" | "home";

export const PROJECTS_ROOT_OPTION = "projects-root";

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

// WARNING: a .git file is a worktree, not a checkout, and nothing below a checkout is searched.
export const checkoutsUnder = Effect.fn("Projects.checkoutsUnder")(function* (root: string) {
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
  const project = projectFromRemote(pipe_(named, Str.replace(/\/+$/, "")));
  const bare = project === null && /^[^/:\s]+(?:\/[^/:\s]+)+$/.test(named);
  if (project === null && !bare) {
    return null;
  }
  const root = yield* projectsRoot(env);
  const found: Array<{ path: string; remote: string }> = [];
  for (const path of yield* checkoutsUnder(root.path)) {
    for (const remote of ["origin", "upstream"]) {
      const url = yield* shell("git", ["remote", "get-url", remote], path);
      const configured = yield* shell("git", ["config", "--get", `remote.${remote}.url`], path);
      const names = Arr.map(
        Arr.filter([url, configured], (one) => one.code === 0),
        (one) => projectFromRemote(one.stdout),
      );
      if (
        Arr.some(
          names,
          (actual) =>
            actual !== null &&
            (project === null
              ? pipe_(
                  actual,
                  Str.slice(Option.getOrElse(pipe_(actual, Str.indexOf("/")), () => -1) + 1),
                ) === named
              : actual === project),
        )
      ) {
        found.push({ path, remote });
        break;
      }
    }
  }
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
