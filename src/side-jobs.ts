import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { Clock, Config, Data, Duration, Effect, FileSystem, Semaphore, Stream } from "effect";
import type { Path } from "effect";
import type { TaskView, MrState, Reopened } from "./board-model";
import { readyRuns } from "./board";
import { CHAT_TERMINAL, startChat } from "./chat";
import { gitlabHostOf, loadDefaults } from "./config";
import { currentReports, readDrift } from "./drift";
import type { PluginEnv } from "./env";
import type { Herdr } from "./herdr";
import { SESSIONS_EVERY, liveHerds } from "./herds";
import type { LiveHerd } from "./herds";
import { landingNow } from "./landing";
import { settleMerges } from "./merges";
import { recordAudit } from "./audit";
import { Started, mrIdProject, mrRefOf } from "./board-model";
import { runDir } from "./engine";
import type { HostServices, RegistryApi } from "./engine";
import type { Context } from "effect";
import type { AutoRelease, AutoReleaseCandidate, MrPanels, Repair } from "./merges";
import { forgeOf } from "./forge/forge";
import { stackOrder } from "./releasing";
import { logPut } from "./manager-log";
import { discover, searchPath } from "./discovery";
import { settleWatches } from "./mr-watch";
import type { Watches } from "./mr-watch";
import { startRequested } from "./review-requests";
import type { Intake, Requested } from "./review-requests";
import { recordWatchEvent } from "./watch-journal";
import type { ReleaseClaimRow, StoreApi, WatchRow } from "./store";
import { shell } from "./mr";
import { append as appendNews, newsPath, read as readNews, retired, supersede } from "./news";
import { ENVIRONMENT_NEWS_PREFIX, recordHostConnectionNews } from "./environment-news";
import { openFindings } from "./output";
import type { Finding } from "./output";
import { disputesIn, eventsIn, holding, idleAgain, readSaid, remember, rootsOf } from "./proactive";
import { MANAGER_REPLY, managerTurns, managersHear } from "./manager-wake";
import { forwardHeard } from "./manager-forward";
import { hostInstallation, readProject, releasePolicyOf } from "./project";
import type { ProjectRef } from "./project";
import { latest, readDispositions } from "./disposition";
import { readSeen } from "./seen";
import { settled } from "./runs";
import type { RunFacts } from "./runs";
import { herdDir, machineHerd } from "./steering";
import { listLiveTasks } from "./task";
import { nowIso } from "./time";
import { sweepJoining } from "./cleanup";
import type { Sweeper } from "./cleanup";
import { keepDiffs } from "./run-detail";
import { Artefacts } from "./artefacts";
import { ModuleRevisions } from "./module-revisions";
import { Branches, branchKey, gitBranches } from "./branches";
import type { Branch, BranchReader, BranchRun } from "./branches";
import { ConnectionRows } from "./connection-rows";
import { connectionRefresh } from "./connection-refresh";
import type { SlackPeerSync } from "./connection-refresh";
import type { ConnectionAlert } from "./connection-model";
import {
  connectionAlertNewsKey,
  connectionAlertNewsText,
  connectionHealthMonitor,
} from "./connection-health";
import type { ConnectionHealthService } from "./connection-health";
import { connectionOnMachine } from "./connections";
import { revisionOf } from "./engine";
import { gitSyncRead, syncer } from "./costs";
import { recordPass } from "./host-metrics";
import { everyOnForge } from "./syncers/forge";
import { BACKSTOP_EVERY, everyOnGit, gitBackstop } from "./syncers/git";
import { everyOnModules } from "./syncers/modules";
import { keepingOnCore } from "./syncers/core";

const escalatedDrift = Effect.fn("SideJobs.escalatedDrift")(function* (
  runs: ReadonlyArray<RunFacts>,
) {
  const drifting = new Map<string, string>();
  for (const run of runs) {
    if (settled(run)) {
      continue;
    }
    const lines = yield* readDrift(run.dir).pipe(Effect.orElseSucceed(() => []));
    const stuck = Option.getOrUndefined(
      Arr.findFirst(currentReports(lines), (report) => report.resolution === "escalated"),
    );
    if (stuck) {
      drifting.set(run.id, stuck.constraint);
    }
  }
  return drifting;
});

const openFindingsOf = Effect.fn("SideJobs.openFindingsOf")(function* (
  runs: ReadonlyArray<RunFacts>,
) {
  const out = new Map<string, ReadonlyArray<Finding>>();
  for (const run of runs) {
    const wakes =
      run.asking.length > 0 ||
      (run.state === "waiting" && run.asking.length === 0 && run.park?.kind !== "rechecks");
    if (!wakes) {
      continue;
    }
    const found = yield* openFindings(run.dir);
    if (found.length > 0) {
      out.set(run.id, found);
    }
  }
  return out;
});

export const sayWhatHappened = Effect.fn("SideJobs.sayWhatHappened")(function* (
  stateDir: string,
  key: string,
  runs: ReadonlyArray<RunFacts>,
  views: ReadonlyArray<TaskView>,
  done: ReadonlyMap<string, Reopened>,
  roots: ReadonlyMap<string, string>,
  alerts: ReadonlyArray<ConnectionAlert> = [],
) {
  const dir = yield* herdDir(stateDir, key);
  const said = yield* readSaid(dir);
  const file = yield* newsPath(stateDir, key);
  const drifting = yield* escalatedDrift(runs);
  const ready = readyRuns(views);
  const gone = retired(yield* readNews(file));
  const disputes = yield* disputesIn(runs);
  const held = holding(runs, drifting, yield* disposed(runs), ready, done);
  for (const event of disputes) {
    held.add(event.key);
  }
  const alertEvents = Arr.map(alerts, (alert) => ({
    key: connectionAlertNewsKey(alert),
    run: alert.runId ?? `connection:${alert.id}`,
    text: connectionAlertNewsText(alert),
    significance: "decision" as const,
  }));
  for (const event of alertEvents) {
    held.add(event.key);
  }
  const findings = yield* openFindingsOf(runs);
  const heard: Array<string> = [];
  for (const event of [
    ...eventsIn(runs, drifting, ready, done, findings, roots),
    ...disputes,
    ...alertEvents,
  ]) {
    if (!held.has(event.key) || (said.has(event.key) && !gone.has(event.key))) {
      continue;
    }
    // WARNING: remembered only once it is in the journal, so a failed write is retried next round.
    const queued = yield* appendNews(file, {
      key: event.key,
      run: event.run,
      text: event.text,
      significance: event.significance,
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (queued !== null) {
      yield* remember(dir, event.key, yield* nowIso);
    }
    if (queued === true) {
      heard.push(event.run);
    }
  }
  yield* supersede(
    file,
    (item) =>
      item.escalation !== undefined ||
      Str.startsWith("recovery-failing:")(item.key) ||
      Str.startsWith(ENVIRONMENT_NEWS_PREFIX)(item.key) ||
      Str.startsWith(MANAGER_REPLY)(item.key) ||
      held.has(item.key),
  );
  return heard;
});

const disposed = Effect.fn("SideJobs.disposed")(function* (runs: ReadonlyArray<RunFacts>) {
  const out = new Set<string>();
  for (const run of runs) {
    if (!settled(run)) {
      continue;
    }
    const lines = yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => []));
    const seen = yield* readSeen(run.dir).pipe(Effect.orElseSucceed(() => []));
    if (latest(lines) !== null || seen.length > 0) {
      out.add(run.id);
    }
  }
  return out;
});

const news = Effect.fn("SideJobs.news")(function* (
  env: PluginEnv,
  sessions: ReadonlyArray<LiveHerd>,
  runs: ReadonlyArray<RunFacts>,
  views: ReadonlyArray<TaskView>,
  done: ReadonlyMap<string, Reopened>,
  alerts: ReadonlyArray<ConnectionAlert> = [],
) {
  if (!(yield* loadDefaults(env.userDir)).proactive) {
    return;
  }
  // WARNING: unread Tasks would put every Run in the host's own Herd and retire the rest's News.
  const tasks = yield* listLiveTasks;
  const herdOfTask = new Map(Arr.map(tasks, (task) => [task.id, task.herd ?? null]));
  const here = yield* hostInstallation(env.stateDir);
  const projectOfTask = new Map(Arr.map(tasks, (task) => [task.id, task.project ?? null]));
  const own = yield* machineHerd(env).pipe(Effect.orElseSucceed(() => null));
  const roots = rootsOf(runs);
  for (const { herd } of sessions) {
    if (herd === null) {
      continue;
    }
    const mine = Arr.filter(
      runs,
      (run) => ((run.task === null ? null : herdOfTask.get(run.task)) ?? own) === herd,
    );
    const elsewhere = new Map<string, ProjectRef>();
    const owners = Arr.map(mine, (run) => {
      const ref = run.task === null ? null : (projectOfTask.get(run.task) ?? null);
      if (ref !== null && here !== null && ref.installation !== here) {
        elsewhere.set(run.id, ref);
      }
      return { id: run.id, project: ref === null || elsewhere.has(run.id) ? null : ref.id };
    });
    const heard = yield* sayWhatHappened(env.stateDir, herd, mine, views, done, roots, alerts);
    yield* managersHear(env, owners, heard);
    if (here !== null && elsewhere.size > 0) {
      yield* forwardHeard(env, here, yield* newsPath(env.stateDir, herd), elsewhere, heard);
    }
  }
});

// WARNING: a forge is asked about a merge request every 5 minutes whatever this is.
const mergesEvery = Config.Duration("COLLIE_HOST_MERGES_EVERY").pipe(
  Config.withDefault(Duration.seconds(10)),
  Effect.orDie,
);
const SWEEP_EVERY = "10 minutes";
const BACKSTOP_MS = 5 * 60_000;
export const connectionSync = (
  env: PluginEnv,
  slackPeers?: SlackPeerSync,
  connectionHealth?: ConnectionHealthService,
) =>
  everyOnGit(
    GIT_SYNC_EVERY,
    Effect.gen(function* () {
      const rows = yield* ConnectionRows;
      const now = yield* Clock.currentTimeMillis;
      for (const at of yield* rows.wanted) {
        if (at.read === 0 || now - at.read >= BACKSTOP_MS) {
          const reading = yield* connectionOnMachine(
            { ...env, cwd: at.cwd },
            at.id,
            undefined,
            slackPeers,
          );
          yield* rows.put(at, reading, now);
          yield* recordHostConnectionNews(env, at.id, reading);
          if (connectionHealth !== undefined) {
            yield* connectionHealth.observe(at.id, reading, { source: "read" });
          }
        }
      }
    }),
  );

const GIT_SYNC_EVERY = "2 seconds";
const GIT_SLOW_MS = 5000;

interface SyncedBoard {
  readonly runs: ReadonlyArray<RunFacts>;
  readonly views: ReadonlyArray<TaskView>;
}

type BoardRun = BranchRun & { readonly id: string };

interface BranchLookup {
  readonly run: (id: string) => BoardRun | undefined;
  readonly onBranch: (branch: string) => ReadonlyArray<BoardRun>;
}

export const boardLookup = <A extends BoardRun>(runs: ReadonlyArray<A>) => {
  const byId = new Map(Arr.map(runs, (run) => [run.id, run] as const));
  return {
    run: (id: string) => byId.get(id),
    onBranch: (branch: string) => Arr.filter(runs, (run) => run.branch === branch),
  };
};

interface BranchBoard extends BranchLookup {
  readonly views: ReadonlyArray<
    Pick<TaskView, "id" | "revision" | "runs"> & {
      readonly children?: TaskView["children"];
    }
  >;
}

export const gitSync = <E, R>(
  boards: Stream.Stream<BranchBoard, E, R>,
  recover: (runId: string) => Effect.Effect<void> = () => Effect.void,
  reader: BranchReader = gitBranches(),
) => {
  const seen = new Map<string, string>();
  const readAt = new Map<string, string | null>();
  let board: BranchBoard = { run: () => undefined, onBranch: () => [], views: [] };
  const round = (backstop: boolean) =>
    Effect.gen(function* () {
      const { views } = board;
      const start = yield* Clock.currentTimeMillis;
      const branches = yield* Branches;
      const due = new Map<string, BranchRun>(
        Arr.map(yield* branches.wanted, (asked) => {
          const onBoard =
            asked.branch === null || asked.state !== ""
              ? undefined
              : Option.getOrUndefined(
                  Arr.findFirst(board.onBranch(asked.branch), (run) => run.dir === asked.dir),
                );
          return [branchKey(asked.cwd, asked.branch), onBoard ?? asked] as const;
        }),
      );
      const looked = new Map<string, BranchRun>();
      const moved = new Set<string>();
      for (const view of views) {
        const at =
          view.revision === undefined ? null : `${view.revision.epoch}:${view.revision.seq}`;
        if (!backstop && at !== null && seen.get(view.id) === at) {
          continue;
        }
        if (at !== null) {
          seen.set(view.id, at);
        }
        const runIds = [
          ...view.runs,
          ...Arr.flatMap(view.children ?? [], (child) => (child.run === null ? [] : [child.run])),
        ];
        for (const id of runIds) {
          const run = board.run(id);
          if (run === undefined) {
            continue;
          }
          (backstop ? due : looked).set(branchKey(run.cwd, run.branch), run);
          moved.add(run.id);
        }
      }
      if (due.size === 0 && looked.size === 0) {
        return;
      }
      const stamps = new Map<string, string | null>();
      for (const [key, run] of looked) {
        const stamp = yield* reader.fingerprint(run);
        if (!due.has(key) && (stamp === null || readAt.get(key) !== stamp)) {
          stamps.set(key, stamp);
          due.set(key, run);
        }
      }
      const read = new Map<string, Branch>();
      yield* Effect.forEach(
        due,
        ([key, run]) =>
          Effect.gen(function* () {
            const stamp = stamps.has(key)
              ? (stamps.get(key) ?? null)
              : yield* reader.fingerprint(run);
            read.set(key, yield* reader.read(run));
            readAt.set(key, stamp);
          }),
        { concurrency: 4, discard: true },
      );
      yield* branches.put(read);
      for (const run of moved) {
        yield* recover(run);
      }
      const took = (yield* Clock.currentTimeMillis) - start;
      gitSyncRead(took);
      yield* recordPass("git_sync", took);
      if (took >= GIT_SLOW_MS) {
        yield* Effect.logWarning(`git sync read ${due.size} branches in ${took} ms`);
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("a Git sync round failed", cause)));
  return Effect.flatMap(Branches, (branches) =>
    Stream.mergeAll(
      [
        Stream.map(boards, (next) => {
          board = next;
          return false;
        }),
        Stream.map(branches.wants, () => false),
        Stream.map(gitBackstop, () => true),
      ],
      { concurrency: "unbounded" },
    ).pipe(Stream.runForEach(round)),
  );
};

export const sweepEvery = <E, R>(
  stateDir: string,
  sweepers: Effect.Effect<ReadonlyArray<Sweeper>, E, R>,
) =>
  everyOnGit(SWEEP_EVERY, sweepJoining(sweepers, stateDir, "host"), {
    waitFirst: true,
  });

class NotKept extends Data.TaggedError("NotKept") {}

// WARNING: a refused start is retried with a backoff, not at once: core reports it removed, so that loops forever.
export const keepTerminals = (env: PluginEnv, herdr: Herdr) =>
  Stream.runForEach(herdr.terminalsEnded(), () =>
    keepRound(env, herdr).pipe(
      Effect.flatMap((kept) => (kept ? Effect.void : Effect.fail(new NotKept()))),
      keepingOnCore,
      Effect.ignore,
    ),
  );

const keepRound = (env: PluginEnv, herdr: Herdr) =>
  Effect.gen(function* () {
    const key = yield* machineHerd(env);
    const cwd = yield* herdDir(env.stateDir, key);
    yield* (yield* FileSystem.FileSystem).makeDirectory(cwd, { recursive: true });
    if (!(yield* herdr.terminalLive(CHAT_TERMINAL))) {
      return (
        (yield* startChat(herdr, env, key, (line) => Effect.logInfo(line))).kind === "launched"
      );
    }
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not keep the chat terminal", cause).pipe(Effect.as(false)),
    ),
  );

export const askingOf = (runs: ReadonlyArray<RunFacts>) =>
  new Set(
    Arr.map(
      Arr.filter(runs, (run) => !run.held && run.state !== "stopped" && run.state !== "failed"),
      (run) => run.id,
    ),
  );

const demanding = (rows: ReadonlyArray<WatchRow>) => {
  const demand = new Map<string, Array<string>>();
  for (const row of rows) {
    demand.set(row.mr, [...(demand.get(row.mr) ?? []), row.run]);
  }
  return demand;
};

export const repairOver = (
  registry: RegistryApi,
  env: PluginEnv,
  hosted: Context.Context<HostServices>,
) => {
  const repair: Repair = (owner, mr, head) =>
    Effect.gen(function* () {
      const request = `repair:${mr}:${head}`;
      const generation = yield* registry.resolve({ project: owner.project, id: "repair" });
      const admitted = yield* registry.start({
        generation,
        request,
        project: owner.project,
        task: owner.task ?? owner.id,
        input: { mr },
      });
      if (admitted.fresh) {
        yield* recordAudit(runDir(env.stateDir, admitted.runId), {
          operation: "start",
          request,
          origin: "host",
          reason: `${mr} conflicts with its target at ${head}`,
          result: Started,
          value: admitted,
        });
      }
    }).pipe(
      Effect.provideContext(hosted),
      Effect.catch(({ reason }) => Effect.logWarning(`could not repair ${mr}`, reason)),
    );
  return repair;
};

export const autoReleaseOver = (
  registry: Pick<RegistryApi, "resolve" | "start" | "releaseStartInFlight">,
  store: StoreApi,
  env: PluginEnv,
  hosted: Context.Context<HostServices>,
) => {
  const releaseWorkflowsFor = (project: string) =>
    Effect.gen(function* () {
      const found = yield* discover(
        searchPath({ pluginRoot: env.pluginRoot, userDir: env.userDir, project }),
      ).pipe(Effect.orElseSucceed(() => ({ entries: [], problems: [] })));
      return Arr.flatMap(found.entries, (one) => (one.shipsOnStart === "release" ? [one.id] : []));
    });

  const landsOnDefault = (
    candidates: ReadonlyArray<AutoReleaseCandidate>,
    defaults: ReadonlyMap<string, string>,
  ) => {
    const bySource = new Map<string, AutoReleaseCandidate>();
    for (const one of candidates) {
      bySource.set(`${mrIdProject(one.id)}:${one.sourceBranch}`, one);
    }
    return Arr.filter(candidates, (start) => {
      const repo = mrIdProject(start.id);
      const defaultBranch = defaults.get(repo);
      if (defaultBranch === undefined) {
        return false;
      }
      const visited = new Set<string>();
      let target = start.targetBranch;
      while (target !== defaultBranch) {
        const key = `${repo}:${target}`;
        if (visited.has(key)) {
          return false;
        }
        visited.add(key);
        const blocker = bySource.get(key);
        if (blocker === undefined) {
          return false;
        }
        target = blocker.targetBranch;
      }
      return true;
    });
  };

  const autoRelease: AutoRelease = (candidates) =>
    Effect.gen(function* () {
      const orderedClaimMrs = (
        request: string,
        task: string,
        rows: ReadonlyArray<ReleaseClaimRow>,
      ) => {
        const prefix = `auto-release:${task}:`;
        const orderedIds = Str.startsWith(prefix)(request)
          ? Arr.filter(Str.split(Str.slice(prefix.length)(request), ","), (id) =>
              Arr.some(rows, (row) => row.mr === id),
            )
          : Arr.map(rows, (row) => row.mr);
        return orderedIds.length > 0 ? orderedIds : Arr.map(rows, (row) => row.mr);
      };
      const candidateByMr = new Map(Arr.map(candidates, (one) => [one.id, one] as const));
      const recordRecoveredAutomaticStart = (
        first: ReleaseClaimRow,
        request: string,
        mrs: ReadonlyArray<string>,
        started: typeof Started.Type,
        projectPath: string,
        releaseWorkflows: ReadonlySet<string>,
      ) =>
        Effect.gen(function* () {
          const now = yield* nowIso;
          const finishedRuns: Array<string> = [];
          const mrEvidence: Array<string> = [];
          for (const id of mrs) {
            const candidate = candidateByMr.get(id);
            if (candidate !== undefined) {
              finishedRuns.push(`run:${candidate.owner.id}`);
              mrEvidence.push(`mr:${id}@${candidate.head}`);
              continue;
            }
            const carriers = yield* store.onMergeRequest(id);
            const nonRelease = Arr.filter(
              carriers,
              (row) => row.run !== started.runId && !releaseWorkflows.has(row.workflow),
            );
            const inTask = Arr.filter(nonRelease, (row) => row.task === first.task);
            const owners = inTask.length > 0 ? inTask : nonRelease;
            for (const owner of owners) {
              finishedRuns.push(`run:${owner.run}`);
            }
            const ref = mrRefOf(`mr:${id}`);
            const panel =
              ref === null
                ? null
                : yield* forgeOf(ref)
                    .details(ref, projectPath, shell)
                    .pipe(Effect.orElseSucceed(() => null));
            const head = panel?._tag === "Details" ? panel.head || panel.headSha : "";
            mrEvidence.push(head !== "" ? `mr:${id}@${head}` : `mr:${id}`);
          }
          yield* recordAudit(runDir(env.stateDir, started.runId), {
            operation: "start",
            request,
            origin: "host",
            reason: `Project Release policy is automatic for ${Arr.join(mrs, ", ")} (recovered pending claim)`,
            result: Started,
            value: started,
          }).pipe(Effect.ignore({ log: "Unhandled" }));
          yield* logPut(first.project, request, {
            at: now,
            kind: "acted",
            by: "host",
            act: {
              kind: "release_start",
              policy: "automatic",
              mrs,
              stack: mrs,
              run: started.runId,
            },
            task: first.task,
            run: started.runId,
            why: "Project Release policy is automatic; recovered pending Release Run for finished merge requests in stack order",
            evidence: [...Arr.dedupe(finishedRuns), ...mrEvidence],
            receipt: {
              request,
              state: "applied",
              note: `started ${started.runId}`,
              run: started.runId,
              task: first.task,
            },
          });
        });
      const pending = yield* store.pendingReleaseClaims;
      if (pending.length > 0) {
        const byRequest = Arr.groupBy(pending, (row) => row.request);
        for (const [request, rows] of Rec.toEntries(byRequest)) {
          const first = rows[0];
          if (first === undefined) {
            continue;
          }
          if (registry.releaseStartInFlight(request)) {
            continue;
          }
          const existing = yield* store.requested(request);
          if (existing !== null) {
            if (first.policy === "automatic") {
              const mrs = orderedClaimMrs(request, first.task, rows);
              const releaseWorkflows = new Set(yield* releaseWorkflowsFor(existing.project));
              yield* recordRecoveredAutomaticStart(
                first,
                request,
                mrs,
                {
                  runId: existing.run,
                  registration: existing.generation,
                  execution: existing.execution,
                  fresh: false,
                },
                existing.project,
                releaseWorkflows,
              );
            }
            yield* store.bindReleaseClaim(request, existing.run);
            continue;
          }
          if (first.policy !== "automatic") {
            yield* store.deletePendingReleaseClaim(request);
            continue;
          }
          const project = yield* readProject(first.project).pipe(Effect.orElseSucceed(() => null));
          if (project === null || releasePolicyOf(project) !== "automatic") {
            yield* store.deletePendingReleaseClaim(request);
            continue;
          }
          const fromCandidate = Option.getOrUndefined(
            Arr.findFirst(candidates, (one) => one.taskId === first.task),
          );
          const taskRuns = fromCandidate !== undefined ? [] : yield* store.inTask(first.task);
          const projectPath = fromCandidate?.owner.project ?? taskRuns[0]?.project ?? null;
          if (projectPath === null) {
            yield* store.deletePendingReleaseClaim(request);
            continue;
          }
          const releaseWorkflows = yield* releaseWorkflowsFor(projectPath);
          const workflowId = releaseWorkflows[0] ?? null;
          if (workflowId === null) {
            continue;
          }
          const mrs = orderedClaimMrs(request, first.task, rows);
          const recovered = yield* Effect.gen(function* () {
            const generation = yield* registry.resolve({
              project: projectPath,
              id: workflowId,
            });
            return yield* registry.start({
              generation,
              request,
              project: projectPath,
              task: first.task,
              input: {
                mr: Arr.join(
                  Arr.map(mrs, (id) => `mr:${id}`),
                  "\n",
                ),
              },
            });
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not recover pending automatic release", cause).pipe(
                Effect.as(null),
              ),
            ),
          );
          if (recovered !== null) {
            yield* recordRecoveredAutomaticStart(
              first,
              request,
              mrs,
              recovered,
              projectPath,
              new Set(releaseWorkflows),
            );
            yield* store.bindReleaseClaim(request, recovered.runId);
          }
        }
      }
      if (candidates.length === 0) {
        return;
      }
      const byTask = Arr.groupBy(candidates, (one) => one.taskId);
      for (const [taskId, group] of Rec.toEntries(byTask)) {
        const firstInGroup = group[0];
        if (firstInGroup === undefined) {
          continue;
        }
        const releaseWorkflows = new Set(yield* releaseWorkflowsFor(firstInGroup.owner.project));
        const ids = Arr.map(group, (one) => one.id);
        const existingClaims = yield* store.releaseClaims(ids);
        const claimedIds = new Set(Arr.map(existingClaims, (row) => row.mr));
        const unclaimed = Arr.filter(group, (one) => !claimedIds.has(one.id));
        if (unclaimed.length === 0) {
          continue;
        }
        const carriedByRelease = new Set<string>();
        const toReconcile: Array<ReleaseClaimRow> = [];
        const now = yield* nowIso;
        for (const candidate of unclaimed) {
          const carriers = yield* store.onMergeRequest(candidate.id);
          const releaseCarrier = Option.getOrUndefined(
            Arr.findFirst(carriers, (row) => releaseWorkflows.has(row.workflow)),
          );
          if (releaseCarrier !== undefined) {
            carriedByRelease.add(candidate.id);
            toReconcile.push({
              mr: candidate.id,
              project: candidate.projectId,
              task: taskId,
              request: releaseCarrier.request,
              run_id: releaseCarrier.run,
              policy: "manual",
              created_at: now,
            });
          }
        }
        if (toReconcile.length > 0) {
          yield* store.reconcileReleaseClaim(toReconcile);
        }
        const fresh = Arr.filter(unclaimed, (one) => !carriedByRelease.has(one.id));
        if (fresh.length === 0) {
          continue;
        }
        const defaults = new Map<string, string>();
        for (const one of fresh) {
          const repo = mrIdProject(one.id);
          if (defaults.has(repo)) {
            continue;
          }
          const ref = mrRefOf(`mr:${one.id}`);
          if (ref === null) {
            continue;
          }
          const read = yield* forgeOf(ref)
            .defaultBranch(ref, one.cwd)
            .pipe(Effect.orElseSucceed(() => ({ ok: false as const, reason: "unreadable" })));
          if (read.ok) {
            defaults.set(repo, read.value);
          }
        }
        const eligible = landsOnDefault(fresh, defaults);
        if (eligible.length === 0) {
          continue;
        }
        const stacked = stackOrder(
          Arr.map(eligible, (one) => ({
            id: one.id,
            source: one.sourceBranch,
            target: one.targetBranch,
          })),
        );
        if (stacked._tag !== "Ordered") {
          continue;
        }
        const byId = new Map(Arr.map(eligible, (one) => [one.id, one] as const));
        const ordered = Arr.flatMap(stacked.order, (one) => {
          const found = byId.get(one.id);
          return found === undefined ? [] : [found];
        });
        if (ordered.length === 0) {
          continue;
        }
        const first = ordered[0]!;
        const workflowId = [...releaseWorkflows][0] ?? null;
        if (workflowId === null) {
          continue;
        }
        const request = `auto-release:${taskId}:${Arr.join(
          Arr.map(ordered, (one) => one.id),
          ",",
        )}`;
        const newlyClaimed = yield* store.claimRelease(
          Arr.map(ordered, (one) => ({
            mr: one.id,
            project: one.projectId,
            task: taskId,
            request,
            run_id: null,
            policy: "automatic",
            created_at: now,
          })),
        );
        if (newlyClaimed.length === 0) {
          continue;
        }
        const claimedSet = new Set(newlyClaimed);
        const finalOrdered = Arr.filter(ordered, (one) => claimedSet.has(one.id));
        const generation = yield* registry.resolve({
          project: first.owner.project,
          id: workflowId,
        });
        const admitted = yield* registry.start({
          generation,
          request,
          project: first.owner.project,
          task: taskId,
          input: {
            mr: Arr.join(
              Arr.map(finalOrdered, (one) => `mr:${one.id}`),
              "\n",
            ),
          },
        });
        yield* store.bindReleaseClaim(request, admitted.runId);
        if (admitted.fresh) {
          yield* recordAudit(runDir(env.stateDir, admitted.runId), {
            operation: "start",
            request,
            origin: "host",
            reason: `Project Release policy is automatic for ${Arr.join(
              Arr.map(finalOrdered, (one) => one.id),
              ", ",
            )}`,
            result: Started,
            value: admitted,
          });
          const mrs = Arr.map(finalOrdered, (one) => one.id);
          const finishedRuns = Arr.dedupe(Arr.map(finalOrdered, (one) => `run:${one.owner.id}`));
          yield* logPut(first.projectId, request, {
            at: now,
            kind: "acted",
            by: "host",
            act: {
              kind: "release_start",
              policy: "automatic",
              mrs,
              stack: mrs,
              run: admitted.runId,
            },
            task: taskId,
            run: admitted.runId,
            why: "Project Release policy is automatic; started Release Run for finished merge requests in stack order",
            evidence: [
              ...finishedRuns,
              ...Arr.map(finalOrdered, (one) => `mr:${one.id}@${one.head}`),
            ],
            receipt: {
              request,
              state: "applied",
              note: `started ${admitted.runId}`,
              run: admitted.runId,
              task: taskId,
            },
          });
        }
      }
    }).pipe(
      Effect.provideContext(hosted),
      Effect.catchCause((cause) => Effect.logWarning("could not start automatic release", cause)),
    );
  return autoRelease;
};

export const mergeWatch = <E, R>(opts: {
  readonly env: PluginEnv;
  readonly board: Effect.Effect<
    { readonly runs: ReadonlyArray<RunFacts>; readonly views: ReadonlyArray<TaskView> },
    E,
    R
  >;
  readonly panels: MrPanels;
  readonly record: (runId: string, url: string) => Effect.Effect<void>;
  readonly stop: (runId: string, reason: string) => Effect.Effect<void>;
  readonly watches: Watches;
  readonly repair?: Repair;
  readonly autoRelease?: AutoRelease;
  readonly requested: Requested;
  readonly intake: Intake;
  readonly asking: Effect.Effect<ReadonlySet<string>, E, R>;
  readonly nudged?: Map<string, number>;
  readonly nudges?: Stream.Stream<void>;
  readonly moved?: Stream.Stream<unknown, E, R>;
}) => {
  const checked = new Map<string, number>();
  const states = new Map<string, MrState>();
  const logins = new Map<string, string>();
  const event = recordWatchEvent(opts.env.stateDir);
  const round = Effect.gen(function* () {
    const { runs, views } = yield* opts.board;
    const gitlabHost = yield* gitlabHostOf(opts.env);
    // WARNING: a held or stopped Run keeps its row, and asks for nothing, until it is resumed.
    const asking = yield* opts.asking;
    const rows = Arr.filter(yield* opts.watches.outstanding, (row) => asking.has(row.run));
    const judged = new Set<WatchRow>();
    const byMr = Arr.groupBy(rows, (row) => row.mr);
    const settle = (only: ReadonlyArray<WatchRow>, panels: MrPanels) =>
      Effect.gen(function* () {
        yield* settleWatches({
          panels,
          now: yield* Clock.currentTimeMillis,
          rows: only,
          watches: opts.watches,
          event,
        });
      });
    const context = yield* Effect.context<R | FileSystem.FileSystem | Path.Path>();
    yield* settleMerges({
      stateDir: opts.env.stateDir,
      cwd: opts.env.cwd,
      run: shell,
      views,
      runs,
      record: opts.record,
      repair: opts.repair,
      autoRelease: opts.autoRelease,
      stop: opts.stop,
      gitlabHost,
      now: yield* Clock.currentTimeMillis,
      checked,
      states,
      panels: opts.panels,
      making: landingNow,
      demand: demanding(rows),
      event,
      nudged: opts.nudged,
      judged: (id, answer) => {
        const read = byMr[id] ?? [];
        for (const row of read) {
          judged.add(row);
        }
        // WARNING: a Stop or Hold that landed while the forge was read beats the answer it gave.
        const still = Effect.filter(read, (row) => opts.watches.still(row.run, row.name));
        return Effect.flatMap(still, (rows) => settle(rows, new Map([[id, answer]]))).pipe(
          Effect.catchCause((cause) => Effect.logWarning("could not judge a Watch", cause)),
          Effect.provideContext(context),
        );
      },
    });
    const still = yield* opts.asking;
    // WARNING: a Watch wakes only on a read of its merge request; the round's end only redelivers.
    yield* settle(
      Arr.filter(rows, (row) => !judged.has(row) && row.woke !== null && still.has(row.run)),
      opts.panels,
    );
    yield* startRequested({
      env: opts.env,
      gitlabHost,
      logins,
      requested: opts.requested,
      intake: opts.intake,
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("could not list review requests", cause)),
    );
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("a side job's round failed", cause)));
  const woken = Stream.merge(
    opts.nudges ?? Stream.never,
    Stream.filter(opts.moved ?? Stream.never, () => (opts.nudged?.size ?? 0) > 0),
  );
  return Effect.gen(function* () {
    const spaced = yield* mergesEvery;
    const alone = (yield* Semaphore.make(1)).withPermits(1)(round);
    yield* Effect.all([everyOnForge(spaced, alone), Stream.runForEach(woken, () => alone)], {
      concurrency: "unbounded",
      discard: true,
    });
  });
};

export const sideJobs = <E, R>(opts: {
  readonly env: PluginEnv;
  readonly herdr: Herdr;
  readonly board: Effect.Effect<SyncedBoard, E, R>;
  readonly boards: Stream.Stream<SyncedBoard & BranchLookup, E, R>;
  readonly rows: Effect.Effect<SyncedBoard, E, R>;
  readonly nudges?: Stream.Stream<void>;
  readonly panels: MrPanels;
  readonly record: (runId: string, url: string) => Effect.Effect<void>;
  readonly stop: (runId: string, reason: string) => Effect.Effect<void>;
  readonly watches: Watches;
  readonly repair?: Repair;
  readonly autoRelease?: AutoRelease;
  readonly requested: Requested;
  readonly intake: Intake;
  readonly asking: Effect.Effect<ReadonlySet<string>, E, R>;
  readonly sweepers: Effect.Effect<ReadonlyArray<Sweeper>, E, R>;
  readonly nudged?: Map<string, number>;
  readonly recover?: (runId: string) => Effect.Effect<void>;
  readonly slackPeers?: SlackPeerSync;
  readonly connectionHealth?: ConnectionHealthService;
}) => {
  const { env, herdr } = opts;
  const kept = new Set<string>();
  const workedOn = new Set<string>();
  const finishedTold = new Map<string, Reopened>();
  let lastBoard: SyncedBoard = { runs: [], views: [] };
  let hadAlerts = false;
  const newsLock = Semaphore.makeUnsafe(1);
  return Effect.flatMap(Effect.cachedWithTTL(liveHerds(herdr, env), SESSIONS_EVERY), (herds) =>
    Effect.all(
      [
        syncer(mergeWatch({ ...opts, board: opts.rows, moved: opts.boards })),
        Stream.runForEach(opts.boards, ({ runs, views }) =>
          Effect.gen(function* () {
            lastBoard = { runs, views };
            yield* (yield* Artefacts).pass(runs);
            for (const [run, done] of idleAgain(views, workedOn)) {
              finishedTold.set(run, done);
            }
            const alerts =
              opts.connectionHealth === undefined ? [] : yield* opts.connectionHealth.alerts;
            yield* newsLock.withPermits(1)(
              news(env, yield* herds, runs, views, finishedTold, alerts),
            );
            yield* keepDiffs(runs, kept);
          }).pipe(
            Effect.catchCause((cause) => Effect.logWarning("a side job's round failed", cause)),
          ),
        ),
        ...(opts.connectionHealth !== undefined
          ? [
              Stream.runForEach(opts.connectionHealth.changes, (alerts) => {
                if (!hadAlerts && alerts.length === 0) {
                  return Effect.void;
                }
                hadAlerts = alerts.length > 0;
                return newsLock
                  .withPermits(1)(
                    Effect.gen(function* () {
                      yield* news(
                        env,
                        yield* herds,
                        lastBoard.runs,
                        lastBoard.views,
                        finishedTold,
                        alerts,
                      );
                    }),
                  )
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("connection alert news round failed", cause),
                    ),
                  );
              }),
            ]
          : []),
        sweepEvery(env.stateDir, opts.sweepers),
        syncer(gitSync(opts.boards, opts.recover)),
        syncer(connectionSync(env, opts.slackPeers, opts.connectionHealth)),
        syncer(
          connectionRefresh(env, {
            slackPeers: opts.slackPeers,
            connectionHealth: opts.connectionHealth,
          }),
        ),
        ...(opts.connectionHealth !== undefined
          ? [
              syncer(
                connectionHealthMonitor(env, opts.connectionHealth, {
                  slackPeers: opts.slackPeers,
                }),
              ),
            ]
          : []),
        everyOnModules(
          BACKSTOP_EVERY,
          Effect.gen(function* () {
            const revisions = yield* ModuleRevisions;
            for (const dir of (yield* revisions.all).keys()) {
              yield* revisions.put(dir, yield* revisionOf(dir));
            }
          }),
        ),
        keepTerminals(env, herdr),
        managerTurns(env, herdr),
      ],
      { concurrency: "unbounded", discard: true },
    ),
  );
};
