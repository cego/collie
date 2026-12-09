import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Option, Order, Path } from "effect";
import type { ProjectSuggestion } from "./board-model";
import { gitlabHostOf } from "./config";
import type { PluginEnv } from "./env";
import { forgeOfProject, projectFromRemote, shell } from "./mr";
import { dismissedSuggestions, isArchived, listProjects } from "./project";
import { checkoutsUnder, projectsRoot } from "./projects";
import { checkoutsOfTasks, membershipOf, unsortedTasks } from "./task";
import type { TaskRecord } from "./task";

interface Checkout {
  readonly repository: string;
  readonly forge: "github" | "gitlab";
  readonly main: string | null;
}

// WARNING: read again only when another Run is recorded at the path, so an origin changed in place waits for one.
const known = new Map<string, { readonly runs: number; readonly read: Checkout | null }>();

const realPath = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.realPath(path).pipe(Effect.orElseSucceed(() => path)),
  );

const metadataOf = (checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const marker = path.join(checkout, ".git");
    const info = yield* fs.stat(marker).pipe(Effect.option);
    if (Option.isNone(info)) {
      return null;
    }
    if (info.value.type === "Directory") {
      return yield* realPath(marker);
    }
    const pointer = yield* fs.readFileString(marker).pipe(Effect.option);
    return Option.isNone(pointer)
      ? null
      : yield* realPath(
          path.resolve(checkout, Str.trim(pipe(pointer.value, Str.replace(/^gitdir:/, "")))),
        );
  });

// WARNING: Git records no path to a primary checkout, so it is the checkout under the root whose .git resolves to the shared metadata.
const primariesUnder = (root: string) =>
  Effect.gen(function* () {
    const checkouts = yield* checkoutsUnder(root, true).pipe(Effect.orElseSucceed(() => []));
    const metadata = yield* Effect.forEach(checkouts, metadataOf, { concurrency: 8 });
    return new Map<string, string>(
      Arr.flatMap(Arr.zip(metadata, checkouts), ([kept, checkout]) =>
        kept === null ? [] : [[kept, checkout] as const],
      ),
    );
  });

type Primaries = Effect.Effect<
  ReadonlyMap<string, string>,
  never,
  FileSystem.FileSystem | Path.Path
>;

const mainTree = (revParsed: string, primaries: Primaries) =>
  Effect.gen(function* () {
    const [top = "", own = "", common = ""] = Str.split(Str.trim(revParsed), "\n");
    if (own === common) {
      return yield* realPath(top);
    }
    return (yield* primaries).get(yield* realPath(common)) ?? null;
  });

const checkoutAt = (
  path: string,
  gitlabHost: string,
  root: string,
  primaries: Primaries,
  runs: number,
) =>
  Effect.gen(function* () {
    const key = `${gitlabHost}:${root}:${path}`;
    const cached = known.get(key);
    if (cached !== undefined && cached.runs === runs) {
      return cached.read;
    }
    const [origin, parsed] = yield* Effect.all([
      shell("git", ["-C", path, "remote", "get-url", "origin"]),
      shell("git", [
        "-C",
        path,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ]),
    ]);
    const remote = origin.code === 0 ? projectFromRemote(origin.stdout) : null;
    const forge = remote === null ? null : forgeOfProject(Str.toLowerCase(remote), gitlabHost);
    const read: Checkout | null =
      forge === null || !forge.ok || parsed.code !== 0
        ? null
        : {
            repository: forge.project,
            forge: forge.forge.name,
            main: yield* mainTree(parsed.stdout, primaries),
          };
    known.set(key, { runs, read });
    return read;
  });

const titled = (repository: string) => Str.capitalize(Arr.lastNonEmpty(Str.split(repository, "/")));

export interface Suggested {
  readonly suggestion: ProjectSuggestion;
  readonly members: ReadonlyArray<{ readonly id: string; readonly seq: number }>;
}

const byTasks = Order.mapInput(
  Order.Tuple([Order.flip(Order.Number), Order.String]),
  (one: Suggested) => [one.members.length, one.suggestion.key] as const,
);

export const deriveSuggestions = Effect.fn("Suggestions.derive")(function* (
  env: PluginEnv,
  among?: ReadonlyArray<string>,
) {
  const unsorted = yield* unsortedTasks(among);
  if (unsorted.length === 0) {
    return [];
  }
  const projects = yield* listProjects;
  const dismissed = new Set(yield* dismissedSuggestions);
  const gitlabHost = yield* gitlabHostOf(env);
  const root = yield* realPath((yield* projectsRoot(env)).path);
  const under = (path: string | null) =>
    path !== null && (path === root || Str.startsWith(`${root}/`)(path));
  const primaries = yield* Effect.cached(primariesUnder(root));
  const ran = yield* checkoutsOfTasks(Arr.map(unsorted, (task) => task.id));
  const named = new Set(
    Arr.flatMap(projects, (one) =>
      isArchived(one) || one.repository === undefined ? [] : [one.repository],
    ),
  );
  const linked = new Set(
    Arr.flatMap(projects, (one) => (one.linear === undefined ? [] : [one.linear.id])),
  );
  const byRepository = new Map<
    string,
    { readonly forge: "github" | "gitlab"; readonly tasks: Array<TaskRecord> }
  >();
  const byLinear = new Map<string, Array<TaskRecord>>();
  const runsAt = new Map<string, number>();
  for (const one of ran) {
    runsAt.set(one.path, (runsAt.get(one.path) ?? 0) + 1);
  }
  for (const task of unsorted) {
    const paths = Arr.dedupe([
      task.cwd,
      ...Arr.flatMap(ran, (one) => (one.task === task.id ? [one.path] : [])),
    ]);
    const checkouts = Arr.flatMap(
      yield* Effect.forEach(
        paths,
        (path) => checkoutAt(path, gitlabHost, root, primaries, runsAt.get(path) ?? 0),
        {
          concurrency: 8,
        },
      ),
      (one) => (one === null ? [] : [one]),
    );
    if (Arr.dedupe(Arr.map(checkouts, (one) => one.repository)).length > 1) {
      continue;
    }
    const rooted = Arr.findFirst(checkouts, (one) => under(one.main));
    if (rooted._tag === "Some") {
      const { repository, forge } = rooted.value;
      if (!named.has(repository)) {
        const group = byRepository.get(repository) ?? { forge, tasks: [] };
        group.tasks.push(task);
        byRepository.set(repository, group);
      }
      continue;
    }
    const issued = task.linear_project;
    if (issued !== undefined && !linked.has(issued.id)) {
      byLinear.set(issued.id, [...(byLinear.get(issued.id) ?? []), task]);
    }
  }
  const sharedLinear = (tasks: ReadonlyArray<TaskRecord>) => {
    const issued = Arr.filter(tasks, (task) => task.linear !== undefined);
    const first = issued[0]?.linear_project;
    return first !== undefined &&
      !linked.has(first.id) &&
      Arr.every(issued, (task) => task.linear_project?.id === first.id)
      ? first
      : undefined;
  };
  const membersOf = (tasks: ReadonlyArray<TaskRecord>) =>
    Arr.map(tasks, (task) => ({ id: task.id, seq: membershipOf(task).seq }));
  const made: Array<Suggested> = [
    ...Arr.map([...byRepository], ([repository, { forge, tasks }]) => {
      const linear = sharedLinear(tasks);
      const named: ProjectSuggestion = {
        key: `repo:${repository}`,
        name: linear?.name ?? titled(repository),
        repository,
        forge,
        tasks: Arr.sort(
          Arr.map(tasks, (task) => task.id),
          Order.String,
        ),
      };
      const suggestion = linear === undefined ? named : { ...named, linear };
      return { suggestion, members: membersOf(tasks) };
    }),
    ...Arr.flatMap([...byLinear], ([id, tasks]) => {
      const linear = tasks[0]?.linear_project;
      if (linear === undefined) {
        return [];
      }
      const suggestion: ProjectSuggestion = {
        key: `linear:${id}`,
        name: linear.name,
        linear,
        tasks: Arr.sort(
          Arr.map(tasks, (task) => task.id),
          Order.String,
        ),
      };
      return [{ suggestion, members: membersOf(tasks) }];
    }),
  ];
  return Arr.sort(
    Arr.filter(made, (one) => !dismissed.has(one.suggestion.key)),
    byTasks,
  );
});

export const projectSuggestions = (env: PluginEnv, among?: ReadonlyArray<string>) =>
  Effect.map(
    deriveSuggestions(env, among),
    Arr.map((one) => one.suggestion),
  );
