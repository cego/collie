import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import { withNotice } from "./redact";
import { Effect, FileSystem, Option, Path, Schedule } from "effect";
import type { Schema } from "effect";
import type { Duration } from "effect";
import { EXCLUSIVE_STRATEGIES, strategyMeaning } from "./strategies";
import { PROJECTS_ROOT_OPTION, projectsRoot } from "./projects";
import { insideCheckout } from "./agent-start";
import { placeableUnder, placedByUrl, routed, routerDeps } from "./route";
import { offerChoices, offerFields, offerInput } from "./board-model";
import { gitlabHostOf, savedReach } from "./config";
import { reachOf, savedFirst } from "./reach";
import { herdDir, machineHerd } from "./steering";
import { isStale, layers, loadDefinitions } from "./definitions";
import type { Definitions, Provenance } from "./definitions";
import type { PluginEnv } from "./env";
import type { Herdr } from "./herdr";
import { inferInput } from "./inputs";
import type { InputPrompts, PickItem } from "./inputs";
import type { Found } from "./discovery";
import {
  hostTasks,
  invokeOffer,
  launchProject,
  offersOf,
  resumeRun,
  savedModules,
  startRun,
  steerRun,
} from "./lifecycle";
import { forkResolvedDefinition } from "./fork";
import type { DefinitionKind } from "./fork";
import { runTitle } from "./naming";
import { listRuns, settled } from "./runs";
import type { RunFacts } from "./runs";
import type { TaskChoice } from "./task";
import { newRequestId } from "./operations";
import { typedPaths } from "./attachments";
import { shell } from "./mr";
import { forgeHttpLayer } from "./forge/http";
import { readMrRef } from "./board-model";

export type Mode = "pick" | "continue" | "resume" | "fork";

// WARNING: the board's directory is no checkout, so a Run started there is placed rather than asked for one.
const fromBoard = Effect.fn("Flows.fromBoard")(function* (env: PluginEnv) {
  const key = yield* machineHerd(env).pipe(Effect.orElseSucceed(() => null));
  return key !== null && env.cwd === (yield* herdDir(env.stateDir, key));
});

function banner(defs: Definitions) {
  if (defs.errors.length === 0) {
    return undefined;
  }
  return Arr.join(
    ["Definitions with errors (skipped):", ...Arr.map(defs.errors, (e) => `  ${e}`)],
    "\n",
  );
}

export type FlowPrompts = InputPrompts;

export const continueFlow = Effect.fn("Flows.continueFlow")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
) {
  const task = yield* pickTask(env, prompts);
  if (task === null) {
    return 0;
  }
  return yield* pickFlow(herdr, env, prompts, task);
});

const pickTask = Effect.fn("Flows.pickTask")(function* (env: PluginEnv, prompts: FlowPrompts) {
  const tasks = yield* hostTasks(env);
  if (tasks.length === 0) {
    yield* bail(prompts, "No tasks yet: starting a workflow makes one.");
    return null;
  }
  const chosen = yield* prompts.menu(
    Arr.map(tasks, (task) => ({ id: task.id, title: task.label, subtitle: task.cwd })),
    {
      header: "Which task?",
      footer: "↑↓ move · type to filter · Enter choose · Esc cancel",
    },
  );
  const task = Option.getOrUndefined(Arr.findFirst(tasks, (one) => one.id === chosen?.id));
  return task === undefined ? null : ({ mode: "continue", task } as const);
});

export const pickFlow = Effect.fn("Flows.pickFlow")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
  task: TaskChoice = { mode: "new" },
) {
  const offered = new Map<string, PickItem>();
  for (const entry of (yield* savedModules(env)).entries) {
    offered.set(entry.id, {
      id: entry.id,
      title: entry.title,
      subtitle: `[${entry.layer}] ${entry.path}`,
    });
  }
  const items: Array<PickItem> = [...offered.values()].sort((a, b) =>
    pipe_(a.id, Str.localeCompare(b.id)),
  );

  if (items.length === 0) {
    return yield* bail(prompts, "No workflows found. Check the plugin's workflows/ directory.");
  }

  const chosen = yield* prompts.menu(items, {
    header: headed(`Workflows — ${env.cwd}`),
    footer: "↑↓ move · type to filter · Enter run · Esc cancel",
  });
  if (!chosen) {
    return 0;
  }

  yield* startChosen(herdr, env, prompts, { workflow: chosen.id, task });
  return 0;
});

// WARNING: the row's Workflow is passed on, never re-picked, or a different one could start.
const startChosen = Effect.fn("Flows.startChosen")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
  opts: {
    workflow: string;
    given?: Record<string, string>;
    parent?: RunFacts;
    task?: TaskChoice;
  },
) {
  const task = opts.task ?? { mode: "new" };
  const saved = yield* savedModules(env);
  const module = Option.getOrUndefined(
    Arr.findFirst(saved.entries, (entry) => entry.id === opts.workflow),
  );
  if (module) {
    const started = yield* startModule(herdr, env, prompts, { ...opts, task }, module);
    if (started === null || "line" in started) {
      return started?.line ?? null;
    }
    const plan = Option.getOrUndefined(Arr.findFirst(saved.entries, plansAGoal));
    if (plan === undefined) {
      yield* bail(
        prompts,
        "No workflow module takes a goal and fixes its outcome as a plan, so nothing can plan it instead.",
      );
      return null;
    }
    const planned = yield* startModule(
      herdr,
      env,
      prompts,
      { ...opts, task, given: {}, words: started.planInstead },
      plan,
    );
    return planned !== null && "line" in planned ? planned.line : null;
  }
  const broken = Option.getOrUndefined(
    Arr.findFirst(saved.problems, (problem) => problem.id === opts.workflow),
  );
  if (broken) {
    yield* bail(prompts, `${broken.path}: ${broken.message}`);
    return null;
  }
  yield* bail(
    prompts,
    `No workflow module is saved as "${opts.workflow}". \`collie workflow list\` is what this installation has.`,
  );
  return null;
});

const startModule = Effect.fn("Flows.startModule")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
  opts: {
    given?: Record<string, string>;
    words?: string;
    parent?: RunFacts;
    task: TaskChoice;
  },
  module: Found,
) {
  const launchInput = Option.getOrUndefined(
    Arr.findFirst(module.inputs, (field) => EXCLUSIVE_STRATEGIES.includes(field.strategy ?? "")),
  );
  const home = yield* fromBoard(env);
  const text = { ...opts.given };
  const inferred = new Map<string, string>();
  const strategy = launchInput?.strategy ?? "";
  let words = opts.words ?? "";
  if (
    launchInput !== undefined &&
    text[launchInput.name] === undefined &&
    opts.words === undefined
  ) {
    const answer = yield* prompts.ask(WHAT_DO_YOU_WANT);
    if (answer === null) {
      return null;
    }
    words = Str.trim(answer);
  }
  let at = env;
  let rooted = false;
  if (home) {
    if (launchInput === undefined) {
      yield* bail(prompts, `${module.id} needs a checkout: start it from one.`);
      return null;
    }
    const root = (yield* projectsRoot(env)).path;
    const candidates = strategy === "goal" ? [] : yield* placeableUnder(root);
    const byUrl = placedByUrl(words, candidates);
    // WARNING: a repository URL no local checkout has is cloned by the Run itself.
    if (strategy === "goal" || (byUrl === null && strategy === "repository" && isUrl(words))) {
      rooted = true;
      at = { ...env, cwd: root };
    } else {
      const placed = byUrl ?? (yield* routed(yield* routerDeps(env), words, candidates));
      if (placed === null) {
        const chosen = yield* prompts.menu(
          [{ id: PLAN_INSTEAD, title: "Plan it instead", subtitle: `a plan at ${root}` }],
          {
            header: "No one checkout under the Projects root is this",
            footer: "Enter plan · Esc cancel",
          },
        );
        return chosen === null ? null : { planInstead: words };
      }
      at = { ...env, cwd: placed.path };
      inferred.set(WORKSPACE, byUrl === null ? "your words" : `its remote, ${placed.project}`);
      if (strategy === "repository" && byUrl !== null) {
        text[launchInput.name] = placed.path;
        inferred.set(launchInput.name, "the checkout its URL names");
      }
    }
  }
  if (launchInput !== undefined && text[launchInput.name] === undefined) {
    if (words !== "" && (yield* wordsAre(strategy, words, at.cwd))) {
      text[launchInput.name] = words;
    } else if (strategy === "repository" && (yield* insideCheckout(at.cwd))) {
      text[launchInput.name] = at.cwd;
      inferred.set(
        launchInput.name,
        home ? "the checkout it was placed in" : "the checkout you are in",
      );
    }
  }
  for (const field of module.inputs) {
    if (text[field.name] !== undefined) {
      continue;
    }
    const found =
      field.strategy === null ? null : yield* infer(at, opts, field.name, field.strategy);
    if (found !== null) {
      text[field.name] = found.value;
      inferred.set(field.name, found.source);
      continue;
    }
    if (field.required) {
      const meaning = field.strategy === null ? "" : strategyMeaning(field.strategy);
      yield* bail(
        prompts,
        `${module.id} needs "${field.name}"${meaning === "" ? "" : ` (${meaning})`}, and nothing in ${at.cwd} gave one.`,
      );
      return null;
    }
  }
  const inputs = Arr.map(
    Rec.toEntries(text),
    ([name, value]) =>
      `${name} = ${value} (${inferred.has(name) ? `inferred from ${inferred.get(name)}` : "given"})`,
  );
  const reach = reachOf(module.inputs);
  if (reach !== null && text[reach.name] === undefined) {
    const saved = yield* savedReach(
      env.userDir,
      module.id,
      yield* launchProject(at.cwd, rooted ? PROJECTS_ROOT_OPTION : undefined),
    );
    const chosen = yield* prompts.menu(
      Arr.map(savedFirst(reach, saved), (choice) => ({
        id: `${REACH_ROW}${choice.value}`,
        title: choice.title,
        subtitle: Arr.join([`Starting in ${at.cwd}`, ...inputs], " · "),
      })),
      { header: module.title, footer: "↑↓ how far it goes · Enter start · Esc cancel" },
    );
    if (chosen === null) {
      return null;
    }
    text[reach.name] = pipe_(chosen.id, Str.slice(REACH_ROW.length));
  } else if (inferred.size > 0) {
    const confirmed = yield* prompts.menu(
      [{ id: "start", title: `Starting in ${at.cwd}`, subtitle: Arr.join(inputs, " · ") }],
      { header: module.title, footer: "Enter start · Esc cancel" },
    );
    if (confirmed === null) {
      return null;
    }
  }
  const started = yield* startRun(at, {
    door: "board",
    id: module.id,
    request: yield* newRequestId(),
    input: { json: {}, text, inferred: [...inferred.keys()] },
    options: rooted
      ? { workspace: PROJECTS_ROOT_OPTION }
      : inferred.has(WORKSPACE)
        ? { workspace: at.cwd }
        : {},
    task: opts.task,
    parent: opts.parent?.id ?? null,
  });
  if (!started.ok) {
    yield* bail(prompts, started.error.message);
    return null;
  }
  const given = Arr.map(Rec.toEntries(text), ([name, value]) => `${name}=${value}`);
  return {
    line: withNotice(
      `${module.id}: ${Arr.join(given, "  ")} → ${started.runId}`,
      started.redacted,
      " — ",
    ),
  };
});

const WHAT_DO_YOU_WANT = "What do you want?";

const REACH_ROW = "reach:";

const PLAN_INSTEAD = "plan-instead";

const plansAGoal = (found: Found) =>
  found.outcome === "plan" && Arr.some(found.inputs, (field) => field.strategy === "goal");

const WORKSPACE = "workspace";

const isUrl = (words: string) => /^(https?:\/\/|git@)/.test(words);

const wordsAre = Effect.fn("Flows.wordsAre")(function* (
  strategy: string,
  words: string,
  cwd: string,
) {
  if (strategy === "goal" || strategy === "work-source") {
    return true;
  }
  if (strategy === "repository") {
    return /^(https?:\/\/|git@|\/)/.test(words);
  }
  if (strategy !== "diff-target") {
    return false;
  }
  if (readMrRef(words, { project: null }) !== null) {
    return true;
  }
  if (/\s/.test(words)) {
    return false;
  }
  const ref = yield* shell("git", ["rev-parse", "--verify", "--quiet", `${words}^{commit}`], cwd);
  return ref.code === 0;
});

const infer = Effect.fn("Flows.infer")(function* (
  env: PluginEnv,
  opts: { task: TaskChoice },
  name: string,
  strategy: string,
) {
  const settled = yield* inferInput(name, strategy, {
    cwd: env.cwd,
    runs: yield* listRuns(env),
    task: opts.task.mode === "continue" ? opts.task.task.id : null,
    gitlabHost: yield* gitlabHostOf(env).pipe(Effect.orElseSucceed(() => undefined)),
  }).pipe(
    Effect.provide(forgeHttpLayer),
    Effect.orElseSucceed(() => null),
  );
  if (settled === null || settled.needsAsking || settled.value === "") {
    return null;
  }
  return settled;
});

export const forkFlow = Effect.fn("Flows.forkFlow")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
) {
  const layerList = yield* layers(env);
  const defs = yield* loadDefinitions(layerList);
  const sources = new Map<
    string,
    { kind: DefinitionKind; path: string; steps: Array<string>; body: string }
  >();
  const items: Array<PickItem> = [];

  for (const persona of [...defs.personas.values()].sort((a, b) =>
    pipe_(a.name, Str.localeCompare(b.name)),
  )) {
    sources.set(`persona:${persona.name}`, {
      kind: "personas",
      path: persona.path,
      steps: [],
      body: persona.body,
    });
    items.push({
      id: `persona:${persona.name}`,
      title: `persona ${persona.name}`,
      subtitle: layerOf(persona),
    });
  }

  if (items.length === 0) {
    return yield* bail(prompts, "Nothing to fork.", banner(defs));
  }

  const chosen = yield* prompts.menu(items, {
    header: headed("Fork a definition", banner(defs)),
    footer: "↑↓ move · type to filter · Enter choose · Esc cancel",
  });
  if (!chosen) {
    return 0;
  }

  const targets: Array<PickItem> = [
    { id: "user", title: "my layer", subtitle: layerList.user.dir },
    { id: "project", title: "this project", subtitle: layerList.project.dir },
  ];
  const target = yield* prompts.menu(targets, {
    header: `Fork ${chosen.title} into`,
    footer: "↑↓ move · Enter fork · Esc cancel",
  });
  if (!target) {
    return 0;
  }

  const source = sources.get(chosen.id)!;
  const how = yield* prompts.menu(
    [
      {
        id: "extends",
        title: "change one part",
        subtitle: "extends the original; everything else follows it",
      },
      { id: "full", title: "a full copy", subtitle: "stops following the original" },
    ],
    { header: `Fork ${chosen.title} how`, footer: "↑↓ move · Enter fork · Esc cancel" },
  );
  if (!how) {
    return 0;
  }

  let step: string | undefined;
  if (how.id === "extends" && source.steps.length > 0) {
    const which = yield* prompts.menu(
      Arr.map(source.steps, (id) => ({ id, title: id })),
      {
        header: `Which step of ${chosen.title}`,
        footer: "↑↓ move · Enter choose · Esc cancel",
      },
    );
    if (!which) {
      return 0;
    }
    step = which.id;
  }

  const dir = target.id === "user" ? layerList.user.dir : layerList.project.dir;
  const result = yield* forkResolvedDefinition(source, dir, {
    full: how.id === "full",
    step,
  });
  return yield* notice(prompts, `${chosen.title}: ${result.message}`, result.ok ? 0 : 1);
});

function layerOf(def: Provenance) {
  const parts = [`[${def.layer}]`];
  if (def.extends) {
    parts.push(`extends ${def.extends}`);
  }
  if (isStale(def)) {
    parts.push("(stale — the original has changed since this copy)");
  }
  return Arr.join(parts, " ");
}

export const resumeFlow = Effect.fn("Flows.resumeFlow")(function* (
  herdr: Herdr,
  env: PluginEnv,
  prompts: FlowPrompts,
) {
  const runs = Arr.filter(yield* listRuns(env), (run) => !settled(run));
  if (runs.length === 0) {
    return yield* bail(prompts, "No runs are still going to pick back up.");
  }

  const items: Array<PickItem> = Arr.map(runs, (run) => ({
    id: run.id,
    title: runTitle(run),
    subtitle: `${run.state} · ${pipe_(run.created, Str.slice(0, 16), Str.replace("T", " "))}`,
  }));

  const chosen = yield* prompts.menu(items, {
    header: "Resume a run",
    footer: "↑↓ move · type to filter · Enter resume · Esc cancel",
  });
  if (!chosen) {
    return 0;
  }

  const resumed = yield* resumeRun(env, {
    door: "board",
    runId: chosen.id,
    request: yield* newRequestId(),
  });
  if (!resumed.ok) {
    return yield* bail(prompts, `${chosen.id}: ${resumed.error.message}`);
  }
  return 0;
});

const offerArguments = Effect.fn("Flows.offerArguments")(function* (
  prompts: FlowPrompts,
  drawn: Schema.Json | null,
) {
  const typed: Record<string, string> = {};
  let asking = Arr.map(offerFields(drawn), (field) => ({
    field,
    question: field.required ? `${field.name}?` : `${field.name}? (optional)`,
  }));
  while (true) {
    for (const { field, question } of asking) {
      if (field.control.kind === "enum") {
        const choices = offerChoices(field);
        const chosen = yield* prompts.menu(
          Arr.map(choices, (one) => ({ id: one.key, title: one.label })),
          { header: question, footer: "↑↓ move · Enter choose · Esc cancel" },
        );
        if (chosen === null) {
          return null;
        }
        const entry = Option.getOrUndefined(
          Arr.findFirst(choices, (one) => one.key === chosen.id),
        )?.entry;
        if (entry === undefined) {
          delete typed[field.name];
        } else {
          typed[field.name] = entry;
        }
      } else {
        const answer = yield* prompts.ask(question);
        if (answer === null) {
          return null;
        }
        if (answer === "" && !field.required) {
          delete typed[field.name];
        } else {
          typed[field.name] = answer;
        }
      }
    }
    const read = offerInput(drawn, typed);
    if (read._tag === "Valid") {
      return read.input;
    }
    asking = Arr.filterMap(offerFields(drawn), (field) =>
      read.errors[field.name] === undefined
        ? Result.failVoid
        : Result.succeed({ field, question: `${read.errors[field.name]}. ${field.name}?` }),
    );
  }
});

const confirmed = Effect.fn("Flows.confirmed")(function* (
  prompts: FlowPrompts,
  offer: { readonly title: string; readonly confirm?: string },
) {
  if (offer.confirm === undefined) {
    return true;
  }
  const chosen = yield* prompts.menu(
    [
      { id: "take", title: offer.title, subtitle: offer.confirm },
      { id: "cancel", title: "Cancel", subtitle: "take nothing" },
    ],
    { header: offer.confirm, footer: "↑↓ move · Enter choose · Esc cancel" },
  );
  return chosen?.id === "take";
});

export const attachFiles = Effect.fn("Flows.attachFiles")(function* (
  env: PluginEnv,
  prompts: FlowPrompts,
  runId: string,
) {
  const typed = yield* prompts.ask(`Which files go to ${runId}? Paths, separated by spaces`);
  const paths = typedPaths(typed ?? "");
  if (paths.length === 0) {
    return null;
  }
  const path = yield* Path.Path;
  const done = yield* steerRun(env, {
    door: "board",
    runId,
    text: "",
    attachments: Arr.map(paths, (one) => path.resolve(env.cwd, one)),
    request: yield* newRequestId(),
  });
  return done.ok ? done.human : done.error.message;
});

export const makeOffer = Effect.fn("Flows.makeOffer")(function* (
  env: PluginEnv,
  prompts: FlowPrompts,
  runId: string,
  chosen: string,
) {
  const listed = yield* offersOf(env, runId);
  if ("ok" in listed) {
    return listed.error.message;
  }
  const offer = Option.getOrUndefined(
    Arr.findFirst(listed, (one) => one.id === chosen && (one.run ?? runId) === runId),
  );
  if (offer === undefined) {
    return `${runId} no longer offers ${chosen}`;
  }
  if (offer.unavailable !== null) {
    return `${offer.title}: ${offer.unavailable}`;
  }
  const input = yield* offerArguments(prompts, offer.arguments);
  if (input === null || !(yield* confirmed(prompts, offer))) {
    return null;
  }
  const done = yield* invokeOffer(env, {
    door: "board",
    runId,
    offer: offer.id,
    input,
    request: yield* newRequestId(),
  });
  return done.ok ? done.human : done.error.message;
});

// WARNING: an upgrade renames a new file over the old, so compare the inode, never the path.
export const replacedOnDisk = (file: string, every: Duration.Input = "2 seconds") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const inode = fs.stat(file).pipe(
      Effect.map((info) => Option.getOrNull(info.ino)),
      Effect.orElseSucceed(() => null),
    );
    const start = yield* inode;
    if (start === null) {
      return yield* Effect.succeed(Effect.never);
    }
    return yield* Effect.succeed(
      inode.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(every),
          until: (now) => now !== null && now !== start,
        }),
        Effect.asVoid,
      ),
    );
  });

function headed(header: string, banner?: string) {
  return banner ? `${banner}\n\n${header}` : header;
}

const bail = Effect.fn("Flows.bail")(function* (
  prompts: FlowPrompts,
  message: string,
  extra?: string,
) {
  return yield* notice(prompts, message, 1, extra);
});

const notice = Effect.fn("Flows.notice")(function* (
  prompts: FlowPrompts,
  message: string,
  code: number,
  extra?: string,
) {
  yield* prompts.menu([{ id: "ok", title: "OK" }], {
    header: headed(message, extra),
    footer: "Enter or Esc closes this",
  });
  return code;
});
