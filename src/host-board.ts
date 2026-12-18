import * as Arr from "effect/Array";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Str from "effect/String";
import {
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcessSpawner } from "effect/process";
import { WatchesCollections } from "./artefacts";
import { once } from "./audit";
import { buildBoard, earliestDue } from "./board";
import type { KeptCard, KeptCards } from "./board";
import { Controlled, HostRefused, projectViews, sortBoard } from "./board-model";
import type { OfferView, ProjectSuggestion, ProjectView, TaskChat, TaskView } from "./board-model";
import { shareBoard } from "./board-stream";
import { BRANCHES, Branches } from "./branches";
import { CardRows, writeCards } from "./card-rows";
import type { Written } from "./card-rows";
import { CheckProcesses } from "./check-processes";
import {
  agentLeftoversSweeper,
  beginPass,
  buildCachesSweeper,
  checksSweeper,
  clusterMessagesSweeper,
  collieCache,
  compactionSweeper,
  desktopSweeper,
  generationsDir,
  generationsSweeper,
  idleAgentsSweeper,
  keptVerdicts,
  measurementTreesSweeper,
  noteIdle,
  renovateClonesSweeper,
  retentionSweeper,
  runCheckoutsSweeper,
  runnersSweeper,
  settlingOf,
  stateSweeper,
  sweepingWith,
  uploadsSweeper,
  usageLedgerSweeper,
  worktreesSweeper,
} from "./cleanup";
import type { FinishedSince, IdleSince } from "./cleanup";
import { CONTROL_DIR } from "./compaction";
import { loadDefaults, SETTINGS_MOVED } from "./config";
import { CONNECTIONS, ConnectionRows } from "./connection-rows";
import { HOLD, controlSet } from "./controls";
import { factMoved } from "./costs";
import { dataHomeOf, desktopRootOf } from "./desktop";
import { listDoor, modelListing } from "./door";
import type { EngineEnd, Listed, Unlisted } from "./door";
import { Registry, STOP, detachSpan, runDir } from "./engine";
import type { HostServices, KeptViews, RunView, Tending } from "./engine";
import { currentEnv } from "./env";
import { ForgeHttp } from "./forge/http";
import { Herdr } from "./herdr";
import type { AgentInfo, ManagerTerminal, TaskChatTerminal } from "./herdr";
import { agentsIn, liveHerds } from "./herds";
import { ASK_TIMEOUT, connectPeer } from "./host-client";
import { recordBoardBuild, timePass } from "./host-metrics";
import { BUILD } from "./host-rpcs";
import { LAUNCHES, launchesOfAgents } from "./launches";
import { managerFace } from "./manager";
import { MANAGER_LOG, logMarkers } from "./manager-log";
import { managerMemo, managersMoved } from "./manager-wake";
import { MERGE_REQUESTS } from "./merge-requests";
import { mrOf, watchedMr } from "./merges";
import type { MrPanels } from "./merges";
import { MODULE_REVISIONS, ModuleRevisions } from "./module-revisions";
import { shell } from "./mr";
import type { Woke } from "./mr-watch-model";
import { reason } from "./naming";
import { machineName } from "./peers";
import type { Peers } from "./peers";
import type { PlatformServices } from "./platform";
import {
  PROJECTS,
  grantsOf,
  hostInstallation,
  isArchived,
  isStarred,
  listProjects,
  releasePolicyOf,
} from "./project";
import {
  PROPOSALS,
  Proposals,
  everyProposal,
  guidanceWaiting,
  raisedByManagers,
} from "./proposals";
import type { ProposalLine } from "./proposals";
import type { RecordSources } from "./record";
import type { Records } from "./records";
import { REGISTERED, registeredForRuns, registeredNamed } from "./registry";
import { requestedOver } from "./review-requests";
import { planningSource, sourceMarkOf } from "./run-actions";
import { pageOf } from "./run-list";
import type { RunPageAsked } from "./run-list";
import { RunModel } from "./run-model";
import { RUN_RECORDS, RunRecords } from "./run-records";
import { factsOfView } from "./runs";
import type { RunFacts } from "./runs";
import { Host } from "./sdk";
import { askingOf, autoReleaseOver, boardLookup, repairOver, sideJobs } from "./side-jobs";
import { DELIVERIES } from "./steering";
import { RUNS, Store } from "./store";
import type { HistoryScope } from "./store";
import { MovedFacts, named, tellAtGrace } from "./store-writes";
import type { Moved } from "./store-writes";
import { projectSuggestions } from "./suggestions";
import { TASKS, listTasks } from "./task";
import { TaskContext } from "./task-context";
import { readinessKeeper, withHandOvers } from "./task-hand-over";
import { retitleGenericTasks } from "./tasknames";
import { epochMs } from "./time";

export const hostRefuses = Config.Boolean("COLLIE_HOST_REFUSES").pipe(
  Config.withDefault(false),
  Effect.orDie,
);

// WARNING: a card's derivation reads only the Run model and the syncers' rows, never git, a forge or HTTP.
const refusingOutside = <A, E, R>(derivation: Effect.Effect<A, E, R>) =>
  derivation.pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("a card's derivation spawned a process")),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.die(`a card's derivation asked ${request.url}`)),
    ),
  );

// WARNING: a host holds no file watch but Overview's archived collections; under COLLIE_HOST_REFUSES any other is a defect.
export const refusingWatch = <A, E, R>(host: Effect.Effect<A, E, R>) =>
  Effect.flatMap(hostRefuses, (refuses) =>
    refuses
      ? Effect.updateService(host, FileSystem.FileSystem, (fs) => ({
          ...fs,
          watch: (path, options) =>
            Stream.unwrap(
              Effect.gen(function* () {
                return (yield* WatchesCollections)
                  ? fs.watch(path, options)
                  : Stream.die(`the host watched ${path}, and a host holds no file watch`);
              }),
            ),
        }))
      : host,
  );

export const factsOfRun = (registry: typeof Registry.Service, dir: string, runId: string) =>
  Effect.map(registry.view(runId), (view) => (view === null ? undefined : factsOfView(dir, view)));

// WARNING: History is not counted, so omitted is 1 while a further page exists.
export const historyPage = <A extends { readonly facts: RunFacts; readonly revision: number }>(
  asked: RunPageAsked & { readonly limit: number },
  markOf: (view: RunView) => A,
) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const batchOf = Math.max(asked.limit + 1, HISTORY_BATCH);
    const matched: Array<A> = [];
    let after =
      asked.after === null ? null : { admitted: asked.after.created, run: asked.after.runId };
    for (;;) {
      const batch = yield* registry.history(
        after,
        batchOf,
        asked.task === null ? {} : { task: asked.task },
      );
      matched.push(
        ...pageOf(Arr.map(batch, markOf), {
          ...asked,
          after: null,
          limit: null,
        }).page,
      );
      const last = batch.at(-1);
      if (matched.length > asked.limit || last === undefined || batch.length < batchOf) {
        return {
          page: matched.slice(0, asked.limit),
          omitted: matched.length > asked.limit ? 1 : 0,
        };
      }
      after = { admitted: last.created, run: last.runId };
    }
  });

export const HISTORY_BATCH = 200;

export const servingEnv = (dir: string) =>
  currentEnv.pipe(
    Effect.orDie,
    Effect.map((env) => ({ ...env, stateDir: dir })),
  );

interface BoardSource<E, F> {
  readonly runs: Effect.Effect<ReadonlyArray<RunFacts>, E>;
  readonly views: (
    herds: Effect.Success<ReturnType<typeof liveHerds>>,
  ) => Effect.Effect<ReadonlyArray<TaskView>, F>;
}

const hostBoard = (dir: string) =>
  Effect.gen(function* () {
    const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
    const registry = yield* Registry;
    const store = yield* Store;
    const runRecords = yield* RunRecords;
    const checks = yield* CheckProcesses;
    const bun = yield* Effect.context<PlatformServices | Records>();
    const hosted = yield* Effect.context<HostServices>();
    const env = yield* servingEnv(dir);
    const herdr = new Herdr(env);
    let agentsRead: { readonly alive: ReadonlyArray<AgentInfo> } | undefined;
    // WARNING: Told synchronously, so a record opened after aliveNow draws it.
    const agentsSeen = new Set<(alive: ReadonlyArray<AgentInfo>) => void>();
    const rosterTold = (alive: ReadonlyArray<AgentInfo>) =>
      Effect.gen(function* () {
        const was = new Map(
          Arr.map(agentsRead?.alive ?? [], (agent) => [agent.name, agent.status]),
        );
        agentsRead = { alive };
        for (const told of agentsSeen) {
          told(alive);
        }
        const unchanged =
          alive.length === was.size &&
          Arr.every(alive, (agent) => was.get(agent.name) === agent.status);
        if (unchanged) {
          return;
        }
        yield* CardRows.use((rows) => rows.agentTurned).pipe(Effect.provideContext(bun));
        const active = Arr.filter(
          alive,
          (agent) =>
            (agent.status === "working" || agent.status === "blocked") &&
            was.get(agent.name) !== agent.status,
        );
        if (active.length === 0) {
          return;
        }
        const launched = yield* launchesOfAgents(Arr.map(active, (agent) => agent.name)).pipe(
          Effect.provideContext(bun),
        );
        const runIds = Arr.dedupe(Arr.map(launched, (one) => one.runId));
        if (runIds.length > 0) {
          yield* store.revive(runIds);
        }
      });
    let chatsRead: ReadonlyMap<string, TaskChat> = new Map();
    const chatsTold = (chats: ReadonlyArray<TaskChatTerminal>) =>
      Effect.sync(() => {
        chatsRead = new Map(
          Arr.map(chats, ({ task, terminal, harness, model, status }) => [
            task,
            { terminal, harness, model, status },
          ]),
        );
      });
    let managersRead: ReadonlyMap<string, ManagerTerminal> = new Map();
    const managersTold = (managers: ReadonlyArray<ManagerTerminal>) =>
      Effect.sync(() => {
        managersRead = new Map(Arr.map(managers, (one) => [one.project, one]));
      });
    // WARNING: laid over the built views, never kept in a card: a chat comes and goes without its Task moving.
    const withChats = (views: ReadonlyArray<TaskView>) =>
      chatsRead.size === 0
        ? views
        : Arr.map(views, (view) => {
            const chat = chatsRead.get(view.id);
            return chat === undefined ? view : { ...view, chat };
          });
    const readinessKept = readinessKeeper();
    let boardProposals: ReadonlyArray<ProposalLine> = [];
    const handOversOn = (
      views: ReadonlyArray<TaskView>,
      run: (id: string) => RunFacts | undefined,
    ) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        withHandOvers({
          stateDir: env.stateDir,
          views,
          run,
          proposals: boardProposals,
          now,
          kept: readinessKept,
          sourced: (task) => sourceMarkOf(env.stateDir, task),
          readinessOf: (tasks) =>
            TaskContext.use((context) => context.readinessOf(tasks)).pipe(
              Effect.flatMap((read) =>
                Effect.forEach(
                  tasks,
                  (task) =>
                    Effect.map(planningSource(env.stateDir, task), (workspace) => {
                      const one = read.get(task) ?? { spec: null, challenges: 0 };
                      return [task, workspace === null ? one : { ...one, workspace }] as const;
                    }),
                  { concurrency: 8 },
                ),
              ),
              Effect.map((read) => new Map(read)),
              Effect.provideContext(bun),
            ),
        }),
      );
    // WARNING: core's event stream keeps the roster; it is listed only once, for a board built before the stream's first snapshot.
    const agentsNow = Effect.suspend(() =>
      agentsRead === undefined
        ? Effect.map(
            Effect.option(agentsIn([{ herd: null, herdr }])),
            (read) => agentsRead ?? Option.getOrElse(read, () => ({ alive: [] })),
          )
        : Effect.succeed(agentsRead),
    );
    // WARNING: Asked, so listed now: an exit core has not yet sent would still show the agent alive.
    const agentsAsked = Effect.flatMap(Effect.option(agentsIn([{ herd: null, herdr }])), (read) =>
      Option.isSome(read) ? Effect.as(rosterTold(read.value.alive), read.value) : agentsNow,
    );
    const kept: KeptViews | undefined =
      model === undefined ? undefined : { revision: model.factsAt, views: new Map() };
    const facts = new WeakMap<RunView, RunFacts>();
    // WARNING: The same object for as long as the view is: callers key on its identity.
    const factsOf = (view: RunView) => {
      const known = facts.get(view);
      if (known !== undefined) {
        return known;
      }
      const made = factsOfView(env.stateDir, view);
      facts.set(view, made);
      return made;
    };
    const historyRuns = (scope: HistoryScope) =>
      Effect.gen(function* () {
        const read: Array<RunFacts> = [];
        let after: { readonly admitted: string; readonly run: string } | null = null;
        for (;;) {
          const batch: ReadonlyArray<RunView> = yield* registry.history(
            after,
            HISTORY_BATCH,
            scope,
          );
          read.push(...Arr.map(batch, factsOf));
          const last: RunView | undefined = batch.at(-1);
          if (last === undefined || batch.length < HISTORY_BATCH) {
            return Arr.reverse(read);
          }
          after = { admitted: last.created, run: last.runId };
        }
      });
    const runs = Effect.tap(historyRuns({}), (all) =>
      Effect.sync(() => {
        const present = new Set(Arr.map(all, (run) => run.id));
        for (const run of kept?.views.keys() ?? []) {
          if (!present.has(run)) {
            kept?.views.delete(run);
          }
        }
      }),
    );
    const live = registry
      .scoped({ _tag: "live" }, model?.reading, kept)
      .pipe(Effect.map(Arr.map(factsOf)));
    // WARNING: read with each board, so a star or an archive reaches the sidebar by itself.
    const projectsOf = (views: ReadonlyArray<TaskView>) =>
      Effect.gen(function* () {
        const installation = yield* hostInstallation(env.stateDir);
        if (installation === null) {
          return [];
        }
        const projects = yield* listProjects;
        const logs = yield* logMarkers;
        const raised =
          managersRead.size === 0
            ? new Set<string>()
            : raisedByManagers(
                yield* Proposals.use((proposals) => proposals.ofManagers),
                yield* Clock.currentTimeMillis,
              );
        return projectViews({
          installation,
          guidanceWaiting: yield* guidanceWaiting,
          projects: Arr.map(projects, (one) => ({
            id: one.id,
            name: one.name,
            starred: isStarred(one),
            archived: isArchived(one),
            archivedAt: one.archived_at === undefined ? undefined : epochMs(one.archived_at),
            linear: one.linear,
            repository: one.repository,
            forge: one.forge,
            origin: one.origin,
            described_at: one.description?.at,
            manager: managerFace(
              managersRead.get(one.id),
              one,
              managerMemo(one.id),
              raised.has(one.id),
            ),
            grants: grantsOf(one),
            release: releasePolicyOf(one),
            outOfUsage: managerMemo(one.id)?.outOfUsage,
            log: logs.get(one.id),
          })),
          views,
        });
      });
    const idle: IdleSince = new Map();
    const finishedSince: FinishedSince = new Map();
    const cards: KeptCards | undefined =
      model === undefined
        ? undefined
        : {
            revision: model.inputsAt,
            content: model.content,
            kept: new Map(),
            runs: {
              run: model.factsOf,
              children: (id) => model.indexes().byParent.get(id) ?? [],
              requested: (id) => model.indexes().byRequester.get(id) ?? [],
              tasked: (task) => model.indexes().byTask.get(task) ?? [],
              live: model.liveRuns,
            },
          };
    // WARNING: the previous host's cards stand until the first pass, unconfirmed until it finds their sources unmoved.
    const rows = cards === undefined ? [] : yield* CardRows.use((rows) => rows.all);
    const seeded = new Map<string, TaskView>();
    const written: Written = new Map();
    for (const row of rows) {
      seeded.set(row.task, row.view);
      const kept: KeptCard = {
        key: "",
        digest: row.digest,
        due: row.due,
        view: row.view,
        unconfirmed: true,
      };
      written.set(row.task, { view: row.view, kept });
      // WARNING: a card an older host wrote has no phase, so it is derived again rather than confirmed.
      if (row.view.phase !== undefined) {
        cards?.kept.set(row.task, kept);
      }
    }
    // WARNING: none left is no board to show; the first pass's board is the first.
    let projected: ReadonlyArray<TaskView> | null =
      cards === undefined || rows.length === 0
        ? null
        : sortBoard(
            Arr.map(rows, (row) => ({
              ...row.view,
              confirmed: false,
              asOf: row.at,
            })),
          );
    const project = (views: ReadonlyArray<TaskView>, moved: number, turns: number) =>
      (cards === undefined ? Effect.void : writeCards(cards, written)(views, moved, turns)).pipe(
        Effect.provideContext(bun),
        Effect.catchCause((cause) =>
          Effect.logWarning("the board's cards were not written", cause),
        ),
      );
    if (model !== undefined) {
      yield* store.moved(({ left, joined }) =>
        model.wroteFacts(Arr.map([...left, ...joined], (row) => named.run(row.run))),
      );
    }
    const offered = new Map<string, ReadonlyArray<OfferView>>();
    const unlisted: Unlisted = {
      roster: () => model?.liveRuns() ?? [],
      full: null,
      order: [],
      runs: new Map(),
    };
    let soonest = Infinity;
    const boardOf = (
      facts: ReadonlyArray<RunFacts> | undefined,
      alive: ReadonlyArray<AgentInfo>,
      moved: Moved | undefined,
    ) =>
      Effect.gen(function* () {
        if (cards !== undefined) {
          cards.modules = yield* ModuleRevisions.use((rows) => rows.all);
          cards.connections = yield* ConnectionRows.use((rows) => rows.readings);
        }
        const refused = yield* hostRefuses;
        soonest = Infinity;
        const defaults = yield* loadDefaults(env.userDir);
        boardProposals = yield* everyProposal;
        return yield* buildBoard({
          env,
          proposals: boardProposals,
          runs: facts,
          alive,
          collecting: new Set(yield* checks.collecting),
          quietMs: defaults.boardQuietMs,
          doneDays: defaults.doneDays,
          offers: (runId) =>
            registry.offers(runId).pipe(
              Effect.provideContext(hosted),
              Effect.orElseSucceed(() => []),
              Effect.tap((offers) => Effect.sync(() => offered.set(runId, offers))),
            ),
          cards,
          moved,
          dueAt: (due) => {
            soonest = Math.min(soonest, due);
          },
          watching: Effect.map(
            store.outstanding,
            (rows) => new Set(Arr.map(rows, (row) => row.run)),
          ),
        }).pipe((built) => (refused ? refusingOutside(built) : built));
      }).pipe(
        (built) =>
          model === undefined
            ? built
            : Effect.provideService(built, FileSystem.FileSystem, model.reading),
        Effect.provideContext(bun),
      );
    const statuses = new Map<string, string>();
    // WARNING: what an agent writes is read when its turn starts or ends, never watched.
    const turned = (alive: ReadonlyArray<AgentInfo>) =>
      Effect.gen(function* () {
        if (model === undefined) {
          return;
        }
        const moved = new Set<string>();
        const present = new Set<string>();
        for (const agent of alive) {
          present.add(agent.name);
          if (statuses.get(agent.name) !== agent.status) {
            moved.add(agent.name);
          }
          statuses.set(agent.name, agent.status);
        }
        for (const name of Arr.fromIterable(statuses.keys())) {
          if (!present.has(name)) {
            moved.add(name);
            statuses.delete(name);
          }
        }
        if (moved.size === 0) {
          return;
        }
        const registered = yield* registeredNamed([...moved]).pipe(Effect.provideContext(bun));
        const runs = new Set(
          Arr.map(
            yield* store.liveOf(Arr.dedupe(Arr.map(registered, (entry) => entry.runId))),
            (row) => row.run,
          ),
        );
        for (const run of runs) {
          for (const under of ["runs", "agents", "evidence"]) {
            yield* model.invalidate(`${env.stateDir}/${under}/${run}`);
          }
        }
        for (const name of moved) {
          yield* model.invalidate(`${env.stateDir}/compaction/${name}`, [...runs]);
        }
      });
    const listingOf = <E>(
      agents: Effect.Effect<{ readonly alive: ReadonlyArray<AgentInfo> }, E, PlatformServices>,
    ) =>
      Effect.gen(function* () {
        const { alive } = yield* agents.pipe(Effect.provideContext(bun));
        yield* turned(alive);
        noteIdle(idle, alive, yield* Clock.currentTimeMillis);
        // WARNING: the Live rows are refreshed first, so a Run joining or leaving names itself in this build's move.
        yield* store.liveOf([]);
        const board = (facts: ReadonlyArray<RunFacts> | undefined, moved: Moved | undefined) =>
          Effect.gen(function* () {
            const views = yield* boardOf(facts, alive, moved);
            const projects = yield* projectsOf(views).pipe(Effect.provideContext(bun));
            const unassigned = Arr.flatMap(views, (view) =>
              (view.projectId ?? null) === null ? [view.id] : [],
            );
            const suggestions = yield* projectSuggestions(env, unassigned).pipe(
              Effect.provideContext(bun),
            );
            return { views, projects, suggestions };
          });
        if (model === undefined) {
          const facts = yield* live;
          return {
            runs: () => facts,
            ...boardLookup(facts),
            alive,
            ...(yield* board(facts, undefined)),
          };
        }
        const { facts, built } = yield* modelListing(
          model,
          unlisted,
          {
            live,
            named: (ids) =>
              Effect.map(registry.liveOf(ids, model.reading, kept!), Arr.map(factsOf)),
          },
          board,
        );
        return {
          runs: () => facts ?? model.liveRuns(),
          run: model.factsOf,
          onBranch: (branch: string) =>
            Arr.flatMap([...(model.indexes().byBranch.get(branch) ?? [])], (id) => {
              const run = model.factsOf(id);
              return run === undefined ? [] : [run];
            }),
          alive,
          ...built,
        };
      });
    let filled = false;
    const listing = Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const { moved, turns } = yield* CardRows.use((rows) =>
        Effect.all({ moved: rows.moved, turns: rows.agentTurns }),
      ).pipe(Effect.provideContext(bun));
      const built = yield* listingOf(agentsNow);
      if (model === undefined) {
        const finalViews = withChats(yield* handOversOn(built.views, built.run));
        yield* recordBoardBuild((yield* Clock.currentTimeMillis) - started, {
          liveRuns: built.runs().length,
          tasks: finalViews.length,
          aliveAgents: built.alive.length,
        });
        return { ...built, views: finalViews };
      }
      const views = model.stamp(built.views);
      yield* project(views, moved, turns);
      const took = (yield* Clock.currentTimeMillis) - started;
      if (!filled) {
        filled = true;
        projected = null;
        let confirmed = 0;
        for (const [task, view] of seeded) {
          if (cards?.kept.get(task)?.view === view) {
            confirmed++;
          }
        }
        seeded.clear();
        yield* Effect.logInfo(
          `the Run model holds ${built.runs().length} Runs, filled in ${took} ms; ${confirmed} of ${rows.length} cards the last host left were confirmed unchanged`,
        );
      }
      const finalViews = withChats(yield* handOversOn(views, built.run));
      yield* recordBoardBuild(took, {
        liveRuns: built.runs().length,
        tasks: finalViews.length,
        aliveAgents: built.alive.length,
      });
      return { ...built, views: finalViews };
    });
    const aliveOf = (agents: typeof agentsNow) =>
      Effect.map(agents, ({ alive }) => alive).pipe(Effect.provideContext(bun));
    const storage = yield* Effect.context<MessageStorage.MessageStorage>();
    const keptCheckouts = keptVerdicts();
    // WARNING: Fresh sessions, not the board's cached ones: a session opened since would look gone.
    const sweepersOver = <E, F>(board: BoardSource<E, F>, freshKept = false) =>
      Effect.gen(function* () {
        const kept = yield* beginPass(freshKept ? keptVerdicts() : keptCheckouts);
        const herds = yield* liveHerds(herdr, env);
        const sessions = Arr.map(herds, (session) => session.herdr);
        const all = yield* board.runs;
        const tasks = yield* listTasks;
        const views = yield* board.views(herds).pipe(Effect.option);
        return [
          idleAgentsSweeper({
            stateDir: env.stateDir,
            sessions: herds,
            runs: all,
            idle,
            finishedSince,
            // WARNING: A config that cannot be read closes nothing.
            idleCloseMs: yield* loadDefaults(env.userDir).pipe(
              Effect.map((defaults) => defaults.idleCloseMs),
              Effect.orElseSucceed(() => 0),
            ),
          }),
          worktreesSweeper({
            herdr,
            stateDir: env.stateDir,
            runs: all,
            registered: yield* registeredForRuns(Arr.map(all, (run) => run.id)),
            cwd: env.cwd,
            settling: settlingOf({
              stateDir: env.stateDir,
              runs: all,
              views: Option.getOrNull(views),
              tasks,
              protect: [env.pluginRoot],
            }),
            kept,
            bypassCache: freshKept,
          }),
          generationsSweeper(generationsDir()),
          stateSweeper(env.stateDir, new Set(Arr.map(all, (run) => run.id))),
          uploadsSweeper(env.stateDir),
          compactionSweeper(env.stateDir, sessions),
          runnersSweeper(`${env.stateDir}/runners`, BUILD),
          runnersSweeper(`${collieCache()}/runners`, BUILD),
          checksSweeper(checks),
          agentLeftoversSweeper({
            stateDir: env.stateDir,
            runs: all,
            sessions: herds,
          }),
          renovateClonesSweeper(env.stateDir, all),
          measurementTreesSweeper(env.stateDir, all),
          runCheckoutsSweeper({ runs: all, sessions: herds, kept, bypassCache: freshKept }),
          buildCachesSweeper(board.runs.pipe(Effect.orElseSucceed(() => [])), kept),
          desktopSweeper(
            desktopRootOf(dataHomeOf(env.home, env.raw["XDG_DATA_HOME"])),
            `${env.raw["XDG_STATE_HOME"] || `${env.home}/.local/state`}/collie-desktop`,
            process.platform === "darwin"
              ? `${env.home}/Applications/collie-desktop.app/Contents/Resources/version.json`
              : `${desktopRootOf(dataHomeOf(env.home, env.raw["XDG_DATA_HOME"]))}/app/Resources/version.json`,
          ),
          // WARNING: Last: a Task is kept while its workspace or checkout remains.
          clusterMessagesSweeper({
            facts: Effect.all({
              archived: CardRows.use((rows) => rows.archive),
              runs: board.runs,
            }).pipe(
              Effect.orElseSucceed(() => ({ archived: new Map(), runs: [] })),
              Effect.provideContext(bun),
            ),
          }),
          usageLedgerSweeper({
            facts: Effect.all({
              archived: CardRows.use((rows) => rows.archive),
              runs: board.runs,
            }).pipe(
              Effect.orElseSucceed(() => ({ archived: new Map(), runs: [] })),
              Effect.provideContext(bun),
            ),
          }),
          retentionSweeper({
            stateDir: env.stateDir,
            sessions,
            // WARNING: All reads or none: a Task judged without its Runs would look forgettable.
            facts: Effect.all({
              archived: CardRows.use((rows) => rows.archive),
              runs: board.runs,
            }).pipe(
              Effect.orElseSucceed(() => ({ archived: new Map(), runs: [] })),
              Effect.provideContext(bun),
            ),
            retire: (ids, still) =>
              registry.retire(ids, still).pipe(Effect.provideContext(storage)),
            kept,
          }),
        ];
      }).pipe(
        Effect.map((list) =>
          model === undefined ? list : Arr.map(list, sweepingWith(model.reading)),
        ),
      );
    const sweepers = sweepersOver({
      runs,
      views: (herds) => Effect.map(listingOf(agentsIn(herds)), (built) => built.views),
    });
    const manualSweepers = sweepersOver(
      {
        runs,
        views: (herds) => Effect.map(listingOf(agentsIn(herds)), (built) => built.views),
      },
      true,
    );
    // WARNING: asked again before each write, since a control can land while an earlier row is written.
    const stillWatching = (run: string, name: string) =>
      Effect.gen(function* () {
        if (!(yield* store.waitingOn(run, name))) {
          return false;
        }
        return !(yield* controlSet(run, HOLD, STOP));
      }).pipe(Effect.provideService(RunRecords, runRecords));
    const stop = (runId: string, reason: string) =>
      once(
        runDir(env.stateDir, runId),
        {
          operation: STOP,
          request: `merged-${runId}`,
          origin: "host",
          reason,
          asked: { reason },
          result: Controlled,
        },
        registry.control({
          runId,
          control: STOP,
          set: true,
          alone: true,
          reason,
        }),
      ).pipe(
        Effect.provideContext(hosted),
        Effect.provideContext(bun),
        Effect.catchCause((cause) => Effect.logWarning(`could not stop ${runId}`, cause)),
      );
    const nudges = yield* Queue.sliding<void>(1);
    return {
      env,
      herdr,
      bun,
      listing,
      projected: () => projected,
      projectsOf,
      // WARNING: read on the forge syncer's next round, however recently it last read them.
      nudged: new Map<string, number>(),
      nudges,
      recover: (runId: string) => registry.syncRecovery(runId).pipe(Effect.provideContext(hosted)),
      runs,
      live,
      kept,
      factsOf,
      offered,
      unlisted,
      rosterTold,
      chatsTold,
      managersTold,
      due: Effect.sync(() => (cards === undefined ? soonest : earliestDue(cards))),
      agentsSeen,
      alive: aliveOf(agentsNow),
      aliveNow: aliveOf(agentsAsked),
      sweepers,
      manualSweepers,
      sweepersOver,
      record: registry.mergeRequest,
      stop,
      watches: {
        still: stillWatching,
        observe: store.observe,
        unavailable: (run: string, name: string, why: string) =>
          Effect.flatMap(Host, (host) =>
            host.parked(run, why, "forge-unavailable", stillWatching(run, name)),
          ).pipe(Effect.provideContext(hosted)),
        wake: (run: string, name: string, woke: Woke) =>
          registry.wake(run, name, woke).pipe(Effect.provideContext(hosted)),
        outstanding: store.outstanding,
      },
      repair: repairOver(registry, env, hosted),
      autoRelease: autoReleaseOver(registry, store, env, hosted),
      requested: requestedOver(
        (suffix) => Effect.map(store.requestedEnding(suffix), (row) => row !== null),
        registry,
        env,
        hosted,
      ),
    };
  });

export class SharedBoard extends Context.Service<
  SharedBoard,
  Omit<
    Effect.Success<ReturnType<typeof hostBoard>>,
    "listing" | "rosterTold" | "chatsTold" | "managersTold" | "due"
  > & {
    readonly changed: Stream.Stream<void>;
    readonly writes: Stream.Stream<void>;
    readonly roster: Stream.Stream<void>;
    readonly boards: Stream.Stream<{
      readonly runs: () => ReadonlyArray<RunFacts>;
      readonly run: (id: string) => RunFacts | undefined;
      readonly onBranch: (branch: string) => ReadonlyArray<RunFacts>;
      readonly views: ReadonlyArray<TaskView>;
      readonly alive: ReadonlyArray<AgentInfo>;
      readonly projects: ReadonlyArray<ProjectView>;
      readonly suggestions: ReadonlyArray<ProjectSuggestion>;
    }>;
    readonly built: Stream.Stream<{
      readonly covers: number;
      readonly board: {
        readonly views: ReadonlyArray<TaskView>;
        readonly projects: ReadonlyArray<ProjectView>;
        readonly suggestions: ReadonlyArray<ProjectSuggestion>;
      };
    }>;
    readonly noted: () => number;
    readonly latest: Effect.Effect<{ readonly views: ReadonlyArray<TaskView> }>;
    readonly listed: Effect.Success<ReturnType<typeof hostBoard>>["sweepers"];
    readonly projectsOf: Effect.Success<ReturnType<typeof hostBoard>>["projectsOf"];
  }
>()("collie/SharedBoard") {}

const BOARD_TABLES = [
  MANAGER_LOG,
  SETTINGS_MOVED,
  DELIVERIES,
  LAUNCHES,
  PROPOSALS,
  REGISTERED,
  TASKS,
  PROJECTS,
  RUN_RECORDS,
  MERGE_REQUESTS,
  MODULE_REVISIONS,
  BRANCHES,
  CONNECTIONS,
];

export const boardTableWrites = Stream.unwrap(
  Effect.map(Reactivity.Reactivity, (reactivity) => reactivity.stream(BOARD_TABLES, Effect.void)),
);

export const sharedBoardLayer = (dir: string) =>
  Layer.effect(SharedBoard)(
    Effect.gen(function* () {
      const store = yield* Store;
      const reactivity = yield* Reactivity.Reactivity;
      const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
      const facts = Option.getOrUndefined(yield* Effect.serviceOption(MovedFacts));
      const { listing, rosterTold, chatsTold, managersTold, due, ...board } = yield* hostBoard(dir);
      const chats = board.herdr
        .taskChats()
        .pipe(Stream.provideContext(board.bun), Stream.mapEffect(chatsTold));
      const managers = board.herdr
        .managers()
        .pipe(Stream.provideContext(board.bun), Stream.mapEffect(managersTold));
      const roster = yield* board.herdr
        .agentRoster((agent, resynced) => {
          if (!resynced) {
            factMoved("agent");
          }
          facts?.tell({ runs: [], agents: [agent] });
        })
        .pipe(
          Stream.provideContext(board.bun),
          Stream.mapEffect(rosterTold),
          Stream.share({ capacity: 1, strategy: "sliding" }),
        );
      // WARNING: nothing is watched; debounced apart from the due timer so a burst of writes cannot hold the board back.
      const writes = yield* Stream.mergeAll(
        [
          (model?.changed ?? Stream.empty).pipe(
            Stream.debounce("200 millis"),
            Stream.map(() => undefined),
          ),
          roster,
          chats,
          managers,
          managersMoved,
          store.watching(Effect.void),
          boardTableWrites.pipe(Stream.provideService(Reactivity.Reactivity, reactivity)),
        ],
        { concurrency: "unbounded" },
      ).pipe(Stream.share({ capacity: 1, strategy: "sliding" }));
      let written = 0;
      const unwatch = reactivity.registerUnsafe([...BOARD_TABLES, ...RUNS], () => {
        written++;
      });
      yield* Effect.addFinalizer(() => Effect.sync(unwatch));
      const shared = yield* shareBoard({
        build: listing,
        changed: writes,
        written: () => written,
        due,
      });
      const { boards, latest, built, noted } = shared;
      const changed = Stream.merge(writes, shared.due);
      const listed = board.sweepersOver(
        {
          runs: board.runs,
          views: () => Effect.map(latest, (built) => built.views),
        },
        true,
      );
      return {
        ...board,
        changed,
        writes,
        roster,
        boards,
        built,
        noted,
        listed,
        latest,
      };
    }),
  );

export const targetOf = Schema.decodeUnknownOption(
  Schema.Struct({
    run: Schema.String,
    step: Schema.optional(Schema.String),
    before: Schema.optional(Schema.String),
  }),
);

export const recordSources = (opts: { readonly panels: MrPanels | null }) =>
  Effect.gen(function* () {
    const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
    if (model === undefined) {
      return undefined;
    }
    const registry = yield* Registry;
    const hosted = yield* Effect.context<HostServices>();
    const { env, bun, alive, kept, factsOf } = yield* SharedBoard;
    const forgeHttp = Option.getOrUndefined(yield* Effect.serviceOption(ForgeHttp));
    const { panels } = opts;
    return {
      env,
      model,
      alive,
      related: (runId, also) =>
        registry.related(runId, also, model.reading, kept).pipe(Effect.map(Arr.map(factsOf))),
      offers: (id) =>
        registry.offers(id).pipe(
          Effect.provideContext(hosted),
          Effect.orElseSucceed(() => []),
        ),
      mr: (run, fresh) => {
        const target = mrOf(run);
        if (panels === null || forgeHttp === undefined || target === null) {
          return Effect.succeed(null);
        }
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            watchedMr({
              stateDir: env.stateDir,
              panels,
              target,
              cwd: env.cwd,
              run: shell,
              now,
              fresh,
              revive: CardRows.use((rows) => rows.revive([run.task ?? run.id])),
            }),
          ),
          Effect.provideContext(bun),
          Effect.provideService(ForgeHttp, forgeHttp),
        );
      },
    } satisfies RecordSources;
  });

export const doorFeedLayer = (door: EngineEnd, panels: MrPanels) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
      const record = yield* recordSources({ panels });
      if (model === undefined || record === undefined) {
        return;
      }
      door.attach(model);
      yield* door.warmed.pipe(
        Effect.flatMap(({ runs, ms }) =>
          Effect.logInfo(`the door has read ${runs} records to warm it, in ${ms} ms`),
        ),
        Effect.forkScoped,
      );
      const branches = yield* Branches;
      yield* Queue.take(door.wants).pipe(
        Effect.flatMap(branches.want),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* Queue.take(door.slow).pipe(
        Effect.flatMap(({ rpc, ms }) =>
          Effect.logWarning(`the door's ${rpc} stream took ${ms} ms to send its first value`),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      const { boards, kept, factsOf, offered, unlisted, bun, agentsSeen, alive } =
        yield* SharedBoard;
      const agents = (alive: ReadonlyArray<AgentInfo>) =>
        door.post({
          _tag: "Listed",
          runs: [],
          gone: [],
          order: null,
          alive,
          offers: [],
        });
      yield* Effect.acquireRelease(
        Effect.sync(() => agentsSeen.add(agents)),
        () => Effect.sync(() => agentsSeen.delete(agents)),
      );
      yield* alive.pipe(Effect.map(agents), Effect.forkScoped);
      const registry = yield* Registry;
      const readAt = (run: RunFacts) => {
        const held = kept?.views.get(run.id);
        return held !== undefined && factsOf(held.view) === run ? held.revision : null;
      };
      const listed = (runs: ReadonlyArray<RunFacts>) =>
        Arr.map(runs, (fact) => {
          const returned: Listed = { fact, seq: readAt(fact) };
          return returned;
        });
      const post = listDoor(door.post, listed, unlisted, offered);
      // WARNING: the stream may skip a board, so each post drains every change since the last one.
      yield* Effect.forkScoped(Stream.runForEach(boards, () => Effect.sync(post)));
      const answer = (ask: number, value: Effect.Effect<unknown>) =>
        value.pipe(
          Effect.flatMap((found) =>
            Effect.sync(() => door.post({ _tag: "Answer", ask, value: found })),
          ),
          Effect.forkScoped,
        );
      yield* Queue.take(door.asks).pipe(
        Effect.flatMap(({ ask, asked }) => {
          switch (asked._tag) {
            case "Mr":
              return answer(ask, record.mr(asked.run, asked.fresh));
            case "Offers":
              return answer(ask, record.offers(asked.runId));
            case "Related":
              return answer(
                ask,
                registry
                  .related(asked.runId, asked.also, model.reading, kept)
                  .pipe(
                    Effect.map(Arr.map(factsOf)),
                    Effect.tap(model.note),
                    Effect.map(listed),
                    Effect.provideContext(bun),
                  ),
              );
          }
        }),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  );

export const sideJobsLayer = (
  panels: MrPanels,
  peers: Peers,
  dir: string,
  installation: string,
  stamp: string,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const {
        env,
        herdr,
        bun,
        boards,
        sweepers,
        record,
        stop,
        watches,
        repair,
        autoRelease,
        requested,
        nudged,
        nudges,
        recover,
        live,
      } = yield* SharedBoard;
      const board = Stream.runHead(boards).pipe(
        Effect.flatMap((latest) =>
          latest._tag === "Some" ? Effect.succeed(latest.value) : Effect.never,
        ),
      );
      const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
      const rows = Effect.all({
        runs: live,
        views:
          model === undefined
            ? Effect.map(board, (built) => built.views)
            : CardRows.use((cards) => cards.all).pipe(
                Effect.map(Arr.map((row) => row.view)),
                Effect.provideContext(bun),
              ),
      });
      yield* Effect.forkScoped(
        sideJobs({
          env: { ...env, hostStamp: stamp },
          herdr,
          board: Effect.map(board, (built) => ({
            views: built.views,
            runs: built.runs(),
          })),
          boards: Stream.map(boards, (built) => ({
            views: built.views,
            run: built.run,
            onBranch: built.onBranch,
            get runs() {
              return built.runs();
            },
          })),
          rows,
          nudges: Stream.fromQueue(nudges),
          panels,
          record,
          stop,
          watches,
          repair,
          autoRelease,
          requested,
          intake: {
            me: { installation, host: machineName() },
            peers: peers.list,
            ask: (peer, claim) =>
              Effect.scoped(
                connectPeer(dir, peer, {
                  as: "host",
                  client: machineName(),
                  stamp,
                }).pipe(Effect.flatMap((client) => client.reviewIntake({ claim }))),
              ).pipe(
                Effect.timeout(ASK_TIMEOUT),
                Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
                Effect.provideContext(bun),
              ),
          },
          asking: Effect.map(live, askingOf),
          sweepers,
          nudged,
          recover,
        }).pipe(
          (jobs) =>
            model === undefined
              ? jobs
              : Effect.provideService(jobs, FileSystem.FileSystem, model.reading),
          Effect.provideContext(bun),
        ),
      );
      yield* Effect.forkScoped(
        board.pipe(
          Effect.flatMap(({ runs }) => retitleGenericTasks(runs())),
          Effect.provideContext(bun),
          Effect.ignore({ log: "Warn" }),
        ),
      );
    }),
  );

export const agentsWriting = (stateDir: string, paths: ReadonlyArray<string>) =>
  Arr.flatMap(paths, (path) => {
    const under = `${stateDir}/${CONTROL_DIR}/`;
    return Str.startsWith(under)(path) ? [Str.split(Str.slice(under.length)(path), "/")[0]] : [];
  });

// WARNING: the start pass walks every live Run, since an agent that asked while no host ran told nobody.
export const questionsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const facts = yield* MovedFacts;
    const registry = yield* Registry;
    const hosted = yield* Effect.context<HostServices>();
    const atGrace = tellAtGrace(facts);
    const tend = (moved: Tending) =>
      timePass(
        "tend_questions",
        Effect.flatMap(registry.tendQuestions(moved).pipe(Effect.provideContext(hosted)), atGrace),
      );
    yield* Effect.forkScoped(
      detachSpan(Effect.andThen(tend("every"), Effect.forever(Effect.flatMap(facts.taken, tend)))),
    );
  }),
);
