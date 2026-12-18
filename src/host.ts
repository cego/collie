import { Artefacts } from "./artefacts";

import * as Reactivity from "effect/reactivity/Reactivity";
import * as Arr from "effect/Array";
import { branchMovement } from "./recovery";
import * as Str from "effect/String";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A signal handler decides a hand-over before the interrupt it races can end a check, so it reads synchronously.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { PlatformServices } from "./platform";
import {
  Clock,
  Config,
  Context,
  Data,
  Deferred,
  Ref,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  PubSub,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { Path } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcessSpawner } from "effect/process";
import { rpcServer } from "./rpc-server";
import { RunModel, runModelLayer } from "./run-model";
import { MAX_LIMIT, pageOf, pagesHistory, summaryOf } from "./run-list";
import { hostDatabase } from "./records";
import { StoreWrites, dataVersion, movedFactsLayer } from "./store-writes";
import * as SqlClient from "effect/sql/SqlClient";
import type { Records } from "./records";
import { RunRecords, runRecordsLayer } from "./run-records";
import { recordFlow } from "./record";
import { doorThread, engineEnd } from "./door";
import type { EngineEnd, Opened } from "./door";
import { costsPath, countCosts, countingSpawner, syncer } from "./costs";
import { profilerOf } from "./cpu-profile";
import { TurnScheduler } from "./turns";
import { Foreground, foregroundFileSystem, foregroundLayer, servedNow } from "./foreground";
import { tracingLayer } from "./tracing";
import * as Scheduler from "effect/Scheduler";
import { Steered, foundationLayer, registryLayer, Registry, runDir, evidenceDir } from "./engine";
import type { HostServices, Locate } from "./engine";
import { onSyncedRevisions } from "./module-revisions";
import { Branches, branchKey } from "./branches";
import { outputsOf } from "./run-record";
import type { CheckEvent } from "./run-record";
import { featuresOf } from "./run-features";
import { outcomeRecordsOf } from "./outcomes";
import { trialRecordsOf } from "./trial";
import { readUsage } from "./usage-ledger";
import { scrub } from "./redact";
import { readMetrics } from "./metrics";
import { readCards } from "./cards";
import { CheckProcesses, endAllWithin, hostCheckProcesses, runningChecks } from "./check-processes";
import { WorkSlice } from "./work-slice";
import type { CheckProcessesApi, Leftover, LeftoverEnd } from "./check-processes";
import { readDrift } from "./drift";
import { readIntent } from "./intent";
import { donePasses, markersOf, runningCheck, followLog } from "./checks";
import { configuredAgents } from "./agents";
import { memoryWaitOf, waitLine } from "./memory-wait";
import { machineShare, threadBudget } from "./cores";
import { hostLogger, rotateInPlace } from "./host-log";
import { handoffsDir, handoffsIn } from "./handoffs";
import { discover, searchPath } from "./discovery";
import { Usage, usageLayer } from "./usage";
import { HarnessCatalogues, catalogueLayer } from "./catalogue";
import { schedulesLayer } from "./schedules";
import { startedOf as processStarted } from "./processes";
import { once, readAudit, startedBy, whoActed, actorOf } from "./audit";
import { currentEnv, leaveLauncher } from "./env";
import { installation as installedRelease } from "./release";
import { Herdr } from "./herdr";
import { wakeManager } from "./manager-wake";
import { logPut } from "./manager-log";
import { offerLogEntry, takeForwarded } from "./manager-forward";
import { taskFlowOf } from "./board";
import { mrOf } from "./merges";
import type { MrPanels } from "./merges";
import { mrIdIn, projectHere, shell } from "./mr";
import { forgeHttpLayer } from "./forge/http";
import { mrIdProject, HostRefused, PROTOCOL } from "./board-model";
import type { Toasted } from "./board-model";
import { attachedLine, attachmentsDir, copyInto } from "./attachments";
import { keptByRevision, keptWhileSame } from "./publication";
import type { Wired } from "./publication";
import { markSeenSince } from "./seen";
import { readReplies } from "./replies";
import { deliveriesOf, overriddenRuns } from "./steering";
import { journalOf, proposalsOf, read as readProposals, voiceOf } from "./proposals";
import type { ProposalRecord, Asker } from "./proposals";
import { applyInverse } from "./run-actions";
import { VerifySpecSchema } from "./verify-spec";
import { everyRegistered, registeredNamed } from "./registry";
import { listTasks } from "./task";
import { isArchived, listProjects, projectGrants, readProject } from "./project";
import { LinearIndex } from "./linear-index";
import { nowIso } from "./time";
import { appendLog } from "./oversight";
import { decodeVerifying, VERIFYING, verifyingOf } from "./verify";
import { reason } from "./naming";
import { planOwnerOf, planSent } from "./plan-sent";
import { loadDefaults } from "./config";
import { coreSocket } from "./hc";
import { machineName, peersOf, startPeers } from "./peers";
import type { Peers } from "./peers";
import { RunLinkNotice, readRunLinks, recordRunLink } from "./run-links";
import type { SshMachine } from "./ssh-connection";
import type { Peer } from "./peers-model";
import { latest, readDispositions } from "./disposition";
import { readLaunches, runAgents } from "./launches";
import { factsOfView } from "./runs";
import type { RunFacts } from "./runs";
import { migrate } from "./store";
import { currentPid, ensureLockDir, releaseOwnLock, withLock } from "./lock";
import { stringifyJson } from "./json";
import { rotatingOutput } from "./syncers/output";
import { processesAgainAfter } from "./syncers/processes";

import {
  ACTED_KINDS,
  BUILD,
  HostRpcs,
  HostUnavailable,
  HostVersionMismatch,
  ProfileRpc,
  REPLIES_KEPT,
  RunPageAnswer,
  RunShown,
  ServedFrontDoorRpcs,
  ServedHostRpcs,
  ServedRpcs,
  SlowRpcs,
  atLeast,
  attachedAs,
  awaitingEvents,
  encodeRecord,
  fromText,
  handOverAskedOf,
  HandOverAsked,
  handedOverOf,
  HandedOverJson,
  healerBound,
  lockOf,
  logOf,
  managerBound,
  outputOf,
  pinOf,
  recordOf,
  saying,
  slowRpcsLayer,
  socketOf,
  stampIn,
  timingFirstValues,
  toText,
  voiceIn,
  voicing,
} from "./host-rpcs";
import type { Declared, Development, HostClient, SteerAsked } from "./host-rpcs";
import {
  SharedBoard,
  boardTableWrites,
  doorFeedLayer,
  factsOfRun,
  historyPage,
  questionsLayer,
  recordSources,
  refusingWatch,
  sharedBoardLayer,
  sideJobsLayer,
} from "./host-board";
import {
  connect,
  connectPeer,
  followVerify,
  frontDoor,
  herdOfHost,
  hostCommand,
  ownerOf,
  peerChannel,
  restartHost,
  restartSaid,
  stopGrace,
} from "./host-client";
import type { HostSeen } from "./host-client";
import { frontDoorContext, newsOwner } from "./host-handlers-context";
import { filesHandlers } from "./host-handlers-files";
import { proposalsHandlers } from "./host-handlers-proposals";
import { settingsHandlers } from "./host-handlers-settings";
import { steeringHandlers } from "./host-handlers-steering";
import { verifyHandlers } from "./host-handlers-verify";

export {
  ACTED_KINDS,
  BUILD,
  HostRpcs,
  HostUnavailable,
  HostVersionMismatch,
  ProfileRpc,
  RunPageAnswer,
  SlowRpcs,
  awaitingEvents,
  boardTableWrites,
  connect,
  connectPeer,
  followVerify,
  frontDoor,
  herdOfHost,
  newsOwner,
  outputOf,
  ownerOf,
  peerChannel,
  questionsLayer,
  refusingWatch,
  restartHost,
  restartSaid,
  sharedBoardLayer,
  slowRpcsLayer,
  socketOf,
  timingFirstValues,
};
export type { HostClient, HostSeen };

const handlers = (
  dir: string,
  installation: string,
  development: Development,
  declared: Declared,
  peers: Peers,
  hostStamp: string,
) =>
  ServedHostRpcs.toLayer(
    Effect.gen(function* () {
      const registry = yield* Registry;
      const bun = yield* Effect.context<PlatformServices | Records>();
      const pid = yield* currentPid;
      const { aliveNow, boards } = yield* SharedBoard;
      const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
      const epoch =
        model?.epoch ?? `${installation}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
      const sources = yield* recordSources({ panels: null });
      const recordingLinks = yield* Semaphore.make(1);
      const profile = yield* profilerOf(dir, (forMs) =>
        Effect.flatMap(Foreground, ({ wait }) => wait(Effect.sleep(forMs))),
      );
      const env = yield* currentEnv.pipe(Effect.orDie);
      const catalogue = (project: string) =>
        onSyncedRevisions(
          discover(
            searchPath({
              pluginRoot: env.pluginRoot,
              userDir: env.userDir,
              project,
            }),
          ),
        );

      const record = <A, E, R>(runId: string, read: Effect.Effect<A, E, R>) =>
        registry.view(runId).pipe(
          Effect.flatMap((view) => {
            const returned: Effect.Effect<A, E | HostRefused, R> =
              view === null ? Effect.fail(new HostRefused({ reason: `No Run "${runId}".` })) : read;
            return returned;
          }),
          Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        );
      const pages = keptByRevision(RunPageAnswer, REPLIES_KEPT);
      const shownKept = keptWhileSame(RunShown, REPLIES_KEPT);
      const builds = new WeakMap<Stream.Success<SharedBoard["Service"]["boards"]>, number>();
      const buildOf = (built: Stream.Success<SharedBoard["Service"]["boards"]>) => {
        const known = builds.get(built);
        if (known !== undefined) {
          return known;
        }
        builds.set(built, ++buildsSeen);
        return buildsSeen;
      };
      let buildsSeen = 0;
      return ServedHostRpcs.of({
        linkNotice: ({ notice, request }, { client }) =>
          Effect.gen(function* () {
            const actor = stampIn(declared, client);
            const sender = actor.from?.machine;
            const peer =
              sender === undefined
                ? undefined
                : Option.getOrUndefined(
                    Arr.findFirst(
                      yield* peersOf(dir),
                      (one) => one.installation === sender.installation,
                    ),
                  );
            if (peer === undefined || sender?.installation !== notice.machine.installation) {
              return yield* new HostRefused({
                reason: "only a paired Machine can send a Run link notice",
              });
            }
            if (notice.requestedBy.machine.installation !== installation) {
              return yield* new HostRefused({
                reason: "the requesting Run belongs to another Machine",
              });
            }
            if (
              notice.narratives !== undefined &&
              Arr.some(
                notice.narratives,
                (one) =>
                  one.address !== undefined &&
                  (one.address.installation !== notice.machine.installation ||
                    one.address.run !== notice.run),
              )
            ) {
              return yield* new HostRefused({
                reason: "a Run link can report only its own registered material",
              });
            }
            const runId = notice.requestedBy.run;
            if ((yield* registry.view(runId)) === null) {
              return yield* new HostRefused({ reason: `No Run "${runId}".` });
            }
            const launch = Option.getOrUndefined(
              Arr.findLast(
                yield* readLaunches(runId),
                (one) => one.agent === notice.requestedBy.agent,
              ),
            );
            if (launch === undefined) {
              return yield* new HostRefused({
                reason: "the requesting agent was not launched by that Run",
              });
            }
            return yield* recordingLinks.withPermits(1)(
              once(
                runDir(dir, runId),
                {
                  operation: "run-link",
                  request,
                  ...actor,
                  asked: yield* Schema.encodeEffect(RunLinkNotice)(notice).pipe(Effect.orDie),
                  result: Schema.Boolean,
                },
                Effect.gen(function* () {
                  const prior = Option.getOrUndefined(
                    Arr.findFirst(
                      yield* readRunLinks(runDir(dir, runId)),
                      (one) =>
                        one.run === notice.run &&
                        one.machine.installation === notice.machine.installation,
                    ),
                  );
                  yield* recordRunLink(runDir(dir, runId), {
                    ...notice,
                    machine: { ...notice.machine, name: peer.name },
                    step: prior?.step ?? launch.step?.step ?? null,
                  }).pipe(Effect.orDie);
                  const catalogue = yield* Artefacts;
                  const parent = yield* registry.view(runId);
                  if (parent !== null) {
                    yield* catalogue.prepareReports(factsOfView(dir, parent));
                  }
                  return true;
                }),
              ),
            );
          }).pipe(Effect.provideContext(bun)),
        managerGrants: ({ project }, { client }) =>
          Effect.gen(function* () {
            const sender = stampIn(declared, client).from?.machine;
            const paired =
              sender !== undefined &&
              Arr.some(yield* peersOf(dir), (one) => one.installation === sender.installation);
            if (!paired) {
              return yield* new HostRefused({
                reason: "only a paired Machine can ask a Project's grants",
              });
            }
            return projectGrants(yield* readProject(project));
          }).pipe(Effect.provideContext(bun)),
        managerNews: ({ project, items }, { client }) =>
          Effect.gen(function* () {
            const sender = stampIn(declared, client).from?.machine;
            const paired =
              sender !== undefined &&
              Arr.some(yield* peersOf(dir), (one) => one.installation === sender.installation);
            if (!paired) {
              return yield* new HostRefused({
                reason: "only a paired Machine can send a Project's News",
              });
            }
            const record = yield* readProject(project);
            if (record === null || isArchived(record)) {
              return 0;
            }
            const added = yield* takeForwarded(dir, sender.installation, project, items).pipe(
              Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            );
            if (added > 0) {
              yield* Effect.forkDetach(wakeManager({ ...env, stateDir: dir }, project, "news"));
            }
            return added;
          }).pipe(Effect.provideContext(bun)),
        managerLog: ({ project, request, entry }, { client }) =>
          Effect.gen(function* () {
            const sender = stampIn(declared, client).from?.machine;
            const paired =
              sender !== undefined &&
              Arr.some(yield* peersOf(dir), (one) => one.installation === sender.installation);
            if (!paired) {
              return yield* new HostRefused({
                reason: "only a paired Machine can add to a Project's Manager log",
              });
            }
            if ((yield* readProject(project)) === null) {
              return false;
            }
            yield* logPut(project, `${sender.installation}:${request}`, entry);
            return true;
          }).pipe(Effect.provideContext(bun)),
        managerInverse: ({ action, request, expect, by }, { client }) =>
          Effect.gen(function* () {
            const stamp = stampIn(declared, client);
            const sender = stamp.from?.machine;
            if (
              sender === undefined ||
              !Arr.some(yield* peersOf(dir), (one) => one.installation === sender.installation)
            ) {
              return yield* new HostRefused({
                reason: "only a paired Machine can undo a Manager's act here",
              });
            }
            const asker: Asker =
              by === undefined
                ? {
                    origin: stamp.origin,
                    ...voiceIn(declared, client),
                    ...(stamp.from !== undefined && { from: stamp.from }),
                  }
                : {
                    origin: by.frontDoor,
                    ...voiceOf(by),
                    ...(by.from !== undefined && { from: by.from }),
                  };
            return yield* applyInverse({ ...env, stateDir: dir, hostStamp }, action, expect, {
              ...asker,
              requestId: request,
            }).pipe(
              Effect.catch((cause) =>
                Effect.succeed({ state: "failed" as const, note: reason(cause) }),
              ),
            );
          }).pipe(Effect.provideContext(bun)),
        identity: () =>
          Effect.succeed({
            build: BUILD,
            pid,
            dir,
            root: env.pluginRoot,
            ...development,
            protocol: PROTOCOL,
            installation,
            faces: true,
          }),
        load: ({ entry }) =>
          registry.load(entry).pipe(
            Effect.map((loaded) => ({
              id: loaded.id,
              registration: loaded.name,
              title: loaded.title,
            })),
          ),
        registrations: () => registry.registrations,
        discover: ({ project }) =>
          catalogue(project).pipe(
            Effect.map((found) => ({
              // WARNING: Without the revision: the host decides a reload itself, not the caller.
              entries: Arr.map(
                found.entries,
                ({ id, title, description, layer, path, inputs, outcome }) => ({
                  id,
                  title,
                  description,
                  layer,
                  path,
                  inputs,
                  outcome,
                }),
              ),
              problems: found.problems,
            })),
          ),
        status: ({ runId }) => registry.status(runId),
        run: ({ runId }) => registry.view(runId),
        runHead: ({ runId }) =>
          registry.view(runId).pipe(
            Effect.flatMap((view) => (view === null ? Effect.succeed(null) : pinOf(view.cwd))),
            Effect.provideContext(bun),
          ),
        runWork: ({ runId }) =>
          Effect.gen(function* () {
            const view = yield* registry.view(runId);
            if (view === null) {
              return null;
            }
            const ref = mrOf(factsOfView(dir, view));
            const mr = ref === null ? null : yield* mrIdIn(ref, view.cwd, shell);
            const rawRepo = mr === null ? yield* projectHere(view.cwd, shell) : mrIdProject(mr);
            return {
              run: runId,
              task: view.task,
              work: {
                mr,
                branch: view.branch,
                repository: rawRepo === null ? null : Str.toLowerCase(rawRepo),
              },
            };
          }).pipe(Effect.provideContext(bun)),
        runMetrics: ({ runId }) => record(runId, readMetrics(evidenceDir(dir, runId))),
        runFeatures: ({ runId }) => record(runId, featuresOf(runId)),
        runCards: ({ runId }) => record(runId, readCards(runDir(dir, runId))),
        runDrift: ({ runId }) => record(runId, readDrift(runDir(dir, runId))),
        runIntent: ({ runId }) => record(runId, readIntent(runDir(dir, runId))),
        runDispositions: ({ runId }) => record(runId, readDispositions(runDir(dir, runId))),
        runOutcomes: ({ runId }) => record(runId, outcomeRecordsOf(dir, runId)),
        runTrial: ({ runId }) =>
          record(
            runId,
            registry.view(runId).pipe(
              Effect.flatMap((view) =>
                Effect.gen(function* () {
                  const ref = view === null ? null : mrOf(factsOfView(dir, view));
                  const id =
                    view === null || ref === null
                      ? null
                      : yield* mrIdIn(ref, view.cwd, shell).pipe(Effect.provideContext(bun));
                  return yield* trialRecordsOf(dir, runId, ref === null ? null : (id ?? ref));
                }),
              ),
            ),
          ),
        runUsage: ({ runId }) => record(runId, readUsage(evidenceDir(dir, runId))),
        runOutputs: ({ runId }) => record(runId, outputsOf(dir, runId)),
        runChecks: ({ runId }) =>
          Effect.gen(function* () {
            const runs = Arr.map(yield* registry.scoped({ _tag: "live" }), (view) =>
              factsOfView(dir, view),
            );
            const run = yield* factsOfRun(registry, dir, runId);
            if (run === undefined) {
              return yield* new HostRefused({ reason: `No Run "${runId}".` });
            }
            return {
              running: yield* runningCheck(
                run,
                runs,
                yield* markersOf(),
                yield* Clock.currentTimeMillis,
              ),
              done: yield* donePasses(run),
            };
          }),
        checkLog: ({ runId }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const runs = Arr.map(yield* registry.scoped({ _tag: "live" }), (view) =>
                factsOfView(dir, view),
              );
              const run = yield* factsOfRun(registry, dir, runId);
              if (run === undefined) {
                return yield* new HostRefused({ reason: `No Run "${runId}".` });
              }
              const running = yield* runningCheck(
                run,
                runs,
                yield* markersOf(),
                yield* Clock.currentTimeMillis,
              );
              if (running?.log == null) {
                return Stream.make({ _tag: "Ended" as const, check: null });
              }
              return Stream.callback<typeof CheckEvent.Type>((emit) =>
                Effect.gen(function* () {
                  yield* Queue.offer(emit, {
                    _tag: "Output",
                    text: `${running.sentence}\n`,
                  });
                  const ended = yield* followLog(run, running.log!, (text) =>
                    Queue.offer(emit, { _tag: "Output", text }).pipe(Effect.orDie),
                  );
                  yield* Queue.offer(emit, { _tag: "Ended", check: ended });
                  yield* Queue.end(emit);
                }).pipe(Effect.provideContext(bun)),
              );
            }),
          ),
        deliveries: ({ runId }) =>
          Effect.gen(function* () {
            if ((yield* registry.view(runId)) === null) {
              return null;
            }
            return yield* deliveriesOf(runId);
          }),
        overridden: () => Effect.map(overriddenRuns, (runs) => [...runs]),
        tasks: () => listTasks,
        projects: () => listProjects,
        linearClaim: ({ workspace }) => LinearIndex.use((index) => index.authority(workspace)),
        // WARNING: only the Machine that decides for a workspace admits, so a peer that knows less is told who does.
        linearAdmit: (asked) =>
          LinearIndex.use((index) =>
            Effect.flatMap(index.authority(asked.workspace), (decides) =>
              decides !== null && decides.installation !== installation
                ? Effect.fail(
                    new HostRefused({
                      reason: `pending: ${decides.installation} decides for this Linear workspace`,
                    }),
                  )
                : index.admit(asked),
            ),
          ),
        registered: () => everyRegistered,
        launches: ({ run }) => readLaunches(run),
        proposals: ({ herd }) => readProposals(herd),
        runProposals: ({ run }) => proposalsOf(run),
        proposal: ({ id }) =>
          journalOf(id).pipe(
            Effect.flatMap((journal) =>
              journal === null ? Effect.succeed([]) : readProposals(journal),
            ),
            Effect.map(
              (lines) =>
                Option.getOrUndefined(
                  Arr.findFirst(
                    lines,
                    (line): line is ProposalRecord => line.kind === "proposal" && line.id === id,
                  ),
                ) ?? null,
            ),
          ),
        runs: (asked) => registry.scoped(asked),
        runPage: (asked) =>
          Effect.gen(function* () {
            const built = yield* Stream.runHead(boards);
            // WARNING: a listing asks git nothing; it reads the git syncer's rows.
            const branches = yield* Branches.use((rows) => rows.all).pipe(
              Effect.provideContext(bun),
            );
            const revision =
              model === undefined
                ? null
                : `${model.latest()}:${Option.match(built, { onNone: () => 0, onSome: buildOf })}:${Arr.join(
                    Arr.map([...branches], ([key, row]) => `${key}=${row.head}`),
                    "\n",
                  )}`;
            return yield* pages(
              stringifyJson(asked),
              revision,
              Effect.gen(function* () {
                const live = Option.match(built, {
                  onNone: () => [],
                  onSome: (one) => one.runs(),
                });
                const cards = Option.match(built, {
                  onNone: () => [],
                  onSome: (one) => one.views,
                });
                const marked = (facts: RunFacts) => ({
                  facts,
                  revision: model?.inputsAt([facts.id]) ?? 0,
                });
                const inTask = (facts: RunFacts) =>
                  asked.task === null || facts.task === asked.task;
                // WARNING: With no Run model nothing says what moved, so every Run is marked as moved.
                const filters = {
                  ...asked,
                  since: model === undefined ? null : asked.since,
                  limit: asked.limit ?? MAX_LIMIT,
                };
                const { page, omitted } = pagesHistory(asked)
                  ? yield* historyPage(filters, (view) => marked(factsOfView(dir, view)))
                  : pageOf(Arr.map(Arr.filter(live, inTask), marked), filters);
                const ids = [
                  ...Arr.map(live, (run) => run.id),
                  ...Arr.map(page, ({ facts }) => facts.id),
                ];
                const cardOf = (run: string) =>
                  Option.getOrUndefined(Arr.findFirst(cards, (card) => card.runs.includes(run)));
                const runs = Arr.map(page, ({ facts }) =>
                  summaryOf(
                    facts,
                    cardOf(facts.id),
                    facts.branch === null
                      ? null
                      : (branches.get(branchKey(facts.cwd, facts.branch))?.head ?? null),
                  ),
                );
                const views = asked.full
                  ? yield* Effect.map(
                      registry.scoped({
                        _tag: "runs",
                        runs: Arr.map(page, ({ facts }) => facts.id),
                      }),
                      (read) => {
                        const byId = new Map(Arr.map(read, (view) => [view.runId, view]));
                        return Arr.flatMap(page, ({ facts }) => {
                          const view = byId.get(facts.id);
                          return view === undefined ? [] : [view];
                        });
                      },
                    )
                  : null;
                return {
                  epoch,
                  cursor: model?.inputsAt(ids) ?? 0,
                  runs,
                  views,
                  omitted,
                };
              }),
            );
          }),
        watch: ({ runId }) => registry.watch(runId),
        recover: () => registry.recover,
        shown: ({ runId }) =>
          Effect.gen(function* () {
            const view = yield* registry.view(runId);
            if (view === null) {
              const none: Wired = { wire: "null" };
              return none;
            }
            const related = yield* registry.scoped({
              _tag: "related",
              run: runId,
            });
            const hosted = yield* Effect.context<HostServices>();
            return shownKept(runId, {
              view,
              children: Arr.filter(related, (one) => one.parent === runId),
              branchProgress: yield* branchMovement({
                cwd: view.cwd,
                dir: runDir(dir, runId),
                branch: view.branch,
                state: view.status.status === "complete" ? "succeeded" : view.status.status,
              }),
              agents: yield* runAgents(runId),
              disposition: latest(
                yield* readDispositions(runDir(dir, runId)).pipe(Effect.orElseSucceed(() => [])),
              ),
              startedBy: startedBy(
                yield* readAudit(runDir(dir, runId)).pipe(Effect.orElseSucceed(() => [])),
                { id: runId, parent: view.parent },
              ),
              handoffs: Arr.map(yield* handoffsIn(runDir(dir, runId)), (file) => ({
                path: `${handoffsDir(runDir(dir, runId))}/${file.name}`,
                bytes: file.bytes,
              })),
              replies: yield* readReplies(runDir(dir, runId)).pipe(Effect.orElseSucceed(() => [])),
              memory: yield* Effect.map(memoryWaitOf(runId), (wait) =>
                wait === null ? null : waitLine(wait),
              ),
              flow:
                sources !== undefined
                  ? yield* recordFlow({ ...sources, alive: aliveNow }, runId).pipe(
                      Effect.orElseSucceed(() => null),
                    )
                  : yield* taskFlowOf(
                      {
                        env,
                        runs: Arr.map(related, (one) => factsOfView(env.stateDir, one)),
                        alive: yield* aliveNow,
                        offers: (id) =>
                          registry.offers(id).pipe(
                            Effect.provideContext(hosted),
                            Effect.orElseSucceed(() => []),
                          ),
                      },
                      runId,
                    ).pipe(Effect.orElseSucceed(() => null)),
            });
          }).pipe(Effect.provideContext(bun)),
        invite: (asked) =>
          peers.invite({
            installation: asked.for,
            name: asked.name,
            address: asked.address,
          }),
        pair: ({ peer }) => peers.add(peer),
        forget: (_, { client }) => {
          const machine = stampIn(declared, client).from?.machine;
          return machine === undefined
            ? Effect.fail(
                new HostRefused({
                  reason: "only a paired Machine's link can forget it",
                }),
              )
            : peers.forget(machine.installation);
        },
        peers: () => peers.list,
        profile: (asked) => profile(asked).pipe(Effect.provideContext(bun)),
        wake: ({ machine }) => peers.wake(machine),
        unpair: ({ machine }) => peers.unpair(machine),
        agentRun: ({ agent }) =>
          registeredNamed([agent]).pipe(
            Effect.map((entries) => entries.at(-1)?.runId ?? null),
            Effect.orElseSucceed(() => null),
            Effect.provideContext(bun),
          ),
        grant: ({ runId, name, command, request }, { client }) =>
          once(
            runDir(dir, runId),
            {
              operation: "grant",
              request,
              ...stampIn(declared, client),
              asked: { name, command: fromText(toText(command)) },
              result: Schema.Array(VerifySpecSchema),
            },
            registry.grant({ runId, name, command }),
          ).pipe(Effect.provideContext(bun)),
        steer: (
          { runId, text: given, request, to, operation, agent, mode, attachments, step, plan },
          { client },
        ) => {
          const { text, removed } = scrub(given);
          const into = attachmentsDir(runDir(dir, runId));
          const actor = {
            ...stampIn(declared, client),
            ...voiceIn(declared, client),
          };
          const known =
            (attachments ?? []).length === 0
              ? Str.trim(text) === ""
                ? Effect.fail(
                    new HostRefused({
                      reason: "The message is empty, so there is nothing to send.",
                    }),
                  )
                : Effect.void
              : Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(runDir(dir, runId))).pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.flatMap((exists) =>
                    exists && !/[/\\]/.test(runId) && runId !== ".." && runId !== "."
                      ? Effect.void
                      : Effect.fail(
                          new HostRefused({
                            reason: `There is no Run ${runId} here.`,
                          }),
                        ),
                  ),
                );
          return known.pipe(
            Effect.andThen(attachedAs(into, attachments)),
            Effect.flatMap((attached) => {
              const asked: SteerAsked = {
                text,
                operation: operation ?? null,
                agent: agent ?? null,
                mode: mode ?? null,
              };
              if (attached !== undefined) {
                asked.attachments = attached;
              }
              // WARNING: Set only where given, so a request recorded before `to` existed still matches.
              if (to !== undefined) {
                asked.to = to;
              }
              if (step !== undefined) {
                asked.step = step;
              }
              return once(
                runDir(dir, runId),
                {
                  operation: "deliver",
                  request,
                  ...stampIn(declared, client),
                  asked,
                  result: Steered,
                },
                copyInto(into, attachments ?? []).pipe(
                  Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
                  Effect.map((copied) =>
                    Arr.join(
                      Arr.filter(
                        [text, ...Arr.map(copied, (one) => attachedLine(`${into}/${one.name}`))],
                        (line) => line !== "",
                      ),
                      "\n",
                    ),
                  ),
                  Effect.flatMap((told) => {
                    const steered = registry.steer({
                      runId,
                      text: told,
                      request,
                      to,
                      operation,
                      agent,
                      mode,
                      actor,
                      step,
                    });
                    return plan === true
                      ? Effect.gen(function* () {
                          const view = yield* registry.view(runId);
                          if (view === null) {
                            return yield* steered;
                          }
                          const owner = yield* planOwnerOf(factsOfView(dir, view), (id) =>
                            registry
                              .view(id)
                              .pipe(
                                Effect.map((one) => (one === null ? null : factsOfView(dir, one))),
                              ),
                          );
                          return yield* planSent(
                            owner,
                            {
                              name: whoActed(actorOf(actor, request)),
                              origin: actor.origin,
                            },
                            steered,
                          );
                        })
                      : steered;
                  }),
                  Effect.map(saying(removed)),
                ),
              );
            }),
            Effect.provideContext(bun),
          );
        },
      });
    }).pipe(
      Effect.map(voicing(declared)),
      Effect.map(timingFirstValues),
      Effect.flatMap(healerBound(declared, dir)),
      Effect.flatMap(managerBound(declared, dir)),
    ),
  );

export const frontDoorHandlers = (
  dir: string,
  installation: string,
  development: Development,
  panels: MrPanels,
  declared: Declared,
  stamp: string,
  toasted: PubSub.PubSub<Toasted>,
  reconnects: Effect.Effect<number>,
  userDirMoved: Effect.Effect<void>,
) =>
  ServedFrontDoorRpcs.toLayer(
    Effect.gen(function* () {
      const ctx = yield* frontDoorContext(
        dir,
        installation,
        development,
        panels,
        declared,
        stamp,
        toasted,
        reconnects,
        userDirMoved,
      );
      return ServedFrontDoorRpcs.of({
        ...proposalsHandlers(ctx),
        ...steeringHandlers(ctx),
        ...settingsHandlers(ctx),
        ...verifyHandlers(ctx),
        ...filesHandlers(ctx),
      });
    }).pipe(
      Effect.map(voicing(declared)),
      Effect.map(timingFirstValues),
      Effect.flatMap(healerBound(declared, dir)),
      Effect.flatMap(managerBound(declared, dir)),
    ),
  );

const installationOf = Effect.fn("Host.installationOf")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${dir}/installation`;
  const known = Str.trim(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")));
  if (known !== "") {
    return known;
  }
  const made = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  // WARNING: Renamed into place, so a host that dies mid-write leaves no half an id.
  yield* fs.writeFileString(`${file}.new`, `${made}\n`);
  yield* fs.rename(`${file}.new`, file);
  return made;
});

export const onLeftoversRun =
  (dir: string) => (leftover: Leftover, outcome: LeftoverEnd, line: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const marker = yield* verifyingOf(leftover.run);
      if (
        outcome !== "still running" &&
        marker !== null &&
        marker.name === leftover.name &&
        (leftover.pass === null || marker.pass === leftover.pass)
      ) {
        yield* RunRecords.use((records) => records.setControl(VERIFYING, leftover.run, null));
      }
      const at = runDir(dir, leftover.run);
      if (!(yield* fs.exists(at).pipe(Effect.orElseSucceed(() => false)))) {
        return;
      }
      yield* appendLog(at, line).pipe(Effect.ignore);
    });

// WARNING: a crash, forced exit or unclaimed handover can leave VERIFYING after RUNNING_CHECK is gone.
const endStaleVerifying = Effect.gen(function* () {
  const active = new Set(Arr.map(yield* runningChecks, (one) => one.run));
  for (const row of yield* RunRecords.use((records) => records.everyControl(VERIFYING))) {
    const marker = decodeVerifying(row.data);
    if (marker?.pass === "ci" || !active.has(row.run)) {
      yield* RunRecords.use((records) => records.setControl(VERIFYING, row.run, null));
    }
  }
});

export const writerLayer = (dir: string) =>
  Layer.effectDiscard(migrate(dir)).pipe(
    Layer.provideMerge(Layer.orDie(hostDatabase(dir))),
    Layer.provideMerge(Reactivity.layer),
  );

export const hostChecks = (
  options: Parameters<typeof hostCheckProcesses>[0],
  writer: Context.Context<SqlClient.SqlClient | Reactivity.Reactivity>,
  told: StoreWrites["Service"],
) =>
  Effect.gen(function* () {
    const records = yield* Layer.build(runRecordsLayer);
    const checks = yield* hostCheckProcesses(options).pipe(Effect.provideContext(records));
    yield* endStaleVerifying.pipe(Effect.provideContext(records));
    return checks;
  }).pipe(Effect.provideContext(writer), Effect.provideService(StoreWrites, told));

export const hostFoundation = (
  options: Omit<Parameters<typeof foundationLayer>[0], "writer">,
  writer: Context.Context<SqlClient.SqlClient | Reactivity.Reactivity>,
  checks: CheckProcessesApi,
) =>
  foundationLayer({ ...options, writer }).pipe(
    Layer.provideMerge(Layer.succeed(CheckProcesses, checks)),
  );

const checkThreads = Effect.gen(function* () {
  const env = yield* currentEnv.pipe(Effect.option);
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const threads: (held: number | null) => Effect.Effect<number | null> = (held) =>
    Option.isNone(env)
      ? Effect.succeed(null)
      : machineShare(env.value).pipe(
          Effect.map((share) => (held === null ? share.budget : threadBudget(share.cores, held))),
          Effect.provideContext(services),
        );
  return { threads };
});

// WARNING: Losing the lock is not a failure: a host is already here, which is what the caller wanted.
export const serve: (
  named: string,
) => Effect.Effect<void, never, PlatformServices | Scope.Scope> = (named) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(named, { recursive: true });
    // WARNING: Resolved before the chdir below moves where a relative path points.
    const dir = yield* fs.realPath(named);
    yield* Effect.sync(() => {
      process.chdir(dir);
      leaveLauncher();
    });
    yield* (yield* WorkSlice).enter(process.pid);
    const lock = lockOf(dir);
    yield* ensureLockDir(lock);
    const outer = yield* Scope.Scope;
    // WARNING: withLock breaks a dead holder's claim before its last attempt, so nothing is left for a human to clear.
    return yield* withLock(
      lock,
      Effect.void,
      Effect.gen(function* () {
        // WARNING: No process can carry an id this host has yet to make.
        const fresh = !(yield* fs.exists(`${dir}/installation`));
        yield* countCosts;
        const installation = yield* installationOf(dir);
        yield* markSeenSince(dir, yield* nowIso);
        const handedOver = yield* fs
          .readFileString(handedOverOf(dir))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HandedOverJson)), Effect.option);
        yield* fs.remove(handedOverOf(dir), { force: true }).pipe(Effect.ignore);
        // WARNING: migrated before the door reads it, and the only connection that writes it.
        const writer = yield* Layer.build(writerLayer(dir));
        // WARNING: A config that cannot be read leaves the model on, its default.
        const modelled = yield* currentEnv.pipe(
          Effect.flatMap((env) => loadDefaults(env.userDir)),
          Effect.map((defaults) => defaults.runModel),
          Effect.orElseSucceed(() => true),
        );
        if (!modelled) {
          yield* Effect.logInfo(
            "the Run model is off: the board is read from disk on every change",
          );
        }
        const { port, gone } = yield* doorThread;
        const door = yield* engineEnd(port, ServedRpcs);
        const counter = new SharedArrayBuffer(4);
        const version = new SharedArrayBuffer(4);
        const epoch = `${installation}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
        const link = door.link(counter, epoch, version);
        yield* dataVersion(Context.get(writer, SqlClient.SqlClient), link.published);
        const model = modelled
          ? yield* Layer.build(runModelLayer(dir, installation, link))
          : undefined;
        const checks = yield* hostChecks(
          {
            dir,
            installation,
            onRun: onLeftoversRun(dir),
            sweep: false,
            supervisor: yield* hostCommand,
            threads: (yield* checkThreads).threads,
            // WARNING: Only a host of the build it was handed to takes the checks over.
            ...(Option.isSome(handedOver) &&
              handedOver.value.build === BUILD && {
                handedOver: handedOver.value,
              }),
          },
          writer,
          model === undefined ? () => undefined : Context.get(model, StoreWrites),
        );
        const sweep = fresh
          ? Effect.void
          : checks.left.pipe(
              Effect.flatMap((left) =>
                Effect.forEach(left, checks.endLeftover, {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ),
            );
        const stop = yield* boundedStop(dir, lock, checks).pipe(Scope.provide(outer));
        yield* Effect.logInfo(`collie ${BUILD} host started, pid ${process.pid}`);
        yield* Effect.forkScoped(rotatingOutput(rotateInPlace(outputOf(dir))));
        yield* Effect.raceAll([
          model === undefined
            ? own(dir, checks, sweep, door, undefined, writer)
            : own(dir, checks, sweep, door, { counter, version, epoch, installation }, writer).pipe(
                Effect.provideContext(model),
              ),
          orphaned(dir).pipe(Effect.flatMap(stop)),
          gone.pipe(Effect.flatMap(() => stop(StopReason.DoorGone()))),
        ]);
      }).pipe(
        // WARNING: Closed inside the lock: a successor that takes it must find this host's socket gone.
        Effect.scoped,
        Effect.provide(Logger.layer([hostLogger(logOf(dir))], { mergeWithExisting: true })),
      ),
      0,
    );
  }).pipe(
    Effect.orDie,
    Effect.provideService(Scheduler.Scheduler, new TurnScheduler(servedNow)),
    Effect.updateService(FileSystem.FileSystem, foregroundFileSystem),
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
    refusingWatch,
    Effect.provide(Layer.merge(tracingLayer(BUILD, named), foregroundLayer)),
  );

const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const;
// WARNING: Long enough for the log's next flush, which an exit does not wait for.
const logFlush = Config.Duration("COLLIE_HOST_LOG_FLUSH").pipe(
  Config.withDefault(Duration.millis(200)),
  Effect.orDie,
);

type StopReason = Data.TaggedEnum<{
  Asked: Record<never, never>;
  LockGone: Record<never, never>;
  WatchedGone: Record<never, never>;
  DoorGone: Record<never, never>;
}>;
const StopReason = Data.taggedEnum<StopReason>();
const stopSaid = StopReason.$match({
  Asked: () => "asked to stop",
  LockGone: () => "its lock is gone; stopping",
  WatchedGone: () => "the process it watches has exited; stopping",
  DoorGone: () => "its door has stopped; stopping",
});

const boundedStop = (dir: string, lock: string, checks: CheckProcessesApi) =>
  Effect.gen(function* () {
    const grace = yield* stopGrace;
    const flush = yield* logFlush;
    const stopping = yield* Deferred.make<StopReason>();
    const host = {
      pid: process.pid,
      started: (yield* processStarted(process.pid)) ?? "",
    };
    const context = yield* Effect.context<never>();
    let handed: {
      readonly build: string;
      readonly checks: ReadonlyArray<string>;
    } | null = null;
    // WARNING: In the outer scope, which closes only once the shutdown it bounds has finished.
    yield* Deferred.await(stopping).pipe(
      Effect.flatMap((why) => Effect.logInfo(stopSaid(why))),
      Effect.andThen(
        Effect.suspend(() =>
          handed === null
            ? Effect.void
            : Effect.logInfo(
                `handed ${handed.checks.length} check(s) over to collie ${handed.build}`,
              ),
        ),
      ),
      Effect.andThen(
        endAllWithin(checks, grace, (ended) =>
          Effect.forEach(
            ended,
            (check) => Effect.logInfo(`ended check ${check.name} of ${check.run}`),
            { discard: true },
          ),
        ),
      ),
      Effect.andThen(Effect.logWarning(`still stopping after ${Duration.format(grace)}; exiting`)),
      Effect.andThen(Effect.sleep(flush)),
      // WARNING: Released here, rather than left for the next host to judge stale.
      Effect.andThen(releaseOwnLock(lock)),
      Effect.catch((failed) =>
        Effect.fail(failed).pipe(
          Effect.ignore({ log: "Unhandled" }),
          Effect.andThen(Effect.sleep(flush)),
        ),
      ),
      Effect.andThen(Effect.sync(() => process.exit(1))),
      Effect.forkScoped,
    );
    const signalled = () => {
      // WARNING: Decided and persisted synchronously as the signal lands, before scope close or host.lock release.
      const asked = handOverAsked(dir);
      if (asked !== null && asked.pid === process.pid && atLeast(asked.build, BUILD)) {
        handed = {
          build: asked.build,
          checks: Effect.runSyncWith(context)(checks.handOver),
        };
        writeHandedOverSync(dir, { ...handed, host });
      }
      Deferred.doneUnsafe(stopping, Effect.succeed(StopReason.Asked()));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        for (const signal of STOP_SIGNALS) {
          process.prependOnceListener(signal, signalled);
        }
      }),
      () =>
        Effect.sync(() => {
          for (const signal of STOP_SIGNALS) {
            process.off(signal, signalled);
          }
        }),
    );
    return (why: StopReason) => Deferred.succeed(stopping, why).pipe(Effect.asVoid);
  });

// WARNING: Read and removed at once: a signal handler must not wait.
const handOverAsked = (dir: string) => {
  try {
    const text = readFileSync(handOverAskedOf(dir), "utf8");
    rmSync(handOverAskedOf(dir), { force: true });
    return Option.getOrNull(Schema.decodeOption(HandOverAsked)(text));
  } catch {
    return null;
  }
};

// WARNING: Written synchronously in the signal handler so host.handed-over always exists before host.lock is released.
const writeHandedOverSync = (dir: string, payload: Schema.Schema.Type<typeof HandedOverJson>) => {
  try {
    const encoded = Schema.encodeResult(HandedOverJson)(payload);
    if (encoded._tag === "Success") {
      writeFileSync(`${handedOverOf(dir)}.new`, encoded.success);
      renameSync(`${handedOverOf(dir)}.new`, handedOverOf(dir));
    }
  } catch {
    return;
  }
};

// WARNING: Judged by the lock, not the directory: a host still starting recreates the directory.
const orphaned = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const watched = yield* Config.option(Config.Int("COLLIE_HOST_WATCH_PID")).pipe(
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (;;) {
      yield* processesAgainAfter("1 second");
      if (!(yield* fs.exists(lockOf(dir)).pipe(Effect.orElseSucceed(() => true)))) {
        return StopReason.LockGone();
      }
      if (Option.isSome(watched) && !alive(watched.value)) {
        return StopReason.WatchedGone();
      }
    }
  });

const locateIn: (install: { readonly pluginRoot: string; readonly userDir: string }) => Locate =
  (install) =>
  ({ project, id }) =>
    discover(searchPath({ ...install, project })).pipe(
      Effect.flatMap((found) => {
        const entry = Option.getOrUndefined(Arr.findFirst(found.entries, (one) => one.id === id));
        if (entry !== undefined) {
          return Effect.succeed({
            entry: entry.path,
            revision: entry.revision,
          });
        }
        const problem = Option.getOrUndefined(
          Arr.findFirst(found.problems, (one) => one.id === id),
        );
        return new HostRefused({
          reason:
            problem === undefined
              ? `no workflow "${id}" is saved for ${project}`
              : `${problem.path}: ${problem.message}`,
        });
      }),
    );

const isCrashPoint = Schema.is(
  Schema.Literals([
    "admitted",
    "executed",
    "answered",
    "reported",
    "recovery-park-cleared",
    "recovery-entered",
  ]),
);

const crashPoint = Config.option(Config.String("COLLIE_HOST_CRASH_AT")).pipe(
  Effect.map((set) => Option.filter(set, isCrashPoint).pipe(Option.getOrUndefined)),
  Effect.orDie,
);

const scheduleSeconds = Config.option(Config.String("COLLIE_HOST_SCHEDULE_SECONDS")).pipe(
  Effect.map((set) => Option.getOrUndefined(set) === "1"),
  Effect.orDie,
);

const supersedeGraceMs = Config.option(Config.Int("COLLIE_HOST_SUPERSEDE_GRACE_MS")).pipe(
  Effect.map(Option.getOrUndefined),
  Effect.orDie,
);

const own = (
  dir: string,
  checks: CheckProcessesApi,
  onceAnswering: Effect.Effect<void>,
  door: EngineEnd,
  model: Opened["model"],
  writer: Context.Context<SqlClient.SqlClient | Reactivity.Reactivity>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const env = yield* currentEnv.pipe(Effect.orDie);
    const crashAt = yield* crashPoint;
    const graceMs = yield* supersedeGraceMs;
    const seconds = yield* scheduleSeconds;
    const bun = yield* Effect.context<PlatformServices>();
    const runModel = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
    const herdr = new Herdr(env);
    // WARNING: Under the lock, so the socket file is a dead host's: a unix socket cannot bind while its file exists.
    yield* fs.remove(socketOf(dir), { force: true }).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() => fs.remove(socketOf(dir), { force: true }).pipe(Effect.ignore));
    const pid = yield* currentPid;
    const started = yield* processStarted(pid);
    const record = (herd: string | null) =>
      fs.writeFileString(
        recordOf(dir),
        encodeRecord({
          pid,
          build: BUILD,
          root: env.pluginRoot,
          herd,
          started,
        }),
      );
    const herdSocket = yield* coreSocket(env.raw);
    yield* record(herdSocket).pipe(Effect.orDie);
    const installation = yield* installationOf(dir).pipe(Effect.orDie);
    const installed = yield* installedRelease(env.pluginRoot, env.collieDir, BUILD);
    const development: Development = installed.release ? {} : { development: installed.build };
    door.open({
      socket: socketOf(dir),
      env: { ...env, stateDir: dir },
      identity: {
        build: BUILD,
        pid,
        dir,
        root: env.pluginRoot,
        ...development,
        protocol: PROTOCOL,
        installation,
        faces: true,
      },
      model,
      costs: costsPath(),
    });
    const usage = yield* Usage;
    const harnesses = yield* HarnessCatalogues;
    const catalogue = Effect.map(harnesses.catalogues, (harnesses) => ({
      machine: machineName(),
      harnesses,
    }));
    const panels: MrPanels = new Map();
    const declared: Declared = new Map();
    const stamp = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const toasted = yield* PubSub.unbounded<Toasted>();
    const reconnects = yield* Ref.make(0);
    // WARNING: Kept until the reports layer takes them, so a link up before it starts is not missed.
    const linked = yield* Queue.unbounded<Peer>();
    const peers = yield* syncer(
      startPeers({
        reconnected: Ref.update(reconnects, (count) => count + 1),
        dir,
        userDir: env.userDir,
        build: BUILD,
        ...development,
        connect: (peer) =>
          connectPeer(dir, peer.name, {
            as: "host",
            client: machineName(),
            stamp,
          }).pipe(
            Effect.map((client) => ({
              ...client,
              identity: client.identity(),
              settings: client.settings(),
              sharedDefinitions: client.sharedDefinitions(),
            })),
          ),
        installation,
        stamp,
        socket: socketOf(dir),
        machines: herdr.machineList().pipe(
          Effect.map((machines) => {
            const returned: ReadonlyArray<SshMachine> = machines;
            return returned;
          }),
          Effect.orElseSucceed(() => null),
          Effect.provideContext(bun),
        ),
        linked: (peer) => Queue.offer(linked, peer).pipe(Effect.asVoid),
        tell: (peer) =>
          Effect.scoped(
            connectPeer(dir, peer.name, {
              as: "host",
              client: machineName(),
              stamp,
            }).pipe(Effect.flatMap((client) => client.forget())),
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(`could not tell ${peer.name} it was forgotten: ${reason(cause)}`),
            ),
            Effect.provideContext(bun),
          ),
      }).pipe(
        Effect.provideService(Reactivity.Reactivity, Context.get(writer, Reactivity.Reactivity)),
      ),
    );
    // WARNING: scoped as Layer.launch is, so a stop ends the server before the rest of the host.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          rpcServer(ServedRpcs.middleware(SlowRpcs)).pipe(
            Layer.provide(
              Layer.mergeAll(
                handlers(dir, installation, development, declared, peers, stamp),
                frontDoorHandlers(
                  dir,
                  installation,
                  development,
                  panels,
                  declared,
                  stamp,
                  toasted,
                  Ref.get(reconnects),
                  peers.userDirMoved,
                ),
                sideJobsLayer(panels, peers, dir, installation, stamp),
                doorFeedLayer(door, panels),
                questionsLayer,
                slowRpcsLayer,
                Layer.effectDiscard(
                  Effect.gen(function* () {
                    const { reportsLayer } = yield* Effect.promise(() => import("./reports"));
                    const { writes, roster } = yield* SharedBoard;
                    yield* Layer.build(
                      reportsLayer({
                        env,
                        installation,
                        stamp,
                        crashAt,
                        linked,
                        live: peers.live,
                        moved: writes,
                        coreMoved: roster,
                      }),
                    );
                  }),
                ),
              ).pipe(
                Layer.provide(sharedBoardLayer(dir)),
                Layer.provide(
                  Layer.mergeAll(
                    schedulesLayer({
                      dir,
                      env: { ...env, stateDir: dir },
                      installation,
                      seconds,
                    }).pipe(
                      Layer.provideMerge(
                        registryLayer(dir, {
                          catalogue,
                          locate: locateIn(env),
                          userDir: env.userDir,
                          crashAt,
                          supersedeGraceMs: graceMs,
                          namesTasks: true,
                          placing: { herdr, env: { ...env, stateDir: dir } },
                          keep:
                            runModel === undefined
                              ? undefined
                              : {
                                  revision: runModel.factsAt,
                                  reading: runModel.reading,
                                },
                        }),
                      ),
                    ),
                    Layer.succeed(Usage, usage),
                    Layer.succeed(HarnessCatalogues, harnesses),
                  ),
                ),
              ),
            ),
            Layer.provide(door.protocol),
            Layer.provide(
              (yield* configuredAgents(dir, usage.readings, catalogue)).pipe(
                Layer.provideMerge(
                  hostFoundation(
                    {
                      dir,
                      userDir: env.userDir,
                      toast: (title, body, sound, runId) =>
                        PubSub.publish(toasted, {
                          runId,
                          title,
                          body,
                          sound,
                        }).pipe(Effect.asVoid),
                      herd: {
                        socketPath: herdSocket,
                        pluginRoot: env.pluginRoot,
                      },
                      readings: usage.readings,
                      messagePoll: seconds ? "1 second" : undefined,
                      remoteProject: (owner) =>
                        Effect.gen(function* () {
                          const peer = Arr.findFirst(
                            yield* peersOf(dir),
                            (one) => one.installation === owner.installation,
                          );
                          if (Option.isNone(peer)) {
                            return {
                              _tag: "Denied" as const,
                              reason: `its Project's Machine ${owner.installation} is not paired here`,
                            };
                          }
                          const read = yield* Effect.scoped(
                            connectPeer(dir, peer.value.name, {
                              as: "host",
                              client: machineName(),
                              stamp,
                            }).pipe(
                              Effect.flatMap((remote) =>
                                Effect.gen(function* () {
                                  const identity = yield* remote.identity();
                                  if (
                                    identity.installation !== peer.value.installation ||
                                    identity.installation === installation
                                  ) {
                                    const denied = {
                                      _tag: "Denied" as const,
                                      reason: `${peer.value.name} did not answer as its paired Machine`,
                                    };
                                    return denied;
                                  }
                                  const listed = yield* remote.projects();
                                  const found = Option.getOrUndefined(
                                    Arr.findFirst(listed, (one) => one.id === owner.id),
                                  );
                                  if (found === undefined) {
                                    const missing = {
                                      _tag: "Denied" as const,
                                      reason: "the Manager's Project is unavailable",
                                    };
                                    return missing;
                                  }
                                  return { _tag: "Found" as const, project: found };
                                }),
                              ),
                            ),
                          ).pipe(
                            Effect.timeoutOption("15 seconds"),
                            Effect.map((got) =>
                              Option.getOrElse(got, () => ({
                                _tag: "Denied" as const,
                                reason: `${peer.value.name} did not answer within 15 seconds`,
                              })),
                            ),
                            Effect.catch((cause) =>
                              Effect.succeed({
                                _tag: "Denied" as const,
                                reason: `${peer.value.name} could not be asked for its Project (${reason(cause)})`,
                              }),
                            ),
                            Effect.provideContext(bun),
                          );
                          return read;
                        }).pipe(Effect.provideContext(bun)),
                      remoteManagerLog: (owner, request, entry) =>
                        offerLogEntry(
                          { ...env, stateDir: dir },
                          installation,
                          owner,
                          request,
                          entry,
                        ).pipe(Effect.provideContext(bun), Effect.ignore),
                    },
                    writer,
                    checks,
                  ),
                ),
              ),
            ),
            Layer.provide(forgeHttpLayer),
            Layer.provide(movedFactsLayer),
            Layer.tap(() => Effect.forkScoped(onceAnswering)),
          ),
        );
        // WARNING: from now the engine answers a board; until now the door answered from the projection.
        door.post({ _tag: "Serving" });
        return yield* Effect.never;
      }),
    );
  }).pipe(Effect.provide([usageLayer(dir), catalogueLayer(dir)]), Effect.orDie);
