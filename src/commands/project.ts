import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Path, Result } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { hostProjectRepositories, hostProjects } from "../lifecycle";
import { actAsked } from "../lifecycle";
import { mutation } from "../envelope";
import type { Call, CollieError, Result as CommandResult } from "../envelope";
import type { PluginEnv } from "../env";
import type { PlatformServices } from "../platform";
import { isArchived, isStarred } from "../project";
import type { ProjectRecord } from "../project";
import { err } from "../operations";
import { answering, cliDoor, mutating, requestIdFlag } from "./shared";
import { callTool } from "../tools";
const line = (project: ProjectRecord) =>
  `${project.id}\t${project.name}${isStarred(project) ? "\tstarred" : ""}${
    isArchived(project) ? "\tarchived" : ""
  }`;
const list = Command.make("list", {}, () =>
  answering((env) =>
    Effect.gen(function* () {
      const projects = yield* hostProjects(env);
      const data = Arr.map(projects, (project) => ({
        ...project,
        starred: isStarred(project),
        archived: isArchived(project),
      }));
      return {
        ok: true,
        data: { projects: data },
        human: Arr.join(Arr.map(data, line), "\n") || "No Projects yet.",
      };
    }),
  ),
).pipe(
  Command.withDescription("Every Project this Machine owns, and whether it is starred or archived"),
);
const nameFlag = Flag.String("name").pipe(Flag.withDescription("What the sidebar calls it"));
const REPOSITORY_FORMS =
  "A remote URL (HTTPS or SSH), host/path, or a checkout whose origin names it";
// WARNING: the host resolves a checkout path itself, so one relative to this shell is made absolute here.
const repositoryGiven = (env: PluginEnv, repository: string | null) =>
  Effect.gen(function* () {
    if (
      repository === null ||
      /^(?:https?|ssh):\/\//i.test(Str.trim(repository)) ||
      Str.startsWith("~/")(repository)
    ) {
      return { repository, usesCwd: false };
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const local = path.resolve(env.cwd, repository);
    const info = yield* fs.stat(local).pipe(Effect.result);
    const directory = Result.isSuccess(info) && info.success.type === "Directory";
    const scp = /^(?:[^@:/\s]+@)?[^@:/\s]+\.[^@:/\s]+:/.test(Str.trim(repository));
    return {
      repository: directory ? local : repository,
      usesCwd: !path.isAbsolute(repository) && (directory || !scp),
    };
  });
const mutatingRepository = (
  operation: "project_create" | "project_set_repository",
  args: Call["args"] & { readonly repository: string | null },
  requestId: Option.Option<string>,
  apply: (
    env: PluginEnv,
    id: string,
    repository: string | null,
  ) => Effect.Effect<CommandResult, CollieError, PlatformServices>,
) =>
  answering((env) =>
    Effect.gen(function* () {
      const { repository, usesCwd } = yield* repositoryGiven(env, args.repository);
      return yield* mutation(
        env,
        { operation, run: null, destination: usesCwd ? "cwd" : undefined, args },
        requestId,
        (id) => apply(env, id, repository),
      );
    }),
  );
const create = Command.make(
  "create",
  {
    name: nameFlag,
    repository: Flag.String("repository").pipe(
      Flag.withDescription(`The Project's repository. ${REPOSITORY_FORMS}`),
      Flag.optional,
    ),
    linear: Flag.String("linear").pipe(
      Flag.withDescription("The Linear project to link: its URL, slug id or id"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ name, repository, linear, requestId }) =>
    mutatingRepository(
      "project_create",
      { name, repository: Option.getOrNull(repository), linear: Option.getOrNull(linear) },
      requestId,
      (env, id, repository) =>
        Effect.gen(function* () {
          const named = repository === null ? {} : { repository };
          const linked = Option.isSome(linear) ? { linear: linear.value } : {};
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind: "project_create" as const, name, ...named, ...linked }],
            request: id,
          });
          if (done === undefined || done.state !== "applied" || done.project === undefined) {
            return err("operation_failed", done?.note || "The host did not create a Project.");
          }
          return {
            ok: true as const,
            data: { project: done.project },
            human: `Created ${done.note}`,
          };
        }),
    ),
).pipe(Command.withDescription("Create a Project this Machine owns"));
const change = (
  name: string,
  kind:
    | "project_star"
    | "project_unstar"
    | "project_archive"
    | "project_restore"
    | "project_unlink_linear",
  said: string,
  title: string,
) =>
  Command.make(
    name,
    {
      project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
      requestId: requestIdFlag,
    },
    ({ project, requestId }) =>
      mutating({ operation: kind, run: null, args: { project } }, requestId, (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind, project }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || `The host did not ${said} it.`);
          }
          return { ok: true as const, data: { project }, human: done.note };
        }),
      ),
  ).pipe(Command.withDescription(`${title} a Project`));
const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);
const handover = Command.make(
  "handover",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    about: optional("about", "A question: the commitments most relevant to it come first"),
    task: optional("task", "Only this Task's commitments"),
    source: optional("source", "Only the commitments from this source"),
    closed: Flag.Boolean("closed").pipe(
      Flag.withDescription("Also the fulfilled and cancelled ones, with their outcome"),
      Flag.withDefault(false),
    ),
  },
  (asked) =>
    answering((env) =>
      Effect.map(
        callTool(env, "collie_handover", {
          project: asked.project,
          ...Option.match(asked.about, { onNone: () => ({}), onSome: (about) => ({ about }) }),
          ...Option.match(asked.task, { onNone: () => ({}), onSome: (task) => ({ task }) }),
          ...Option.match(asked.source, { onNone: () => ({}), onSome: (source) => ({ source }) }),
          closed: asked.closed,
        }),
        (text) => ({ ok: true as const, data: { handover: text }, human: text }),
      ),
    ),
).pipe(Command.withDescription("A Project's handover: the commitments its Manager keeps open"));
const guidance = Command.make(
  "guidance",
  {
    project: optional("project", "Only this Project's; omit for every Project, archived ones too"),
  },
  (asked) =>
    answering((env) =>
      Effect.map(
        callTool(
          env,
          "collie_guidance",
          Option.match(asked.project, { onNone: () => ({}), onSome: (project) => ({ project }) }),
        ),
        (text) => ({ ok: true as const, data: { guidance: text }, human: text }),
      ),
    ),
).pipe(
  Command.withDescription(
    "A Project's guidance: the wording the operator approved, and the proposals pending or rejected",
  ),
);
const linkLinear = Command.make(
  "link-linear",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    linear: Flag.String("linear").pipe(
      Flag.withDescription("The Linear project's URL, slug id or id, in this Machine's workspace"),
    ),
    requestId: requestIdFlag,
  },
  ({ project, linear, requestId }) =>
    mutating(
      { operation: "project_link_linear", run: null, args: { project, linear } },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind: "project_link_linear" as const, project, linear }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not link it.");
          }
          return { ok: true as const, data: { project }, human: done.note };
        }),
    ),
).pipe(Command.withDescription("Link a Project to a Linear project, its planning backlog"));
const repository = Command.make(
  "repository",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    repository: Argument.String("repository").pipe(
      Argument.withDescription(REPOSITORY_FORMS),
      Argument.optional,
    ),
    clear: Flag.Boolean("clear").pipe(
      Flag.withDescription("Name no repository"),
      Flag.withDefault(false),
    ),
    requestId: requestIdFlag,
  },
  (asked) =>
    mutatingRepository(
      "project_set_repository",
      {
        project: asked.project,
        repository: Option.getOrNull(asked.repository),
        clear: asked.clear,
      },
      asked.requestId,
      (env, id, repository) =>
        Effect.gen(function* () {
          if (asked.clear === Option.isSome(asked.repository)) {
            return err("invalid_input", "Give a repository, or --clear, and not both.");
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [
              { kind: "project_set_repository" as const, project: asked.project, repository },
            ],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not change it.");
          }
          return { ok: true as const, data: { project: asked.project }, human: done.note };
        }),
    ),
).pipe(Command.withDescription("Name a Project's repository, or clear it"));
const repositories = Command.make("repositories", {}, () =>
  answering((env) =>
    Effect.map(hostProjectRepositories(env), (listed) => ({
      ok: true as const,
      data: { repositories: listed },
      human:
        Arr.join(
          Arr.map(
            listed,
            (one) =>
              `${one.repository}\t${one.forge}\t${one.path}${one.project === undefined ? "" : `\t${one.project.id} ${one.project.name}`}`,
          ),
          "\n",
        ) || "No checkouts with a GitHub or GitLab origin under the Projects root.",
    })),
  ),
).pipe(
  Command.withDescription(
    "The checkouts under this Machine's Projects root, each with its repository and the Project naming it",
  ),
);
const linear = Command.make(
  "linear",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    after: optional("after", "The cursor the previous page ended with"),
  },
  (asked) =>
    answering((env) =>
      Effect.map(
        callTool(env, "collie_linear", {
          project: asked.project,
          ...Option.match(asked.after, { onNone: () => ({}), onSome: (after) => ({ after }) }),
        }),
        (text) => ({ ok: true as const, data: { linear: text }, human: text }),
      ),
    ),
).pipe(Command.withDescription("The open issues of the Linear project a Project is linked to"));
export const project = Command.make("project").pipe(
  Command.withDescription("The Projects this Machine owns"),
  Command.withSubcommands([
    list,
    create,
    change("star", "project_star", "star", "Star"),
    change("unstar", "project_unstar", "unstar", "Unstar"),
    change("archive", "project_archive", "archive", "Archive"),
    change("restore", "project_restore", "restore", "Restore"),
    repository,
    repositories,
    linkLinear,
    change("unlink-linear", "project_unlink_linear", "unlink", "Unlink the Linear project from"),
    linear,
    handover,
    guidance,
  ]),
);
