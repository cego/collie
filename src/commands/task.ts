import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Effect, FileSystem, Path } from "effect";
import type { Mutable } from "effect/Types";
import type { Action, ActionSchema } from "../actions";
import { Argument, Command, Flag } from "effect/cli";
import { listRuns } from "../runs";
import { actAsked, asks, boardSnapshot, hostTaskChanges, hostTasks } from "../lifecycle";
import type { PluginEnv } from "../env";
import { hostInstallation } from "../project";
import type { Filing } from "../task";
import { err } from "../operations";
import { taskChangesText } from "../task-changes";
import { answering, cliDoor, mutating, requestIdFlag, root } from "./shared";
import { PROJECTS_ROOT_OPTION } from "../projects";
import { currentEnv } from "../env";
import { HAND_OVER_WORKFLOW } from "../task-hand-over";
import { parseInputPairs, parseProjectInput } from "./run";

// WARNING: a pending answer is told apart, so its request id is asked again rather than replayed.
const unsettled = (note: string) =>
  Str.startsWith("pending:")(note) ? err("pending", note) : err("operation_failed", note);

const whyNot = (filed: Filing) => {
  switch (filed.result) {
    case "stale":
      return `; it is in ${filed.membership.project?.id ?? "no Project"} (membership ${filed.membership.seq}), so read the board and file it again`;
    case "archived":
      return "; its Project is archived, so restore it before filing into it";
    case "missing":
      return "; no such Task or Project is here";
    case "unavailable":
      return "; the Machine that owns the Project could not be reached, so nothing changed and the same filing can be tried again";
    default:
      return "";
  }
};

// WARNING: a bare id is this Machine's own Project, and `<installation>:<id>` is another Machine's.
const projectRef = (env: PluginEnv, written: string) => {
  const at = Str.indexOf(":")(written);
  if (Option.isSome(at) && at.value > 0) {
    return Effect.succeed({
      ok: true as const,
      ref: {
        installation: Str.slice(0, at.value)(written),
        id: Str.slice(at.value + 1)(written),
      },
    });
  }
  if (env.machine !== undefined) {
    return asks(env, (client) => client.identity()).pipe(
      Effect.map((read) =>
        read.ok
          ? { ok: true as const, ref: { installation: read.value.installation ?? "", id: written } }
          : read,
      ),
    );
  }
  return Effect.map(hostInstallation(env.stateDir), (here) => ({
    ok: true as const,
    ref: {
      installation: here ?? "",
      id: written,
    },
  }));
};

const list = Command.make("list", {}, () =>
  answering((env) =>
    Effect.gen(function* () {
      const tasks = yield* hostTasks(env);
      const data = yield* Effect.forEach(tasks, (task) =>
        Effect.map(listRuns(env, { _tag: "task", task: task.id }), (runs) => ({
          ...task,
          runs: Arr.map(runs, (run) => run.id),
        })),
      );
      return {
        ok: true,
        data: { tasks: data },
        human:
          Arr.join(
            Arr.map(
              data,
              (task) =>
                `${task.id}\t${task.label}\t${task.workspace ?? "-"}\t${task.runs.length} run(s)`,
            ),
            "\n",
          ) || "No tasks found.",
      };
    }),
  ),
).pipe(Command.withDescription("Every Task, its workspace and the Runs it owns"));

const create = Command.make(
  "create",
  {
    instruction: Flag.String("instruction").pipe(
      Flag.withDescription("What the Task is for, in the operator's own words"),
    ),
    label: Flag.String("label").pipe(
      Flag.withDescription("What the board calls it; the first line of the instruction by default"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription(
        "The Project to file it in as it is queued: its id on this Machine, or `<installation>:<id>` for a Project another Machine owns",
      ),
      Flag.optional,
    ),
    fit: Flag.Boolean("fit").pipe(
      Flag.withDescription(
        "File into --project only when the target repository matches it; refuse otherwise",
      ),
      Flag.withDefault(false),
    ),
    onto: Flag.String("onto").pipe(
      Flag.withDescription(
        "The branch its Runs' merge requests merge into; the default branch otherwise",
      ),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ instruction, label, project, fit, onto, requestId }) =>
    Effect.gen(function* () {
      const named = yield* plannedIn(
        yield* currentEnv,
        Option.getOrUndefined((yield* root).workspace),
      );
      return yield* mutating(
        {
          operation: "create_task",
          run: null,
          args: {
            instruction,
            label: label._tag === "Some" ? label.value : "",
            project: project._tag === "Some" ? project.value : "",
            workspace: named ?? "",
            fit,
            onto: onto._tag === "Some" ? onto.value : "",
          },
        },
        requestId,
        (env, id) =>
          Effect.gen(function* () {
            // WARNING: an absent key, not a present undefined: the action's JSON refuses undefined where a string is optional.
            const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "create_task" }>> = {
              kind: "create_task",
              instruction,
            };
            if (label._tag === "Some") {
              action.label = label.value;
            }
            if (project._tag === "Some") {
              action.project = parseProjectInput(project.value);
            }
            if (named !== undefined) {
              action.workspace = named;
            }
            if (fit) {
              action.fit = true;
            }
            if (onto._tag === "Some") {
              action.onto = onto.value;
            }
            const [done] = yield* actAsked(env, {
              door: yield* cliDoor(env),
              actions: [action],
              request: id,
            });
            if (done === undefined || done.state !== "applied" || done.task === undefined) {
              const note = done?.note || "The host did not queue a Task.";
              return done?.mismatch === undefined
                ? unsettled(note)
                : err("operation_failed", note, { mismatch: done.mismatch });
            }
            return {
              ok: true as const,
              data: { task: done.task },
              human: `Queued ${done.task}: ${instruction}`,
            };
          }),
      );
    }),
).pipe(
  Command.withDescription(
    "Queue a Task from one instruction, before any Run exists; --workspace sets the checkout or directory it is for, or projects-root",
  ),
);

const intake = Command.make(
  "intake",
  {
    issue: Flag.String("issue").pipe(
      Flag.withDescription("The Linear issue's identifier (PAY-12), URL or id"),
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("The Project on this Machine a new Task is filed in"),
      Flag.optional,
    ),
    distinct: Flag.Boolean("distinct").pipe(
      Flag.withDescription("Take it in as a separate Task even when it already has one"),
      Flag.withDefault(false),
    ),
    requestId: requestIdFlag,
  },
  ({ issue, project, distinct, requestId }) =>
    mutating(
      {
        operation: "linear_intake",
        run: null,
        args: { issue, project: project._tag === "Some" ? project.value : "", distinct },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "linear_intake" }>> = {
            kind: "linear_intake",
            issue,
          };
          if (project._tag === "Some") {
            action.project = project.value;
          }
          if (distinct) {
            action.distinct = true;
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [action],
            request: id,
          });
          if (done === undefined || done.state !== "applied" || done.receipt === undefined) {
            return unsettled(done?.note || "The host took nothing in.");
          }
          return { ok: true as const, data: done.receipt, human: done.note };
        }),
    ),
).pipe(
  Command.withDescription(
    "Open the Task a Linear issue was taken in as, or queue one for it with no Run",
  ),
);

const intakeIssue = Command.make(
  "intake-issue",
  {
    issue: Flag.String("issue").pipe(
      Flag.withDescription(
        "The forge issue's URL, host/path#n, or #n against the Project's repository",
      ),
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("The Project on this Machine a new Task is filed in"),
      Flag.optional,
    ),
    distinct: Flag.Boolean("distinct").pipe(
      Flag.withDescription("Take it in as a separate Task even when it already has one"),
      Flag.withDefault(false),
    ),
    requestId: requestIdFlag,
  },
  ({ issue, project, distinct, requestId }) =>
    mutating(
      {
        operation: "issue_intake",
        run: null,
        args: { issue, project: Option.getOrElse(project, () => ""), distinct },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "issue_intake" }>> = {
            kind: "issue_intake",
            issue,
          };
          if (Option.isSome(project)) {
            action.project = project.value;
          }
          if (distinct) {
            action.distinct = true;
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [action],
            request: id,
          });
          if (done === undefined || done.state !== "applied" || done.receipt === undefined) {
            return err("operation_failed", done?.note || "The host took nothing in.");
          }
          return { ok: true as const, data: done.receipt, human: done.note };
        }),
    ),
).pipe(
  Command.withDescription(
    "Open the Task a GitHub or GitLab issue was taken in as, or queue one for it with no Run",
  ),
);

const publish = Command.make(
  "publish",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
    team: Flag.String("team").pipe(
      Flag.withDescription("The Linear team's key (PAY) or id, in this Machine's workspace"),
    ),
    title: Flag.String("title").pipe(
      Flag.withDescription("The issue's public title; the Task's label by default"),
      Flag.optional,
    ),
    description: Flag.String("description").pipe(
      Flag.withDescription("The issue's public description; the Task's instruction by default"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ task, team, title, description, requestId }) =>
    mutating(
      {
        operation: "linear_publish",
        run: null,
        args: {
          task,
          team,
          title: Option.getOrElse(title, () => ""),
          description: Option.getOrElse(description, () => ""),
        },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "linear_publish" }>> =
            { kind: "linear_publish", task, team };
          if (Option.isSome(title)) {
            action.title = title.value;
          }
          if (Option.isSome(description)) {
            action.description = description.value;
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [action],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return unsettled(done?.note || "The host published nothing.");
          }
          return { ok: true as const, data: { task }, human: done.note };
        }),
    ),
).pipe(
  Command.withDescription(
    "Publish a Task to a Linear team as a new issue, once, and link the Task to it",
  ),
);

const progress = Command.make(
  "progress",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
    event: Flag.String("event").pipe(
      Flag.withDescription(
        "What backs the update: a decision, resolution or challenge post on the Task, or a Run of it whose merge is recorded",
      ),
    ),
    text: Flag.String("text").pipe(
      Flag.withDescription("The public words the linked Linear issue shows"),
    ),
    requestId: requestIdFlag,
  },
  ({ task, event, text, requestId }) =>
    mutating(
      { operation: "linear_progress", run: null, args: { task, event, text } },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind: "linear_progress", task, event, text }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return unsettled(done?.note || "The host sent nothing to Linear.");
          }
          return {
            ok: true as const,
            data: { task, event, state: "linked", note: done.note },
            human: done.note,
          };
        }),
    ),
).pipe(
  Command.withDescription(
    "Put one decision, blocker or verified delivery on a Task's linked Linear issue, once",
  ),
);

const file = Command.make(
  "file",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
    project: Flag.String("project").pipe(
      Flag.withDescription(
        "The Project to file it in: its id on this Machine, or `<installation>:<id>` for a Project another Machine owns",
      ),
      Flag.optional,
    ),
    expected: Flag.Int("expected").pipe(
      Flag.withDescription(
        "The membership to move from, as the board showed it; a filing that names another is refused",
      ),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ task, project, expected, requestId }) =>
    mutating(
      {
        operation: "task_file",
        run: null,
        args: { task, project: project._tag === "Some" ? project.value : "" },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          // WARNING: an absent key, not a present undefined: the action's JSON refuses undefined where a string is optional.
          const filing: Mutable<
            Extract<typeof ActionSchema.Encoded, { kind: "task_file" }>["filings"][number]
          > = { task };
          if (project._tag === "Some") {
            const resolved = yield* projectRef(env, project.value);
            if (!resolved.ok) {
              return resolved;
            }
            filing.project = resolved.ref;
          }
          if (expected._tag === "Some") {
            filing.expected = expected.value;
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind: "task_file", filings: [filing] }],
            request: id,
          });
          const filed = done?.filed?.[0];
          if (done === undefined || filed === undefined) {
            return err("operation_failed", done?.note || "The host did not file the Task.");
          }
          const landed = filed.result === "filed" || filed.result === "already";
          const human = landed
            ? `${task}: ${filed.result}${filed.membership.project === null ? " unassigned" : ` in ${filed.membership.project.id}`} (membership ${filed.membership.seq})`
            : `${task}: ${filed.result}${whyNot(filed)}`;
          return landed
            ? {
                ok: true as const,
                data: { task, result: filed.result, membership: filed.membership },
                human,
              }
            : err("operation_failed", human, {
                task,
                result: filed.result,
                membership: filed.membership,
              });
        }),
    ),
).pipe(
  Command.withDescription(
    "File a Task into a Project on this Machine, or move it, or leave it unassigned",
  ),
);
const follow = (kind: "task_follow" | "task_unfollow", said: string) =>
  Command.make(
    said,
    {
      task: Flag.String("task").pipe(
        Flag.withDescription("The Task's id, as `task list` prints it"),
      ),
      requestId: requestIdFlag,
    },
    ({ task, requestId }) =>
      mutating({ operation: kind, run: null, args: { task } }, requestId, (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind, task }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || `The host did not ${said} it.`);
          }
          return { ok: true as const, data: { task }, human: done.note };
        }),
      ),
  ).pipe(Command.withDescription(`Stop or start keeping a Task in view (${said})`));
const archiveFailure = Effect.fn("task.archiveFailure")(function* (
  env: PluginEnv,
  task: string,
  note: string,
) {
  const snapshot = yield* boardSnapshot(env);
  const view = snapshot.ok
    ? Option.getOrUndefined(Arr.findFirst(snapshot.value.tasks, (one) => one.id === task))
    : undefined;
  if (view === undefined) {
    return err("operation_failed", note, { task });
  }
  const mrs = Arr.map(view.mrs ?? [], (one) => one.url ?? one.mr);
  const details = {
    task,
    ...(view.run !== "" && { run: view.run }),
    ...(view.branch !== null && { branch: view.branch }),
    ...(mrs.length > 0 ? { mrs } : view.mr !== null ? { mrs: [view.mr] } : {}),
  };
  if (view.run === "" || Str.includes(view.run)(note)) {
    return err("operation_failed", note, details);
  }
  const where = view.branch !== null ? ` (branch ${view.branch})` : "";
  const hint =
    view.state === "blocked" || view.state === "active" || view.state === "quiet"
      ? ` Blocked by Run ${view.run}${where}.`
      : ` Blocked by Run ${view.run}${where}; record its disposition with \`collie run disposition ${view.run} --as abandoned|merged|superseded\` to unblock archiving.`;
  return err("operation_failed", `${note}${hint}`, details);
});

const shelve = (kind: "task_archive" | "task_restore", said: string, title: string) =>
  Command.make(
    said,
    {
      task: Argument.String("task").pipe(
        Argument.withDescription("The Task's id, as `task list` prints it"),
      ),
      requestId: requestIdFlag,
    },
    ({ task, requestId }) =>
      mutating({ operation: kind, run: null, args: { task } }, requestId, (env, id) =>
        Effect.gen(function* () {
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [{ kind, task }],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            const note = done?.note || `The host did not ${said} it.`;
            return kind === "task_archive"
              ? yield* archiveFailure(env, task, note)
              : err("operation_failed", note);
          }
          return { ok: true as const, data: { task }, human: done.note };
        }),
      ),
  ).pipe(Command.withDescription(title));
// WARNING: a relative path is the caller's, so it is sent whole; the host resolves anything else.
const plannedIn = Effect.fn("task.plannedIn")(function* (
  env: PluginEnv,
  named: string | undefined,
) {
  if (named === undefined || Str.trim(named) === "" || named === PROJECTS_ROOT_OPTION) {
    return named;
  }
  const at = (yield* Path.Path).resolve(env.cwd, named);
  return (yield* (yield* FileSystem.FileSystem).exists(at).pipe(Effect.orElseSucceed(() => false)))
    ? at
    : named;
});
type TaskChatAction = Mutable<Extract<Action, { readonly kind: "task_chat" }>>;
const chat = Command.make(
  "chat",
  {
    task: Argument.String("task").pipe(
      Argument.withDescription("The Task's id, as `task list` prints it"),
    ),
    text: Flag.String("text").pipe(
      Flag.withDescription("Words to send the Task chat, after it is opened if none is live"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ task, text, requestId }) =>
    Effect.gen(function* () {
      const named = yield* plannedIn(
        yield* currentEnv,
        Option.getOrUndefined((yield* root).workspace),
      );
      const asked: TaskChatAction = {
        kind: "task_chat",
        task,
      };
      if (named !== undefined) {
        asked.workspace = named;
      }
      if (Option.isSome(text)) {
        asked.text = text.value;
      }
      const { kind: _kind, ...args } = asked;
      return yield* mutating(
        {
          operation: "task_chat",
          run: null,
          args,
        },
        requestId,
        (env, id) =>
          Effect.gen(function* () {
            const answered = yield* asks(
              env,
              (client) =>
                client.act({
                  actions: [asked],
                  request: id,
                }),
              yield* cliDoor(env),
            );
            if (!answered.ok) {
              return answered;
            }
            const [done] = answered.value;
            if (done?.chat === undefined) {
              return err(
                "operation_failed",
                done?.note || "The host did not open the Task's chat.",
              );
            }
            return {
              ok: true as const,
              data: { task, ...done.chat },
              human: `${done.chat.terminal} (${done.chat.harness} · ${done.chat.model}); attach with ${done.chat.attach}`,
            };
          }),
      );
    }),
).pipe(
  Command.withDescription(
    "Open the Task's chat in a core terminal on its host, or find the one already live; --workspace plans in a detached planning checkout of a checkout, or at projects-root; --text sends it words",
  ),
);
const start = Command.make(
  "start",
  {
    task: Argument.String("task").pipe(
      Argument.withDescription("The Task's id, as `task list` prints it"),
    ),
    revision: Flag.Int("revision").pipe(
      Flag.withDescription("The spec revision you read; the current one when left out"),
      Flag.optional,
    ),
    workflow: Flag.String("workflow").pipe(
      Flag.withDescription(
        `A Workflow whose launch Input is a work source; ${HAND_OVER_WORKFLOW} when left out`,
      ),
      Flag.optional,
    ),
    input: Flag.String("input").pipe(
      Flag.withDescription("key=value, repeatable; the Workflow's other Inputs"),
      Flag.atLeast(0),
    ),
    requestId: requestIdFlag,
  },
  ({ task, revision, workflow, input, requestId }) =>
    Effect.gen(function* () {
      const named = yield* plannedIn(
        yield* currentEnv,
        Option.getOrUndefined((yield* root).workspace),
      );
      return yield* mutating(
        { operation: "task_start", run: null, args: { task } },
        requestId,
        (env, id) =>
          Effect.gen(function* () {
            const door = yield* cliDoor(env);
            const read = Option.isSome(revision)
              ? null
              : yield* asks(env, (client) => client.taskContext({ task }), door);
            if (read !== null && !read.ok) {
              return read;
            }
            const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "task_start" }>> = {
              kind: "task_start",
              task,
              revision: Option.getOrElse(revision, () => read?.value?.current?.revision ?? 0),
            };
            if (Option.isSome(workflow)) {
              action.workflow = workflow.value;
            }
            if (input.length > 0) {
              const parsed = parseInputPairs(input);
              if (!parsed.ok) {
                return parsed.error;
              }
              action.inputs = parsed.inputs;
            }
            if (named !== undefined) {
              action.workspace = named;
            }
            const answered = yield* asks(
              env,
              (client) => client.act({ actions: [action], request: id }),
              door,
            );
            if (!answered.ok) {
              return answered;
            }
            const [done] = answered.value;
            if (done?.state !== "applied") {
              return err("operation_failed", done?.note || "The host did not hand the spec over.");
            }
            return {
              ok: true as const,
              data: { task, revision: action.revision, run: done.run ?? null },
              human: done.note,
            };
          }),
      );
    }),
).pipe(
  Command.withDescription(
    "Hand a Task's ready spec revision to Collie: write it as a plan and start a Workflow on it in the Task; --workspace places it, else where the Task planned, else projects-root",
  ),
);
const post = Command.make(
  "post",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
    text: Flag.String("text").pipe(Flag.withDescription("The comment, as its Activity shows it")),
    requestId: requestIdFlag,
  },
  ({ task, text, requestId }) =>
    mutating({ operation: "task_post", run: null, args: { task } }, requestId, (env, id) =>
      Effect.gen(function* () {
        const [done] = yield* actAsked(env, {
          door: yield* cliDoor(env),
          actions: [{ kind: "task_post", task, text }],
          request: id,
        });
        if (done === undefined || done.state !== "applied") {
          return err("operation_failed", done?.note || "The host did not post it.");
        }
        return { ok: true as const, data: { task, post: done.note }, human: `Posted ${done.note}` };
      }),
    ),
).pipe(Command.withDescription("Post a comment to a Task's Activity"));

const amend = Command.make(
  "amend",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
    spec: Flag.String("spec").pipe(Flag.withDescription("The file holding the whole new spec")),
    base: Flag.Int("base").pipe(
      Flag.withDescription(
        "The revision the edit was made against; an edit that names another is refused",
      ),
    ),
    rationale: Flag.String("rationale").pipe(
      Flag.withDescription("Why it changed, as Activity says it"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ task, spec, base, rationale, requestId }) =>
    mutating(
      { operation: "task_edit_spec", run: null, args: { task, base } },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const text = yield* (yield* FileSystem.FileSystem).readFileString(
            (yield* Path.Path).resolve(spec),
          );
          const action: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "task_edit_spec" }>> =
            {
              kind: "task_edit_spec",
              task,
              text,
              base_revision: base,
            };
          if (rationale._tag === "Some") {
            action.rationale = rationale.value;
          }
          const [done] = yield* actAsked(env, {
            door: yield* cliDoor(env),
            actions: [action],
            request: id,
          });
          if (done === undefined || done.state !== "applied") {
            return err("operation_failed", done?.note || "The host did not amend the spec.");
          }
          return { ok: true as const, data: { task, note: done.note }, human: done.note };
        }),
    ),
).pipe(Command.withDescription("Amend a Task's spec against the revision the edit was made on"));

const changes = Command.make(
  "changes",
  {
    task: Flag.String("task").pipe(Flag.withDescription("The Task's id, as `task list` prints it")),
  },
  ({ task }) =>
    answering((env) =>
      Effect.gen(function* () {
        const read = yield* Effect.result(hostTaskChanges(env, task));
        if (read._tag === "Failure") {
          return { ok: false as const, error: read.failure.error };
        }
        if (read.success === null) {
          return err("task_not_found", `No Task "${task}" here.`, { task });
        }
        const text = taskChangesText(task, read.success);
        return { ok: true as const, data: { changes: text }, human: text };
      }),
    ),
).pipe(
  Command.withDescription("A Task's merge requests and review reports, as its host reads them"),
);

export const task = Command.make("task").pipe(
  Command.withDescription("The Tasks a Run can be started into"),
  Command.withSubcommands([
    list,
    create,
    intake,
    intakeIssue,
    publish,
    progress,
    file,
    follow("task_follow", "follow"),
    follow("task_unfollow", "unfollow"),
    shelve("task_archive", "archive", "Take a Finished or queued Task off the board now (archive)"),
    shelve("task_restore", "restore", "Bring an archived Task back to the board (restore)"),
    chat,
    start,
    post,
    amend,
    changes,
  ]),
);
