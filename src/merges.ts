import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Struct from "effect/Struct";
import { Clock, DateTime, Effect, FileSystem, Option } from "effect";
import type { Path } from "effect";
import { MergeRequests } from "./merge-requests";
import type { MergeRequestsApi, MrEntry } from "./merge-requests";
import type { ForgeFacts } from "./board";
import { readEnv } from "./env";
import { mrId, mrIdProject, mrLabel, mrRefOf, parseMrTarget, readMrRef } from "./board-model";
import type { MrPanel, MrState, TaskView } from "./board-model";
import { latest, readDispositions, recordDisposition } from "./disposition";
import { Asking } from "./forge/http";
import type { Asked } from "./forge/http";
import { forgeOf } from "./forge/forge";
import type { ReviewRead } from "./forge/review";
import { readLanding, settleLeft } from "./landing";
import { forgeHere, mrIdIn } from "./mr";
import type { Runner } from "./mr";
import { runDir } from "./engine";
import type { RunFacts } from "./runs";
import { diffTargetOf } from "./strategies";
import { epochMs } from "./time";
import type { WatchEvent, WatchSource } from "./watch-journal";

const isMrTarget = (target: string | null): target is string =>
  target !== null && parseMrTarget(target) !== null;

export function mrOf(run: RunFacts) {
  const target = diffTargetOf(run.settled)?.value ?? null;
  const returned: string | null = run.mr ?? (isMrTarget(target) ? target : null);
  return returned;
}

export { MERGE_POLL_MS } from "./shipping";
import { MERGE_POLL_MS } from "./shipping";

export const MERGE_SYNC_MS = 60_000;

export type MrPanels = Map<string, { readonly at: number; readonly panel: MrPanel }>;

export const watchedMr = Effect.fn("Merges.watchedMr")(function* <R>(opts: {
  readonly stateDir: string;
  readonly panels: MrPanels;
  readonly target: string;
  readonly cwd: string;
  readonly run: Runner<R>;
  readonly now: number;
  readonly fresh: boolean;
}) {
  const ref = mrRefOf(opts.target);
  if (ref === null) {
    return null;
  }
  const began = yield* Clock.currentTimeMillis;
  const since = Effect.map(Clock.currentTimeMillis, (at) => opts.now + at - began);
  const id = yield* mrIdIn(opts.target, opts.cwd, opts.run);
  const known = id === null ? undefined : opts.panels.get(id);
  if (known !== undefined && !opts.fresh && known.at + MERGE_POLL_MS > opts.now) {
    return known.panel;
  }
  const fs = yield* FileSystem.FileSystem;
  const cwd = (yield* fs.exists(opts.cwd).pipe(Effect.orElseSucceed(() => false)))
    ? opts.cwd
    : opts.stateDir;
  const resolved = id === null ? ref : mrRefOf(`mr:${id}`)!;
  const askedAt = yield* since;
  const panel = yield* forgeOf(resolved).details(resolved, cwd, opts.run);
  const answeredAt = yield* since;
  if (id !== null) {
    opts.panels.set(id, { at: answeredAt, panel });
  }
  if (id !== null) {
    const states = yield* readMrStates(opts.stateDir);
    const facts = yield* readForge(opts.stateDir);
    const now = isoOf(askedAt);
    if (panel._tag === "Details") {
      const state = stateOf(panel.state);
      const known = states.get(id);
      states.set(
        id,
        state === "merged" && (known === "on-stage" || known === "in-prod") ? known : state,
      );
      facts.set(id, { ...panelFacts(panel), read: isoOf(answeredAt), asked: now });
    } else {
      facts.set(id, {
        ...(facts.get(id) ?? { checks: { state: "unknown" }, head: null }),
        asked: now,
      });
    }
    yield* writeMrStates(opts.stateDir, states, facts).pipe(Effect.orDie);
  }
  return panel;
});

export { MR_STATES_FILE } from "./merge-requests";
type Entry = MrEntry;

const stateOf: (state: string) => MrState = (state) => {
  const said = Str.toLowerCase(state);
  if (said === "merged") {
    return "merged";
  }
  if (said === "closed") {
    return "closed";
  }
  return "open";
};

export const settleMerges = Effect.fn("Merges.settle")(function* <R>(opts: {
  stateDir: string;
  cwd: string;
  run: Runner<R>;
  views: ReadonlyArray<TaskView>;
  runs: ReadonlyArray<RunFacts>;
  record: (runId: string, url: string) => Effect.Effect<void>;
  stop: (runId: string, reason: string) => Effect.Effect<void>;
  gitlabHost?: string;
  now: number;
  checked: Map<string, number>;
  states: Map<string, MrState>;
  panels: MrPanels;
  making: ReadonlySet<string>;
  demand?: ReadonlyMap<string, ReadonlyArray<string>>;
  event?: (event: WatchEvent) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
  nudged?: Set<string>;
  revive?: (cards: ReadonlyArray<string>) => Effect.Effect<void>;
  judged?: (id: string) => Effect.Effect<void>;
}) {
  const event: (
    event: WatchEvent,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =
    opts.event ?? (() => Effect.void);
  const fs = yield* FileSystem.FileSystem;
  // WARNING: an answer is dated on the caller's clock, `now` when the round began.
  const began = yield* Clock.currentTimeMillis;
  const answerTime = Effect.map(Clock.currentTimeMillis, (at) => opts.now + at - began);
  // WARNING: Earlier hosts' answers are merged in, so a fresh host does not re-ask what already landed.
  for (const [label, state] of yield* readMrStates(opts.stateDir)) {
    opts.states.set(label, state);
  }
  const forge = new Map(yield* readForge(opts.stateDir));
  const demandByMr: ReadonlyMap<string, ReadonlyArray<string>> = opts.demand ?? new Map();
  let asked = false;
  const watched: Array<Watched & { readonly visible: boolean }> = [];
  const requests = yield* MergeRequests;
  const nudged = new Set(opts.nudged ?? []);
  opts.nudged?.clear();
  const isNudged = (mr: string, id: string) =>
    nudged.has(mr) || nudged.has(id) || Arr.some([...nudged], (one) => mrId(one) === id);
  const due = (id: string, visible: boolean) => {
    const known = opts.states.get(id);
    const every =
      visible && (known === undefined || known === "open") ? MERGE_SYNC_MS : MERGE_POLL_MS;
    return (
      Math.max(
        opts.checked.get(id) ?? 0,
        epochMs(forge.get(id)?.asked ?? forge.get(id)?.read ?? "") || 0,
      ) +
        every <=
      opts.now
    );
  };
  const shown = new Set(
    Arr.flatMap(opts.views, (view) => [
      ...view.runs,
      ...Arr.flatMap(view.children, (child) => (child.run === null ? [] : [child.run])),
    ]),
  );
  const cwdOf = (run: string | null) =>
    Option.getOrUndefined(Arr.findFirst(opts.runs, (one) => one.id === run))?.cwd ?? opts.cwd;
  const onViews = new Set<string>();
  for (const view of opts.views) {
    const refs: ReadonlyArray<readonly [string | null, string | null]> = [
      [view.mr, view.run],
      ...Arr.map(view.mrs ?? [], (one) => [one.mr, one.run] as const),
      ...Arr.map(view.children, (child) => [child.mr, child.run ?? view.run] as const),
    ];
    for (const [mr, owner] of refs) {
      const id = mr === null ? null : yield* mrIdIn(mr, cwdOf(owner), opts.run);
      if (id !== null) {
        onViews.add(id);
      }
    }
  }
  // WARNING: a Watch's merge request is read and judged before any other forge lookup of the round.
  const early = new Map<string, { readonly read: Read; readonly spent: Asked }>();
  for (const [id, watchers] of demandByMr) {
    // WARNING: a watcher on a shown card may see its merge request only once its branch is looked up.
    const visible = onViews.has(id) || Arr.some(watchers, (run) => shown.has(run));
    if (!isNudged(`mr:${id}`, id) && !due(id, visible)) {
      continue;
    }
    const checkout =
      Option.getOrUndefined(Arr.findFirst(opts.runs, (run) => run.id === watchers[0]))?.cwd ??
      opts.cwd;
    const at = (yield* fs.exists(checkout))
      ? checkout
      : (yield* fs.exists(opts.cwd))
        ? opts.cwd
        : opts.stateDir;
    opts.checked.set(id, opts.now);
    const spent: Asked = { attempts: 0, limited: 0 };
    const read = yield* readPanel(id, at, opts.run, opts.panels, answerTime).pipe(
      Effect.provideService(Asking, spent),
    );
    if (read === null) {
      continue;
    }
    early.set(id, { read, spent });
    yield* event(pollOf(id, read.panel, spent, opts.now, "watch"));
    if (opts.judged !== undefined) {
      yield* opts.judged(id);
    }
  }
  const hidden = Arr.some(opts.runs, (run) => !shown.has(run.id))
    ? yield* (yield* Effect.promise(() => import("./board"))).buildBoard({
        env: readEnv({ COLLIE_STATE_DIR: opts.stateDir, COLLIE_CWD: opts.cwd }),
        runs: opts.runs,
        includeHistory: true,
        now: opts.now,
        offers: () => Effect.succeed([]),
      })
    : [];
  const visible = new Set(opts.views);
  for (const view of [
    ...opts.views,
    ...Arr.filter(hidden, (view) => !Arr.some(view.runs, (run) => shown.has(run))),
  ]) {
    const onBoard = visible.has(view);
    const adopted = yield* fromBranches(view, opts);
    const found = view.mr === null ? adopted[0] : undefined;
    const mr = view.mr ?? found?.url ?? null;
    const repos = Arr.flatMap(view.children, (child) =>
      child.run === null || child.mr === null ? [] : [{ run: child.run, mr: child.mr }],
    );
    const several = (view.mrs?.length ?? 0) > 1;
    const shown = several
      ? undefined
      : Option.getOrUndefined(
          Arr.findFirst(
            repos,
            (repo) => mr !== null && mrId(repo.mr) !== null && mrId(repo.mr) === mrId(mr),
          ),
        );
    if (mr !== null && !several) {
      watched.push({
        visible: onBoard,
        mr,
        abandoned: view.mrs?.[0]?.settled === "abandoned",
        runs: shown === undefined ? view.runs : [...view.runs, shown.run],
        owner: shown?.run ?? found?.run ?? view.mrs?.[0]?.run ?? view.run,
        settles: true,
      });
    }
    for (const repo of repos) {
      if (repo !== shown) {
        watched.push({
          visible: onBoard,
          mr: repo.mr,
          abandoned: yield* abandonedIn(runDir(opts.stateDir, repo.run)),
          runs: [repo.run],
          owner: repo.run,
          settles: true,
        });
      }
    }
    for (const one of adopted) {
      if (one !== found) {
        watched.push({
          visible: onBoard,
          mr: one.url,
          abandoned: false,
          runs: [one.run],
          owner: one.run,
          settles: true,
        });
      }
    }
    if (several) {
      for (const entry of view.mrs!) {
        if (!Arr.some(repos, (repo) => repo.run === entry.run)) {
          watched.push({
            visible: onBoard,
            mr: entry.mr,
            abandoned: entry.settled === "abandoned",
            runs: [entry.run],
            owner: entry.run,
            settles: true,
          });
        }
      }
    }
  }
  // WARNING: a Run folded into History is still following its merge request, and reads it for the watch alone.
  for (const [id, watchers] of demandByMr) {
    if (Arr.some(watched, (one) => mrId(one.mr) === id)) {
      continue;
    }
    watched.push({
      visible: false,
      mr: `mr:${id}`,
      abandoned: false,
      runs: watchers,
      owner: watchers[0]!,
      settles: false,
    });
  }
  for (const { mr, abandoned, runs, owner, settles, visible } of watched) {
    const label = mrLabel(mr);
    if (mrRefOf(mr) === null) {
      continue;
    }
    const checkout =
      Option.getOrUndefined(Arr.findFirst(opts.runs, (run) => run.id === owner))?.cwd ?? opts.cwd;
    const at = (yield* fs.exists(checkout))
      ? checkout
      : (yield* fs.exists(opts.cwd))
        ? opts.cwd
        : opts.stateDir;
    const id = yield* mrIdIn(mr, checkout, opts.run);
    if (id === null) {
      continue;
    }
    const demanded = opts.demand?.has(id) ?? false;
    if (abandoned && !demanded) {
      continue;
    }
    const settlesThis = settles && !abandoned;
    const dirs = Arr.map(runs, (run) => runDir(opts.stateDir, run));
    const known = opts.states.get(id);
    const readEarly = early.get(id);
    early.delete(id);
    if (
      readEarly !== undefined ||
      // WARNING: a Run still watching it needs the read that ends its Watch, whatever production said.
      ((known !== "in-prod" || demanded) && (isNudged(mr, id) || due(id, visible)))
    ) {
      // WARNING: Stamped before asking, so a forge that cannot be asked is not asked every tick.
      opts.checked.set(id, opts.now);
      asked = true;
      // WARNING: counted here, not from the host's total, so a concurrent read is not this poll's.
      const spent: Asked = readEarly?.spent ?? { attempts: 0, limited: 0 };
      const read =
        readEarly?.read ??
        (yield* readPanel(id, at, opts.run, opts.panels, answerTime).pipe(
          Effect.provideService(Asking, spent),
        ));
      if (readEarly === undefined && demanded) {
        yield* event(pollOf(id, read?.panel, spent, opts.now, settlesThis ? "task" : "watch"));
        if (read !== null && opts.judged !== undefined) {
          yield* opts.judged(id);
        }
      }
      const answered =
        read === null
          ? null
          : yield* forgeAnswer(`mr:${id}`, at, opts.run, read.panel).pipe(
              Effect.provideService(Asking, spent),
            );
      const now = isoOf(read?.asked ?? opts.now);
      if (readEarly === undefined && !demanded) {
        yield* event(pollOf(id, read?.panel, spent, opts.now, "task"));
      }
      if (answered === null) {
        const known = forge.get(id);
        forge.set(id, { ...(known ?? { checks: { state: "unknown" }, head: null }), asked: now });
      } else {
        const { state, facts, by, mergedAt } = answered;
        const was = opts.states.get(id);
        opts.states.set(id, state);
        if (state === "open" && was !== undefined && was !== "open" && opts.revive !== undefined) {
          yield* opts.revive(
            Arr.map(
              runs,
              (one) =>
                Option.getOrUndefined(Arr.findFirst(opts.runs, (run) => run.id === one))?.task ??
                one,
            ),
          );
        }
        forge.set(id, { ...facts, read: isoOf(read!.at), asked: now });
        yield* keepLogin(requests, id, at, opts.run, opts.now);
        if (
          settlesThis &&
          state !== "open" &&
          state !== "closed" &&
          (yield* firstMerged(dirs, id)) === null
        ) {
          yield* recordDisposition(runDir(opts.stateDir, owner), {
            at: mergedAt ?? now,
            by,
            kind: "merged",
            ref: id,
            note: null,
          });
        }
      }
    }
    // WARNING: Every round, not only when asked: a stop that did not take is asked again.
    if (!settlesThis) {
      continue;
    }
    const state = opts.states.get(id);
    if (state === undefined || state === "open" || state === "closed") {
      continue;
    }
    const read = opts.panels.get(id)?.panel;
    const merged =
      read?._tag === "Details" && read.mergedAt !== undefined
        ? epochMs(read.mergedAt)
        : yield* firstMerged(dirs, id);
    if (merged === null) {
      continue;
    }
    const working = withWaitingParents(
      yield* workingOn(id, owner, forge.get(id)?.source, opts),
      opts.runs,
    );
    // WARNING: a Run waiting on this merge request's Watch ends it on the wake it is owed.
    const asking = new Set(opts.demand?.get(id) ?? []);
    const going = Arr.filter(
      opts.runs,
      (run) =>
        working.includes(run.id) &&
        !asking.has(run.id) &&
        (run.state === "running" || run.state === "waiting") &&
        epochMs(run.created) < merged,
    );
    if (going.length === 0) {
      continue;
    }
    const spared = yield* sparedBy(id, working, opts);
    // WARNING: An attempt the forge cannot settle yet spares and stops nothing.
    if (spared === null) {
      continue;
    }
    for (const run of going) {
      if (!spared.has(run.id)) {
        yield* opts.stop(run.id, `${label} merged`);
      }
    }
  }
  if (asked) {
    yield* writeMrStates(opts.stateDir, opts.states, forge);
  }
});

const LOGIN_EVERY_MS = 60 * 60_000;

const keepLogin = Effect.fn("Merges.keepLogin")(function* <R>(
  requests: MergeRequestsApi,
  id: string,
  cwd: string,
  run: Runner<R>,
  now: number,
) {
  const ref = mrRefOf(`mr:${id}`);
  const host = Str.split(id, "/")[0] ?? "";
  if (ref === null || host === "") {
    return;
  }
  const kept = yield* requests.login(host);
  if (kept !== null && kept.login !== null && kept.read + LOGIN_EVERY_MS > now) {
    return;
  }
  const login = yield* forgeOf(ref).login(cwd, run, ref.project);
  // WARNING: a login that could not be read keeps the last one known.
  if (login === null && kept !== null) {
    return;
  }
  yield* requests.putLogin(host, { login, read: now });
});

const workingOn = Effect.fn("Merges.workingOn")(function* <R>(
  id: string,
  owner: string,
  source: string | undefined,
  opts: { readonly runs: ReadonlyArray<RunFacts>; readonly run: Runner<R> },
) {
  const owning = Option.getOrUndefined(Arr.findFirst(opts.runs, (run) => run.id === owner));
  const branch = source ?? owning?.branch ?? null;
  const ids: Array<string> = [];
  for (const run of opts.runs) {
    const mr = mrOf(run);
    if (
      run.id === owner ||
      (branch !== null && run.branch === branch && run.project === owning?.project) ||
      (mr !== null && (yield* mrIdIn(mr, run.cwd, opts.run)) === id)
    ) {
      ids.push(run.id);
    }
  }
  return ids;
});

function withWaitingParents(ids: ReadonlyArray<string>, runs: ReadonlyArray<RunFacts>) {
  const working = new Set(ids);
  const going = (run: RunFacts) => run.state === "running" || run.state === "waiting";
  let grew = true;
  while (grew) {
    grew = false;
    for (const run of runs) {
      if (working.has(run.id)) {
        continue;
      }
      const children = Arr.filter(runs, (child) => child.parent === run.id);
      if (
        !Arr.some(children, (child) => child.repo !== null) &&
        Arr.some(children, (child) => working.has(child.id)) &&
        Arr.every(children, (child) => working.has(child.id) || !going(child))
      ) {
        working.add(run.id);
        grew = true;
      }
    }
  }
  return [...working];
}

const sparedBy = Effect.fn("Merges.sparedBy")(function* <R>(
  id: string,
  ids: ReadonlyArray<string>,
  opts: {
    readonly run: Runner<R>;
    readonly runs: ReadonlyArray<RunFacts>;
    readonly making: ReadonlySet<string>;
  },
) {
  const ref = readMrRef(`mr:${id}`);
  const landers: Array<string> = [];
  let read: ReviewRead | undefined;
  for (const run of Arr.filter(opts.runs, (one) => ids.includes(one.id))) {
    const landing = yield* readLanding(run.dir);
    if (
      landing === null ||
      (yield* mrIdIn(landing.mr, run.cwd, opts.run)) !== id ||
      landing.state === "withdrawn"
    ) {
      continue;
    }
    if (landing.state === "landed" || opts.making.has(run.dir)) {
      landers.push(run.id);
      continue;
    }
    if (ref === null) {
      return null;
    }
    read ??= yield* forgeOf(ref).readReview(ref, run.cwd, opts.run);
    if (!read.ok) {
      return null;
    }
    const settled = yield* settleLeft(run.dir, landing, read).pipe(Effect.orDie);
    if (settled._tag === "Unmerged") {
      return null;
    }
    if (settled._tag === "Landed") {
      landers.push(run.id);
    }
  }
  const parentOf = new Map(Arr.map(opts.runs, (run) => [run.id, run.parent]));
  const spared = new Set<string>();
  for (const lander of landers) {
    let at: string | null = lander;
    while (at !== null && !spared.has(at)) {
      spared.add(at);
      at = parentOf.get(at) ?? null;
    }
  }
  return spared;
});

interface Watched {
  readonly mr: string;
  readonly abandoned: boolean;
  readonly runs: ReadonlyArray<string>;
  readonly owner: string;
  readonly settles: boolean;
}

const abandonedIn = Effect.fn("Merges.abandonedIn")(function* (dir: string) {
  return (
    latest(yield* readDispositions(dir).pipe(Effect.orElseSucceed(() => [])))?.kind === "abandoned"
  );
});

// WARNING: A hostless ref an earlier host wrote is read in the id's project.
const firstMerged = Effect.fn("Merges.firstMerged")(function* (
  dirs: ReadonlyArray<string>,
  id: string,
) {
  const project = mrIdProject(id);
  let first: number | null = null;
  for (const dir of dirs) {
    for (const line of yield* readDispositions(dir).pipe(Effect.orElseSucceed(() => []))) {
      if (
        line.kind === "merged" &&
        mrId(line.ref, { project }) === id &&
        (first === null || epochMs(line.at) < first)
      ) {
        first = epochMs(line.at);
      }
    }
  }
  return first;
});

// WARNING: A merge request merged or closed before the Task's first Run is an older branch's.
const fromBranches = Effect.fn("Merges.fromBranches")(function* <R>(
  view: TaskView,
  opts: {
    readonly runs: ReadonlyArray<RunFacts>;
    readonly run: Runner<R>;
    readonly record: (runId: string, url: string) => Effect.Effect<void>;
    readonly gitlabHost?: string;
    readonly checked: Map<string, number>;
    readonly now: number;
  },
) {
  if (view.mr === null && view.landed) {
    return [];
  }
  const runs = Arr.filter(opts.runs, (run) => view.runs.includes(run.id));
  const branchOf = (run: RunFacts) => `branch:${run.project}:${run.branch}`;
  const owned = new Set(
    Arr.map(
      Arr.filter(runs, (run) => mrOf(run) !== null),
      branchOf,
    ),
  );
  const newest = new Map<string, RunFacts>();
  for (const run of runs) {
    const key = branchOf(run);
    const known = newest.get(key);
    if (
      run.branch !== null &&
      !owned.has(key) &&
      (known === undefined || epochMs(run.created) > epochMs(known.created))
    ) {
      newest.set(key, run);
    }
  }
  const began = Math.min(...Arr.map(runs, (run) => epochMs(run.created)));
  const found: Array<{ readonly run: string; readonly url: string }> = [];
  for (const [key, run] of newest) {
    if ((opts.checked.get(key) ?? 0) + MERGE_POLL_MS > opts.now) {
      continue;
    }
    opts.checked.set(key, opts.now);
    const here = yield* forgeHere(run.project, opts.run, opts.gitlabHost);
    if (!here.ok) {
      continue;
    }
    const listed = yield* here.forge.fromBranch(here.project, run.branch!, run.project, opts.run);
    if (!listed.ok) {
      continue;
    }
    const mr = Arr.filter(
      listed.mrs,
      (one) => one.ended === null || epochMs(one.ended) >= began,
    ).sort((a, b) => epochMs(b.created) - epochMs(a.created))[0];
    if (mr === undefined) {
      continue;
    }
    yield* opts.record(run.id, mr.url);
    found.push({ run: run.id, url: mr.url });
  }
  return found;
});

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface Read {
  readonly panel: MrPanel;
  readonly at: number;
  readonly asked: number;
}

const readPanel = Effect.fn("Merges.readPanel")(function* <R>(
  id: string,
  cwd: string,
  run: Runner<R>,
  panels: MrPanels,
  answerTime: Effect.Effect<number>,
) {
  const ref = mrRefOf(`mr:${id}`);
  if (ref === null) {
    return null;
  }
  const asked = yield* answerTime;
  const panel = yield* forgeOf(ref).details(ref, cwd, run);
  const read: Read = { panel, at: yield* answerTime, asked };
  panels.set(id, { panel, at: read.at });
  return read;
});

const pollOf = (
  id: string,
  read: MrPanel | undefined,
  spent: Asked,
  now: number,
  source: WatchSource,
) => {
  const poll: WatchEvent = {
    _tag: "poll",
    at: isoOf(now),
    mr: id,
    source,
    result: read?._tag === "Details" ? "read" : "failed",
    attempts: spent.attempts,
    rateLimit: spent.limited,
    forge: Str.split(mrRefOf(`mr:${id}`)?.project ?? "", "/")[0] ?? "",
    head: read?._tag === "Details" ? (read.head ?? null) : null,
  };
  return read?._tag === "Unavailable" ? { ...poll, reason: read.reason } : poll;
};

// WARNING: Never an error: a card with no answer reads unchecked.
const forgeAnswer = Effect.fn("Merges.forgeAnswer")(function* <R>(
  mr: string,
  cwd: string,
  run: Runner<R>,
  panel: MrPanel,
) {
  const ref = mrRefOf(mr);
  if (ref === null) {
    return null;
  }
  const forge = forgeOf(ref);
  if (panel._tag !== "Details") {
    return null;
  }
  let state = stateOf(panel.state);
  if (state === "merged") {
    const tier = yield* forge.liveTier(ref, panel.mergedSha, cwd, run);
    state = tier === "production" ? "in-prod" : tier === "staging" ? "on-stage" : "merged";
  }
  return {
    state,
    facts: panelFacts(panel),
    by: forge.name,
    mergedAt: panel.mergedAt,
  };
});

const panelFacts: (panel: Extract<MrPanel, { _tag: "Details" }>) => ForgeFacts = (panel) => {
  const facts: ForgeFacts = {
    checks: panel.checks ?? { state: "unknown" },
    head: (panel.head ?? "") === "" ? null : panel.head!,
    draft: panel.state === "draft",
    source: panel.sourceBranch,
    target: panel.targetBranch,
    author: panel.author,
    approvals: panel.approvals,
    unresolved: panel.unresolved,
  };
  return panel.mergeable === undefined ? facts : { ...facts, mergeable: panel.mergeable };
};

// WARNING: merged over what is kept, never replacing it: the newer read of each stands.
export const writeMrStates = Effect.fn("Merges.write")(function* (
  _stateDir: string,
  states: ReadonlyMap<string, MrState>,
  forge: ReadonlyMap<string, ForgeFacts> = new Map(),
) {
  const requests = yield* MergeRequests;
  const known = yield* requests.entries;
  const entries = new Map<string, Entry>();
  for (const [label, state] of states) {
    const facts = forge.get(label) ?? factsOf(known.get(label));
    entries.set(label, facts === null ? { state } : { state, ...facts });
  }
  for (const [label, facts] of forge) {
    if (!states.has(label)) {
      entries.set(label, { ...known.get(label), ...facts });
    }
  }
  yield* requests.merge(entries);
});

const readEntries = Effect.fn("Merges.readEntries")(function* (_stateDir: string) {
  return yield* MergeRequests.use((requests) => requests.entries);
});

const factsOf: (entry: Entry | undefined) => ForgeFacts | null = (entry) => {
  if (entry?.checks === undefined) {
    return null;
  }
  return { ...Struct.omit(entry, ["state"]), checks: entry.checks, head: entry.head ?? null };
};

const answers = Effect.fn("Merges.answers")(function* (stateDir: string) {
  return Arr.filter([...(yield* readEntries(stateDir))], ([, entry]) => entry.read !== undefined);
});

export const readMrStates = Effect.fn("Merges.read")(function* (stateDir: string) {
  return new Map(
    Arr.flatMap(yield* answers(stateDir), ([label, entry]) =>
      entry.state === undefined ? [] : [[label, entry.state] as const],
    ),
  );
});

export const readForge = Effect.fn("Merges.readForge")(function* (stateDir: string) {
  const found = new Map<string, ForgeFacts>();
  for (const [label, entry] of yield* readEntries(stateDir)) {
    if (entry.read === undefined && entry.asked === undefined) {
      continue;
    }
    const facts = factsOf(entry);
    if (facts !== null) {
      found.set(label, facts);
    }
  }
  return found;
});
