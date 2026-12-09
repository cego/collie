import * as Arr from "effect/Array";
import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { hostProjectAbout, hostProjects } from "../lifecycle";
import { describedText } from "../project-model";
import { FileSystem } from "effect";
import { actAsked } from "../lifecycle";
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
const create = Command.make(
  "create",
  { name: nameFlag, requestId: requestIdFlag },
  ({ name, requestId }) =>
    mutating({ operation: "project_create", run: null, args: { name } }, requestId, (env, id) =>
      Effect.gen(function* () {
        const [done] = yield* actAsked(env, {
          door: yield* cliDoor(env),
          actions: [{ kind: "project_create" as const, name }],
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
    linkLinear,
    change("unlink-linear", "project_unlink_linear", "unlink", "Unlink the Linear project from"),
    linear,
    handover,
    guidance,
    describe,
    show,
  ]),
);
