import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Option } from "effect";
import { LANDED_STATES, readMrRef } from "./board-model";
import type { TaskView } from "./board-model";
import type { PluginEnv } from "./env";
import { defaultBase } from "./inputs";
import { fetchOriginBranch, shell, whatItSaid } from "./mr";
import { hostInstallation, listProjects } from "./project";
import type { ProjectRecord } from "./project";
import type { SharedBranch, SharedBranchRead, SharedBranchTrial } from "./project-model";
import { forgeIdentity, projectRepositories, projectsRoot } from "./projects";
import { slugify } from "./template";

const COMMITS_SHOWN = 10;
const FIELD = String.fromCharCode(31);

export const sharedBranchOf = (name: string) => `feature/${slugify(name, 60)}`;

const checkoutOf = Effect.fn("SharedBranches.checkoutOf")(function* (
  env: PluginEnv,
  project: ProjectRecord,
) {
  if (project.repository === undefined) {
    return yield* Effect.fail(
      `${project.name} names no repository; set one with collie project repository --project ${project.id} <repository> first`,
    );
  }
  const repository = project.repository;
  const found = Arr.findFirst(
    yield* projectRepositories(env, [project]),
    (one) => one.repository === repository,
  );
  if (Option.isNone(found)) {
    return yield* Effect.fail(
      `no checkout of ${repository} under the Projects root ${(yield* projectsRoot(env)).path}; clone it there`,
    );
  }
  const path = found.value.path;
  const target = yield* defaultBase(shell, path);
  if (target === null) {
    return yield* Effect.fail(`the default branch of ${repository} could not be read in ${path}`);
  }
  return { path, target };
});

const fetched = Effect.fn("SharedBranches.fetched")(function* (path: string, branch: string) {
  const got = yield* fetchOriginBranch(shell, path, branch);
  const returned: { readonly ref: string } | { readonly why: string } =
    got.code === 0
      ? { ref: got.ref }
      : { why: `${branch} could not be fetched from origin: ${whatItSaid(got)}` };
  return returned;
});

export const createSharedBranch = Effect.fn("SharedBranches.create")(function* (
  env: PluginEnv,
  project: ProjectRecord,
  given: { readonly name: string; readonly branch?: string | undefined },
) {
  const name = Str.trim(given.name);
  if (name === "") {
    return yield* Effect.fail("a shared branch needs a name");
  }
  const branch = Str.trim(given.branch ?? "") || sharedBranchOf(name);
  const shared = project.shared_branches ?? [];
  if (Arr.some(shared, (one) => one.name === name)) {
    return yield* Effect.fail(`${project.name} already has a shared branch named "${name}"`);
  }
  if (Arr.some(shared, (one) => one.branch === branch)) {
    return yield* Effect.fail(`${project.name} already shares ${branch}`);
  }
  const { path, target } = yield* checkoutOf(env, project);
  if (branch === target) {
    return yield* Effect.fail(`${branch} is the default branch, which shared branches merge into`);
  }
  if ((yield* shell("git", ["check-ref-format", `refs/heads/${branch}`], path)).code !== 0) {
    return yield* Effect.fail(`${branch} is not a branch name`);
  }
  const listed = yield* shell(
    "git",
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    path,
  );
  if (listed.code !== 0) {
    return yield* Effect.fail(`origin could not be read: ${whatItSaid(listed)}`);
  }
  const existing = Str.split(Str.trim(listed.stdout), /\s+/)[0] ?? "";
  if (existing !== "") {
    return { name, branch, target, sha: existing, adopted: true };
  }
  const base = yield* fetched(path, target);
  if ("why" in base) {
    return yield* Effect.fail(base.why);
  }
  const sha = Str.trim((yield* shell("git", ["rev-parse", base.ref], path)).stdout);
  const pushed = yield* shell(
    "git",
    ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`],
    path,
  );
  if (pushed.code !== 0) {
    return yield* Effect.fail(`origin refused ${branch}: ${whatItSaid(pushed)}`);
  }
  return { name, branch, target, sha, adopted: false };
});

export const sharingProjectOf = Effect.fn("SharedBranches.sharingProjectOf")(function* (
  env: PluginEnv,
  cwd: string,
  branches: ReadonlyArray<string>,
) {
  const sharing = Arr.filter(
    yield* listProjects,
    (one) =>
      one.archived_at === undefined &&
      Arr.some(one.shared_branches ?? [], (shared) => branches.includes(shared.branch)),
  );
  if (sharing.length === 0) {
    return null;
  }
  const here = yield* forgeIdentity(env, cwd);
  if ("error" in here) {
    return null;
  }
  return Arr.findFirst(
    sharing,
    (one) => Str.toLowerCase(one.repository ?? "") === here.repository,
  ).pipe(Option.getOrNull);
});

const mergeTrial = Effect.fn("SharedBranches.mergeTrial")(function* (
  path: string,
  ours: string,
  theirs: string,
) {
  const version = Str.trim((yield* shell("git", ["--version"], path)).stdout);
  const [major = 0, minor = 0] = Arr.map(/(\d+)\.(\d+)/.exec(version)?.slice(1) ?? [], Number);
  if (major < 2 || (major === 2 && minor < 38)) {
    const old: SharedBranchTrial = {
      state: "unavailable",
      why: `${version || "this git"} cannot merge without a checkout; git 2.38 or later can`,
    };
    return old;
  }
  const merged = yield* shell(
    "git",
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs],
    path,
  );
  if (merged.code === 0) {
    const clean: SharedBranchTrial = { state: "clean" };
    return clean;
  }
  if (merged.code === 1) {
    const files = Arr.dedupe(
      Arr.filter(Arr.drop(Str.split(merged.stdout, "\n"), 1), (line) => line !== ""),
    );
    const conflicts: SharedBranchTrial = { state: "conflicts", files };
    return conflicts;
  }
  const failed: SharedBranchTrial = { state: "unavailable", why: whatItSaid(merged) };
  return failed;
});

type Repository = { readonly id: string; readonly repository?: string | undefined };

export const progressOf = (
  views: ReadonlyArray<TaskView>,
  projects: ReadonlyArray<Repository>,
  project: Repository,
  branch: string,
  behind: SharedBranchRead["behind"],
  localInstallation?: string | null,
) => {
  const repository = Str.toLowerCase(project.repository ?? "");
  const repositoryOf = (view: TaskView) =>
    Str.toLowerCase(
      (view.mr === null ? null : readMrRef(view.mr)?.project) ??
        (view.projectId !== null &&
        view.projectId !== undefined &&
        (localInstallation === undefined ||
          (localInstallation !== null && view.projectId.installation === localInstallation))
          ? Arr.findFirst(projects, (one) => one.id === view.projectId?.id).pipe(
              Option.flatMapNullishOr((one) => one.repository),
              Option.getOrElse(() => ""),
            )
          : ""),
    );
  const tasks = Arr.map(
    Arr.filter(
      views,
      (view) =>
        view.target?.shared !== undefined &&
        view.target.branch === branch &&
        view.mrState !== "closed" &&
        repository !== "" &&
        repositoryOf(view) === repository,
    ),
    (view) => ({
      task: view.id,
      mr: view.mr,
      state:
        view.mr === null
          ? ("none" as const)
          : view.mrState !== null && LANDED_STATES.has(view.mrState)
            ? ("merged" as const)
            : ("open" as const),
    }),
  );
  const own = Arr.findFirst(
    views,
    (view) => view.branch === branch && repository !== "" && repositoryOf(view) === repository,
  ).pipe(Option.getOrNull);
  const returned: Pick<SharedBranchRead, "tasks" | "final" | "ready"> = {
    tasks,
    final: own === null ? null : { task: own.id, mr: own.mr },
    ready:
      behind?.count === 0 && tasks.length > 0 && Arr.every(tasks, (one) => one.state === "merged"),
  };
  return returned;
};

const readOne = Effect.fn("SharedBranches.readOne")(function* (
  path: string,
  projects: ReadonlyArray<ProjectRecord>,
  project: ProjectRecord,
  target: string,
  base: { readonly ref: string } | { readonly why: string },
  one: SharedBranch,
  views: ReadonlyArray<TaskView>,
  localInstallation: string | null,
) {
  const head = yield* fetched(path, one.branch);
  if ("why" in base || "why" in head) {
    const returned: SharedBranchRead = {
      ...one,
      ...progressOf(views, projects, project, one.branch, null, localInstallation),
      target,
      behind: null,
      trial: {
        state: "unavailable",
        why: "why" in base ? base.why : "why" in head ? head.why : "",
      },
    };
    return returned;
  }
  const range = `${head.ref}..${base.ref}`;
  const revList = yield* shell("git", ["rev-list", "--count", range], path);
  const countText = Str.trim(revList.stdout);
  const count = countText === "" ? Number.NaN : Number(countText);
  if (revList.code !== 0 || !Number.isInteger(count) || count < 0) {
    const why =
      revList.code !== 0
        ? `git rev-list failed: ${whatItSaid(revList)}`
        : `git rev-list returned an invalid count: ${countText || "(empty)"}`;
    const returned: SharedBranchRead = {
      ...one,
      ...progressOf(views, projects, project, one.branch, null, localInstallation),
      target,
      behind: null,
      trial: { state: "unavailable", why },
    };
    return returned;
  }
  const logged = yield* shell(
    "git",
    ["log", "-n", String(COMMITS_SHOWN), "--format=%H%x1f%s%x1f%cI", range],
    path,
  );
  if (logged.code !== 0) {
    const returned: SharedBranchRead = {
      ...one,
      ...progressOf(views, projects, project, one.branch, null, localInstallation),
      target,
      behind: null,
      trial: { state: "unavailable", why: `git log failed: ${whatItSaid(logged)}` },
    };
    return returned;
  }
  const commits = Arr.flatMap(Str.split(Str.trim(logged.stdout), "\n"), (line) => {
    const [sha, subject = "", at = ""] = Str.split(line, FIELD);
    return sha === "" ? [] : [{ sha, subject, at }];
  });
  const returned: SharedBranchRead = {
    ...one,
    ...progressOf(views, projects, project, one.branch, { count, commits }, localInstallation),
    target,
    behind: { count, commits },
    trial: yield* mergeTrial(path, head.ref, base.ref),
  };
  return returned;
});

// WARNING: computed when asked, never on a clock; it fetches into refs/collie/targets only, so no checkout, index or HEAD moves.
export const readSharedBranches = Effect.fn("SharedBranches.read")(function* (
  env: PluginEnv,
  project: ProjectRecord,
  views: ReadonlyArray<TaskView>,
) {
  const shared = project.shared_branches ?? [];
  if (shared.length === 0) {
    const none: ReadonlyArray<SharedBranchRead> = [];
    return none;
  }
  const { path, target } = yield* checkoutOf(env, project);
  const base = yield* fetched(path, target);
  const projects = yield* listProjects;
  const localInstallation = yield* hostInstallation(env.stateDir).pipe(
    Effect.orElseSucceed(() => null),
  );
  return yield* Effect.forEach(shared, (one) =>
    readOne(path, projects, project, target, base, one, views, localInstallation),
  );
});
