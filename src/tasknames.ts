// WARNING: every label is data, quoted into the pack; what comes back is a display label, never a path, agent or command.
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import type { PlatformServices } from "./platform";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { PluginEnv } from "./env";
import { askOnce, budgetedDeps } from "./evaluator";
import type { BudgetedDeps, TaskName } from "./evaluator";
import { oneLine, taskWorkspaceLabel } from "./naming";
import type { RunFacts } from "./runs";

import { listLiveTasks, readTask, Tasks, withTaskLockIfFree, writeTask } from "./task";

export interface LiveNames {
  readonly workspaces: ReadonlyArray<string>;
  readonly tabs: ReadonlyArray<string>;
  readonly panes: ReadonlyArray<string>;
}

export interface TaskContext {
  readonly workflow: string;
  readonly named: string;
  readonly short: string;
  readonly goal: string | null;
  readonly cwd: string;
}

const PREFIXED = /^(.+?)\s\|\s(.+)$/;

function normal(text: string) {
  return pipe_(Str.toLowerCase(text), Str.replaceAll(/[^a-z0-9]+/g, ""));
}

export function repositoryOf(cwd: string) {
  return Arr.filter(Str.split(cwd, "/"), (part) => part !== "").at(-1) ?? "";
}

export function establishedProject(live: LiveNames, repo: string) {
  const wanted = normal(repo);
  if (wanted === "") {
    return null;
  }
  for (const prefix of prefixesIn(live)) {
    if (names(normal(prefix), wanted)) {
      return prefix;
    }
  }
  return null;
}

function prefixesIn(live: LiveNames) {
  return Arr.flatMap(live.workspaces, (label) => {
    const prefix = Option.getOrUndefined(
      Option.flatMap(Option.fromNullishOr(PREFIXED.exec(oneLine(label))), (present) =>
        Option.map(Option.fromNullishOr(present[1]), (present_) => Str.trim(present_)),
      ),
    );
    return prefix === undefined || normal(prefix) === "" ? [] : [prefix];
  });
}

const names = (project: string, repo: string) =>
  project === repo || pipe_(project, Str.includes(repo)) || pipe_(repo, Str.includes(project));

const FALLBACK_WORDS = 6;

const DANGLING = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

export function fallbackName(context: TaskContext, live: LiveNames) {
  const repo = repositoryOf(context.cwd);
  const from = oneLine(context.short || context.goal || context.named || context.workflow);
  const words = /\s/.test(from)
    ? Arr.filter(
        Str.split(pipe_(Str.split(from, /(?<=[.!?])\s/)[0] ?? "", Str.replace(/[.!?]$/, "")), " "),
        (word) => word !== "" && !pipe_(word, Str.includes("://")),
      )
    : Arr.filter(Str.split(Str.split(from, "/").at(-1) ?? from, /[-_]+/), (word) => word !== "");
  const kept = words.slice(0, FALLBACK_WORDS);
  while (kept.length > 1 && DANGLING.has(Str.toLowerCase(kept.at(-1)!))) {
    kept.pop();
  }
  return {
    project: establishedProject(live, repo) ?? sentence(pipe_(repo, Str.replaceAll(/[-_]+/g, " "))),
    title: sentence(Arr.join(kept, " ")),
  };
}

const FILLER = new Set([
  ...DANGLING,
  "new",
  "work",
  "task",
  "run",
  "plan",
  "planned",
  "planning",
  "implement",
  "implementation",
  "change",
  "changes",
  "workflow",
  "improvement",
  "general",
  "investigation",
  "this",
]);

export function isGenericTitle(title: string, workflow: string) {
  const said = (word: string) => FILLER.has(word) || own.has(word);
  const own = new Set(Str.split(Str.toLowerCase(workflow), /[^\p{L}\p{N}]+/u));
  return Arr.every(
    Str.split(Str.toLowerCase(title), /[^\p{L}\p{N}]+/u),
    (word) => word === "" || said(word) || said(pipe_(word, Str.replace(/s$/, ""))),
  );
}

const isText = Schema.is(Schema.String);

export function workNamedIn(inputs: Readonly<Record<string, Schema.Json>>) {
  return Arr.reduce(
    Arr.flatMap(Rec.values(inputs), (value) => (isText(value) ? [Str.trim(value)] : [])),
    "",
    (longest, value) => (value.length > longest.length ? value : longest),
  );
}

const SPEC_LABEL = /^(spec|work source)\b[^:]*(:\s*|$)/i;

export const objectiveOf = Effect.fn("tasknames.objectiveOf")(function* (
  named: string,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Str.trim(named) === "" || pipe_(named, Str.includes("\n"))) {
    return named;
  }
  const at = path.resolve(cwd, named);
  const info = yield* fs.stat(at).pipe(Effect.option);
  if (info._tag === "None") {
    return named;
  }
  const file =
    info.value.type === "Directory"
      ? path.join(at, "SPEC.md")
      : pipe_(at, Str.endsWith(".md"))
        ? at
        : null;
  if (file === null) {
    return named;
  }
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  for (const line of Str.split(text, "\n")) {
    if (!/^#+\s/.test(line) && !SPEC_LABEL.test(line)) {
      continue;
    }
    const said = Str.trim(
      pipe_(Str.trim(pipe_(line, Str.replace(/^#+/, ""))), Str.replace(SPEC_LABEL, "")),
    );
    if (said !== "") {
      return said;
    }
  }
  return named;
});

function sentence(text: string) {
  return text === "" ? "" : `${Str.toUpperCase(text[0]!)}${pipe_(text, Str.slice(1))}`;
}

function listed(heading: string, names: ReadonlyArray<string>) {
  const lines = [...new Set(Arr.filter(Arr.map(names, oneLine), (name) => name !== ""))];
  return Arr.join(
    [`### ${heading}`, ...(lines.length === 0 ? ["(none)"] : Arr.map(lines, (n) => `- ${n}`))],
    "\n",
  );
}

export function namePack(context: TaskContext, live: LiveNames) {
  return Arr.join(
    [
      "## The work being started",
      "",
      `- workflow: ${oneLine(context.workflow)}`,
      `- repository: ${oneLine(repositoryOf(context.cwd))}`,
      `- named after: ${oneLine(context.named)}`,
      `- short name: ${oneLine(context.short)}`,
      `- goal: ${oneLine(context.goal ?? "")}`,
      "",
      "## The names this person already has",
      "",
      listed("Workspaces", live.workspaces),
      "",
      listed("Tabs", live.tabs),
      "",
      listed("Panes", live.panes),
      "",
    ],
    "\n",
  );
}

// WARNING: a prefix the person uses belongs to the repository it names; borrowed for another, it files work under somebody else's project.
export function cleanName(answer: TaskName, context: TaskContext, live: LiveNames) {
  const otherwise = fallbackName(context, live);
  const project = oneLine(answer.project);
  const parts = Arr.filter(
    Arr.map(Str.split(context.cwd, "/"), normal),
    (part) => part.length >= 3,
  );
  const borrowed =
    Arr.some(prefixesIn(live), (prefix) => normal(prefix) === normal(project)) &&
    !Arr.some(parts, (part) => names(normal(project), part));
  const title = oneLine(answer.title);
  const generic =
    isGenericTitle(title, context.workflow) && !isGenericTitle(otherwise.title, context.workflow);
  return {
    project: borrowed ? otherwise.project : project || otherwise.project,
    title: title === "" || generic ? otherwise.title : title,
  };
}

export type NamingDeps = BudgetedDeps;

export const nameTask = Effect.fn("tasknames.nameTask")(function* (
  deps: NamingDeps | null,
  context: TaskContext,
  live: LiveNames,
) {
  if (deps === null) {
    return fallbackName(context, live);
  }
  const answer = yield* askOnce(deps, "naming", namePack(context, live));
  if (answer === null || !("project" in answer)) {
    return fallbackName(context, live);
  }
  return cleanName(answer, context, live);
});

const liveNames: (env: PluginEnv) => Effect.Effect<LiveNames, never, PlatformServices> = Effect.fn(
  "tasknames.liveNames",
)(function* (env: PluginEnv) {
  const own = yield* Effect.serviceOption(Tasks);
  // WARNING: lazy: lifecycle imports the host, which imports this.
  const { hostTasks } = yield* Effect.promise(() => import("./lifecycle"));
  const tasks = yield* (Option.isSome(own) ? own.value.list : hostTasks(env)).pipe(
    Effect.orElseSucceed(() => []),
  );
  return {
    workspaces: Arr.map(tasks, (task) => task.label),
    tabs: [],
    panes: [],
  };
});

export interface StartAbout {
  readonly workflow: string;
  readonly inputs: Readonly<Record<string, Schema.Json>>;
  readonly goal?: string | null | undefined;
  readonly title?: string | undefined;
}

export const freshTaskLabel = Effect.fn("tasknames.freshTaskLabel")(function* (
  env: PluginEnv,
  about: StartAbout,
  asking = true,
) {
  const naming = asking
    ? yield* budgetedDeps(env, "namer.md", { maxSeconds: 30, maxOutputBytes: 4 * 1024 })
    : null;
  const context: TaskContext = {
    workflow: about.workflow,
    named: yield* objectiveOf(workNamedIn(about.inputs), env.cwd),
    short: "",
    goal: about.goal ?? null,
    cwd: env.cwd,
  };
  const live = yield* liveNames(env);
  const title = oneLine(about.title ?? "");
  if (title !== "" && !isGenericTitle(title, about.workflow)) {
    return taskWorkspaceLabel({ project: fallbackName(context, live).project, title });
  }
  return taskWorkspaceLabel(yield* nameTask(naming, context, live));
});

export const retitleGenericTasks = Effect.fn("tasknames.retitleGenericTasks")(function* (
  runs: ReadonlyArray<RunFacts>,
) {
  const tasks = yield* listLiveTasks;
  for (const task of tasks) {
    const [, project, title] = PREFIXED.exec(task.label) ?? [];
    const first = Arr.filter(runs, (run) => run.task === task.id).sort((one, other) =>
      pipe_(one.created, Str.localeCompare(other.created)),
    )[0];
    if (project === undefined || title === undefined || first === undefined) {
      continue;
    }
    if (!isGenericTitle(title, first.workflow)) {
      continue;
    }
    const named = fallbackName(
      {
        workflow: first.workflow,
        named: yield* objectiveOf(workNamedIn(first.settled.inputs), task.cwd),
        short: "",
        goal: null,
        cwd: task.cwd,
      },
      { workspaces: [], tabs: [], panes: [] },
    );
    if (isGenericTitle(named.title, first.workflow)) {
      continue;
    }
    const label = `${project} | ${named.title}`;
    yield* withTaskLockIfFree(
      task.id,
      Effect.gen(function* () {
        const now = yield* readTask(task.id);
        if (now === null || now.label !== task.label) {
          return;
        }
        yield* writeTask({ ...now, label });
      }),
    );
  }
});
