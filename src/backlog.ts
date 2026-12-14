import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Data, Effect, Option, Result } from "effect";
import type { ProjectBacklog } from "./board-model";
import { gitlabHostOf } from "./config";
import type { PluginEnv } from "./env";
import { forgeHttpLayer } from "./forge/http";
import { LinearIndex } from "./linear-index";
import { linearBacklog, linearCredentials } from "./linear";
import { forgeOfProject, projectFromRemote, shell } from "./mr";
import { readProject } from "./project";
import type { ProjectRecord } from "./project";
import { readTask } from "./task";

type Item = ProjectBacklog["items"][number];

class NoProject extends Data.TaggedError("NoProject")<{ readonly message: string }> {}

const issueList = (repository: string, forge: "github" | "gitlab") =>
  `https://${repository}/${forge === "gitlab" ? "-/issues" : "issues"}`;

// WARNING: a forge issue is admitted through the Linear intake table, keyed by its repository, which no Linear workspace id can equal.
export const issueKey = (number: number) => `#${number}`;

type IssueNamed =
  | { readonly repository: string; readonly number: number }
  | { readonly error: string };

export const parseIssue: (given: string, repository: string | undefined) => IssueNamed = (
  given,
  repository,
) => {
  const trimmed = Str.trim(given);
  const bare = /^#(\d+)$/.exec(trimmed);
  if (bare !== null) {
    return repository === undefined
      ? {
          error: `${trimmed} needs a Project with a repository; give the issue's URL or host/path#n`,
        }
      : { repository, number: Number(bare[1]) };
  }
  const named =
    /^(?:https?:\/\/)?([^#?\s]+?)(?:\/-)?\/issues\/(\d+)\/?$/.exec(trimmed) ??
    /^([^#?\s]+)#(\d+)$/.exec(trimmed);
  const remote = named === null ? null : projectFromRemote(named[1] ?? "");
  return named === null || remote === null
    ? { error: `"${trimmed}" is not an issue: give its URL, host/path#n, or #n` }
    : { repository: Str.toLowerCase(remote), number: Number(named[2]) };
};

const forgeOfRepository = Effect.fn("Backlog.forgeOf")(function* (
  env: PluginEnv,
  repository: string,
) {
  return forgeOfProject(repository, yield* gitlabHostOf(env));
});

export const readIssues = Effect.fn("Backlog.readIssues")(function* (
  env: PluginEnv,
  repository: string,
  numbers?: ReadonlyArray<number>,
) {
  const here = yield* forgeOfRepository(env, repository);
  if (!here.ok) {
    return { ok: false as const, reason: here.reason };
  }
  return yield* here.forge
    .issues(here.project, env.home, shell, numbers)
    .pipe(Effect.provide(forgeHttpLayer));
});

const taskOf = Effect.fn("Backlog.taskOf")(function* (
  link: { readonly installation: string; readonly task: string } | undefined,
  label: string,
) {
  if (link === undefined) {
    return {};
  }
  const local = yield* readTask(link.task);
  return { task: { installation: link.installation, id: link.task, name: local?.label ?? label } };
});

const linked = Effect.fn("Backlog.linked")(function* (
  workspace: string,
  items: ReadonlyArray<Item & { readonly key: string; readonly label: string }>,
) {
  const rows = yield* LinearIndex.use((index) =>
    index.taken(
      workspace,
      Arr.map(items, (one) => one.key),
    ),
  );
  return yield* Effect.forEach(items, ({ key, label, ...item }) =>
    Effect.map(
      taskOf(Option.getOrUndefined(Arr.findFirst(rows, (row) => row.issue === key)), label),
      (task) => ({ ...item, ...task }),
    ),
  );
});

const linearSource = Effect.fn("Backlog.linear")(function* (
  env: PluginEnv,
  link: NonNullable<ProjectRecord["linear"]>,
  after: string | undefined,
) {
  const source = { kind: "linear" as const, name: link.name, url: link.url };
  const page = yield* linearCredentials(env).pipe(
    Effect.flatMap((creds) => linearBacklog(creds, link, after)),
    Effect.result,
  );
  if (Result.isFailure(page)) {
    const returned: ProjectBacklog = {
      source,
      items: [],
      next: null,
      unreadable: { reason: page.failure.message, fix: page.failure.fix },
    };
    return returned;
  }
  const items = yield* linked(
    link.workspace,
    Arr.map(page.success.issues, (one) => {
      const item = {
        key: one.id,
        label: `${one.identifier} ${one.title}`,
        ref: one.identifier,
        title: one.title,
        state: one.state.name,
        url: one.url,
      };
      return one.assignee === null ? item : { ...item, assignee: one.assignee.name };
    }),
  );
  const returned: ProjectBacklog = { source, items, next: page.success.next };
  return returned;
});

const issuesSource = Effect.fn("Backlog.issues")(function* (
  env: PluginEnv,
  repository: string,
  forge: "github" | "gitlab",
) {
  const source = { kind: "issues" as const, repository, forge, url: issueList(repository, forge) };
  const listed = yield* readIssues(env, repository);
  if (!listed.ok) {
    const returned: ProjectBacklog = {
      source,
      items: [],
      next: null,
      unreadable: {
        reason: listed.reason,
        fix: `check that this Machine is signed in to ${forge === "github" ? "GitHub (gh auth login)" : "GitLab (glab auth login)"} with access to ${repository}`,
      },
    };
    return returned;
  }
  const items = yield* linked(
    repository,
    Arr.map(listed.issues, (one) => ({
      key: issueKey(one.number),
      label: `${issueKey(one.number)} ${one.title}`,
      ref: issueKey(one.number),
      title: one.title,
      state: "Open",
      url: one.url,
    })),
  );
  const returned: ProjectBacklog = { source, items, next: null };
  return returned;
});

export const projectBacklog = Effect.fn("Backlog.project")(function* (
  env: PluginEnv,
  id: string,
  after?: string,
) {
  const project = yield* readProject(id);
  if (project === null) {
    return yield* new NoProject({ message: `No Project ${id} on this Machine` });
  }
  if (project.linear !== undefined) {
    return yield* linearSource(env, project.linear, after);
  }
  if (project.repository !== undefined) {
    return yield* issuesSource(env, project.repository, project.forge ?? "github");
  }
  const returned: ProjectBacklog = {
    source: null,
    items: [],
    next: null,
    unreadable: {
      reason: `Project "${project.name}" has no Linear project and no repository`,
      fix: "link a Linear project, or give the Project a repository",
    },
  };
  return returned;
});

export const backlogText = (project: string, read: ProjectBacklog) =>
  Arr.join(
    [
      read.source === null
        ? `Project ${project} has no backlog source.`
        : read.source.kind === "linear"
          ? `Linear project "${read.source.name}" (${read.source.url}), its open issues:`
          : `The open issues of ${read.source.repository} (${read.source.url}):`,
      ...(read.unreadable === undefined
        ? read.items.length === 0
          ? ["(none open)"]
          : []
        : [`Collie could not read it: ${read.unreadable.reason}. Fix: ${read.unreadable.fix}`]),
      ...Arr.map(
        read.items,
        (one) =>
          `- ${one.ref} ${one.title} [${one.state}]${one.assignee === undefined ? "" : ` · ${one.assignee}`} · ${one.url}${
            one.task === undefined ? "" : ` · Task ${one.task.id} on ${one.task.installation}`
          }`,
      ),
      ...(read.next === null
        ? []
        : [`More: collie_backlog {"project":"${project}","after":"${read.next}"}`]),
    ],
    "\n",
  );
