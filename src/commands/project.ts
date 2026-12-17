import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Path, Result } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  hostProjectAbout,
  hostProjectBacklog,
  hostProjectRepositories,
  hostProjectSuggestions,
  hostProjects,
  hostSharedBranches,
} from "../lifecycle";
import { backlogText } from "../backlog";
import { describedText } from "../project-model";
import type { SharedBranches } from "../project-model";
import { actAsked, asks } from "../lifecycle";
import { mutation } from "../envelope";
import type { Call, CollieError, Result as CommandResult } from "../envelope";
import type { PluginEnv } from "../env";
import { projectFromRemote } from "../mr";
import type { PlatformServices } from "../platform";
import { isArchived, isStarred, readProject } from "../project";
import type { ProjectRecord } from "../project";
import type { Action } from "../actions";
import { err } from "../operations";
import { answering, cliDoor, mutating, requestIdFlag } from "./shared";
import { projectHandover } from "../tools";
import { logText } from "../manager-log";
import { guidanceText } from "../proposals";
import { backlogText as linearText, linearBacklog, linearCredentials } from "../linear";
import { recordsReadLayer } from "../records";
import { machineName } from "../peers";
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
  answering(
    (env) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { repository } = args;
        const relative =
          repository !== null &&
          !path.isAbsolute(repository) &&
          !Str.startsWith("~/")(repository) &&
          !/^(?:https?|ssh):\/\//i.test(Str.trim(repository)) &&
          (/^\.{1,2}\//.test(repository) || projectFromRemote(repository) === null);
        return yield* mutation(
          env,
          { operation, run: null, destination: relative ? "cwd" : undefined, args },
          requestId,
          (id) => apply(env, id, relative ? `${env.cwd}/${repository}` : repository),
        );
      }),
    "literal-cwd",
  );
const create = Command.make(
  "create",
  {
    name: nameFlag.pipe(Flag.optional),
    suggestion: Flag.String("suggestion").pipe(
      Flag.withDescription(
        "A suggestion's key, from project suggestions: the Project takes its name, repository and Linear project, and its Tasks move in",
      ),
      Flag.optional,
    ),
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
  ({ name, suggestion, repository, linear, requestId }) =>
    mutatingRepository(
      "project_create",
      {
        name: Option.getOrNull(name),
        suggestion: Option.getOrNull(suggestion),
        repository: Option.getOrNull(repository),
        linear: Option.getOrNull(linear),
      },
      requestId,
      (env, id, repository) =>
        Effect.gen(function* () {
          if (Option.isNone(name) && Option.isNone(suggestion)) {
            return err("invalid_input", "Give --name, or --suggestion with a suggestion's key.");
          }
          const named = repository === null ? {} : { repository };
          const linked = Option.isSome(linear) ? { linear: linear.value } : {};
          const titled = Option.isSome(name) ? { name: name.value } : {};
          const suggested = Option.isSome(suggestion) ? { suggestion: suggestion.value } : {};
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [
              { kind: "project_create" as const, ...titled, ...suggested, ...named, ...linked },
            ],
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
      Effect.gen(function* () {
        const exists = yield* Effect.result(hostProjectAbout(env, asked.project));
        if (Result.isFailure(exists)) {
          return { ok: false as const, error: exists.failure.error };
        }
        const options = {
          ...Option.match(asked.about, { onNone: () => ({}), onSome: (about) => ({ about }) }),
          ...Option.match(asked.task, { onNone: () => ({}), onSome: (task) => ({ task }) }),
          ...Option.match(asked.source, { onNone: () => ({}), onSome: (source) => ({ source }) }),
          closed: asked.closed,
        };
        if (env.machine !== undefined && env.machine !== machineName()) {
          const read = yield* asks(
            env,
            (client) =>
              client.read({
                tool: "collie_handover",
                input: { project: asked.project, ...options },
              }),
            yield* cliDoor(env),
          );
          if (!read.ok) {
            return read;
          }
          return { ok: true as const, data: { handover: read.value }, human: read.value };
        }
        const text = yield* projectHandover(env, asked.project, options);
        return { ok: true as const, data: { handover: text }, human: text };
      }),
    ),
).pipe(Command.withDescription("A Project's handover: the commitments its Manager keeps open"));
const guidance = Command.make(
  "guidance",
  {
    project: optional("project", "Only this Project's; omit for every Project, archived ones too"),
  },
  (asked) =>
    answering((env) =>
      Effect.gen(function* () {
        const only = Option.getOrUndefined(asked.project);
        const read = yield* asks(
          env,
          (client) => client.guidance(only === undefined ? {} : { project: only }),
          yield* cliDoor(env),
        );
        if (!read.ok) {
          return read;
        }
        const text = guidanceText(read.value, only);
        return { ok: true as const, data: { guidance: text }, human: text };
      }),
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
const sharedBranch = Command.make(
  "shared-branch",
  {
    project: Argument.String("project").pipe(Argument.withDescription("The Project's id")),
    name: Argument.String("name").pipe(
      Argument.withDescription("What the shared branch is called"),
    ),
    branch: Flag.String("branch").pipe(
      Flag.withDescription("The branch on origin; feature/<slug of name> when left out"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  (asked) =>
    mutating(
      {
        operation: "project_shared_branch",
        run: null,
        args: { project: asked.project, name: asked.name, branch: Option.getOrNull(asked.branch) },
      },
      asked.requestId,
      (env, id) =>
        Effect.gen(function* () {
          const action = {
            kind: "project_shared_branch" as const,
            project: asked.project,
            name: asked.name,
          };
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [
              Option.isSome(asked.branch) ? { ...action, branch: asked.branch.value } : action,
            ],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not name it.");
          }
          return {
            ok: true as const,
            data: { project: asked.project, note: done.note },
            human: done.note,
          };
        }),
    ),
).pipe(
  Command.withDescription(
    "Name a shared branch of a Project: push the default branch's head to it, or adopt it where origin has it",
  ),
);
const sharedBranchesText = (read: SharedBranches) =>
  Arr.join(
    Arr.map(read.branches, (one) => {
      const behind =
        one.behind === null
          ? "behind unknown"
          : `${one.behind.count} behind${Arr.join(
              Arr.map(
                one.behind.commits,
                (commit) => `\n  ${Str.slice(commit.sha, 0, 12)} ${commit.subject}`,
              ),
              "",
            )}`;
      const trial =
        one.trial.state === "clean"
          ? `merges ${one.target} in cleanly`
          : one.trial.state === "conflicts"
            ? `conflicts with ${one.target} in ${Arr.join(one.trial.files, ", ")}`
            : `trial merge unavailable: ${one.trial.why}`;
      return `${one.name}\t${one.branch} -> ${one.target}\t${trial}\t${behind}`;
    }),
    "\n",
  ) || `Project ${read.project} names no shared branches.`;
const sharedBranches = Command.make(
  "shared-branches",
  { project: Argument.String("project").pipe(Argument.withDescription("The Project's id")) },
  (asked) =>
    answering((env) =>
      Effect.map(hostSharedBranches(env, asked.project), (read) => ({
        ok: true as const,
        data: read,
        human: sharedBranchesText(read),
      })),
    ),
).pipe(
  Command.withDescription(
    "A Project's shared branches, each with how far it is behind the default branch and whether merging that in conflicts",
  ),
);
const suggestions = Command.make("suggestions", {}, () =>
  answering((env) =>
    Effect.map(hostProjectSuggestions(env), (listed) => ({
      ok: true as const,
      data: { suggestions: listed },
      human:
        Arr.join(
          Arr.map(
            listed,
            (one) =>
              `${one.key}\t${one.name}\t${one.tasks.length} Task${one.tasks.length === 1 ? "" : "s"}`,
          ),
          "\n",
        ) || "No Projects are suggested.",
    })),
  ),
).pipe(
  Command.withDescription(
    "The Projects this Machine suggests from its unsorted Tasks, each with its key and Tasks",
  ),
);
const dismissSuggestion = Command.make(
  "dismiss-suggestion",
  {
    key: Argument.String("key").pipe(Argument.withDescription("The suggestion's key")),
    requestId: requestIdFlag,
  },
  ({ key, requestId }) =>
    mutating(
      { operation: "project_suggestion_dismiss", run: null, args: { key } },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind: "project_suggestion_dismiss" as const, key }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not dismiss it.");
          }
          return { ok: true as const, data: { key }, human: done.note };
        }),
    ),
).pipe(Command.withDescription("Stop suggesting a Project"));
const describe = Command.make(
  "describe",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    text: optional("text", "The whole markdown description; empty clears it"),
    file: optional("file", "A file holding the whole markdown description"),
    base: Flag.Int("base").pipe(
      Flag.withDescription("The revision this replaces; refused if the description has moved"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  (asked) =>
    mutating(
      { operation: "project_describe", run: null, args: { project: asked.project } },
      asked.requestId,
      (env, id) =>
        Effect.gen(function* () {
          const given = Option.isSome(asked.file)
            ? Option.some(
                yield* (yield* FileSystem.FileSystem)
                  .readFileString(asked.file.value)
                  .pipe(Effect.option),
              ).pipe(Option.flatten)
            : asked.text;
          if (Option.isSome(asked.file) === Option.isSome(asked.text)) {
            return err("invalid_input", "Give the description as --text or --file, one of them.");
          }
          if (Option.isNone(given)) {
            return err("invalid_input", `Cannot read ${Option.getOrElse(asked.file, () => "")}.`);
          }
          const action = {
            kind: "project_describe" as const,
            project: asked.project,
            text: given.value,
          };
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [Option.isSome(asked.base) ? { ...action, base: asked.base.value } : action],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not write it.");
          }
          return { ok: true as const, data: { project: asked.project }, human: done.note };
        }),
    ),
).pipe(
  Command.withDescription(
    "Write a Project's description, the human's own context every Run in it reads",
  ),
);
const show = Command.make(
  "show",
  { project: Flag.String("project").pipe(Flag.withDescription("The Project's id")) },
  (asked) =>
    answering((env) =>
      Effect.map(hostProjectAbout(env, asked.project), (about) => ({
        ok: true as const,
        data: about,
        human: describedText(about),
      })),
    ),
).pipe(
  Command.withDescription(
    "A Project's description, and the proposals to change it that wait for you",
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
      Effect.gen(function* () {
        if (env.machine !== undefined && env.machine !== machineName()) {
          const read = yield* asks(
            env,
            (client) =>
              client.read({
                tool: "collie_linear",
                input: {
                  project: asked.project,
                  ...Option.match(asked.after, {
                    onNone: () => ({}),
                    onSome: (after) => ({ after }),
                  }),
                },
              }),
            yield* cliDoor(env),
          );
          if (!read.ok) {
            return read;
          }
          if (
            Str.startsWith("No Project ")(read.value) ||
            Str.includes("is linked to no Linear project")(read.value) ||
            Str.startsWith("Collie could not read ")(read.value)
          ) {
            return err("operation_failed", read.value);
          }
          return { ok: true as const, data: { linear: read.value }, human: read.value };
        }
        const record = (yield* (yield* FileSystem.FileSystem).exists(`${env.stateDir}/host.db`))
          ? yield* readProject(asked.project).pipe(Effect.provide(recordsReadLayer(env.stateDir)))
          : null;
        if (record === null) {
          return err("invalid_input", `No Project ${asked.project} on this Machine.`);
        }
        const link = record.linear;
        if (link === undefined) {
          return err(
            "invalid_state",
            `Project "${record.name}" is linked to no Linear project. Link one with collie project link-linear --project ${asked.project} --linear <the project's URL from Linear>.`,
          );
        }
        const page = yield* linearCredentials(env).pipe(
          Effect.flatMap((creds) => linearBacklog(creds, link, Option.getOrUndefined(asked.after))),
          Effect.result,
        );
        if (Result.isFailure(page)) {
          return err(
            "operation_failed",
            `Collie could not read "${link.name}" from Linear: ${page.failure.message}. Fix: ${page.failure.fix}`,
          );
        }
        const text = linearText(asked.project, link, page.success);
        return { ok: true as const, data: { linear: text }, human: text };
      }),
    ),
).pipe(Command.withDescription("The open issues of the Linear project a Project is linked to"));
const backlog = Command.make(
  "backlog",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The Project's id")),
    after: optional("after", "The cursor the previous page ended with"),
  },
  (asked) =>
    answering((env) =>
      Effect.map(
        hostProjectBacklog(env, asked.project, Option.getOrUndefined(asked.after)),
        (read) => ({ ok: true as const, data: read, human: backlogText(asked.project, read) }),
      ),
    ),
).pipe(
  Command.withDescription(
    "A Project's backlog: its Linear project's open issues, else its repository's, with the Task each was taken in as",
  ),
);
type ManagerAsked = Omit<Extract<Action, { kind: "manager_set" }>, "kind" | "project">;
const QUIET = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const SET_TAKES =
  "--set takes agent=<harness or harness/model>, effort=<effort> (empty drops it), fallbacks=<a, b>, default, routine=warm|next, quiet=HH:MM-HH:MM|none, check-in=off|30m|2h or release=manual|automatic.";
const managerSet = (said: ReadonlyArray<string>) => {
  let asked: ManagerAsked = {};
  for (const one of said) {
    const [key, ...rest] = Str.split(one, "=");
    const value = Str.trim(Arr.join(rest, "="));
    if (one === "default") {
      asked = { ...asked, default: true };
    } else if (rest.length > 0 && (key === "agent" || key === "effort") && value !== "") {
      asked = { ...asked, [key]: value };
    } else if (rest.length > 0 && key === "effort") {
      asked = { ...asked, effort: null };
    } else if (rest.length > 0 && key === "fallbacks") {
      asked = {
        ...asked,
        fallbacks: Arr.filter(Arr.map(Str.split(value, ","), Str.trim), (entry) => entry !== ""),
      };
    } else if (key === "routine" && (value === "warm" || value === "next")) {
      asked = { ...asked, wake: { ...asked.wake, routine: value } };
    } else if (key === "check-in" && (value === "off" || value === "30m" || value === "2h")) {
      asked = { ...asked, wake: { ...asked.wake, checkIn: value } };
    } else if (key === "quiet" && value === "none") {
      asked = { ...asked, wake: { ...asked.wake, quiet: null } };
    } else if (key === "quiet" && QUIET.test(value)) {
      const [from = "", to = ""] = Str.split(value, "-");
      asked = { ...asked, wake: { ...asked.wake, quiet: { from, to } } };
    } else if (key === "release" && (value === "manual" || value === "automatic")) {
      asked = { ...asked, release: value };
    } else {
      return null;
    }
  }
  return asked;
};
const GRANT_TAKES =
  "--grant takes <kind>=own|ask, for start, follow_up, heal, answer, past_usage or merge_shared; merge_default, release and stage stay the human's.";
const managerGrants = (said: ReadonlyArray<string>) => {
  const grants = Arr.map(said, (one) => {
    const [kind, value] = Arr.map(Str.split(one, "="), Str.trim);
    return kind !== undefined && kind !== "" && (value === "own" || value === "ask")
      ? ([kind, value] as const)
      : null;
  });
  return Arr.every(grants, Predicate.isNotNull) ? Rec.fromEntries(grants) : null;
};
const manager = Command.make(
  "manager",
  {
    project: Argument.String("project").pipe(Argument.withDescription("The Project's id")),
    set: Flag.String("set").pipe(
      Flag.withDescription(
        "agent=<harness or harness/model>, effort=<effort> (empty drops it), fallbacks=<a, b> or default: this Project's override of the manager settings; routine=warm|next, quiet=HH:MM-HH:MM|none, check-in=off|30m|2h: when it wakes; release=manual|automatic: its Release policy (only the human sets automatic). Repeatable",
      ),
      Flag.atLeast(0),
    ),
    grant: Flag.String("grant").pipe(
      Flag.withDescription(
        "<kind>=own|ask: whether its Manager acts on its own or escalates, for start, follow_up, heal, answer, past_usage and merge_shared. Only the human sets own. Repeatable",
      ),
      Flag.atLeast(0),
    ),
    pause: Flag.Boolean("pause").pipe(
      Flag.withDescription("Stop its wakes and check-in"),
      Flag.withDefault(false),
    ),
    resume: Flag.Boolean("resume").pipe(
      Flag.withDescription("Wake it again, with what was held while paused"),
      Flag.withDefault(false),
    ),
    rotate: Flag.Boolean("rotate").pipe(
      Flag.withDescription(
        "Start it a fresh session seeded from the Project's handover, once its turn ends",
      ),
      Flag.withDefault(false),
    ),
    log: Flag.Boolean("log").pipe(
      Flag.withDescription(
        "Read its Manager log, newest first: each act it carried out on its own, with its receipt and undo",
      ),
      Flag.withDefault(false),
    ),
    before: Flag.String("before").pipe(
      Flag.withDescription("With --log: read on from this entry's id"),
      Flag.optional,
    ),
    undo: Flag.String("undo").pipe(
      Flag.withDescription(
        "Undo this Manager log entry: Collie carries out its inverse as you, under the usual checks",
      ),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ project, set, grant, pause, resume, rotate, log, before, undo, requestId }) =>
    log
      ? answering((env) =>
          Effect.map(
            asks(env, (client) =>
              client.manager({ project, ...(Option.isSome(before) && { before: before.value }) }),
            ),
            (answered) => {
              if (!answered.ok) {
                return answered;
              }
              const page = answered.value.log ?? { entries: [], count: 0 };
              const read: CommandResult = { ok: true, data: page, human: logText(project, page) };
              return read;
            },
          ),
        )
      : Option.isSome(undo)
        ? mutating(
            { operation: "manager_undo", run: null, args: { project, entry: undo.value } },
            requestId,
            (env, id) =>
              Effect.gen(function* () {
                const answered = yield* asks(
                  env,
                  (client) =>
                    client.act({
                      actions: [{ kind: "manager_undo", project, entry: undo.value }],
                      request: id,
                    }),
                  yield* cliDoor(env),
                );
                if (!answered.ok) {
                  return answered;
                }
                const [done] = answered.value;
                return done?.state === "applied"
                  ? {
                      ok: true as const,
                      data: { project, entry: undo.value, ...done },
                      human: done.note,
                    }
                  : err("operation_failed", done?.note || "The host did not undo it.");
              }),
          )
        : mutating(
            {
              operation: rotate
                ? "manager_rotate"
                : set.length === 0 && grant.length === 0 && !pause && !resume
                  ? "manager_open"
                  : "manager_set",
              run: null,
              args: { project, set: [...set], grant: [...grant], pause, resume, rotate },
            },
            requestId,
            (env, id) =>
              Effect.gen(function* () {
                const asked = managerSet(set);
                if (asked === null) {
                  return err("invalid_input", SET_TAKES);
                }
                const grants = managerGrants(grant);
                if (grants === null) {
                  return err("invalid_input", GRANT_TAKES);
                }
                if (pause && resume) {
                  return err(
                    "invalid_input",
                    "--pause and --resume ask opposite things; give one.",
                  );
                }
                if (rotate && (set.length > 0 || grant.length > 0 || pause || resume)) {
                  return err(
                    "invalid_input",
                    "--rotate goes alone; give --set, --grant, --pause or --resume apart.",
                  );
                }
                const paused = pause ? { paused: true } : resume ? { paused: false } : {};
                const action = rotate
                  ? { kind: "manager_rotate" as const, project }
                  : set.length === 0 && grant.length === 0 && !pause && !resume
                    ? { kind: "manager_open" as const, project }
                    : {
                        kind: "manager_set" as const,
                        project,
                        ...asked,
                        ...paused,
                        ...(grant.length > 0 && { grants }),
                      };
                const answered = yield* asks(
                  env,
                  (client) => client.act({ actions: [action], request: id }),
                  yield* cliDoor(env),
                );
                if (!answered.ok) {
                  return answered;
                }
                const [done] = answered.value;
                if (done === undefined || done.state !== "applied") {
                  return err(
                    "operation_failed",
                    done?.note || "The host did not reach the Manager.",
                  );
                }
                if (done.manager === undefined) {
                  return {
                    ok: true as const,
                    data: { project, ...(done.grants !== undefined && { grants: done.grants }) },
                    human: done.note,
                  };
                }
                const grantsSaid =
                  done.grants === undefined
                    ? ""
                    : `\ngrants: ${Arr.join(
                        Arr.map(Rec.toEntries(done.grants), ([kind, grant]) => `${kind} ${grant}`),
                        ", ",
                      )}`;
                return {
                  ok: true as const,
                  data: {
                    project,
                    ...done.manager,
                    ...(done.grants !== undefined && { grants: done.grants }),
                  },
                  human: `${done.manager.terminal} (${done.manager.harness} · ${done.manager.model}, ${done.manager.effort} effort); attach with ${done.manager.attach}${grantsSaid}`,
                };
              }),
          ),
).pipe(
  Command.withDescription(
    "Open a Project's Manager on its host, or find the one already live, and say how to attach; --set edits which agent it runs on and when it wakes, --grant what it may do on its own, --pause and --resume stop and restart its wakes, --rotate starts it a fresh session",
  ),
);
const tell = Command.make(
  "tell",
  {
    project: Argument.String("project").pipe(Argument.withDescription("The Project's id")),
    words: Argument.String("words").pipe(
      Argument.withDescription("What to tell its Manager; it gets what is held with them"),
      Argument.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ project, words, requestId }) =>
    mutating({ operation: "manager_tell", run: null, args: { project } }, requestId, (env, id) =>
      Effect.gen(function* () {
        const said = Option.getOrUndefined(words);
        const answered = yield* asks(
          env,
          (client) =>
            client.act({
              actions: [
                said === undefined
                  ? { kind: "manager_tell" as const, project }
                  : { kind: "manager_tell" as const, project, words: said },
              ],
              request: id,
            }),
          yield* cliDoor(env),
        );
        if (!answered.ok) {
          return answered;
        }
        const [done] = answered.value;
        if (done === undefined || done.state !== "applied") {
          return err("operation_failed", done?.note || "The host did not reach the Manager.");
        }
        return { ok: true as const, data: { project }, human: done.note };
      }),
    ),
).pipe(
  Command.withDescription(
    "Wake a Project's Manager now with your words and the News it holds; with no words, the News alone",
  ),
);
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
    sharedBranch,
    sharedBranches,
    suggestions,
    dismissSuggestion,
    linkLinear,
    change("unlink-linear", "project_unlink_linear", "unlink", "Unlink the Linear project from"),
    linear,
    backlog,
    handover,
    guidance,
    describe,
    show,
    manager,
    tell,
  ]),
);
