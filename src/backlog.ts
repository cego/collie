import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Data, Effect, Option, Result } from "effect";
import { tasksMrs } from "./board";
import { mrRefOf } from "./board-model";
import type { MrState, ProjectBacklog } from "./board-model";
import { gitlabHostOf } from "./config";
import type { PluginEnv } from "./env";
import { forgeOf } from "./forge/forge";
import { forgeHttpLayer } from "./forge/http";
import { LinearIndex } from "./linear-index";
import { linearBacklog, linearCredentials, linearIssuesById, linearIssueState } from "./linear";
import type { LinearIssue } from "./linear";
import { forgeOfProject, projectFromRemote, shell } from "./mr";
import { readProject } from "./project";
import type { LinearLink, ProjectRecord } from "./project";
import {
  append,
  atomically,
  doorIn,
  effectiveAnswer,
  finishedMoves,
  isFinishedSuggestion,
  LEFT_AS_IT_IS,
  proposalLine,
  read as readJournal,
} from "./proposals";
import type { ProposalLine, ProposalRecord } from "./proposals";
import { MergeRequests } from "./merge-requests";
import { peersOf } from "./peers";
import { hostInstallation } from "./project";
import type { RunFacts } from "./runs";
import { readTask } from "./task";
import { nowIso } from "./time";

type Item = ProjectBacklog["items"][number];
type Finished = NonNullable<Item["finished"]>;
type FinishedMr = Finished["mrs"][number];
export type TaskRuns = (tasks: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunFacts>>;
type Suggestion = NonNullable<ProjectBacklog["suggestion"]>;
export interface Finishing {
  readonly issue: LinearIssue;
  readonly why: string;
}
type Suggested = Pick<ProjectBacklog, "suggestion" | "moved">;
export type Suggest = (
  project: string,
  link: LinearLink,
  finishing: ReadonlyArray<Finishing>,
  unjudged: ReadonlyArray<string>,
  refs: ReadonlyMap<string, string>,
) => Effect.Effect<Suggested>;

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
  named: boolean,
) {
  if (link === undefined) {
    return {};
  }
  const local = named ? yield* readTask(link.task) : null;
  return { task: { installation: link.installation, id: link.task, name: local?.label ?? label } };
});

const linked = Effect.fn("Backlog.linked")(function* (
  workspace: string,
  items: ReadonlyArray<Item & { readonly key: string; readonly label: string }>,
  named = true,
) {
  const rows = yield* LinearIndex.use((index) =>
    index.taken(
      workspace,
      Arr.map(items, (one) => one.key),
    ),
  );
  return yield* Effect.forEach(items, ({ key, label, ...item }) =>
    Effect.map(
      taskOf(Option.getOrUndefined(Arr.findFirst(rows, (row) => row.issue === key)), label, named),
      (task) => ({ ...item, ...task }),
    ),
  );
});

const FORGE_NAME = { github: "GitHub", gitlab: "GitLab" } as const;

interface Judged {
  readonly mr: FinishedMr;
  readonly unread?: string;
  readonly listed?: boolean;
  readonly untagged?: boolean;
}

const judgedMr = Effect.fn("Backlog.judgedMr")(function* (
  env: PluginEnv,
  entry: { readonly id: string; readonly url: string | null; readonly label: string },
  recorded: MrState | undefined,
) {
  const mr = (state: FinishedMr["state"]) => ({
    id: entry.id,
    url: entry.url ?? entry.label,
    state,
  });
  const ref = mrRefOf(`mr:${entry.id}`);
  if (recorded === "closed" || ref === null) {
    return null;
  }
  if (recorded === "in-prod" || recorded === "open") {
    const returned: Judged = { mr: mr(recorded) };
    return returned;
  }
  const forge = forgeOf(ref);
  const unread = (reason: string) => {
    const returned: Judged = {
      mr: mr("merged"),
      unread: `${FORGE_NAME[forge.name]} could not be read: ${reason}`,
    };
    return returned;
  };
  const panel = yield* forge.details(ref, env.home, shell);
  if (panel._tag === "Unavailable") {
    return unread(panel.reason);
  }
  const state = Str.toLowerCase(panel.state);
  if (state === "closed") {
    return null;
  }
  if (state !== "merged") {
    const returned: Judged = { mr: mr("open") };
    return returned;
  }
  const wait = yield* forge.productionWait(ref, panel.mergedSha, env.home, shell);
  if (wait === "carries") {
    const returned: Judged = { mr: mr("in-prod") };
    return returned;
  }
  if (wait === "listed") {
    const returned: Judged = { mr: mr("merged"), listed: true };
    return returned;
  }
  if (wait === "unread") {
    const said = yield* forge.deployed(ref, "production", env.home, shell);
    return unread(said.ok ? "its production deployments could not be read" : said.reason);
  }
  const released = yield* forge.releasedIn(ref, panel.mergedSha, env.home, shell);
  if (!released.ok) {
    return unread(released.reason);
  }
  const returned: Judged =
    released.tag === null
      ? { mr: mr("merged"), untagged: true }
      : { mr: { ...mr("tagged"), tag: released.tag } };
  return returned;
});

const UNTAGGED = "No production environment and no release tag";

const waitsOn = (judged: ReadonlyArray<Judged>, going: boolean) =>
  judged.length === 0
    ? "No merge request yet"
    : Arr.some(judged, (one) => one.mr.state === "open")
      ? "Merge request still open"
      : Arr.some(judged, (one) => one.listed === true)
        ? "Merged, waits for production"
        : Arr.some(judged, (one) => one.untagged === true)
          ? UNTAGGED
          : going
            ? "A Run is still going"
            : undefined;

const verdictOf = (judged: ReadonlyArray<Judged>, going: boolean) => {
  const verdict = (said: Finished["verdict"], why: string) => ({ verdict: said, why });
  const unread = Arr.findFirst(judged, (one) => one.unread !== undefined);
  if (Option.isSome(unread)) {
    return verdict("unjudged", unread.value.unread ?? "");
  }
  const waits = waitsOn(judged, going);
  if (waits !== undefined) {
    return verdict(waits === UNTAGGED ? "unjudged" : "waits", waits);
  }
  const tags = Arr.flatMap(judged, (one) => (one.mr.tag === undefined ? [] : [one.mr.tag]));
  return verdict(
    "finished",
    tags.length === 0 ? "In production" : `Released in ${Arr.join(tags, ", ")}`,
  );
};

interface Checked {
  readonly item: Item;
  readonly waits: string | undefined;
}

const going = (run: RunFacts) => run.state === "running" || run.state === "waiting";

const judgedWith = Effect.fn("Backlog.judged")(function* (
  env: PluginEnv,
  items: ReadonlyArray<Item>,
  taskRuns: TaskRuns,
) {
  const here = yield* hostInstallation(env.stateDir);
  const peers = yield* peersOf(env.stateDir);
  const tasks = Arr.dedupe(
    Arr.flatMap(items, (item) =>
      item.task !== undefined && item.task.installation === here ? [item.task.id] : [],
    ),
  );
  const runs = tasks.length === 0 ? [] : yield* taskRuns(tasks);
  const runsOf = Arr.map(tasks, (task) => Arr.filter(runs, (run) => run.task === task));
  const mrs = yield* tasksMrs(runsOf);
  const local = Arr.map(tasks, (task, at) => ({
    task,
    going: Arr.some(runsOf[at] ?? [], going),
    entries: mrs[at]?.entries ?? [],
  }));
  const recorded = yield* MergeRequests.use((requests) =>
    requests.entriesOf(Arr.flatMap(local, (one) => Arr.map(one.entries, (entry) => entry.id))),
  );
  const finished = new Map(
    yield* Effect.forEach(
      local,
      (one) =>
        Effect.map(
          Effect.forEach(one.entries, (entry) =>
            judgedMr(env, entry, recorded.get(entry.id)?.state),
          ),
          (read) => {
            const mrs = Arr.filter(read, (mr): mr is Judged => mr !== null);
            const returned: Finished = {
              mrs: Arr.map(mrs, (mr) => mr.mr),
              going: one.going,
              ...verdictOf(mrs, one.going),
            };
            return [one.task, { finished: returned, waits: waitsOn(mrs, one.going) }] as const;
          },
        ),
      { concurrency: 4 },
    ).pipe(Effect.provide(forgeHttpLayer)),
  );
  return Arr.map(items, (item) => {
    if (item.task === undefined) {
      const returned: Checked = { item, waits: undefined };
      return returned;
    }
    const kept = finished.get(item.task.id);
    if (item.task.installation === here && kept !== undefined) {
      const returned: Checked = { item: { ...item, finished: kept.finished }, waits: kept.waits };
      return returned;
    }
    const machine = Option.getOrUndefined(
      Arr.findFirst(peers, (peer) => peer.installation === item.task?.installation),
    );
    const returned: Item = {
      ...item,
      finished: {
        mrs: [],
        going: false,
        verdict: "unjudged",
        why: `Its Task is on ${machine?.name ?? item.task.installation}`,
      },
    };
    const checked: Checked = { item: returned, waits: undefined };
    return checked;
  });
});

const linearSource = Effect.fn("Backlog.linear")(function* (
  env: PluginEnv,
  project: string,
  link: NonNullable<ProjectRecord["linear"]>,
  after: string | undefined,
  taskRuns: TaskRuns | undefined,
  suggest: Suggest | undefined,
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
  const checked =
    taskRuns === undefined
      ? Arr.map(items, (item) => ({ item, waits: undefined }))
      : yield* judgedWith(env, items, taskRuns);
  const read = Arr.map(checked, (one) => one.item);
  const returned: ProjectBacklog = { source, items: read, next: page.success.next };
  // WARNING: suggested from the first page only, so an issue past it is not suggested until it reaches that page.
  if (suggest === undefined || after !== undefined) {
    return returned;
  }
  const finishing = Arr.flatMap(page.success.issues, (issue) => {
    const item = Arr.findFirst(read, (one) => one.ref === issue.identifier);
    return Option.isSome(item) && item.value.finished?.verdict === "finished"
      ? [{ issue, why: item.value.finished.why }]
      : [];
  });
  const unjudged = Arr.flatMap(page.success.issues, (issue) => {
    const one = Arr.findFirst(checked, (one) => one.item.ref === issue.identifier);
    return Option.isSome(one) &&
      one.value.item.finished?.verdict === "unjudged" &&
      one.value.waits === undefined
      ? [issue.id]
      : [];
  });
  const suggested: ProjectBacklog = {
    ...returned,
    ...(yield* suggest(
      project,
      link,
      finishing,
      unjudged,
      new Map(Arr.map(page.success.issues, (issue) => [issue.id, issue.identifier] as const)),
    )),
  };
  return suggested;
});

const HOST = "host:backlog";
const heldBy = (line: ProposalRecord) =>
  Arr.flatMap(line.actions, (action) =>
    action.kind === "linear_complete" ? [action.issue] : Arr.empty<string>(),
  );
const suggestionOf = (
  line: ProposalRecord,
  putOff: boolean,
  stale: ReadonlyArray<number> = [],
  refs: ReadonlyMap<string, string> = new Map(),
) => {
  const [first] = line.actions;
  const returned: Suggestion = {
    id: line.id,
    hash: line.content_hash,
    state: first?.kind === "linear_complete" ? first.state.name : "",
    issues: Arr.flatMap(line.actions, (action) =>
      action.kind === "linear_complete" ? [refs.get(action.issue) ?? action.identifier] : [],
    ),
    states: Arr.flatMap(line.actions, (action) =>
      action.kind === "linear_complete" ? [action.state.name] : [],
    ),
  };
  const marked = stale.length === 0 ? returned : { ...returned, stale };
  return putOff ? { ...marked, putOff: true as const } : marked;
};

const proposedMoves = Effect.fn("Backlog.proposedMoves")(function* (
  env: PluginEnv,
  project: string,
  link: LinearLink,
  finishing: ReadonlyArray<Finishing>,
) {
  const creds = yield* linearCredentials(env);
  return yield* Effect.forEach(
    finishing,
    ({ issue }) =>
      Effect.map(linearIssueState(creds, link, issue.id), (now) =>
        now.completed === null
          ? []
          : [
              {
                kind: "linear_complete" as const,
                project,
                issue: issue.id,
                identifier: issue.identifier,
                state: now.completed,
                from: { id: now.state.id, name: now.state.name },
              },
            ],
      ),
    { concurrency: 4 },
  ).pipe(Effect.map(Arr.flatten));
});

type Decision =
  | { readonly kind: "answer"; readonly suggestion: Suggestion | undefined }
  | {
      readonly kind: "record";
      readonly ids: ReadonlyArray<string>;
      readonly declining: string | undefined;
    };

const decide = (
  lines: ReadonlyArray<ProposalLine>,
  judged: ReadonlyArray<string>,
  unjudged: ReadonlyArray<string>,
  refs: ReadonlyMap<string, string>,
) => {
  const movedBack = new Set(
    Arr.flatMap(finishedMoves(lines), (move) => (move.back ? [move.action.issue] : [])),
  );
  const finished = Arr.filter(judged, (id) => !movedBack.has(id));
  const answer: (suggestion: Suggestion | undefined) => Decision = (suggestion) => ({
    kind: "answer",
    suggestion,
  });
  const record: (ids: ReadonlyArray<string>, declining?: string) => Decision = (ids, declining) =>
    ids.length === 0 && declining === undefined
      ? answer(undefined)
      : { kind: "record", ids, declining };
  const latest = Option.getOrUndefined(
    Arr.findLast(
      lines,
      (line): line is ProposalRecord => line.kind === "proposal" && isFinishedSuggestion(line),
    ),
  );
  if (latest === undefined) {
    return record(finished);
  }
  const held = heldBy(latest);
  const grows = Arr.some(finished, (id) => !held.includes(id));
  const answers = Arr.filter(
    lines,
    (line): line is Extract<ProposalLine, { kind: "confirmed" | "declined" }> =>
      (line.kind === "confirmed" || line.kind === "declined") && line.id === latest.id,
  );
  const settled = effectiveAnswer(answers);
  const stale = Arr.flatMap(held, (id, index) =>
    finished.includes(id) || unjudged.includes(id) ? [] : [index],
  );
  if (settled === undefined) {
    const kept =
      Arr.some(held, (id) => unjudged.includes(id)) || (!grows && finished.length === held.length);
    return kept ? answer(suggestionOf(latest, false, stale, refs)) : record(finished, latest.id);
  }
  if (doorIn(settled.by) === "host") {
    return record(finished);
  }
  if (settled.kind === "declined") {
    return grows
      ? record(finished)
      : answer(finished.length === 0 ? undefined : suggestionOf(latest, true, stale, refs));
  }
  const steps = Arr.filter(
    lines,
    (line): line is Extract<ProposalLine, { kind: "step" }> =>
      line.kind === "step" && line.proposal === latest.id,
  );
  const issuesOf = (settled: (step: (typeof steps)[number]) => boolean) =>
    new Set(Arr.map(Arr.filter(steps, settled), (step) => held[step.index] ?? ""));
  const left = issuesOf((step) => step.state === "skipped" && step.note === LEFT_AS_IT_IS);
  const tried = issuesOf(
    (step) =>
      step.state === "failed" ||
      step.state === "unknown" ||
      (step.state === "skipped" && step.note !== LEFT_AS_IT_IS),
  );
  return record(
    Arr.filter(finished, (id) => !held.includes(id) || tried.has(id) || (grows && left.has(id))),
  );
};

const sameIds = (one: ReadonlyArray<string>, other: ReadonlyArray<string>) =>
  one.length === other.length && Arr.every(one, (id) => other.includes(id));

const movedOf = (lines: ReadonlyArray<ProposalLine>) => {
  const moves = finishedMoves(lines);
  const last = Arr.last(moves);
  if (Option.isNone(last)) {
    return undefined;
  }
  const { proposal, at, action } = last.value;
  const returned: NonNullable<ProjectBacklog["moved"]> = {
    at,
    state: action.state.name,
    issues: Arr.flatMap(moves, (move) =>
      move.proposal === proposal
        ? [
            {
              id: move.action.issue,
              ref: move.action.identifier,
              canMoveBack: !move.back,
              state: move.action.state.name,
            },
          ]
        : [],
    ),
  };
  return returned;
};

export const suggestFinished = Effect.fn("Backlog.suggestFinished")(function* (
  env: PluginEnv,
  project: string,
  link: LinearLink,
  finishing: ReadonlyArray<Finishing>,
  unjudged: ReadonlyArray<string>,
  refs: ReadonlyMap<string, string>,
) {
  const lines = yield* readJournal(`project:${project}`);
  const suggestion = yield* suggestFrom(env, project, link, finishing, unjudged, refs, lines);
  const moved = movedOf(lines);
  let returned: Suggested = {};
  if (suggestion !== undefined) {
    returned = { ...returned, suggestion };
  }
  if (moved !== undefined) {
    returned = { ...returned, moved };
  }
  return returned;
});

// WARNING: Linear is read before the Proposals lock; under it the journal is decided again, so two reads record one.
const suggestFrom = Effect.fn("Backlog.suggestFrom")(
  function* (
    env: PluginEnv,
    project: string,
    link: LinearLink,
    finishing: ReadonlyArray<Finishing>,
    unjudged: ReadonlyArray<string>,
    refs: ReadonlyMap<string, string>,
    lines: ReadonlyArray<ProposalLine>,
  ) {
    const journal = `project:${project}`;
    const finished = Arr.map(finishing, (one) => one.issue.id);
    const first = decide(lines, finished, unjudged, refs);
    if (first.kind === "answer") {
      return first.suggestion;
    }
    const recorded = Arr.filter(finishing, (one) => first.ids.includes(one.issue.id));
    const actions = yield* proposedMoves(env, project, link, recorded);
    return yield* atomically(
      Effect.gen(function* () {
        const now = decide(yield* readJournal(journal), finished, unjudged, refs);
        if (now.kind === "answer") {
          return now.suggestion;
        }
        if (!sameIds(now.ids, first.ids) || now.declining !== first.declining) {
          return undefined;
        }
        const at = yield* nowIso;
        if (now.declining !== undefined) {
          yield* append(journal, { kind: "declined", id: now.declining, at, by: HOST });
        }
        if (actions.length === 0) {
          return undefined;
        }
        const made = yield* proposalLine({
          interpretation: Arr.join(
            Arr.map(recorded, (one) => `${one.issue.identifier} ${one.issue.title}: ${one.why}`),
            "\n",
          ),
          targets: [],
          actions,
          allowedNow: [],
          intentVersions: {},
          by: HOST,
        });
        yield* append(journal, made);
        return suggestionOf(made, false);
      }),
    );
  },
  Effect.catchTag("LinearError", () => Effect.undefined),
);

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
  taskRuns?: TaskRuns,
  suggest?: Suggest,
) {
  const project = yield* readProject(id);
  if (project === null) {
    return yield* new NoProject({ message: `No Project ${id} on this Machine` });
  }
  if (project.linear !== undefined) {
    return yield* linearSource(env, project.id, project.linear, after, taskRuns, suggest);
  }
  if (project.repository !== undefined) {
    const forge =
      project.forge ??
      (yield* forgeOfRepository(env, project.repository).pipe(
        Effect.map((found) => (found.ok ? found.forge.name : "github")),
      ));
    return yield* issuesSource(env, project.repository, forge);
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

// WARNING: a suggestion is never replaced while Linear, the forge or the Task's Runs say nothing new, so a yes checks again here.
export const notCurrent = Effect.fn("Backlog.notCurrent")(function* (
  env: PluginEnv,
  proposal: ProposalRecord,
  skip: ReadonlyArray<number>,
  taskRuns: TaskRuns | undefined,
) {
  const moving = Arr.flatMap(proposal.actions, (action, index) =>
    action.kind === "linear_complete" && !skip.includes(index) ? [action] : [],
  );
  const [first] = moving;
  if (first === undefined) {
    return undefined;
  }
  if (taskRuns === undefined) {
    return "only the host can check that the issues are still finished; nothing was moved";
  }
  const project = yield* readProject(first.project);
  const link = project?.linear;
  if (link === undefined) {
    return "the Project has no Linear project to check the issues are still finished in; nothing was moved";
  }
  const checked = yield* linearCredentials(env).pipe(
    Effect.flatMap((creds) =>
      linearIssuesById(
        creds,
        link,
        Arr.map(moving, (action) => action.issue),
      ),
    ),
    Effect.flatMap((issues) => {
      const kept = Arr.filter(issues, (issue) => issue.project?.id === link.id);
      return linked(
        link.workspace,
        Arr.map(kept, (issue) => ({
          key: issue.id,
          label: `${issue.identifier} ${issue.title}`,
          ref: issue.identifier,
          title: issue.title,
          state: "",
          url: issue.url,
        })),
        false,
      ).pipe(
        Effect.flatMap((items) => judgedWith(env, items, taskRuns)),
        Effect.map(
          Arr.zipWith(kept, (one, issue) => ({
            id: issue.id,
            verdict: one.item.finished?.verdict,
            why: one.waits ?? one.item.finished?.why ?? "no linked Task",
          })),
        ),
      );
    }),
    Effect.result,
  );
  if (Result.isFailure(checked)) {
    return `the issues could not be read to check they are still finished: ${checked.failure.message}; nothing was moved`;
  }
  const gone = Arr.flatMap(moving, (action) => {
    const found = Arr.findFirst(checked.success, (one) => one.id === action.issue);
    return Option.isNone(found)
      ? [`${action.identifier} is no longer in the Project`]
      : found.value.verdict === "finished"
        ? []
        : [`${action.identifier} is no longer finished: ${found.value.why}`];
  });
  return gone.length === 0 ? undefined : `${Arr.join(gone, "; ")}; nothing was moved`;
});

const MR_WORDS = {
  open: "open",
  merged: "merged",
  "in-prod": "in production",
  tagged: "released",
} as const;
const finishedText = (finished: Finished) =>
  `\n  ${finished.verdict}: ${finished.why}${
    finished.mrs.length === 0
      ? ""
      : ` (${Arr.join(
          Arr.map(
            finished.mrs,
            (mr) => `${mr.url} ${mr.tag === undefined ? MR_WORDS[mr.state] : `in ${mr.tag}`}`,
          ),
          ", ",
        )})`
  }`;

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
          }${one.finished === undefined ? "" : finishedText(one.finished)}`,
      ),
      ...(read.next === null
        ? []
        : [`More: collie_backlog {"project":"${project}","after":"${read.next}"}`]),
    ],
    "\n",
  );
