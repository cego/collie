import type { Verification, VerifyEvent } from "./verify-model";
import { Artefacts, WatchesCollections, projectOwner } from "./artefacts";
import type { Owner } from "./artefacts";
import { submitOutput } from "./output-submit";
import { Artefact } from "./artefact-model";

import { answerIntake, requestedOver } from "./review-requests";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import type { ExecutionResult } from "./executors";
import { branchMovement } from "./recovery";
import { descriptionSources } from "./project-sources";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { pipe } from "effect/Function";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A signal handler decides a hand-over before the interrupt it races can end a check, so it reads synchronously.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import type { Socket as NetSocket } from "node:net";
import { withdrawStepNote } from "./step-steering";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import type { PlatformServices } from "./platform";
import type { Exit } from "effect";
import {
  Cause,
  Clock,
  Config,
  Context,
  Data,
  Deferred,
  Ref,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  PubSub,
  Queue,
  Result,
  Path,
  Schema,
  Scope,
  Semaphore,
  Stream,
  Struct,
  flow as Schemaflow,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CONTROL_DIR } from "./compaction";
import * as HttpClient from "effect/http/HttpClient";
import * as Socket from "effect/socket/Socket";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { rpcServer } from "./rpc-server";
import manifest from "../package.json";
import { RunModel, runModelLayer } from "./run-model";
import {
  MAX_LIMIT,
  RunPageAsked,
  RunSummary,
  RunsAsked,
  pageOf,
  pagesHistory,
  summaryOf,
} from "./run-list";
import { hostDatabase } from "./records";
import {
  MovedFacts,
  StoreWrites,
  dataVersion,
  movedFactsLayer,
  named,
  tellAtGrace,
} from "./store-writes";
import type { Moved } from "./store-writes";
import * as SqlClient from "effect/sql/SqlClient";
import type { Records } from "./records";
import { RUN_RECORDS, RunRecords, runRecordsLayer } from "./run-records";
import { controlOf, controlSet, HOLD, untilControlSet } from "./controls";
import { FINISHED_STEPS, recordChanges, recordFlow, recordFrames } from "./record";
import type { RecordSources } from "./record";
import { markFirst } from "./record-marks";
import { doorThread, engineEnd, listDoor, modelListing } from "./door";
import type { EngineEnd, Listed, Opened, Unlisted } from "./door";
import { costsPath, countCosts, countingSpawner, factMoved, syncer } from "./costs";
import { HostProfile, profilerOf } from "./cpu-profile";
import { SLOW_RPC_MS, firstValueTimed } from "./first-value";
import { TurnScheduler } from "./turns";
import {
  Foreground,
  PATIENCE,
  foregroundFileSystem,
  foregroundLayer,
  servedNow,
} from "./foreground";
import { tracingLayer } from "./tracing";
import {
  recordBoardBuild,
  recordRpc,
  recordStreamFirstValue,
  timePass,
  trackActiveStream,
} from "./host-metrics";
import { Host } from "./sdk";
import * as Scheduler from "effect/Scheduler";
import {
  Collaboration,
  collaborationLayer,
  helperChainDepth,
  stoppedRunIds,
  threadWaits,
} from "./collaboration";
import { THREADS } from "./collaboration-model";
import type {
  DelegationHooks,
  DeliveryOutcome,
  RecoveredDelegation,
  ThreadDeliverer,
} from "./collaboration";
import {
  AskInput,
  CollaborationError,
  EscalateInput,
  NotifyInput,
  ReplyInput,
  THREAD_WAIT,
  ThreadCrossProject,
  ThreadInvalidInput,
  ThreadTargetSettled,
  ThreadTargetUnavailable,
  decodeThreadWait,
  encodeThreadWait,
} from "./collaboration-model";
import type {
  AskResult,
  EscalateResult,
  NotifyResult,
  ReplyResult,
  ThreadActor,
} from "./collaboration-model";
import { ThreadOutbox, threadOutboxLayer } from "./thread-outbox";
import type { OutboxEntry, OutboxSendOutcome } from "./thread-outbox";
import { promptManager, promptTaskChat } from "./dispatcher";
import { managerTerminal } from "./manager";
import { managerWarmWindowMs, wakeManagerDetailed } from "./manager-wake";
import {
  EntryError,
  REFUSED_INPUT,
  Registrations,
  RunStatus,
  terminalStatus,
  RunView,
  Steered,
  foundationLayer,
  PinnedPublishHead,
  registryLayer,
  Registry,
  Reliance,
  runDir,
  evidenceDir,
  STOP,
  AWAITING,
  detachSpan,
  revisionOf,
} from "./engine";
import type { HostServices, KeptViews, Locate, Tending } from "./engine";
import { changingFindings, findingsWithStatus, setFinding } from "./finding-status";
import { FindingDisposition, RequestedBy, heldOver, sortBoard, waitingOver } from "./board-model";
import { TaskChatInbox, taskChatInboxLayer } from "./task-chat-inbox";
import { TaskContext } from "./task-context";
import { readinessKeeper, withHandOvers } from "./task-hand-over";
import { CardRows, writeCards } from "./card-rows";
import type { Written } from "./card-rows";
import { MERGE_REQUESTS } from "./merge-requests";
import { MODULE_REVISIONS, ModuleRevisions, onSyncedRevisions } from "./module-revisions";
import { BRANCHES, Branches, branchKey } from "./branches";
import { CONNECTIONS, ConnectionRows } from "./connection-rows";
import type { MeasureEvent } from "./measurement-model";
import {
  RunMetrics,
  RunCards,
  RunDrift,
  RunIntent,
  RunDispositions,
  RunOutputs,
  RunChecks,
  CheckEvent,
  outputsOf,
} from "./run-record";
import { RunFeatures, featuresOf } from "./run-features";
import { REQUESTABLE } from "./outcome";
import { OutcomeRecords, outcomeRecordsOf } from "./outcomes";
import { trialRecordsOf } from "./trial";
import { TrialRecords } from "./trial-model";
import { descendantsOf, observedCacheTtlOf, readSource, UsageEntry } from "./usage-ledger-model";
import { CacheTtlResolver, hostCacheTtlResolverLayer } from "./cache-ttl";
import { decideTaskChatReopen, readSmallTranscriptBytesConfig } from "./cache-ttl-model";
import { readTaskChatSession, taskChatTranscriptFile, touchTaskChatSession } from "./chat";
import { readUsage } from "./usage-ledger";
import { removedNotice, scrub, scrubJson } from "./redact";
import { readMetrics } from "./metrics";
import { readCards } from "./cards";
import { CheckProcesses, endAllWithin, hostCheckProcesses, runningChecks } from "./check-processes";
import { WorkSlice } from "./work-slice";
import type { CheckProcessesApi, Leftover, LeftoverEnd } from "./check-processes";
import { readDrift } from "./drift";
import {
  readIntent,
  amend,
  verificationGrant,
  updateIntent,
  propagate as propagateIntent,
} from "./intent";
import { ChangedIntent } from "./intent-model";
import { donePasses, lastLinesOf, markersOf, runningCheck, followLog, verifyAsked } from "./checks";
import { detailOf, faceOf, fullOf } from "./card-face";
import { startCheckout } from "./agent-start";
import { Agents, configuredAgents } from "./agents";
import { Collecting } from "./collecting";
import { CurrentCheckSlot } from "./check-slot";
import type { CheckSlot } from "./check-slot";
import { memoryWaitOf, waitForMemory, waitLine } from "./memory-wait";
import { machineShare, threadBudget } from "./cores";
import { runLog } from "./agent-end";
import { hostLogger, rotateInPlace } from "./host-log";
import { handoffsDir, handoffsIn } from "./handoffs";
import { Catalogue, discover, searchPath } from "./discovery";
import { readFinishedTasks, readTaskContext, readTaskRuns, taskEvidence } from "./task-record";
import { readTaskChanges } from "./task-changes";
import { readDefinitions } from "./authoring";
import { SharedDefinition } from "./definitions-model";
import { DefinitionRefused, sharedDefinitions, takeDefinitions } from "./shared-definitions";
import { askingOf, autoReleaseOver, boardLookup, repairOver, sideJobs } from "./side-jobs";
import { healParks, recoverParks } from "./park-recovery";
import { Notifier } from "./notify";
import { machineMemory } from "./memory";
import { Usage, usageLayer } from "./usage";
import { HarnessCatalogues, catalogueLayer } from "./catalogue";
import { connectionsOnMachine } from "./connections";
import { recordHostConnectionNews } from "./environment-news";
import { SLACK_BOT_RETIRED } from "./slack-credentials";
import { readConnectionLogin } from "./connection-login";
import { Schedules, schedulesLayer } from "./schedules";
import { dataHomeOf, desktopRootOf } from "./desktop";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import {
  collieCache,
  checksSweeper,
  agentLeftoversSweeper,
  compactionSweeper,
  desktopSweeper,
  renovateClonesSweeper,
  measurementTreesSweeper,
  keptVerdicts,
  beginPass,
  runCheckoutsSweeper,
  buildCachesSweeper,
  clusterMessagesSweeper,
  retentionSweeper,
  usageLedgerSweeper,
  runnersSweeper,
  settlingOf,
  stateSweeper,
  uploadsSweeper,
  idleAgentsSweeper,
  noteIdle,
  generationsDir,
  generationsSweeper,
  judge,
  sweepAsked,
  sweepingWith,
  worktreesSweeper,
} from "./cleanup";
import type { FinishedSince, IdleSince, SweptBy } from "./cleanup";
import { startedOf } from "./automode";
import { startedOf as processStarted } from "./processes";
import {
  askerKey,
  once,
  readAudit,
  recordAudit,
  startedBy,
  trimAudit,
  whoActed,
  actorOf,
} from "./audit";
import { usagePhrase } from "./usage-model";
import { withoutOwnMarks } from "./agent-leftovers";
import { currentEnv, leaveLauncher, withoutHerdrOne, withoutLauncher } from "./env";
import { installation as installedRelease, RELEASE_TAG } from "./release";
import { Herdr, isSettled } from "./herdr";
import type { AgentStatus } from "./herdr";
import type { AgentInfo, ManagerTerminal, TaskChatTerminal } from "./herdr";
import { managerFace } from "./manager";
import { managerMemo, managerReport, managersMoved, wakeManager } from "./manager-wake";
import { canonical } from "./canonical";
import type { DoorReply } from "./manager-log";
import { MANAGER_LOG, logMarkers, logPage, logPut } from "./manager-log";
import { offerLogEntry, takeForwarded } from "./manager-forward";
import { taskOffers } from "./offers";
import type { Offer } from "./offers";
import { buildBoard, earliestDue, ownedMrs, taskFlowOf } from "./board";
import type { KeptCard, KeptCards } from "./board";
import { mrOf, readForge, watchedMr } from "./merges";
import type { MrPanels } from "./merges";
import { mrIdIn, projectHere, shell } from "./mr";
import { takeUp } from "./take-up";
import { ForgeHttp, forgeHttpLayer } from "./forge/http";
import { forgeOf } from "./forge/forge";
import { fetchRef, followDetail } from "./run-detail";
import { buildMachineOwn, buildRunDetail } from "./views";
import {
  Answered,
  ASKED_KINDS,
  RunAgent,
  Flow,
  Controlled,
  Declaration,
  leftSaid,
  Disposition,
  CarriedWork,
  mrIdProject,
  RunReply,
  Seen,
  FrontDoorRpcs,
  IdentityRpc,
  OFFERED,
  HostRefused,
  StaleAct,
  NewsBatch,
  PaneAt,
  SharedSettings,
  ShellResult,
  PROTOCOL,
  readinessOfRun,
  readMrRef,
  ProposalRefused,
  PART_BYTES,
  RequestConflict,
  Started,
  SteerOutcome,
  Attachments,
  projectViews,
  conversationIn,
  VOICE_HEADER,
  ManagerLogEntry,
} from "./board-model";
import type {
  RunRevision,
  Toasted,
  FrontDoor,
  OfferView,
  ProjectView,
  ProjectSuggestion,
  TaskChat,
  TaskView,
  Where,
} from "./board-model";
import {
  attachedLine,
  attachmentRefusal,
  attachmentsDir,
  copyInto,
  namesIn,
  sha256Hex,
} from "./attachments";
import type { Attached } from "./attachments";
import { shareBoard } from "./board-stream";
import { Wired, keptByRevision, keptWhileSame, publishBoard } from "./publication";
import { recordDisposition, refRuns, qualifiedRuns } from "./disposition";
import { markSeenSince, readSeen, recordSeen } from "./seen";
import { readReplies } from "./replies";
import {
  NEWS_TRAIL,
  NewsItem,
  newsPath,
  newsTrail,
  pending as pendingNews,
  read as readNews,
  settle as settleNews,
} from "./news";
import { evaluationDeps } from "./evaluator";
import { ActionSchema, decodeEscalation, refusedAction } from "./actions";
import type { Action } from "./actions";
import { clearOverride, err, request, steer } from "./operations";
import type { OpResult } from "./operations";
import { REJECTED } from "./envelope";
import {
  appendLine,
  DELIVERIES,
  deliveriesOf,
  overriddenRuns,
  DeliverySchema,
  herdDir,
  readLedger,
  reconcile as reconcileDelivery,
  machineHerd,
} from "./steering";
import {
  actorName,
  AllowUnstartedProposalResume,
  answeredBy,
  guidanceListing,
  guidanceWaiting,
  projectAbout,
  journalOf,
  LineSchema as ProposalLineSchema,
  PROPOSALS,
  Proposals,
  proposalsOf,
  raisedByManagers,
  isHuman,
  speaksForHuman,
  everyProposal,
  read as readProposals,
  RecordSchema,
  reconcileStep,
  stepResults,
  voiceOf,
} from "./proposals";
import type { ProposalLine, ProposalRecord, Asker, Voice, Picked } from "./proposals";
import {
  archiveRefusal,
  projectArchiveRefusal,
  carryOut,
  carryOutAsked,
  answerClaimed,
  claimActs,
  managerAdmission,
  activeStep,
  applyInverse,
  logManagerAct,
  completeEscalationAnswer,
  createSuggested,
  declineEscalation,
  followUpField,
  startIn,
  taskChatWhere,
  openTaskChat,
  handOverReady,
  planningSource,
  sourceMarkOf,
} from "./run-actions";
import { projectRepositories, projectsRoot } from "./projects";
import { readSharedBranches } from "./shared-branches";
import { CREATE_SUGGESTED, projectSuggestions } from "./suggestions";
import { projectBacklog, suggestFinished } from "./backlog";
import type { TaskRuns } from "./backlog";
import { retitleGenericTasks } from "./tasknames";
import { VerifySpecSchema } from "./verify-spec";
import {
  AgentEntrySchema,
  everyRegistered,
  lineageAgent,
  registeredForRuns,
  registeredNamed,
  REGISTERED,
} from "./registry";
import { listTasks, readTask, TASKS, TaskSchema } from "./task";
import {
  grantsOf,
  hostInstallation,
  isArchived,
  isStarred,
  listProjects,
  ProjectGrants,
  ProjectSchema,
  projectGrants,
  readProject,
  releasePolicyOf,
  PROJECTS,
} from "./project";
import { LinearAdmission, LinearClaim, LinearIndex, LinearReceipt } from "./linear-index";
import { isJsonObject, isString } from "./schema";
import { epochMs, nowIso } from "./time";
import { appendLog } from "./oversight";
import { decodeVerifying, VERIFYING, verifyingOf } from "./verify";
import { reason } from "./naming";
import { planOwnerOf, planSent } from "./plan-sent";
import { editString, globFiles, grepFiles, readPart, writeWhole } from "./host-files";
import { receive, uploadsDir } from "./uploads";
import { ownInventory, readOwnWords, SESSION_STORES } from "./own-words";
import {
  configValue,
  readConfig,
  loadDefaults,
  SettingRefused,
  SETTINGS_MOVED,
  sharedSettings,
  takeShared,
  worktreesDirectory,
} from "./config";
import { coreSocket } from "./hc";
import { decodeAnswer, machineName, peersOf, relayOf, runShell, startPeers } from "./peers";
import type { Peers } from "./peers";
import { RunLinkNotice, readRunLinks, recordRunLink } from "./run-links";
import type { SshMachine } from "./ssh-connection";
import { LADDER_BOUND } from "./peer-transport";
import { Invited, MachineUnreachable, Peer, PeerView, RelayHeaderJson } from "./peers-model";
import type { RelayHeader } from "./peers-model";
import { latest, readDispositions } from "./disposition";
import { cancelQueued } from "./delivery-queue";
import {
  fallbacksOf,
  launchDir,
  Launched,
  LAUNCHES,
  launchesOf,
  launchesOfAgents,
  operationsOf,
  readLaunches,
  runAgents,
} from "./launches";
import { readCheckpoints } from "./cards";
import { planDirOf } from "./run-detail";
import { workSourceOf } from "./strategies";
import { plansOf, syncPlanDirTickets } from "./task-hand-over";
import type { TaskSpec } from "./task-context";
import { factsOfView, newestFirst, settled } from "./runs";
import type { RunFacts } from "./runs";
import { migrate, RUNS, Store } from "./store";
import type { HistoryScope } from "./store";
import type { Woke } from "./mr-watch-model";
import { agentsIn, focusPane, liveHerds } from "./herds";
import {
  currentPid,
  ensureLockDir,
  holderLives,
  hostLockOf,
  lockHolder,
  releaseOwnLock,
  signalProcess,
  withLock,
} from "./lock";
import type { LockHolder } from "./lock";
import { stringifyJson, parseJson } from "./json";
import { reconnectingToHost, retryingOnHost, untilHost } from "./syncers/host-process";
import { rotatingOutput } from "./syncers/output";
import { processesAgainAfter } from "./syncers/processes";

export const BUILD: string = Bun.env.COLLIE_TEST_BUILD ?? manifest.version;

export const socketOf = (dir: string) => `${dir}/host.sock`;
const lockOf = hostLockOf;
const logOf = (dir: string) => `${dir}/host.log`;
export const outputOf = (dir: string) => `${dir}/host.out`;
const recordOf = (dir: string) => `${dir}/host.build`;
const HostRecord = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Int,
    build: Schema.String,
    root: Schema.String,
    herd: Schema.optionalKey(Schema.NullOr(Schema.String)),
    // WARNING: A pid is reused; the start token is what tells this owner's record from the last one's.
    started: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const encodeRecord = Schemaflow(Schema.encodeResult(HostRecord), Result.getOrThrow);

const handOverAskedOf = (dir: string) => `${dir}/host.handover`;
const HandOverAsked = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Int, build: Schema.String }),
);
// WARNING: Written before the lock is released, so the new host finds it.
const handedOverOf = (dir: string) => `${dir}/host.handed-over`;
const HandedOverJson = Schema.fromJsonString(
  Schema.Struct({
    build: Schema.String,
    host: Schema.Struct({ pid: Schema.Finite, started: Schema.String }),
    checks: Schema.Array(Schema.String),
  }),
);

const askHandOver = (dir: string, pid: number, build: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      Schema.encodeEffect(HandOverAsked)({ pid, build }).pipe(
        Effect.flatMap((text) => fs.writeFileString(handOverAskedOf(dir), text)),
      ),
    ),
    Effect.ignore({ log: "Warn" }),
  );

const newer = (build: string, than: string) =>
  build !== than && Bun.semver.order(build, than) === 1;
const atLeast = (build: string, than: string) => build === than || newer(build, than);

export class HostUnavailable extends Data.TaggedError("HostUnavailable")<{
  readonly dir: string;
  readonly reason: string;
}> {}

export class HostVersionMismatch extends Data.TaggedError("HostVersionMismatch")<{
  readonly dir: string;
  readonly host: string;
  readonly client: string;
  readonly pid: number;
  readonly restart: string;
  readonly development?: string;
}> {}

const newerHostSaid = (dir: string, host: string, client: string) =>
  `the host for ${dir} is collie ${host}, which is newer than this client's ${client}: update this collie`;

const RunShown = Schema.Struct({
  branchProgress: Schema.optionalKey(Schema.NullOr(Schema.String)),
  view: RunView,
  agents: Schema.Array(RunAgent),
  disposition: Schema.NullOr(Disposition),
  children: Schema.Array(RunView),
  startedBy: Schema.optional(Schema.String),
  handoffs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Int })),
  ),
  replies: Schema.optionalKey(Schema.Array(RunReply)),
  memory: Schema.optionalKey(Schema.NullOr(Schema.String)),
  flow: Schema.optionalKey(Schema.NullOr(Flow)),
});

export const RunPageAnswer = Schema.Struct({
  epoch: Schema.String,
  cursor: Schema.Finite,
  runs: Schema.Array(RunSummary),
  views: Schema.NullOr(Schema.Array(RunView)),
  omitted: Schema.Int,
});

const Loaded = Schema.Struct({
  id: Schema.String,
  registration: Schema.String,
  title: Schema.String,
});

const saying =
  (removed: ReadonlyArray<string>) =>
  <A extends object>(result: A) => {
    const returned: A & { readonly redacted?: ReadonlyArray<string> } =
      removed.length === 0 ? result : { ...result, redacted: [...removed] };
    return returned;
  };

const outcomeSaying: (removed: ReadonlyArray<string>, outcome: SteerOutcome) => SteerOutcome = (
  removed,
  outcome,
) => {
  const notice = removedNotice(removed);
  return notice === null
    ? outcome
    : {
        ...outcome,
        human: `${outcome.human}\n${notice}`,
        redacted: [...removed],
      };
};

const checkedOut = (cwd: string) =>
  Effect.map(shell("git", ["symbolic-ref", "-q", "HEAD"], cwd), (named) =>
    named.code === 0 ? Str.trim(named.stdout) : "HEAD",
  );

const pinOf = (cwd: string) =>
  Effect.gen(function* () {
    const ref = yield* checkedOut(cwd);
    const read = yield* shell("git", ["rev-parse", ref], cwd);
    return read.code === 0
      ? {
          head: Str.trim(read.stdout),
          branch: ref === "HEAD" ? "" : Str.slice("refs/heads/".length)(ref),
        }
      : null;
  });

const isCommitIn = (cwd: string, head: string) =>
  Effect.gen(function* () {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
      return false;
    }
    // WARNING: an abbreviated or other-format id resolves to a different full id, so equality proves it full.
    const read = yield* shell("git", ["rev-parse", "--verify", "-q", `${head}^{commit}`], cwd);
    return read.code === 0 && Str.trim(read.stdout) === head;
  });

export const snapshotReadOnlyWorktree = Effect.fn("Host.snapshotReadOnlyWorktree")(function* (
  gitRoot: string,
  worktreePath: string,
  patchPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const diffRes = yield* shell(
    "git",
    [
      "-c",
      "diff.relative=false",
      "diff",
      "--binary",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "HEAD",
    ],
    gitRoot,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadInvalidInput({
          reason: `could not snapshot working tree at ${gitRoot}: ${String(cause)}`,
        }),
    ),
  );
  if (diffRes.code !== 0) {
    return yield* new ThreadInvalidInput({
      reason: `could not snapshot working tree at ${gitRoot}: ${Str.trim(diffRes.stderr || diffRes.stdout)}`,
    });
  }
  if (diffRes.stdout !== "") {
    const applied = yield* Effect.ensuring(
      fs.writeFileString(patchPath, diffRes.stdout).pipe(
        Effect.andThen(
          shell("git", ["apply", "--binary", "--whitespace=nowarn", patchPath], worktreePath),
        ),
        Effect.mapError(
          (cause) =>
            new ThreadInvalidInput({
              reason: `could not apply working-tree snapshot to ${worktreePath}: ${String(cause)}`,
            }),
        ),
      ),
      fs.remove(patchPath, { force: true }).pipe(Effect.ignore),
    );
    if (applied.code !== 0) {
      return yield* new ThreadInvalidInput({
        reason: `could not apply working-tree snapshot to ${worktreePath}: ${Str.trim(applied.stderr || applied.stdout)}`,
      });
    }
  }
  const untrackedRes = yield* shell(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    gitRoot,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadInvalidInput({
          reason: `could not list untracked files at ${gitRoot}: ${String(cause)}`,
        }),
    ),
  );
  if (untrackedRes.code !== 0) {
    return yield* new ThreadInvalidInput({
      reason: `could not list untracked files at ${gitRoot}: ${Str.trim(untrackedRes.stderr || untrackedRes.stdout)}`,
    });
  }
  if (untrackedRes.stdout !== "") {
    const relPaths = Arr.filter(
      Str.split("\0")(untrackedRes.stdout),
      (rel) => rel !== "" && !Str.endsWith("/")(rel),
    );
    for (const rel of relPaths) {
      const src = path.join(gitRoot, rel);
      const dest = path.join(worktreePath, rel);
      const linkTarget = yield* fs.readLink(src).pipe(Effect.option);
      if (Option.isSome(linkTarget)) {
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true }).pipe(
          Effect.andThen(fs.symlink(linkTarget.value, dest)),
          Effect.mapError(
            (cause) =>
              new ThreadInvalidInput({
                reason: `could not copy untracked symlink ${rel} into ${worktreePath}: ${String(cause)}`,
              }),
          ),
        );
        continue;
      }
      const info = yield* fs.stat(src).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") {
        continue;
      }
      yield* fs.makeDirectory(path.dirname(dest), { recursive: true }).pipe(
        Effect.andThen(fs.copyFile(src, dest)),
        Effect.mapError(
          (cause) =>
            new ThreadInvalidInput({
              reason: `could not copy untracked file ${rel} into ${worktreePath}: ${String(cause)}`,
            }),
        ),
      );
    }
  }
});

export const ProfileRpc = Rpc.make("profile", {
  payload: { forMs: Schema.Finite, top: Schema.Int },
  success: HostProfile,
  error: HostRefused,
});

const ThreadWakeSender = Schema.Struct({
  origin: Schema.Literals(["cli", "agent", "desktop", "chat", "host"]),
  run: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  machine: Schema.optionalKey(
    Schema.Struct({
      installation: Schema.String,
      name: Schema.String,
    }),
  ),
});

export const HostRpcs = RpcGroup.make(
  IdentityRpc,
  Rpc.make("linkNotice", {
    payload: { notice: RunLinkNotice, request: Schema.String },
    success: Schema.Boolean,
    error: Schema.Union([HostRefused, RequestConflict]),
  }),
  Rpc.make("threadWake", {
    payload: {
      thread: Schema.String,
      runId: Schema.String,
      agent: Schema.NullOr(Schema.String),
      text: Schema.String,
      request: Schema.String,
      sender: Schema.optionalKey(ThreadWakeSender),
    },
    success: Schema.Struct({
      cleared: Schema.Boolean,
      delivered: Schema.Boolean,
    }),
    error: Schema.Union([HostRefused, RequestConflict]),
  }),
  // WARNING: a peer's News for a Project kept here; answers how many items were new.
  Rpc.make("managerNews", {
    payload: { project: Schema.String, items: Schema.Array(NewsItem) },
    success: Schema.Finite,
    error: HostRefused,
  }),
  // WARNING: a peer's Run asks a Project kept here what its Manager may do on its own.
  Rpc.make("managerGrants", {
    payload: { project: Schema.String },
    success: Schema.NullOr(ProjectGrants),
    error: HostRefused,
  }),
  Rpc.make("managerLog", {
    payload: { project: Schema.String, request: Schema.String, entry: ManagerLogEntry },
    success: Schema.Boolean,
    error: HostRefused,
  }),
  Rpc.make("managerInverse", {
    payload: {
      action: ActionSchema,
      request: Schema.String,
      expect: Schema.optionalKey(Schema.String),
      by: Schema.optionalKey(Declaration),
    },
    success: Schema.Struct({
      state: Schema.Literals(["applied", "failed", "skipped"]),
      note: Schema.optionalKey(Schema.String),
      run: Schema.optionalKey(Schema.String),
    }),
    error: HostRefused,
  }),
  Rpc.make("load", {
    payload: { entry: Schema.String },
    success: Loaded,
    error: EntryError,
  }),
  Rpc.make("registrations", { success: Registrations }),
  // WARNING: Asked per project: an override is one project's, and one host serves them all.
  Rpc.make("discover", {
    payload: { project: Schema.String },
    success: Catalogue,
  }),
  Rpc.make("status", {
    payload: { runId: Schema.String },
    success: RunStatus,
    error: HostRefused,
  }),
  // WARNING: A run whose module is missing is still returned, with its file to repair named, not an error.
  Rpc.make("run", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(RunView),
  }),
  Rpc.make("runHead", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(Schema.Struct({ head: Schema.String, branch: Schema.String })),
  }),
  Rpc.make("runWork", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(
      Schema.Struct({
        run: Schema.String,
        task: Schema.NullOr(Schema.String),
        work: CarriedWork,
      }),
    ),
  }),
  Rpc.make("runMetrics", {
    payload: { runId: Schema.String },
    success: RunMetrics,
    error: HostRefused,
  }),
  Rpc.make("runFeatures", {
    payload: { runId: Schema.String },
    success: RunFeatures,
    error: HostRefused,
  }),
  Rpc.make("runCards", {
    payload: { runId: Schema.String },
    success: RunCards,
    error: HostRefused,
  }),
  Rpc.make("runDrift", {
    payload: { runId: Schema.String },
    success: RunDrift,
    error: HostRefused,
  }),
  Rpc.make("runIntent", {
    payload: { runId: Schema.String },
    success: RunIntent,
    error: HostRefused,
  }),
  Rpc.make("runDispositions", {
    payload: { runId: Schema.String },
    success: RunDispositions,
    error: HostRefused,
  }),
  Rpc.make("runOutcomes", {
    payload: { runId: Schema.String },
    success: OutcomeRecords,
    error: HostRefused,
  }),
  Rpc.make("runTrial", {
    payload: { runId: Schema.String },
    success: TrialRecords,
    error: HostRefused,
  }),
  Rpc.make("runUsage", {
    payload: { runId: Schema.String },
    success: Schema.Array(UsageEntry),
    error: HostRefused,
  }),
  Rpc.make("runOutputs", {
    payload: { runId: Schema.String },
    success: RunOutputs,
    error: HostRefused,
  }),
  Rpc.make("runChecks", {
    payload: { runId: Schema.String },
    success: RunChecks,
    error: HostRefused,
  }),
  Rpc.make("checkLog", {
    payload: { runId: Schema.String },
    success: CheckEvent,
    error: HostRefused,
    stream: true,
  }),
  Rpc.make("deliveries", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(Schema.Array(DeliverySchema)),
  }),
  Rpc.make("overridden", { success: Schema.Array(Schema.String) }),
  Rpc.make("tasks", { success: Schema.Array(TaskSchema) }),
  Rpc.make("projects", { success: Schema.Array(ProjectSchema) }),
  Rpc.make("linearClaim", {
    payload: { workspace: Schema.String },
    success: Schema.NullOr(LinearClaim),
  }),
  Rpc.make("linearAdmit", {
    payload: LinearAdmission.fields,
    success: LinearReceipt,
    error: HostRefused,
  }),
  Rpc.make("proposals", {
    payload: { herd: Schema.String },
    success: Schema.Array(ProposalLineSchema),
  }),
  Rpc.make("runProposals", {
    payload: { run: Schema.String },
    success: Schema.Array(ProposalLineSchema),
  }),
  Rpc.make("proposal", {
    payload: { id: Schema.String },
    success: Schema.NullOr(RecordSchema),
  }),
  Rpc.make("registered", { success: Schema.Array(AgentEntrySchema) }),
  Rpc.make("launches", {
    payload: { run: Schema.String },
    success: Schema.Array(Launched),
  }),
  Rpc.make("runs", { payload: RunsAsked, success: Schema.Array(RunView) }),
  Rpc.make("runPage", { payload: RunPageAsked, success: RunPageAnswer }),
  Rpc.make("watch", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(RunView),
    stream: true,
  }),
  Rpc.make("recover", { success: Registrations }),
  Rpc.make("grant", {
    payload: {
      runId: Schema.String,
      name: Schema.String,
      command: Schema.NullOr(VerifySpecSchema.mapFields(Struct.omit(["name"]))),
      request: Schema.String,
    },
    success: Schema.Array(VerifySpecSchema),
    error: Schema.Union([HostRefused, RequestConflict]),
  }),
  Rpc.make("steer", {
    payload: {
      runId: Schema.String,
      text: Schema.String,
      request: Schema.String,
      step: Schema.optional(Schema.String),
      to: Schema.optional(Schema.String),
      operation: Schema.optional(Schema.String),
      agent: Schema.optional(Schema.String),
      mode: Schema.optional(Schema.Literals(["boundary", "now", "interrupt"])),
      attachments: Schema.optional(Attachments),
      plan: Schema.optional(Schema.Boolean),
    },
    success: Steered,
    error: Schema.Union([HostRefused, RequestConflict]),
  }),
  Rpc.make("shown", {
    payload: { runId: Schema.String },
    success: Schema.NullOr(RunShown),
  }),
  Rpc.make("invite", {
    payload: {
      for: Schema.String,
      name: Schema.String,
      address: Schema.NullOr(Schema.String),
    },
    success: Invited,
    error: HostRefused,
  }),
  Rpc.make("pair", {
    payload: { peer: Peer },
    success: Schema.Void,
    error: HostRefused,
  }),
  Rpc.make("forget", { success: Schema.Void, error: HostRefused }),
  Rpc.make("peers", { success: Schema.Array(PeerView) }),
  ProfileRpc,
  Rpc.make("wake", { payload: { machine: Schema.String } }),
  Rpc.make("unpair", { payload: { machine: Schema.String } }),
  Rpc.make("agentRun", {
    payload: { agent: Schema.String },
    success: Schema.NullOr(Schema.String),
  }),
);

// WARNING: A client of another build uses FrontDoorRpcs alone.
const BOARD_OUTBOX_BYTES = 4 * 1024 * 1024;
const ServedFrontDoorRpcs = FrontDoorRpcs.omit("board", "faces", "boardFresh").add(
  Rpc.make("board", { success: Wired, stream: true }),
  Rpc.make("faces", { success: Wired, stream: true }),
  Rpc.make("boardFresh", { success: Wired }),
);
const ServedHostRpcs = HostRpcs.omit("runPage", "shown").add(
  Rpc.make("runPage", { payload: RunPageAsked, success: Wired }),
  Rpc.make("shown", { payload: { runId: Schema.String }, success: Wired }),
);
const AllRpcs = HostRpcs.merge(FrontDoorRpcs);
const ServedRpcs = ServedHostRpcs.merge(ServedFrontDoorRpcs);
const REPLIES_KEPT = 64;

// WARNING: Streams are timed to their first value: they are meant to stay open.
export class SlowRpcs extends RpcMiddleware.Service<SlowRpcs>()("collie/SlowRpcs") {}

export const slowRpcsLayer = Layer.succeed(SlowRpcs)((effect, { rpc }) =>
  RpcSchema.isStreamSchema(rpc.successSchema)
    ? effect
    : Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const took = (yield* Clock.currentTimeMillis) - started;
              yield* recordRpc(rpc._tag, took);
              if (took > SLOW_RPC_MS) {
                yield* Effect.logWarning(`the ${rpc._tag} RPC took ${took} ms to answer`);
              }
            }),
          ),
        );
      }),
);

const eventStreams = new WeakSet<object>();

export const awaitingEvents = <A, E, R>(stream: Stream.Stream<A, E, R>) => {
  eventStreams.add(stream);
  return stream;
};

const serveAnswer = <A, E, R>(
  answer: Effect.Effect<A, E, R> | Stream.Stream<A, E, R>,
  name: string,
) => {
  if (Stream.isStream(answer)) {
    return trackActiveStream(
      Stream.transformPull(
        eventStreams.has(answer)
          ? answer
          : firstValueTimed(
              answer,
              (ms) => Effect.logWarning(`the ${name} stream took ${ms} ms to send its first value`),
              (ms) => recordStreamFirstValue(name, ms),
            ),
        (pull, scope) =>
          Effect.map(Foreground, ({ serve }) => {
            let first = true;
            return Effect.suspend(() => {
              if (!first) {
                return pull;
              }
              first = false;
              return Effect.flatMap(
                serve(
                  Effect.gen(function* () {
                    const pulling = yield* Effect.forkIn(pull, scope);
                    yield* Fiber.await(pulling).pipe(Effect.timeoutOption(PATIENCE));
                    return pulling;
                  }),
                ),
                Fiber.join,
              );
            });
          }),
      ),
    );
  }
  return Effect.flatMap(Foreground, ({ serve }) => serve(answer));
};

export const timingFirstValues: <
  H extends Record<string, (...args: ReadonlyArray<never>) => object>,
>(
  handlers: H,
) => H = <H extends Record<string, (...args: ReadonlyArray<never>) => object>>(handlers: H) =>
  // WARNING: each handler is replaced by one taking its arguments and answering its type.
  Rec.map(handlers, (handler, name) => (...args: ReadonlyArray<never>) => {
    const answer = handler(...args);
    return Stream.isStream(answer) || Effect.isEffect(answer) ? serveAnswer(answer, name) : answer;
  }) as H;

const HEALER_READS = new Set([
  "declare",
  "identity",
  "runDetail",
  "board",
  "boardFresh",
  "toasts",
  "progress",
  "runFile",
  "changeDiff",
  "changeThreads",
  "artefacts",
  "artefactSearch",
  "artefactRead",
  "offers",
  "workflows",
  "definitions",
  "settings",
  "machineOwn",
  "ownInventory",
  "ownWords",
  "sharedDefinitions",
  "usage",
  "fallbacks",
  "models",
  "connections",
  "slackChoices",
  "schedules",
  "claimedInHelle",
  "read",
  "readFile",
  "glob",
  "grep",
  "verifyFollow",
  "registrations",
  "discover",
  "status",
  "run",
  "runMetrics",
  "runFeatures",
  "runCards",
  "runDrift",
  "runIntent",
  "runDispositions",
  "runOutcomes",
  "runTrial",
  "runUsage",
  "runOutputs",
  "submitOutput",
  "runChecks",
  "checkLog",
  "deliveries",
  "overridden",
  "tasks",
  "proposals",
  "runProposals",
  "proposal",
  "registered",
  "launches",
  "runs",
  "runPage",
  "watch",
  "shown",
  "peers",
  "agentRun",
]);
const TargetsOne = Schema.Struct({ runId: Schema.String });
const decodeTells = Schema.decodeOption(
  Schema.Struct({
    to: Schema.String,
    thread: Schema.optionalKey(Schema.String),
    preferredThread: Schema.optionalKey(Schema.String),
    task: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String),
    grant: Schema.optionalKey(Schema.String),
  }),
);
const runTold = (to: string) =>
  Str.split(Str.startsWith("run:")(to) ? Str.slice(4)(to) : to, ":")[0];
const RegistersReport = Schema.Struct({
  runId: Schema.String,
  path: Schema.String,
  role: Schema.String,
  url: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.Json),
});
const ActsOn = Schema.Struct({
  actions: Schema.Array(
    Schema.Struct({ kind: Schema.String, run: Schema.optional(Schema.String) }),
  ),
});

const healerBound =
  (declared: Declared, stateDir: string) =>
  <H extends Record<string, (...args: ReadonlyArray<never>) => object>>(handlers: H) =>
    Effect.map(
      Registry,
      (registry) =>
        // WARNING: each handler is replaced by one taking its arguments and answering its type.
        Rec.map(handlers, (handler, name) =>
          HEALER_READS.has(name)
            ? handler
            : (payload: never, options: never) => {
                const refusal = Effect.gen(function* () {
                  // WARNING: every RPC handler is called with the options carrying its client.
                  const who = stampIn(declared, (options as { client: { id: number } }).client);
                  if (who.origin !== "agent" || who.from?.run === undefined) {
                    return;
                  }
                  const heals = (yield* registry
                    .view(who.from.run)
                    .pipe(Effect.orElseSucceed(() => null)))?.heals;
                  if (heals === undefined) {
                    return;
                  }
                  if (name === "artefactRegister") {
                    const asked = Schema.decodeOption(RegistersReport)(payload);
                    if (
                      Option.isSome(asked) &&
                      asked.value.runId === who.from.run &&
                      asked.value.role === "report" &&
                      asked.value.url === undefined &&
                      asked.value.id === undefined &&
                      asked.value.provider === undefined
                    ) {
                      const fs = yield* FileSystem.FileSystem;
                      const path = yield* Path.Path;
                      const files = yield* Effect.all([
                        fs.realPath(`${runDir(stateDir, who.from.run)}/handoffs`),
                        fs.realPath(asked.value.path),
                      ]).pipe(Effect.option);
                      if (
                        Option.isSome(files) &&
                        Str.startsWith(`${files.value[0]}${path.sep}`)(files.value[1]) &&
                        Str.endsWith(".md")(Str.toLowerCase(files.value[1]))
                      ) {
                        return;
                      }
                    }
                  }
                  const targets =
                    name === "act"
                      ? Option.map(Schema.decodeOption(ActsOn)(payload), (asked) =>
                          Arr.map(asked.actions, (one) =>
                            one.kind === "resume" ? one.run : undefined,
                          ),
                        )
                      : name === "resume"
                        ? Option.map(Schema.decodeOption(TargetsOne)(payload), (one) => [one.runId])
                        : name === "threadNotify" || name === "threadAsk"
                          ? Option.map(decodeTells(payload), (one) =>
                              one.thread === undefined &&
                              one.preferredThread === undefined &&
                              one.task === undefined &&
                              one.project === undefined &&
                              one.grant === undefined
                                ? [runTold(one.to)]
                                : [undefined],
                            )
                          : Option.none();
                  if (Option.isSome(targets) && Arr.every(targets.value, (run) => run === heals)) {
                    return;
                  }
                  return yield* new HostRefused({
                    reason: `${who.from.run} is a Heal of ${heals}: its agents may only notify or ask ${heals}'s agents on a Thread of their own, resume it, or register Markdown reports in their own Run's handoffs`,
                  });
                });
                const answer = handler(payload, options);
                return Stream.isStream(answer)
                  ? Stream.unwrap(Effect.as(refusal, answer))
                  : // WARNING: a handler that answers no Stream answers an Effect.
                    Effect.andThen(refusal, answer as Effect.Effect<object, HostRefused>);
              },
        ) as H,
    );

const DoorAsked = Schema.Struct({
  id: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.String),
  decision: Schema.optional(Schema.NullOr(Schema.String)),
  value: Schema.optional(Schema.String),
  control: Schema.optional(Schema.Literals(["hold", "stop"])),
  reason: Schema.optional(Schema.String),
  set: Schema.optional(Schema.Boolean),
  before: Schema.optional(Schema.String),
  text: Schema.optional(Schema.Unknown),
  offer: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  request: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Unknown),
});
const decodeDoorAsked = Schema.decodeUnknownOption(DoorAsked);

const startInputs = (asked: typeof DoorAsked.Type) => {
  const given = [
    ...Rec.toEntries(Predicate.isObject(asked.input) ? { ...asked.input } : {}),
    ...Rec.toEntries(Predicate.isObject(asked.text) ? { ...asked.text } : {}),
  ];
  return Rec.fromEntries(
    Arr.map(given, ([name, value]) => [
      name,
      scrub(Predicate.isString(value) ? value : stringifyJson(value)).text,
    ]),
  );
};

const isControlled = Schema.is(Controlled);
const doorOutcome = (name: string, answered: DoorReply["answer"]) => {
  const controlled = isControlled(answered) ? answered : undefined;
  const failedNow = controlled !== undefined && (!controlled.applied || controlled.left.length > 0);
  const outcome: ExecutionResult = {
    state: failedNow ? "failed" : "applied",
    note:
      controlled === undefined
        ? ""
        : controlled.applied
          ? (leftSaid(controlled) ?? "")
          : controlled.detail,
    ...(name !== "control" && "runId" in answered && { run: answered.runId }),
    ...(!failedNow &&
      (controlled?.changed === false ||
        ("fresh" in answered && !answered.fresh) ||
        ("followed" in answered && answered.followed !== undefined)) && {
        unchanged: true as const,
      }),
  };
  return outcome;
};

const doorAction = (name: string, asked: typeof DoorAsked.Type) => {
  const run = asked.runId ?? "";
  const action: Action | null =
    name === "start" && asked.id !== undefined
      ? {
          kind: "start",
          workflow: asked.id,
          inputs: startInputs(asked),
          ...(asked.task !== undefined && { task: asked.task }),
        }
      : asked.runId === undefined
        ? null
        : name === "answer"
          ? {
              kind: "answer",
              run,
              choiceId: asked.decision ?? "",
              answer: asked.value ?? "",
            }
          : name === "control"
            ? {
                kind: asked.control === "stop" ? "stop" : asked.set === false ? "release" : "hold",
                run,
                ...(asked.control === "hold" &&
                  asked.set &&
                  asked.reason !== undefined && {
                    reason: asked.reason,
                  }),
                ...(asked.control !== "stop" &&
                  asked.before !== undefined && { before: asked.before }),
              }
            : name === "resume"
              ? { kind: "resume", run }
              : name === "steer"
                ? {
                    kind: "deliver",
                    run,
                    text: isString(asked.text) ? asked.text : "",
                    mode: "now",
                  }
                : name === "followUp"
                  ? {
                      kind: "followup",
                      run,
                      text: isString(asked.text) ? asked.text : "",
                    }
                  : name === "invoke"
                    ? { kind: "take_offer", run, offer: asked.offer ?? "" }
                    : null;
  return action;
};
const DOOR_ACTS = new Set(["start", "answer", "control", "resume", "steer", "followUp", "invoke"]);

// WARNING: act, propose, confirm and steerAbout reach the same admission through carryOutAsked and carryOut.
const managerBound =
  (declared: Declared, dir: string) =>
  <H extends Record<string, (...args: ReadonlyArray<never>) => object>>(handlers: H) =>
    Effect.map(
      Effect.all([
        Effect.context<PlatformServices | Records>(),
        Effect.map(currentEnv.pipe(Effect.orDie), (env) => ({
          ...env,
          stateDir: dir,
        })),
      ]),
      ([bun, env]) =>
        // WARNING: each handler is replaced by one taking its arguments and answering its type.
        Rec.map(handlers, (handler, name) =>
          !DOOR_ACTS.has(name)
            ? handler
            : (payload: never, options: never) =>
                Effect.gen(function* () {
                  const client = servedAs(declared, options).client;
                  const actor = {
                    origin: stampIn(declared, client).origin,
                    ...voiceIn(declared, client),
                  };
                  // WARNING: DOOR_ACTS contains only unary RPCs with these success and error schemas.
                  const perform = () =>
                    handler(payload, options) as Effect.Effect<
                      DoorReply["answer"],
                      HostRefused | RequestConflict | StaleAct
                    >;
                  if (actor.project === undefined) {
                    return yield* perform();
                  }
                  const asked = Option.getOrUndefined(decodeDoorAsked(payload));
                  const action = asked === undefined ? null : doorAction(name, asked);
                  if (asked?.request === undefined || action === null) {
                    return yield* new HostRefused({
                      reason: `${name} could not be read for its Project's grants. Nothing was done.`,
                    });
                  }
                  const request = asked.request;
                  const step = activeStep(request, stepIn(declared, client));
                  const key = sha256Hex(canonical([name, payload]));
                  return yield* Effect.acquireUseRelease(
                    step === undefined
                      ? claimActs(actor, [{ request, act: action, key }])
                      : Effect.succeed(null),
                    (claims) =>
                      Effect.gen(function* () {
                        const claimed = claims?.claimed.get(request);
                        if (claimed?.state === "done") {
                          const reply = claimed.result.reply;
                          if (reply !== undefined) {
                            return reply.answer;
                          }
                          return yield* new HostRefused({
                            reason: `request ${request} has no saved response for this call`,
                          });
                        }
                        const again = answerClaimed(claimed, request);
                        if (again !== undefined) {
                          return yield* new HostRefused({ reason: again.note ?? "" });
                        }
                        const refused = yield* managerAdmission(
                          env,
                          action,
                          actor,
                          step?.held ?? new Map(),
                          name === "start" ? asked.project : undefined,
                        ).pipe(Effect.orDie);
                        if (refused !== null) {
                          return yield* new HostRefused({ reason: refused });
                        }
                        const log = (outcome: ExecutionResult, reply?: DoorReply) =>
                          logManagerAct(
                            env,
                            action,
                            { ...actor, requestId: request },
                            request,
                            outcome,
                            reply,
                          ).pipe(Effect.orDie);
                        const answer = yield* perform().pipe(
                          Effect.tapError((cause) =>
                            claims === null
                              ? Effect.void
                              : log({ state: "failed", note: cause.reason }),
                          ),
                        );
                        const reply = { key, answer };
                        if (step !== undefined) {
                          step.reply = reply;
                        } else if (claims !== null) {
                          yield* log(doorOutcome(name, answer), reply);
                        }
                        return answer;
                      }),
                    (claims) => claims?.release ?? Effect.void,
                  );
                }).pipe(Effect.provideContext(bun)),
        ) as H,
    );

export type HostClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof AllRpcs>,
  RpcClientError.RpcClientError
>;

const serialization = RpcSerialization.layerNdjson;

// WARNING: One entry per connection, never removed: prune on disconnect if hosts live for months.
type Declared = Map<
  number,
  {
    readonly frontDoor: FrontDoor;
    readonly from?: Where | undefined;
    readonly voice?: Voice;
    // WARNING: one per conversation declared on the channel, for as long as it is open.
    readonly voices?: ReadonlyMap<string, Voice>;
    readonly step?: string;
  }
>;

class Voiced extends Rpc.ServerClient {
  constructor(
    id: number,
    readonly voice: Voice,
  ) {
    super(id);
  }
}

const voiceIn = (declared: Declared, client: { readonly id: number }) =>
  client instanceof Voiced ? client.voice : declared.get(client.id)?.voice;

type Served = Parameters<Rpc.ToHandlerFn<Rpc.Any>>[1];

// WARNING: a chat channel's voice is its last declaration; a request naming its own is credited to that.
const servedAs = (declared: Declared, options: Served) => {
  const named = options.headers[VOICE_HEADER];
  const channel = declared.get(options.client.id);
  const voice =
    named === undefined || channel?.frontDoor !== "chat"
      ? Option.none()
      : Option.flatMap(conversationIn(named), (conversation) =>
          Option.fromNullishOr(channel.voices?.get(conversation)),
        );
  const served: Served = Option.isNone(voice)
    ? options
    : { ...options, client: new Voiced(options.client.id, voice.value) };
  return served;
};

// WARNING: each handler keeps its own type; only its options are rewritten.
const voicing =
  (declared: Declared) =>
  <H extends Record<string, (...args: ReadonlyArray<never>) => object>>(handlers: H) =>
    Rec.map(handlers, (handler) => (payload: never, given: never) => {
      const served = servedAs(declared, given);
      // WARNING: Served differs from each handler's options only in `rpc`, which it passes on unchanged.
      return handler(payload, served as never);
    }) as H;

const stampIn = (declared: Declared, client: { readonly id: number }) => {
  const channel = declared.get(client.id);
  return {
    origin: channel?.frontDoor ?? ("cli" as const),
    from: channel?.from,
  };
};

const stepIn = (declared: Declared, client: { readonly id: number }) =>
  declared.get(client.id)?.step;

type Development = { readonly development?: string };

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
        threadWake: ({ thread, runId, agent, text, request, sender: wakeSender }, { client }) =>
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
            if (peer === undefined) {
              return yield* new HostRefused({
                reason: "only a paired Machine can wake a waiting Thread asker",
              });
            }
            const runRecords = yield* RunRecords;
            const existingWaits = yield* runRecords.controlsOf(THREAD_WAIT, runId);
            let cleared = false;
            const targetKey = agent ?? "";
            for (const row of existingWaits) {
              const decoded = decodeThreadWait(row.data);
              if (
                (Option.isSome(decoded) && decoded.value.thread === thread) ||
                row.key === targetKey
              ) {
                yield* runRecords.setControl(THREAD_WAIT, runId, null, row.key);
                cleared = true;
              }
            }
            const steerActor: Asker =
              wakeSender?.origin === "agent" && wakeSender.run !== null && wakeSender.agent !== null
                ? {
                    origin: "agent",
                    from: {
                      run: wakeSender.run,
                      agent: wakeSender.agent,
                      machine: wakeSender.machine ?? {
                        installation: peer.installation,
                        name: peer.name,
                      },
                    },
                  }
                : wakeSender !== undefined
                  ? {
                      origin: wakeSender.origin,
                      ...(actor.from !== undefined && { from: actor.from }),
                    }
                  : {
                      origin: actor.origin,
                      ...(actor.from !== undefined && { from: actor.from }),
                    };
            const steered = yield* registry
              .steer({
                runId,
                ...(agent !== null && { agent }),
                text,
                request,
                actor: steerActor,
              })
              .pipe(Effect.result);
            const delivered =
              Result.isSuccess(steered) &&
              (steered.success.delivered || steered.success.queued === true);
            return { cleared, delivered };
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

type SteerAsked = {
  step?: string;
  readonly text: string;
  to?: string;
  readonly operation: string | null;
  readonly agent: string | null;
  readonly mode: string | null;
  attachments?: ReadonlyArray<Attached>;
};

const attachedAs = (into: string | null, paths: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    if (paths === undefined || paths.length === 0) {
      return undefined;
    }
    const refused = yield* attachmentRefusal(paths);
    if (refused !== null) {
      return yield* new HostRefused({ reason: `${REFUSED_INPUT}: ${refused}` });
    }
    return Arr.map(yield* namesIn(into, paths), ({ name, from }) => ({
      name,
      from,
    }));
  }).pipe(
    Effect.mapError((cause) =>
      Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
    ),
  );

// WARNING: Told to the caller but not kept as its request's answer.
class SteerUnanswered extends Schema.TaggedError<
  SteerUnanswered,
  { readonly brand: unique symbol }
>()("SteerUnanswered", {
  outcome: SteerOutcome,
}) {}

export const ACTED_KINDS = new Set<string>([
  ...ASKED_KINDS,
  "hold",
  "create_task",
  "project_create",
  "project_star",
  "project_unstar",
  "project_archive",
  "project_restore",
  "project_link_linear",
  "project_set_repository",
  "project_shared_branch",
  "project_suggestion_dismiss",
  "project_unlink_linear",
  "project_describe",
  "project_artefact_remove",
  "project_artefact_restore",
  "linear_intake",
  "issue_intake",
  "linear_publish",
  "linear_progress",
  "linear_move_back",
  "task_file",
  "task_follow",
  "task_unfollow",
  "task_archive",
  "task_restore",
  "task_chat",
  "manager_open",
  "manager_set",
  "manager_tell",
  "manager_rotate",
  "manager_undo",
  "manager_reply",
  "task_start",
  "task_edit_spec",
  "task_adopt_plan",
  "criterion_tick",
  "task_post",
  "task_decision",
  "task_challenge",
  "task_resolve",
  "commitment_open",
  "commitment_check",
  "commitment_close",
]);
const ACT_REVISIONS_KEPT = 1024;

const outcomeOf: (result: OpResult) => SteerOutcome = (result) =>
  result.ok
    ? {
        ok: true,
        code: null,
        human: result.human,
        data: fromText(toText(result.data)),
      }
    : {
        ok: false,
        code: result.error.code,
        human: result.error.message,
        data: fromText(toText(result.error.details ?? {})),
      };

// WARNING: Through JSON text: an undefined field is dropped rather than refused.
const toText = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
const fromText = Schemaflow(
  Schema.decodeResult(Schema.fromJsonString(Schema.Json)),
  Result.getOrThrow,
);

const factsOfRun = (registry: typeof Registry.Service, dir: string, runId: string) =>
  Effect.map(registry.view(runId), (view) => (view === null ? undefined : factsOfView(dir, view)));

// WARNING: History is not counted, so omitted is 1 while a further page exists.
const historyPage = <A extends { readonly facts: RunFacts; readonly revision: number }>(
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

const HISTORY_BATCH = 200;

const servingEnv = (dir: string) =>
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
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const inbox = Option.getOrUndefined(yield* Effect.serviceOption(TaskChatInbox));
    const boardReactivity = Option.getOrUndefined(
      yield* Effect.serviceOption(Reactivity.Reactivity),
    );
    let waitsCached: ReadonlyMap<string, string> | undefined;
    if (boardReactivity !== undefined) {
      const unwatchThreads = boardReactivity.registerUnsafe([THREADS], () => {
        waitsCached = undefined;
      });
      yield* Effect.addFinalizer(() => Effect.sync(unwatchThreads));
    }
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
    const withThreads = (views: ReadonlyArray<TaskView>) =>
      Effect.gen(function* () {
        const waits =
          sql === undefined
            ? new Map<string, string>()
            : waitsCached !== undefined
              ? waitsCached
              : yield* threadWaits.pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.tap((read) =>
                    Effect.sync(() => {
                      if (boardReactivity !== undefined) {
                        waitsCached = read;
                      }
                    }),
                  ),
                );
        const held = inbox === undefined ? new Map<string, number>() : yield* inbox.held;
        return heldOver(waitingOver(views, waits), held);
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
        const finalViews = yield* withThreads(
          withChats(yield* handOversOn(built.views, built.run)),
        );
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
      const finalViews = yield* withThreads(withChats(yield* handOversOn(views, built.run)));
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

class SharedBoard extends Context.Service<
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
  THREADS,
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

const targetOf = Schema.decodeUnknownOption(
  Schema.Struct({
    run: Schema.String,
    step: Schema.optional(Schema.String),
    before: Schema.optional(Schema.String),
  }),
);

const recordSources = (opts: { readonly panels: MrPanels | null }) =>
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

const doorFeedLayer = (door: EngineEnd, panels: MrPanels) =>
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

const sideJobsLayer = (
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

const agentsWriting = (stateDir: string, paths: ReadonlyArray<string>) =>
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

const CLEANUP_TRAIL = 50;

const SETTINGS_TRAIL = 50;
const HELLE_TRAIL = 200;
const DEFINITIONS_TRAIL = 50;
const USAGE_TRAIL = 200;
const FILES_TRAIL = 1000;
const UPLOADS_TRAIL = 1000;
const Written = Schema.Struct({ path: Schema.String, bytes: Schema.Int });
const Edited = Schema.Struct({ path: Schema.String, replaced: Schema.Int });

// WARNING: A Herd's key names one directory under the state directory, never above it.
const isHerdName = (herd: string) => herd !== "." && herd !== ".." && /^[^/\\]+$/.test(herd);

const finishTakenOver = (stateDir: string) =>
  Effect.gen(function* () {
    const checks = yield* CheckProcesses;
    const { finishCheck, noVerdict } = yield* Effect.promise(() => import("./verify"));
    const { noteVerification } = yield* Effect.promise(() => import("./metrics"));
    const followed = new Map<string, Deferred.Deferred<Verification, HostRefused>>();
    for (const record of yield* checks.takenOver) {
      if (record.by !== "agent") {
        continue;
      }
      const done = yield* Deferred.make<Verification, HostRefused>();
      followed.set(record.id, done);
      yield* Effect.scoped(
        checks.claim(record.id).pipe(
          Effect.flatMap((running) =>
            running === null
              ? Effect.never
              : running.collected(
                  running.exit.pipe(Effect.mapError(noVerdict(record.name, "exit status", "read"))),
                ),
          ),
          Effect.flatMap((exit) => finishCheck(record.id, record.name, exit)),
        ),
      ).pipe(
        Effect.tap((verification) =>
          noteVerification(evidenceDir(stateDir, record.run), verification),
        ),
        Effect.mapError((cause) => new HostRefused({ reason: `invalid_state: ${cause.why}` })),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(done, exit)),
        Effect.forkScoped,
      );
    }
    return followed;
  });

export const newsOwner = Effect.fn("Host.newsOwner")(function* (runId: string) {
  const run = yield* Store.use((store) => store.run(runId));
  const task = run === null || run.task === null ? null : yield* readTask(run.task);
  return task?.project ?? null;
});

const OutboxAskPayload = Schema.Struct({
  ...AskInput.fields,
  request: Schema.String,
  preferredThread: Schema.optionalKey(Schema.String),
});
const OutboxReplyPayload = Schema.Struct({
  ...ReplyInput.fields,
  request: Schema.String,
});
const OutboxEscalatePayload = Schema.Struct({
  ...EscalateInput.fields,
  request: Schema.String,
});
const OutboxNotifyPayload = Schema.Struct({
  ...NotifyInput.fields,
  request: Schema.String,
  preferredThread: Schema.optionalKey(Schema.String),
});
const OutboxWakePayload = Schema.Struct({
  thread: Schema.String,
  runId: Schema.String,
  agent: Schema.NullOr(Schema.String),
  text: Schema.String,
  request: Schema.String,
  sender: Schema.optionalKey(ThreadWakeSender),
});
const encodeOutboxAsk = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(OutboxAskPayload)),
  Result.getOrThrow,
);
const decodeOutboxAsk = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxAskPayload));
const encodeOutboxReply = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(OutboxReplyPayload)),
  Result.getOrThrow,
);
const decodeOutboxReply = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxReplyPayload));
const encodeOutboxEscalate = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(OutboxEscalatePayload)),
  Result.getOrThrow,
);
const decodeOutboxEscalate = Schema.decodeUnknownOption(
  Schema.fromJsonString(OutboxEscalatePayload),
);
const encodeOutboxNotify = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(OutboxNotifyPayload)),
  Result.getOrThrow,
);
const decodeOutboxNotify = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxNotifyPayload));
const encodeOutboxWake = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(OutboxWakePayload)),
  Result.getOrThrow,
);
const decodeOutboxWake = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxWakePayload));

const isTransientPeerError = (cause: unknown) =>
  Schema.is(MachineUnreachable)(cause) ||
  cause instanceof HostUnavailable ||
  Predicate.isTagged(cause, "RpcClientError");

const newPreferredThreadId = Effect.sync(() => {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  let hex = "";
  for (const byte of bytes) {
    hex += Str.padStart(2, "0")(byte.toString(16));
  }
  return `thread-${hex}`;
});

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
  outboxLinked?: Queue.Dequeue<Peer>,
) =>
  ServedFrontDoorRpcs.toLayer(
    Effect.gen(function* () {
      const registry = yield* Registry;
      const layerScope = yield* Effect.scope;
      const checks = yield* CheckProcesses;
      const offerShared = Effect.asVoid(Effect.forkIn(userDirMoved, layerScope));
      const hosted = yield* Effect.context<HostServices | Registry>();
      const reliance = yield* Reliance;
      const facts = Option.getOrUndefined(yield* Effect.serviceOption(MovedFacts));
      const {
        env,
        herdr,
        bun,
        manualSweepers,
        listed,
        changed,
        writes,
        projected,
        projectsOf,
        nudged,
        nudges,
        ...shared
      } = yield* SharedBoard;
      const taskRuns: TaskRuns = (tasks) =>
        registry.scoped({ _tag: "tasks", tasks }).pipe(Effect.map(Arr.map(shared.factsOf)));
      const collecting = yield* Collecting;
      const forgeHttp = yield* ForgeHttp;
      const failedSuggestions = new Map<string, string>();
      const creating = yield* Semaphore.make(1);
      const createWaiting = createSuggested(env, failedSuggestions).pipe(
        creating.withPermits(1),
        Effect.provideContext(bun),
        Effect.ignore({ log: "Warn" }),
      );
      yield* Effect.forkScoped(
        shared.built.pipe(
          Stream.filter(({ board }) => board.suggestions.length > 0),
          Stream.runForEach(() => createWaiting),
        ),
      );
      const first = projected();
      const projectedAt = shared.noted();
      const head = liveHerds(herdr, env).pipe(
        Effect.map((sessions) => ({
          installation,
          build: BUILD,
          ...development,
          protocol: PROTOCOL,
          files: true,
          artefacts: true,
          taskChatText: true,
          herds: Arr.flatMap(sessions, ({ herd }) => (herd === null ? [] : [{ id: herd }])),
        })),
        Effect.provideContext(bun),
        Effect.orDie,
      );
      const boards = Stream.concat(
        first === null
          ? Stream.empty
          : Stream.fromEffect(
              projectsOf(first).pipe(
                Effect.provideContext(bun),
                Effect.orDie,
                // WARNING: the projection covers only what the host saw at startup, so a post-restart write waits for a real build.
                Effect.map((projects) => ({
                  covers: projectedAt,
                  board: { tasks: first, projects },
                })),
              ),
            ),
        shared.built.pipe(
          Stream.map(({ covers, board }) => ({
            covers,
            board: {
              tasks: board.views,
              projects: board.projects,
              suggestions: board.suggestions,
            },
          })),
        ),
      );
      const published = yield* publishBoard({
        head,
        boards,
        noted: shared.noted,
        bound: BOARD_OUTBOX_BYTES,
        prepare: (board) =>
          Effect.map(
            Effect.forEach(board.tasks, (view) => fullOf(view, lastLinesOf)),
            (tasks) => ({ ...board, tasks }),
          ),
      });
      const faces = yield* publishBoard({
        head,
        boards,
        noted: shared.noted,
        bound: BOARD_OUTBOX_BYTES,
        prepare: (board) => Effect.succeed({ ...board, tasks: Arr.map(board.tasks, faceOf) }),
      });
      const usage = yield* Usage;
      const harnesses = yield* HarnessCatalogues;
      const schedules = yield* Schedules;
      const artefacts = yield* Artefacts;
      // WARNING: Trimming rewrites the trail through one temporary file: one read records at a time.
      const recordingUsage = yield* Semaphore.make(1);
      const recordingShell = yield* Semaphore.make(1);
      // WARNING: Two doors acknowledging at once must still leave one seen line.
      const seeing = yield* Semaphore.make(1);
      // WARNING: Kept for the host's life: evict by age if a host lives for months.
      const record = yield* recordSources({ panels });
      const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
      const told = (paths: ReadonlyArray<string>) =>
        Effect.forEach(
          paths,
          (path) =>
            Effect.gen(function* () {
              if (Str.startsWith(`${env.stateDir}/`)(path)) {
                if (model !== undefined) {
                  yield* model.invalidate(path);
                }
                return;
              }
              if (Str.startsWith(`${env.userDir}/`)(path)) {
                yield* offerShared;
              }
              const at = Str.lastIndexOf("/workflows")(path);
              if (Option.isNone(at)) {
                return;
              }
              const dir = Str.slice(0, at.value + "/workflows".length)(path);
              const rows = yield* ModuleRevisions;
              yield* rows.put(dir, yield* revisionOf(dir));
            }),
          { discard: true },
        );
      // WARNING: a retried request answers with the revision it first had; read anew it would be the Run's current one.
      const actRevisions = new Map<string, RunRevision>();
      const revisionOfAct = (request: string, index: number, now: RunRevision) => {
        const key = `${request}#${index}`;
        const first = actRevisions.get(key);
        if (first !== undefined && first.epoch === now.epoch) {
          return first;
        }
        if (actRevisions.size >= ACT_REVISIONS_KEPT) {
          const oldest = actRevisions.keys().next();
          if (oldest.done !== true) {
            actRevisions.delete(oldest.value);
          }
        }
        actRevisions.set(key, now);
        return now;
      };
      const { serve } = yield* Foreground;
      const stepStill = (run: string, step: string | undefined, shown: RunRevision | undefined) =>
        Effect.gen(function* () {
          if (shown === undefined || step === undefined || record === undefined) {
            return;
          }
          const flow = yield* recordFlow(record, run).pipe(
            Effect.provideContext(bun),
            Effect.orElseSucceed(() => null),
          );
          const node = Option.getOrUndefined(
            Option.flatMap(
              Arr.findFirst(flow?.lanes ?? [], (lane) => lane.run === run),
              (lane) => Arr.findFirst(lane.nodes, (one) => one.id === step),
            ),
          );
          if (node === undefined || !FINISHED_STEPS.has(node.state)) {
            return;
          }
          const { model } = record;
          const at = model.finishedAt(run, step, model.revision(run).seq);
          if (shown.epoch !== model.epoch || at > shown.seq) {
            return yield* new StaleAct({
              run,
              step,
              reason: `${node.title} has finished since the record you acted on was shown`,
            });
          }
        });
      const followed = yield* finishTakenOver(env.stateDir).pipe(Effect.provideContext(hosted));
      const stampOf = (client: { readonly id: number }) => stampIn(declared, client);
      const doorOf = (client: { readonly id: number }) => stampOf(client).origin;
      const askerOf: (client: { readonly id: number }) => Asker = (client) => ({
        origin: doorOf(client),
        ...voiceIn(declared, client),
      });
      const whoOf = (client: { readonly id: number }) => ({
        ...askerOf(client),
        ...stampOf(client),
      });
      const parkHealedBy = (client: { readonly id: number }) =>
        Effect.gen(function* () {
          const who = stampOf(client);
          if (who.origin !== "agent" || who.from?.run === undefined) {
            return undefined;
          }
          const view = yield* registry.view(who.from.run).pipe(Effect.orElseSucceed(() => null));
          if (view?.heals === undefined) {
            return undefined;
          }
          return Option.getOrElse(
            Schema.decodeUnknownOption(Schema.String)(view.input["park"]),
            () => "",
          );
        });
      const closedTo = (client: { readonly id: number }) =>
        whoOf(client).origin === "desktop"
          ? []
          : Arr.map(SESSION_STORES, (store) => `${env.home}/${store}`);
      // WARNING: An agent settled while Collie waits on its Output is told its verify ended, or it waits forever.
      const toldVerifyEnded = (client: { readonly id: number }, verified: Verification) => {
        const asker = whoOf(client);
        const { run, agent } = asker.from ?? {};
        if (asker.origin !== "agent" || run === undefined || agent === undefined) {
          return Effect.void;
        }
        return Effect.gen(function* () {
          if (!(yield* collecting.has(run, agent))) {
            return;
          }
          if (!isSettled(yield* herdr.agentStatus(agent).pipe(Effect.provideContext(bun)))) {
            return;
          }
          yield* registry.steer({
            runId: run,
            agent,
            mode: "boundary",
            request: `verify-${verified.id}`,
            text: `Your collie verify "${verified.name}" ended: ${verified.result} (exit ${verified.exit}) at ${verified.end.head_sha}. Its log: ${verified.log ?? "none kept"}`,
          });
        }).pipe(
          Effect.catch((cause) =>
            runLog(
              env.stateDir,
              run,
            )(
              `${agent}: could not be told its verify ${verified.id} ended (${reason(cause)})`,
            ).pipe(Effect.provideContext(bun), Effect.ignore),
          ),
        );
      };
      type Carrying = ReturnType<typeof carryOut>;
      type Carried = Exit.Exit<Effect.Success<Carrying>, Effect.Error<Carrying>>;
      const carrying = new Map<string, Deferred.Deferred<Carried>>();
      const carryingProposals = new Map<string, number>();
      const carryingKey = (proposal: string, request: string, pick: Picked) =>
        stringifyJson([proposal, request, pick.option ?? null, pick.words ?? null]);
      const carriedBy = (proposal: string, request: string, pick: Picked) => {
        const running = carrying.get(carryingKey(proposal, request, pick));
        return running === undefined ? null : Effect.flatten(Deferred.await(running));
      };
      const carryProposal = (
        proposal: string,
        request: string,
        pick: Picked,
        run: () => Carrying,
      ) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const running = carriedBy(proposal, request, pick);
            if (running !== null) {
              return yield* running;
            }
            const active = carryingProposals.get(proposal) ?? 0;
            if (active > 0) {
              return yield* new ProposalRefused({
                refused: "not_pending",
                detail: `"${proposal}" is already confirmed`,
              });
            }
            const allowUnstarted = true;
            carryingProposals.set(proposal, active + 1);
            const done = yield* Deferred.make<Carried>();
            carrying.set(carryingKey(proposal, request, pick), done);
            const exit = yield* Effect.exit(
              run().pipe(Effect.provideService(AllowUnstartedProposalResume, allowUnstarted)),
            );
            const remaining = (carryingProposals.get(proposal) ?? 1) - 1;
            if (remaining <= 0) {
              carryingProposals.delete(proposal);
            } else {
              carryingProposals.set(proposal, remaining);
            }
            carrying.delete(carryingKey(proposal, request, pick));
            yield* Deferred.succeed(done, exit);
            return yield* exit;
          }),
        );
      // WARNING: In the host's scope: a caller that stops waiting leaves the control running.
      const controls = yield* Effect.scope;
      const controlling = new Map<
        string,
        {
          readonly operation: string;
          readonly asked: string;
          readonly joined: Effect.Effect<typeof Controlled.Type, HostRefused | RequestConflict>;
        }
      >();
      const askerEnv = (client: { readonly id: number }) => ({
        ...env,
        hostStamp: stamp,
        asker: whoOf(client),
      });
      const trail = (runId: string) => runDir(env.stateDir, runId);
      const askersHerd = (client: { readonly id: number }) =>
        machineHerd(askerEnv(client)).pipe(Effect.orElseSucceed(() => null));
      // WARNING: A host that dies between acting and recording leaves that one unrecorded.
      const fresh = <A extends { readonly fresh: boolean }, I extends Schema.Json, E>(
        runId: (value: A) => string,
        line: {
          readonly operation: string;
          readonly request: string;
          readonly origin: FrontDoor;
          readonly from?: Where | undefined;
          readonly asked?: Schema.Json | undefined;
          readonly result: Schema.Codec<A, I>;
        },
        act: Effect.Effect<A, E, HostServices>,
      ) =>
        act.pipe(
          Effect.tap((value) =>
            value.fresh
              ? recordAudit(trail(runId(value)), { ...line, value }).pipe(Effect.orDie)
              : Effect.void,
          ),
          Effect.provideContext(hosted),
        );
      const attachedFor = <A, E, R>(
        paths: ReadonlyArray<string> | undefined,
        act: (asked: { readonly attachments: Schema.Json } | undefined) => Effect.Effect<A, E, R>,
      ) =>
        attachedAs(null, paths).pipe(
          Effect.provideContext(bun),
          Effect.flatMap((attached) =>
            act(attached === undefined ? undefined : { attachments: attached }),
          ),
        );
      const known = (runId: string) =>
        registry.view(runId).pipe(
          Effect.filterOrFail(
            (view) => view !== null,
            () => new HostRefused({ reason: `no Run ${runId}` }),
          ),
        );
      interface OwnedBy {
        readonly facts: Owner;
        readonly run: RunFacts | undefined;
        readonly trail: string;
        readonly address: { readonly owner: string; readonly run?: string };
      }
      // WARNING: a Project's artefacts are kept with its own audit, never in a Run's directory.
      const ownerAsked = (asked: { readonly runId?: string; readonly project?: string }) => {
        const { runId, project } = asked;
        if ((runId === undefined) === (project === undefined)) {
          return Effect.fail(
            new HostRefused({
              reason: "Name either a Run or a Project, not both or neither",
            }),
          );
        }
        if (runId !== undefined) {
          return Effect.map(known(runId), (view) => {
            const run = factsOfView(env.stateDir, view);
            const owned: OwnedBy = {
              facts: run,
              run,
              trail: trail(runId),
              address: { owner: runId, run: runId },
            };
            return owned;
          });
        }
        return readProject(project!).pipe(
          Effect.filterOrFail(
            (found) => found !== null,
            () => new HostRefused({ reason: `No Project "${project}" here.` }),
          ),
          Effect.map((found) => {
            const facts = projectOwner(env.stateDir, found.id);
            const owned: OwnedBy = {
              facts,
              run: undefined,
              trail: facts.dir,
              address: { owner: found.id },
            };
            return owned;
          }),
        );
      };
      const mrsOfTask = (view: RunView) =>
        Effect.gen(function* () {
          const runs =
            view.task === null ? [view] : yield* registry.scoped({ _tag: "task", task: view.task });
          return yield* ownedMrs(Arr.map(runs, (one) => factsOfView(env.stateDir, one)));
        }).pipe(Effect.provideContext(bun));
      const offersOn = Effect.fn("Host.offersOn")(function* (runId: string) {
        const own = yield* registry.offers(runId);
        const view = yield* registry.view(runId);
        const mrs = view === null ? [] : yield* mrsOfTask(view);
        if (mrs.length < 2) {
          return own;
        }
        const owned = yield* Effect.forEach(mrs, (one) =>
          registry.offers(one.owner).pipe(
            Effect.orElseSucceed(() => {
              const returned: ReadonlyArray<Offer> = [];
              return returned;
            }),
            Effect.map((offers) => ({
              run: one.owner,
              named: one.short,
              offers,
            })),
          ),
        );
        return taskOffers(runId, own, owned);
      });
      const disposedOn = (kind: Disposition["kind"], ref: string) =>
        Effect.fn("Host.disposedOn")(function* (view: RunView) {
          const asked = { run: view.runId, ref };
          const said = Str.toLowerCase(Str.trim(ref));
          if (said === "") {
            return asked;
          }
          // WARNING: for superseded, --ref names what replaced this Run (another MR/Run), never which MR of this Task to reroute onto.
          if (kind === "superseded") {
            return asked;
          }
          const mrs = yield* mrsOfTask(view);
          const id = yield* mrIdIn(ref, view.cwd, shell);
          const named = Arr.findFirst(
            mrs,
            (one) =>
              one.id === id ||
              Str.toLowerCase(one.short) === said ||
              Str.toLowerCase(one.label) === said,
          );
          if (Option.isSome(named)) {
            return { run: named.value.owner, ref: named.value.id };
          }
          const anMr = id !== null || (readMrRef(ref) ?? readMrRef(`mr:${said}`)) !== null;
          if (mrs.length === 0 || !anMr) {
            return asked;
          }
          // WARNING: for merged, an external replacement MR is allowed except on a multi-MR fan-out parent owning no MR or branch.
          if (
            kind === "merged" &&
            (mrs.length <= 1 ||
              Arr.some(mrs, (one) => one.owner === view.runId) ||
              view.branch !== null)
          ) {
            return asked;
          }
          return yield* new HostRefused({
            reason: `${ref} is not one of this Task's merge requests: ${Arr.join(
              Arr.map(mrs, (one) => one.label),
              ", ",
            )}`,
          });
        }, Effect.provideContext(bun));
      const localSuccessorOn = Effect.fn("Host.localSuccessorOn")(function* (
        view: RunView,
        ref: string,
      ) {
        const here = env.machine ?? machineName();
        const named = Arr.filter(refRuns(ref, here), (id) => id !== view.runId);
        if (named.length !== 1) {
          return undefined;
        }
        const target = yield* registry.view(named[0]!);
        if (target === null) {
          return undefined;
        }
        const ownMr = mrOf(factsOfView(dir, view));
        const own = ownMr === null ? null : yield* mrIdIn(ownMr, view.cwd, shell);
        const rawOwnRepo = own === null ? yield* projectHere(view.cwd, shell) : mrIdProject(own);
        const ownRepo = rawOwnRepo === null ? null : Str.toLowerCase(rawOwnRepo);
        const targetMrRef = mrOf(factsOfView(dir, target));
        const targetMr =
          targetMrRef === null ? null : yield* mrIdIn(targetMrRef, target.cwd, shell);
        const rawTargetRepo =
          targetMr === null ? yield* projectHere(target.cwd, shell) : mrIdProject(targetMr);
        const targetRepo = rawTargetRepo === null ? null : Str.toLowerCase(rawTargetRepo);
        const sameTask = (view.task ?? view.runId) === (target.task ?? target.runId);
        if (sameTask) {
          if (ownMr !== null || targetMr === null) {
            return undefined;
          }
          return {
            carrier: view.runId,
            successor: {
              machine: { installation, name: here },
              run: target.runId,
              task: target.task,
              work: { mr: targetMr, repository: targetRepo, branch: view.branch },
            },
          };
        }
        const sameMr = own !== null && own === targetMr;
        const sameBranch =
          (own === null || targetMr === null) &&
          view.branch !== null &&
          view.branch === target.branch &&
          ownRepo !== null &&
          ownRepo === targetRepo;
        if (!sameMr && !sameBranch) {
          return undefined;
        }
        return {
          carrier: view.runId,
          successor: {
            machine: { installation, name: here },
            run: target.runId,
            task: target.task,
            work: { mr: own, repository: ownRepo, branch: view.branch },
          },
        };
      }, Effect.provideContext(bun));
      const successorOn = Effect.fn("Host.successorOn")(function* (view: RunView, ref: string) {
        const here = env.machine ?? machineName();
        const short = (name: string) => Str.split(name, ".")[0];
        const refs = Arr.filter(
          qualifiedRuns(ref),
          (one) => one.machine !== here && one.machine !== short(here),
        );
        if (refs.length === 0) {
          return undefined;
        }
        if (refs.length !== 1) {
          return yield* new HostRefused({
            reason: "a handoff must name one successor",
          });
        }
        const named = refs[0]!;
        const matches = Arr.filter(
          yield* peersOf(dir),
          (peer) => peer.name === named.machine || short(peer.name) === named.machine,
        );
        if (matches.length !== 1) {
          return yield* new HostRefused({
            reason: `successor ${ref} has no unambiguous paired Machine`,
          });
        }
        const peer = matches[0]!;
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* connectPeer(dir, peer.name, {
              as: "host",
              client: here,
              stamp,
            });
            const identity = yield* remote.identity();
            if (
              identity.installation !== peer.installation ||
              identity.installation === installation
            ) {
              return yield* new HostRefused({
                reason: `successor ${ref} did not answer as its paired Machine`,
              });
            }
            const target = yield* remote.runWork({ runId: named.run });
            if (target === null) {
              return yield* new HostRefused({
                reason: `successor ${ref} does not exist`,
              });
            }
            const owning = Arr.findFirst(
              yield* mrsOfTask(view),
              (one) => one.id === target.work.mr,
            );
            const helper = mrOf(factsOfView(dir, view)) === null;
            const carrier =
              helper && Option.isSome(owning) ? yield* known(owning.value.owner) : view;
            const ownMr = mrOf(factsOfView(dir, carrier));
            const own = ownMr === null ? null : yield* mrIdIn(ownMr, carrier.cwd, shell);
            const rawRepo =
              own === null ? yield* projectHere(carrier.cwd, shell) : mrIdProject(own);
            const repository = rawRepo === null ? null : Str.toLowerCase(rawRepo);
            const targetRepo =
              target.work.repository === null ? null : Str.toLowerCase(target.work.repository);
            const sameMr = own !== null && own === target.work.mr;
            const sameBranch =
              (own === null || target.work.mr === null) &&
              carrier.branch !== null &&
              carrier.branch === target.work.branch &&
              repository !== null &&
              repository === targetRepo;
            if (!sameMr && !sameBranch) {
              return yield* new HostRefused({
                reason: `successor ${ref} does not carry this Run's work`,
              });
            }
            return {
              carrier: carrier.runId,
              successor: {
                machine: { installation: peer.installation, name: peer.name },
                run: target.run,
                task: target.task,
                work: { mr: own, repository, branch: carrier.branch },
              },
            };
          }),
        ).pipe(
          Effect.timeout(ASK_TIMEOUT),
          Effect.mapError((cause) =>
            Schema.is(HostRefused)(cause)
              ? cause
              : new HostRefused({
                  reason: `successor ${ref} could not be verified: ${reason(cause)}`,
                }),
          ),
          Effect.provideContext(bun),
        );
      });
      const auditedControl =
        (
          runId: string,
          operation: string,
          request: string,
          who: Asker & { readonly from?: Where | undefined },
          reason?: string,
        ) =>
        (
          act: (
            view: RunView,
          ) => Effect.Effect<typeof Controlled.Type, HostRefused | RequestConflict, HostServices>,
        ) => {
          const work = Effect.flatMap(known(runId), (view) =>
            once(
              trail(runId),
              {
                operation,
                request,
                ...who,
                reason,
                asked: { reason: reason ?? null },
                result: Controlled,
              },
              act(view),
            ),
          ).pipe(Effect.provideContext(hosted));
          const key = stringifyJson([runId, request]);
          const asked = stringifyJson([operation, reason ?? null, askerKey(who)]);
          return Effect.suspend(() => {
            const running = controlling.get(key);
            if (running !== undefined) {
              return running.asked === asked
                ? running.joined
                : Effect.fail(
                    new RequestConflict({
                      request,
                      reason: `request "${request}" is already running ${running.operation} for another asker or something else`,
                    }),
                  );
            }
            const done = Deferred.makeUnsafe<
              typeof Controlled.Type,
              HostRefused | RequestConflict
            >();
            const joined = Deferred.await(done);
            controlling.set(key, { operation, asked, joined });
            return work.pipe(
              Effect.ensuring(Effect.sync(() => controlling.delete(key))),
              Deferred.into(done),
              Effect.forkIn(controls),
              Effect.andThen(joined),
            );
          });
        };
      const refusedPlainly = <A, E, R extends PlatformServices | Records>(
        effect: Effect.Effect<A, E, R>,
      ) =>
        effect.pipe(
          Effect.mapError((cause) =>
            Schema.is(RequestConflict)(cause) || Schema.is(HostRefused)(cause)
              ? cause
              : new HostRefused({ reason: reason(cause) }),
          ),
          Effect.provideContext(bun),
        );
      const filesOnce = <A, I extends Schema.Json, E, R>(
        line: Parameters<typeof once<A, I, E, R>>[1],
        act: Effect.Effect<A, E, R>,
      ) =>
        Effect.gen(function* () {
          const trail = (yield* Path.Path).join(env.stateDir, "files");
          const done = yield* once(trail, line, act);
          yield* trimAudit(trail, FILES_TRAIL).pipe(Effect.orDie);
          return done;
        });
      const plainly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.mapError((cause) =>
            Schema.is(ProposalRefused)(cause) ||
            Schema.is(RequestConflict)(cause) ||
            Schema.is(HostRefused)(cause)
              ? cause
              : new HostRefused({ reason: reason(cause) }),
          ),
          Effect.provideContext(bun),
          Effect.provideContext(hosted),
        );
      const answeredOnce = <A, E, R>(
        proposal: string,
        hash: string,
        request: string,
        kind: "confirmed" | "declined",
        actor: Asker,
        answer: Picked,
        act: (
          file: string,
          lines: ReadonlyArray<ProposalLine> | null,
        ) => Effect.Effect<A, E | ProposalRefused | RequestConflict, R>,
      ) =>
        Effect.gen(function* () {
          const file = yield* journalOf(proposal);
          if (file === null) {
            return yield* new ProposalRefused({
              refused: "not_found",
              detail: `no proposal "${proposal}"`,
            });
          }
          const lines = yield* readProposals(file);
          const found = Option.getOrUndefined(
            Arr.findFirst(
              lines,
              (line): line is ProposalRecord => line.kind === "proposal" && line.id === proposal,
            ),
          );
          if (found?.content_hash !== hash) {
            return yield* new ProposalRefused({
              refused: "hash_mismatch",
              detail: `"${proposal}" is ${found?.content_hash}, not ${hash}`,
            });
          }
          if (found.escalation !== undefined && !speaksForHuman(actor)) {
            return yield* new ProposalRefused({
              refused: "operator_only",
              detail: "Only the human or chat carrying their words can answer an Escalation.",
            });
          }
          const prior = answeredBy(lines, request);
          if (prior === undefined) {
            return yield* act(file, null);
          }
          if (
            prior.kind !== kind ||
            prior.id !== proposal ||
            prior.option !== answer.option ||
            prior.words !== answer.words
          ) {
            return yield* new RequestConflict({
              request,
              reason: `request "${request}" already ${prior.kind} ${prior.id}`,
            });
          }
          return yield* act(file, lines);
        }).pipe(plainly);
      const changeOf = (runId: string, mr: string) =>
        Effect.gen(function* () {
          const changes = record === undefined ? null : yield* recordChanges(record, runId);
          const ref = readMrRef(mr) ?? readMrRef(`mr:${mr}`);
          const same = (other: string) => {
            const one = readMrRef(other);
            return (
              one !== null && ref !== null && one.project === ref.project && one.iid === ref.iid
            );
          };
          if (changes === null) {
            return yield* new HostRefused({ reason: `no Run ${runId}` });
          }
          if (ref === null || !Arr.some(changes, same)) {
            return yield* new HostRefused({
              reason: `${mr} is not a change of ${runId}`,
            });
          }
          return ref;
        });
      const takeUpRun = (view: RunView, recoveryPark?: string, healing?: string) =>
        takeUp({ registry, stateDir: env.stateDir }, view, recoveryPark, healing);
      const progressFor = (runId: string) =>
        Effect.gen(function* () {
          const view = yield* registry.view(runId);
          if (view === null) {
            return null;
          }
          const board = (yield* shared.latest).views;
          const card = Option.getOrUndefined(
            Arr.findFirst(board, (one) => one.runs.includes(runId)),
          );
          const mr = card?.run === runId ? card.mr : null;
          const id = mr === null ? null : yield* mrIdIn(mr, view.cwd, shell);
          const forged = id === null ? undefined : (yield* readForge(env.stateDir)).get(id);
          return {
            ready: readinessOfRun(runId, card, terminalStatus(view.status)),
            ci: forged?.checks ?? null,
            steps: yield* operationsOf(runId),
            mrs: card?.mrs,
          };
        }).pipe(Effect.provideContext(bun));
      yield* Effect.forkScoped(
        recoverParks({
          env,
          herdr,
          views: registry.scoped({ _tag: "live" }),
          reconnects,
          panels,
          targetBranch: registry.targetBranch,
          resume: (view, request, park) =>
            auditedControl(view.runId, "resume", request, { origin: "host" })((known) =>
              Effect.gen(function* () {
                if (
                  (yield* machineMemory(env)).short ||
                  configValue(yield* readConfig(env.userDir), "recovery.resume") === false
                ) {
                  return {
                    runId: view.runId,
                    control: STOP,
                    set: false,
                    left: [],
                    applied: false,
                    detail: "Recovery waits for memory or its setting",
                  };
                }
                return yield* takeUpRun(known, park);
              }).pipe(Effect.mapError((cause) => new HostRefused({ reason: reason(cause) }))),
            ),
        }).pipe(Effect.provideContext(hosted)),
      );
      yield* Effect.forkScoped(
        healParks({
          env,
          herdr,
          views: registry.scoped({ _tag: "live" }),
          start: (view, healer, request, park) =>
            Effect.gen(function* () {
              const admitted = yield* registry.start({
                generation: yield* registry.resolve({
                  project: view.project,
                  id: healer,
                }),
                request,
                project: view.project,
                input: { run: view.runId, park },
                task: view.task,
                heals: view.runId,
              });
              const trail = runDir(env.stateDir, admitted.runId);
              const recorded = Arr.some(
                yield* readAudit(trail).pipe(Effect.orElseSucceed(() => [])),
                (line) => line.request === request,
              );
              if (!recorded) {
                yield* recordAudit(trail, {
                  operation: "start",
                  request,
                  origin: "host",
                  result: Started,
                  value: admitted,
                }).pipe(Effect.orDie);
              }
              return admitted.runId;
            }),
          notify: (runId, kind, body, key) =>
            Effect.serviceOption(Notifier).pipe(
              Effect.flatMap((notifier) =>
                Option.isNone(notifier)
                  ? Effect.void
                  : notifier.value.notify(runId, kind, body, { key }),
              ),
            ),
          host: Context.get(hosted, Host),
        }).pipe(Effect.provideContext(hosted)),
      );
      const threadActorOf: (client: { readonly id: number }) => ThreadActor = (client) => {
        const stamp = stampIn(declared, client);
        const run = stamp.from?.run ?? null;
        const agent = stamp.from?.agent ?? null;
        const fromMachine = stamp.from?.machine?.installation;
        const machine =
          fromMachine !== undefined && fromMachine !== installation ? fromMachine : null;
        return {
          origin: stamp.origin,
          name: agent ?? run ?? stamp.origin,
          run,
          agent,
          ...(machine !== null && { machine }),
        };
      };
      const relayHeaderForActor = (actor: ThreadActor) => {
        const as: FrontDoor =
          actor.origin === "agent" ||
          actor.origin === "cli" ||
          actor.origin === "desktop" ||
          actor.origin === "chat"
            ? actor.origin
            : "host";
        const header: RelayHeader = {
          as,
          client: machineName(),
          ...(actor.run !== null &&
            actor.agent !== null && { sender: { run: actor.run, agent: actor.agent } }),
          ...(as === "host" && { stamp }),
        };
        return header;
      };
      const runRecords = yield* RunRecords;
      const peerByInstallation = (peerInstallation: string) =>
        Effect.map(peersOf(dir), (list) =>
          Option.getOrUndefined(
            Arr.findFirst(list, (one) => one.installation === peerInstallation),
          ),
        ).pipe(Effect.provideContext(hosted));
      const sendOutboxEntry = Effect.fn("Host.sendOutboxEntry")(function* (entry: OutboxEntry) {
        const peer = yield* peerByInstallation(entry.peerInstallation);
        if (peer === undefined) {
          const permanent: OutboxSendOutcome = {
            _tag: "permanent",
            reason: `Peer ${entry.peerName} (${entry.peerInstallation}) is no longer paired.`,
          };
          return permanent;
        }
        const header = relayHeaderForActor({
          origin: entry.senderOrigin,
          name: entry.senderAgent ?? entry.senderRun ?? entry.senderOrigin,
          run: entry.senderRun,
          agent: entry.senderAgent,
        });
        const attempted = yield* Effect.scoped(
          connectPeer(dir, peer.name, header).pipe(
            Effect.flatMap((remote) => {
              switch (entry.operation) {
                case "ask": {
                  const decoded = decodeOutboxAsk(entry.payload);
                  if (Option.isNone(decoded)) {
                    return Effect.fail(new HostRefused({ reason: "invalid outbox ask payload" }));
                  }
                  return remote.threadAsk({ ...decoded.value, waitSeconds: 0 }).pipe(Effect.asVoid);
                }
                case "reply": {
                  const decoded = decodeOutboxReply(entry.payload);
                  if (Option.isNone(decoded)) {
                    return Effect.fail(new HostRefused({ reason: "invalid outbox reply payload" }));
                  }
                  return remote.threadReply(decoded.value).pipe(Effect.asVoid);
                }
                case "escalate": {
                  const decoded = decodeOutboxEscalate(entry.payload);
                  if (Option.isNone(decoded)) {
                    return Effect.fail(
                      new HostRefused({ reason: "invalid outbox escalate payload" }),
                    );
                  }
                  return remote.threadEscalate(decoded.value).pipe(Effect.asVoid);
                }
                case "notify": {
                  const decoded = decodeOutboxNotify(entry.payload);
                  if (Option.isNone(decoded)) {
                    return Effect.fail(
                      new HostRefused({ reason: "invalid outbox notify payload" }),
                    );
                  }
                  return remote.threadNotify(decoded.value).pipe(Effect.asVoid);
                }
                case "wake": {
                  const decoded = decodeOutboxWake(entry.payload);
                  if (Option.isNone(decoded)) {
                    return Effect.fail(new HostRefused({ reason: "invalid outbox wake payload" }));
                  }
                  return remote.threadWake(decoded.value).pipe(Effect.asVoid);
                }
              }
            }),
          ),
        ).pipe(Effect.provideContext(hosted), Effect.result);
        if (Result.isSuccess(attempted)) {
          const ok: OutboxSendOutcome = { _tag: "delivered" };
          return ok;
        }
        if (isTransientPeerError(attempted.failure)) {
          const transient: OutboxSendOutcome = {
            _tag: "transient",
            reason: reason(attempted.failure),
          };
          return transient;
        }
        const permanent: OutboxSendOutcome = {
          _tag: "permanent",
          reason: reason(attempted.failure),
        };
        return permanent;
      });
      const handleOutboxPermanentFailure = (entry: OutboxEntry, reasonText: string) =>
        entry.operation !== "ask" || entry.senderRun === null
          ? Effect.void
          : Effect.gen(function* () {
              const existingWaits = yield* runRecords.controlsOf(THREAD_WAIT, entry.senderRun!);
              const targetKey = entry.senderAgent ?? "";
              for (const row of existingWaits) {
                const decoded = decodeThreadWait(row.data);
                if (
                  (entry.thread !== null &&
                    Option.isSome(decoded) &&
                    decoded.value.thread === entry.thread) ||
                  row.key === targetKey
                ) {
                  yield* runRecords.setControl(THREAD_WAIT, entry.senderRun!, null, row.key);
                }
              }
              const threadLabel = entry.thread ?? entry.request;
              const notice = `[Collie Thread ${threadLabel} refused by ${entry.peerName}] Queued collie_ask failed: ${reasonText} — wait cleared.`;
              yield* registry
                .steer({
                  runId: entry.senderRun!,
                  text: notice,
                  request: `outbox-failed:${entry.request}`,
                  ...(entry.senderAgent !== null && { agent: entry.senderAgent }),
                  actor: { origin: "host" },
                })
                .pipe(Effect.ignore);
            }).pipe(Effect.provideContext(hosted));
      const threadOutbox = Context.get(
        yield* Layer.buildWithScope(
          threadOutboxLayer({
            send: sendOutboxEntry,
            onPermanentFailure: handleOutboxPermanentFailure,
            ...(outboxLinked !== undefined && { linked: outboxLinked }),
          }),
          layerScope,
        ).pipe(Effect.provideContext(hosted)),
        ThreadOutbox,
      );
      const projectIdOfTask = (taskId: string | null | undefined) =>
        taskId === null || taskId === undefined || taskId === ""
          ? Effect.succeed("")
          : Effect.map(readTask(taskId), (taskRecord) => taskRecord?.project?.id ?? "");

      const platform = yield* Effect.context<PlatformServices>();
      const hostStore = yield* Store;
      const threadDecisionOf = (decision: string | null) => {
        if (decision === null || !Str.startsWith("thread:")(decision)) {
          return null;
        }
        const parts = Str.split(":")(Str.slice(7)(decision));
        const thread = parts[0] ?? "";
        if (thread === "") {
          return null;
        }
        const turnPart = parts[1];
        const turn =
          turnPart !== undefined && /^t\d+$/.test(turnPart)
            ? Number.parseInt(Str.slice(1)(turnPart), 10)
            : null;
        return { thread, turn };
      };
      const taskChatIdleAt = new Map<string, number>();
      const readTaskChatObservedTtl = Effect.fn("Host.readTaskChatObservedTtl")(function* (
        taskId: string,
      ) {
        const prior = yield* readTaskChatSession(env.stateDir, taskId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (prior === null) {
          return null;
        }
        const transcript = yield* taskChatTranscriptFile(env, taskId, prior).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (transcript === null) {
          return null;
        }
        const fs = yield* FileSystem.FileSystem;
        const rawTranscript = yield* fs
          .readFileString(transcript.path)
          .pipe(Effect.orElseSucceed(() => ""));
        if (rawTranscript === "") {
          return null;
        }
        return observedCacheTtlOf(
          readSource(
            { path: transcript.path, format: transcript.format, parent: null },
            rawTranscript,
          ).requests,
        );
      });
      const cacheTtlResolver = yield* CacheTtlResolver.pipe(
        Effect.provide(
          hostCacheTtlResolverLayer({
            env,
            observedTtlFor: (key) => {
              if (key.role === "pm") {
                const observedMs = managerMemo(key.id)?.observedCacheTtlMs;
                return Effect.succeed(
                  observedMs !== undefined ? Duration.millis(observedMs) : null,
                );
              }
              if (key.role === "task_chat") {
                return readTaskChatObservedTtl(key.id);
              }
              return Effect.succeed(null);
            },
          }),
        ),
      );
      const taskChatWarmWindowMs = Effect.fn("Host.taskChatWarmWindowMs")(function* (
        taskId: string,
        harness: string,
      ) {
        const resolved = yield* cacheTtlResolver.resolve({
          id: taskId,
          harness,
          role: "task_chat",
        });
        return Duration.toMillis(resolved.warmWindow);
      });
      const enqueueOutbox = (input: Parameters<typeof threadOutbox.enqueue>[0]) =>
        threadOutbox
          .enqueue(input)
          .pipe(
            Effect.catchTag("OutboxRequestConflict", (conflict) =>
              Effect.fail(
                new RequestConflict({ request: conflict.request, reason: conflict.reason }),
              ),
            ),
          );
      const resolveRemoteRunPeer = Effect.fn("Host.resolveRemoteRunPeer")(function* (
        runId: string,
      ) {
        const paired = yield* peersOf(dir);
        if (paired.length === 0) {
          return null;
        }
        const cached = yield* threadOutbox.routeOf("run", runId);
        if (cached !== null) {
          const found = yield* peerByInstallation(cached.peerInstallation);
          return found !== undefined
            ? { installation: found.installation, name: found.name }
            : { installation: cached.peerInstallation, name: cached.peerName };
        }
        for (const peer of paired) {
          const probed = yield* Effect.scoped(
            connectPeer(dir, peer.name, {
              as: "host",
              client: machineName(),
              stamp,
            }).pipe(Effect.flatMap((remote) => remote.run({ runId }))),
          ).pipe(Effect.result);
          if (Result.isSuccess(probed) && probed.success !== null) {
            yield* threadOutbox.rememberRoute("run", runId, peer.installation, peer.name);
            return { installation: peer.installation, name: peer.name };
          }
        }
        return null;
      });
      const inbox = yield* Effect.flatMap(
        Effect.serviceOption(TaskChatInbox),
        Option.match({
          onSome: Effect.succeed,
          onNone: () => Effect.provide(Effect.service(TaskChatInbox), taskChatInboxLayer),
        }),
      );
      const threadDeliverer: ThreadDeliverer = {
        deliver: ({
          target,
          text,
          request,
          actor,
          thread,
          turn,
          hopCount,
          task,
          project,
          grant,
          requesterRun,
          requesterAgent,
          requesterMachine,
          isReminder,
          allowFallback,
          warmOnly,
        }) =>
          Effect.gen(function* () {
            const herdr = new Herdr(env);
            const senderPeer =
              actor.machine !== undefined &&
              actor.machine !== null &&
              actor.machine !== installation
                ? yield* peerByInstallation(actor.machine)
                : undefined;
            const senderMachine =
              actor.machine !== undefined &&
              actor.machine !== null &&
              actor.machine !== installation
                ? { installation: actor.machine, name: senderPeer?.name ?? actor.machine }
                : { installation, name: machineName() };
            const asker: Asker =
              actor.origin === "agent" && actor.run !== null && actor.agent !== null
                ? {
                    origin: "agent",
                    from: {
                      run: actor.run,
                      agent: actor.agent,
                      machine: senderMachine,
                    },
                  }
                : { origin: "host" };

            const deliverHuman = Effect.gen(function* () {
              if (warmOnly === true) {
                const out: DeliveryOutcome = {
                  delivered: false,
                  resolvedTarget: "human",
                  ownerRung: "human",
                  ownerAgent: null,
                  why: "human target does not accept warm background notifications",
                };
                return out;
              }
              let decisionRun = requesterRun ?? actor.run;
              if (decisionRun !== null && (yield* hostStore.run(decisionRun)) === null) {
                decisionRun = null;
              }
              if (decisionRun === null && task !== null && task !== undefined) {
                const taskRuns = yield* hostStore.runs;
                decisionRun =
                  Option.getOrUndefined(Arr.findLast(taskRuns, (one) => one.task === task))?.run ??
                  null;
              }
              let decisionName: string | null = null;
              if (decisionRun !== null) {
                const baseName = `thread:${thread}:t${turn ?? 0}:h${hopCount ?? 0}`;
                const existingDecisions = yield* hostStore.asked(decisionRun);
                let candidate = baseName;
                let suffix = 2;
                while (
                  Arr.some(
                    existingDecisions,
                    (one) => one.decision === candidate && one.answer !== null,
                  )
                ) {
                  candidate = `${baseName}:${suffix}`;
                  suffix += 1;
                }
                decisionName = candidate;
                const humansSay =
                  grant === "merge_default" || grant === "release" || grant === "stage"
                    ? grant
                    : undefined;
                yield* hostStore.asking({
                  run: decisionRun,
                  decision: decisionName,
                  prompt: text,
                  options: [],
                  asker: requesterAgent ?? actor.agent ?? actor.name,
                  ...(humansSay !== undefined && { humansSay }),
                });
              }
              const out: DeliveryOutcome = {
                delivered: true,
                resolvedTarget: "human",
                ownerRung: "human",
                ownerAgent: null,
                decision: decisionName,
              };
              return out;
            });

            const deliverPm = (pmProject: string | null | undefined, fallbackToHuman: boolean) =>
              Effect.gen(function* () {
                const inferred =
                  pmProject !== undefined && pmProject !== null && pmProject !== ""
                    ? pmProject
                    : yield* projectIdOfTask(task);
                const projectId = inferred !== "" ? inferred : null;
                if (projectId === null) {
                  return yield* deliverHuman;
                }
                const record = yield* readProject(projectId);
                if (record === null || isArchived(record)) {
                  return yield* deliverHuman;
                }
                const terminal = managerTerminal(projectId);
                if (warmOnly === true) {
                  const live = yield* herdr
                    .manager(projectId)
                    .pipe(Effect.orElseSucceed(() => undefined));
                  if (live === undefined) {
                    const out: DeliveryOutcome = {
                      delivered: false,
                      resolvedTarget: `pm:${projectId}`,
                      ownerRung: "pm",
                      why: `Project Manager for ${projectId} is sleeping.`,
                    };
                    return out;
                  }
                  const warmMs = yield* managerWarmWindowMs(env, projectId, live).pipe(
                    Effect.provideService(CacheTtlResolver, cacheTtlResolver),
                  );
                  const ended = managerMemo(projectId)?.lastTurnEnded;
                  const now = yield* Clock.currentTimeMillis;
                  if (
                    live.status !== "working" &&
                    (warmMs === 0 || (ended !== undefined && now - epochMs(ended) >= warmMs))
                  ) {
                    const out: DeliveryOutcome = {
                      delivered: false,
                      resolvedTarget: `pm:${projectId}`,
                      ownerRung: "pm",
                      why: `Project Manager for ${projectId} is past its warm cache window.`,
                    };
                    return out;
                  }
                  const sent = yield* promptManager(herdr, live.terminal, text, request).pipe(
                    Effect.result,
                  );
                  const out: DeliveryOutcome = {
                    delivered: Result.isSuccess(sent),
                    resolvedTarget: `pm:${projectId}`,
                    ownerRung: "pm",
                    ownerAgent: live.terminal,
                    ...(Result.isFailure(sent) && { why: reason(sent.failure) }),
                  };
                  return out;
                }
                if (isReminder === true) {
                  const sent = yield* promptManager(herdr, terminal, text, request).pipe(
                    Effect.result,
                  );
                  const out: DeliveryOutcome = {
                    delivered: Result.isSuccess(sent),
                    resolvedTarget: `pm:${projectId}`,
                    ownerRung: "pm",
                    ownerAgent: terminal,
                    ...(Result.isFailure(sent) && { why: reason(sent.failure) }),
                  };
                  return out;
                }
                const outcome = yield* wakeManagerDetailed(env, projectId, "tell", text).pipe(
                  Effect.provideService(CacheTtlResolver, cacheTtlResolver),
                );
                if (outcome === "woke") {
                  const out: DeliveryOutcome = {
                    delivered: true,
                    resolvedTarget: `pm:${projectId}`,
                    ownerRung: "pm",
                    ownerAgent: terminal,
                  };
                  return out;
                }
                if (outcome === "gone" || fallbackToHuman) {
                  return yield* deliverHuman;
                }
                const out: DeliveryOutcome = {
                  delivered: false,
                  resolvedTarget: `pm:${projectId}`,
                  ownerRung: "pm",
                  why:
                    outcome === "paused"
                      ? `Project Manager for ${projectId} is paused.`
                      : `Project Manager for ${projectId} could not be woken (${outcome}).`,
                };
                return out;
              });

            const deliverTask = (taskId: string | null | undefined) =>
              Effect.gen(function* () {
                const resolvedTask =
                  taskId !== undefined && taskId !== null && taskId !== "" ? taskId : null;
                if (resolvedTask !== null) {
                  const inquiry = {
                    thread,
                    text,
                    from: actor.name,
                    at: yield* Clock.currentTimeMillis,
                  };
                  const typedInto = (terminal: string) =>
                    inbox.deliver(
                      resolvedTask,
                      inquiry,
                      promptTaskChat(herdr, terminal, text, asker).pipe(Effect.asVoid),
                    );
                  const liveChat = yield* herdr
                    .taskChat(resolvedTask)
                    .pipe(Effect.orElseSucceed(() => undefined));
                  if (liveChat !== undefined) {
                    if (warmOnly === true && liveChat.status !== "working") {
                      const warmMs = yield* taskChatWarmWindowMs(
                        resolvedTask,
                        liveChat.harness || "claude",
                      );
                      let lastIdle = taskChatIdleAt.get(resolvedTask);
                      if (lastIdle === undefined) {
                        const prior = yield* readTaskChatSession(env.stateDir, resolvedTask).pipe(
                          Effect.orElseSucceed(() => null),
                        );
                        if (prior !== null) {
                          const parsed = epochMs(prior.lastActiveAt);
                          if (Number.isFinite(parsed)) {
                            lastIdle = parsed;
                          }
                        }
                      }
                      const now = yield* Clock.currentTimeMillis;
                      if (warmMs === 0 || (lastIdle !== undefined && now - lastIdle >= warmMs)) {
                        const out: DeliveryOutcome = {
                          delivered: false,
                          resolvedTarget: `task:${resolvedTask}`,
                          ownerRung: "task",
                          why: `Task chat for ${resolvedTask} is past its warm cache window.`,
                        };
                        return out;
                      }
                    }
                    const sent = yield* typedInto(liveChat.terminal).pipe(Effect.result);
                    if (Result.isSuccess(sent)) {
                      const out: DeliveryOutcome = {
                        delivered: true,
                        resolvedTarget: `task:${resolvedTask}`,
                        ownerRung: "task",
                        ownerAgent: liveChat.terminal,
                        held: sent.success === "held",
                      };
                      return out;
                    }
                  }
                  const lineage: Array<string> = [];
                  let cur = requesterRun ?? actor.run;
                  while (cur !== null && !lineage.includes(cur)) {
                    lineage.push(cur);
                    const row = yield* hostStore.run(cur);
                    cur = row?.parent ?? null;
                  }
                  const liveTaskRuns = Arr.filter(
                    yield* hostStore.live,
                    (one) => one.task === resolvedTask,
                  );
                  for (const one of liveTaskRuns) {
                    if (!lineage.includes(one.run)) {
                      lineage.push(one.run);
                    }
                  }
                  if (lineage.length > 0) {
                    const alive = yield* herdr.agentList().pipe(Effect.orElseSucceed(() => []));
                    const planner = yield* lineageAgent(alive, "planner", lineage).pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (planner !== null) {
                      const steered = yield* registry
                        .steer({
                          runId: planner.runId,
                          agent: planner.agent,
                          text,
                          request,
                          actor: asker,
                        })
                        .pipe(Effect.result);
                      if (
                        Result.isSuccess(steered) &&
                        (steered.success.delivered || steered.success.queued === true)
                      ) {
                        const out: DeliveryOutcome = {
                          delivered: true,
                          resolvedTarget: `run:${planner.runId}`,
                          ownerRung: "task",
                          ownerAgent: planner.agent,
                        };
                        return out;
                      }
                    }
                  }
                  if (warmOnly === true) {
                    const out: DeliveryOutcome = {
                      delivered: false,
                      resolvedTarget: `task:${resolvedTask}`,
                      ownerRung: "task",
                      why: `Task chat for ${resolvedTask} is sleeping.`,
                    };
                    return out;
                  }
                  const fs = yield* FileSystem.FileSystem;
                  const path = yield* Path.Path;
                  const priorChatDir = path.join(env.stateDir, "task-chats", resolvedTask);
                  if (yield* fs.exists(priorChatDir).pipe(Effect.orElseSucceed(() => false))) {
                    const prior = yield* readTaskChatSession(env.stateDir, resolvedTask).pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    let transcriptBytes: number | null = null;
                    if (prior !== null) {
                      const transcript = yield* taskChatTranscriptFile(
                        env,
                        resolvedTask,
                        prior,
                      ).pipe(Effect.orElseSucceed(() => null));
                      if (transcript !== null) {
                        const info = yield* fs
                          .stat(transcript.path)
                          .pipe(Effect.option, Effect.orElseSucceed(Option.none));
                        if (Option.isSome(info)) {
                          transcriptBytes = Number(info.value.size);
                        }
                      }
                    }
                    const chatHarness = prior?.harness ?? "claude";
                    yield* cacheTtlResolver.invalidate({
                      id: resolvedTask,
                      harness: chatHarness,
                      role: "task_chat",
                    });
                    const warmWindowMs = yield* taskChatWarmWindowMs(resolvedTask, chatHarness);
                    const now = yield* Clock.currentTimeMillis;
                    const lastActiveMs =
                      prior !== null
                        ? epochMs(prior.lastActiveAt)
                        : (taskChatIdleAt.get(resolvedTask) ?? Number.NaN);
                    const idleMs = Number.isFinite(lastActiveMs)
                      ? Math.max(0, now - lastActiveMs)
                      : Number.POSITIVE_INFINITY;
                    const maxSmallTranscriptBytes = yield* readSmallTranscriptBytesConfig;
                    const decision = decideTaskChatReopen({
                      idleMs,
                      warmWindowMs,
                      transcriptBytes,
                      maxSmallTranscriptBytes,
                    });
                    const reopened = yield* openTaskChat(
                      env,
                      resolvedTask,
                      null,
                      decision === "resume" && prior !== null
                        ? { resumeSession: prior.session }
                        : { compactThreadContext: text },
                    ).pipe(Effect.result);
                    if (Result.isSuccess(reopened)) {
                      const sent = yield* typedInto(reopened.success.terminal).pipe(Effect.result);
                      if (Result.isSuccess(sent)) {
                        const out: DeliveryOutcome = {
                          delivered: true,
                          resolvedTarget: `task:${resolvedTask}`,
                          ownerRung: "task",
                          ownerAgent: reopened.success.terminal,
                          held: sent.success === "held",
                        };
                        return out;
                      }
                    }
                  }
                }
                return yield* deliverPm(project, true);
              });

            if (target === "human") {
              return yield* deliverHuman;
            }
            if (target === "pm" || Str.startsWith("pm:")(target)) {
              const explicit = Str.startsWith("pm:")(target) ? Str.slice(3)(target) : project;
              return yield* deliverPm(explicit, allowFallback === true);
            }
            if (target === "task" || Str.startsWith("task:")(target)) {
              const explicit = Str.startsWith("task:")(target) ? Str.slice(5)(target) : task;
              return yield* deliverTask(explicit);
            }

            let runId: string | null = null;
            let agentName: string | undefined = undefined;
            if (Str.startsWith("run:")(target)) {
              const rest = Str.slice(4)(target);
              const colon = Str.indexOf(":")(rest);
              if (Option.isSome(colon)) {
                runId = Str.slice(0, colon.value)(rest);
                agentName = Str.slice(colon.value + 1)(rest);
              } else {
                runId = rest;
              }
            } else if (Str.startsWith("agent:")(target)) {
              const wanted = Str.slice(6)(target);
              const found = (yield* registeredNamed([wanted])).at(-1);
              if (found !== undefined) {
                runId = found.runId;
                agentName = found.agent;
              }
            } else if (Str.startsWith("run-")(target)) {
              runId = target;
            }
            if (runId === null) {
              return { delivered: false, resolvedTarget: target, why: `unknown target ${target}` };
            }
            const resolvedTarget = `run:${runId}`;
            const targetView = yield* registry.view(runId);
            const isReplyWake =
              Str.includes(":wake:")(request) || Str.startsWith("timeout-wake:")(request);
            if (
              isReplyWake &&
              requesterMachine !== undefined &&
              requesterMachine !== null &&
              requesterMachine !== installation
            ) {
              const peer = yield* peerByInstallation(requesterMachine);
              if (peer === undefined) {
                return {
                  delivered: false,
                  resolvedTarget,
                  ownerRung: "peer" as const,
                  why: `Remote asker Machine ${requesterMachine} is no longer paired.`,
                };
              }
              const wakeOrigin: (typeof ThreadWakeSender.Type)["origin"] =
                actor.origin === "agent" ||
                actor.origin === "cli" ||
                actor.origin === "desktop" ||
                actor.origin === "chat"
                  ? actor.origin
                  : "host";
              const wakeSender =
                wakeOrigin === "agent" && actor.run !== null && actor.agent !== null
                  ? {
                      origin: "agent" as const,
                      run: actor.run,
                      agent: actor.agent,
                      machine: senderMachine,
                    }
                  : {
                      origin: wakeOrigin,
                      run: actor.run,
                      agent: actor.agent,
                    };
              const wakePayload = {
                thread,
                runId,
                agent: agentName ?? null,
                text,
                request,
                sender: wakeSender,
              };
              const woken = yield* Effect.scoped(
                connectPeer(dir, peer.name, {
                  as: "host",
                  client: machineName(),
                  stamp,
                }).pipe(Effect.flatMap((remote) => remote.threadWake(wakePayload))),
              ).pipe(Effect.result);
              if (Result.isSuccess(woken)) {
                return {
                  delivered: woken.success.delivered || woken.success.cleared,
                  resolvedTarget,
                  ownerRung: "peer" as const,
                  ownerAgent: agentName ?? null,
                };
              }
              if (isTransientPeerError(woken.failure)) {
                yield* threadOutbox
                  .enqueue({
                    request,
                    peerInstallation: peer.installation,
                    peerName: peer.name,
                    operation: "wake",
                    thread,
                    task: task ?? null,
                    senderOrigin: "host",
                    payload: encodeOutboxWake(wakePayload),
                  })
                  .pipe(Effect.catchTag("OutboxRequestConflict", () => Effect.void));
                return {
                  delivered: true,
                  resolvedTarget,
                  ownerRung: "peer" as const,
                  ownerAgent: agentName ?? null,
                };
              }
              return {
                delivered: false,
                resolvedTarget,
                ownerRung: "peer" as const,
                why: reason(woken.failure),
              };
            }
            if (!isReplyWake && targetView === null) {
              const remotePeer = yield* resolveRemoteRunPeer(runId);
              if (remotePeer !== null) {
                const remoteSteered = yield* Effect.scoped(
                  connectPeer(dir, remotePeer.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) =>
                      remote.steer({
                        runId,
                        text,
                        request,
                        ...(agentName !== undefined && { agent: agentName }),
                      }),
                    ),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteSteered)) {
                  const ok =
                    remoteSteered.success.delivered || remoteSteered.success.queued === true;
                  return {
                    delivered: ok,
                    resolvedTarget,
                    ownerRung: "peer" as const,
                    ownerAgent: agentName ?? null,
                    ...(!ok && { why: remoteSteered.success.detail }),
                  };
                }
                return {
                  delivered: false,
                  resolvedTarget,
                  ownerRung: "peer" as const,
                  why: reason(remoteSteered.failure),
                };
              }
            }
            if (!isReplyWake && isReminder !== true && targetView !== null) {
              const callerView = actor.run !== null ? yield* registry.view(actor.run) : null;
              const callerProject =
                callerView !== null ? yield* projectIdOfTask(callerView.task) : null;
              if (
                callerProject !== null &&
                project !== null &&
                project !== undefined &&
                project !== "" &&
                project !== callerProject
              ) {
                return yield* new ThreadCrossProject({
                  fromProject: callerProject || "unsorted",
                  targetProject: project,
                  target,
                  reason: `Cross-Project inquiry refused: Project "${callerProject || "unsorted"}" cannot claim Project "${project}".`,
                });
              }
              const fromProject =
                callerProject !== null
                  ? callerProject
                  : project !== null && project !== undefined && project !== ""
                    ? project
                    : "";
              const targetProject = yield* projectIdOfTask(targetView.task);
              if (
                (actor.origin === "agent" || fromProject !== "") &&
                (fromProject !== "" || targetProject !== "") &&
                fromProject !== targetProject
              ) {
                return yield* new ThreadCrossProject({
                  fromProject: fromProject || "unsorted",
                  targetProject: targetProject || "unsorted",
                  target,
                  reason: `Cross-Project inquiry refused: Project "${fromProject || "unsorted"}" cannot ask target in Project "${targetProject || "unsorted"}".`,
                });
              }
              if (terminalStatus(targetView.status)) {
                return yield* new ThreadTargetSettled({
                  target,
                  status: targetView.status.status,
                  reason: `Target Run ${runId} has already settled (${targetView.status.status}).`,
                });
              }
            }
            const steered = yield* registry
              .steer({
                runId,
                text,
                request,
                ...(agentName !== undefined && { agent: agentName }),
                actor: asker,
              })
              .pipe(Effect.result);
            if (Result.isFailure(steered)) {
              return {
                delivered: false,
                resolvedTarget,
                ownerRung: "peer" as const,
                why: steered.failure.reason,
              };
            }
            const delivered = steered.success.delivered || steered.success.queued === true;
            const ownerAgent =
              agentName ?? (yield* registeredForRuns([runId])).at(-1)?.agent ?? null;
            return {
              delivered,
              resolvedTarget,
              ownerRung: "peer" as const,
              ownerAgent,
              ...(!delivered && { why: steered.success.detail }),
            };
          }).pipe(
            Effect.provideContext(hosted),
            Effect.provideContext(platform),
            Effect.catchDefect((defect) =>
              Effect.fail(
                new ThreadTargetUnavailable({
                  target,
                  reason: reason(defect),
                }),
              ),
            ),
          ),
      };
      const syncTaskSpec = (task: string, spec: TaskSpec) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const liveRuns = Arr.filter(yield* hostStore.live, (one) => one.task === task);
          for (const one of liveRuns) {
            const view = yield* registry.view(one.run);
            if (view === null || terminalStatus(view.status)) {
              continue;
            }
            const facts = factsOfView(env.stateDir, view);
            const workSource = workSourceOf(facts.settled);
            if (
              workSource === null ||
              !Str.startsWith(`${plansOf(env.stateDir, task)}/`)(workSource.value)
            ) {
              continue;
            }
            const sourcePlanDir = yield* planDirOf(facts).pipe(Effect.orElseSucceed(() => null));
            if (sourcePlanDir === null) {
              continue;
            }
            const hasIssues = yield* fs
              .exists(path.join(sourcePlanDir, "issues"))
              .pipe(Effect.orElseSucceed(() => false));
            if (!hasIssues) {
              continue;
            }
            const ownPlanDir = path.join(runDir(env.stateDir, one.run), "plan");
            const checkpoints = yield* readCheckpoints(runDir(env.stateDir, one.run)).pipe(
              Effect.orElseSucceed(() => []),
            );
            const launches = yield* readLaunches(one.run).pipe(Effect.orElseSucceed(() => []));
            const started = new Set<string>([
              ...Arr.map(checkpoints, (c) => c.checkpoint.ticket),
              ...Arr.filterMap(launches, (l) =>
                /^\d+/.test(l.operation) ? Result.succeed(l.operation) : Result.failVoid,
              ),
            ]);
            yield* syncPlanDirTickets(
              ownPlanDir,
              spec,
              started,
              sourcePlanDir !== ownPlanDir ? sourcePlanDir : undefined,
            ).pipe(Effect.ignore);
          }
        }).pipe(Effect.provideContext(hosted), Effect.provideContext(platform));
      const isRunSettledView = (view: RunView) =>
        view.status.status === "complete" ||
        view.status.status === "failed" ||
        view.status.status === "ended";

      const helperAgents = yield* Agents;
      const hostSql = yield* SqlClient.SqlClient;
      const stopHelperRun = (runId: string, why: string) =>
        Effect.gen(function* () {
          const view: RunView | null = yield* registry.view(runId);
          if (view !== null && !isRunSettledView(view)) {
            yield* registry
              .control({ runId, control: STOP, set: true, reason: why })
              .pipe(Effect.ignore);
          } else {
            yield* helperAgents.halt(runId).pipe(Effect.provideContext(hosted), Effect.ignore);
          }
        }).pipe(Effect.provideContext(hosted));

      const cleanupHelperWorktree = (wt: string | null, rootDir: string | null) =>
        wt === null
          ? Effect.void
          : Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem.pipe(Effect.provideContext(bun));
              const path = yield* Path.Path.pipe(Effect.provideContext(bun));
              let gitRoot = rootDir;
              if (gitRoot === null) {
                const common = yield* shell("git", ["rev-parse", "--git-common-dir"], wt).pipe(
                  Effect.provideContext(bun),
                  Effect.result,
                );
                if (Result.isSuccess(common) && common.success.code === 0) {
                  const raw = Str.trim(common.success.stdout);
                  if (raw !== "") {
                    const resolved = path.isAbsolute(raw) ? raw : path.resolve(wt, raw);
                    gitRoot = path.dirname(resolved);
                  }
                }
              }
              if (gitRoot !== null) {
                yield* shell("git", ["worktree", "remove", "--force", wt], gitRoot).pipe(
                  Effect.provideContext(bun),
                  Effect.ignore,
                );
              }
              yield* fs
                .remove(wt, { recursive: true, force: true })
                .pipe(Effect.provideContext(bun), Effect.ignore);
            });

      const delegationHooks: DelegationHooks = {
        parentChainDepth: (runId) =>
          helperChainDepth(runId).pipe(Effect.provideService(SqlClient.SqlClient, hostSql)),
        closeHelper: (runId, why) => stopHelperRun(runId, why),
        recoverActive: Effect.gen(function* () {
          const path = yield* Path.Path.pipe(Effect.provideContext(bun));
          const live = yield* registry.scoped({ _tag: "live" });
          const helpers = Arr.filter(
            live,
            (view) => view.workflow === "helper" && !isRunSettledView(view),
          );
          if (helpers.length === 0) {
            return [];
          }
          const stopped = yield* stoppedRunIds(Arr.map(helpers, (one) => one.runId)).pipe(
            Effect.provideService(SqlClient.SqlClient, hostSql),
          );
          const wtBase = yield* worktreesDirectory(env).pipe(Effect.provideContext(bun));
          const helpersDir = `${path.join(wtBase, "helpers")}${path.sep}`;
          const liveById = new Map(Arr.map(live, (view) => [view.runId, view] as const));
          const recovered: Array<RecoveredDelegation> = [];
          for (const view of helpers) {
            if (stopped.has(view.runId)) {
              continue;
            }
            const inputObj = isJsonObject(view.input) ? view.input : null;
            const thread =
              inputObj !== null && isString(inputObj.thread) && inputObj.thread !== ""
                ? inputObj.thread
                : null;
            if (thread === null) {
              continue;
            }
            const mode =
              inputObj !== null && inputObj.mode === "isolated-worktree"
                ? ("isolated-worktree" as const)
                : ("read-only" as const);
            let depth = 0;
            let cursor: string | null = view.runId;
            const seen = new Set<string>();
            while (cursor !== null && !seen.has(cursor)) {
              seen.add(cursor);
              const node = liveById.get(cursor);
              if (node === undefined) {
                break;
              }
              if (node.workflow === "helper") {
                depth += 1;
              }
              cursor = node.parent ?? null;
            }
            if (depth === 0) {
              depth = 1;
            }
            const worktreePath = Str.startsWith(helpersDir)(view.cwd) ? view.cwd : null;
            const req = view.requestedBy;
            const requester =
              req !== undefined
                ? {
                    origin: "agent",
                    name: req.agent ?? req.run,
                    run: req.run,
                    agent: req.agent ?? null,
                  }
                : {
                    origin: "agent",
                    name: view.parent ?? "host",
                    run: view.parent ?? null,
                    agent: null,
                  };
            const runId = view.runId;
            recovered.push({
              runId,
              parentRunId: view.parent ?? null,
              task: view.task ?? "",
              project: view.project,
              thread,
              mode,
              depth,
              requester,
              worktreePath,
              teardown: Effect.forkIn(
                Effect.yieldNow.pipe(
                  Effect.andThen(stopHelperRun(runId, "helper closed")),
                  Effect.andThen(cleanupHelperWorktree(worktreePath, null)),
                ),
                controls,
              ).pipe(Effect.asVoid),
            });
          }
          return recovered;
        }).pipe(Effect.provideContext(hosted)),
        spawnHelper: (spawnInput) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem.pipe(Effect.provideContext(bun));
            const path = yield* Path.Path.pipe(Effect.provideContext(bun));
            let baseCwd = env.cwd;
            if (spawnInput.parentRunId !== null) {
              const parentView: RunView | null = yield* registry.view(spawnInput.parentRunId);
              if (parentView !== null && parentView.cwd !== "") {
                baseCwd = parentView.cwd;
              } else if (parentView !== null && parentView.project !== "") {
                baseCwd = parentView.project;
              }
            } else if (spawnInput.task !== "") {
              const taskRunList = yield* registry.scoped({
                _tag: "tasks",
                tasks: [spawnInput.task],
              });
              const latestWithCwd = Arr.findLast(taskRunList, (one) => one.cwd !== "");
              if (Option.isSome(latestWithCwd)) {
                baseCwd = latestWithCwd.value.cwd;
              }
            }

            let helperCwd = baseCwd;
            let worktreePath: string | null = null;
            let gitRoot: string | null = null;
            const topResult = yield* shell("git", ["rev-parse", "--show-toplevel"], baseCwd).pipe(
              Effect.provideContext(bun),
              Effect.result,
            );
            const detectedRoot =
              Result.isSuccess(topResult) &&
              topResult.success.code === 0 &&
              Str.trim(topResult.success.stdout) !== ""
                ? Str.trim(topResult.success.stdout)
                : null;

            if (spawnInput.mode === "isolated-worktree" && detectedRoot === null) {
              return yield* new ThreadInvalidInput({
                reason: `isolated-worktree mode requires a git repository (not found at ${baseCwd}).`,
              });
            }

            if (detectedRoot !== null) {
              gitRoot = detectedRoot;
              const wtBase = yield* worktreesDirectory(env).pipe(Effect.provideContext(bun));
              const nowMs = yield* Clock.currentTimeMillis;
              const token = Bun.hash(
                `${spawnInput.request}:${spawnInput.thread}:${nowMs}`,
              ).toString(16);
              const prefix = spawnInput.mode === "read-only" ? "helper-ro" : "helper";
              worktreePath = path.join(wtBase, "helpers", `${prefix}-${token}`);
              yield* fs
                .makeDirectory(path.dirname(worktreePath), { recursive: true })
                .pipe(Effect.provideContext(bun), Effect.orDie);
              const added = yield* shell(
                "git",
                ["worktree", "add", "--detach", worktreePath, "HEAD"],
                gitRoot,
              ).pipe(
                Effect.provideContext(bun),
                Effect.mapError(
                  (cause) =>
                    new ThreadInvalidInput({
                      reason: `could not create isolated worktree at ${worktreePath}: ${String(cause)}`,
                    }),
                ),
              );
              if (added.code !== 0) {
                return yield* new ThreadInvalidInput({
                  reason: `could not create isolated worktree at ${worktreePath}: ${Str.trim(added.stderr || added.stdout)}`,
                });
              }
              if (spawnInput.mode === "read-only") {
                const patchPath = path.join(path.dirname(worktreePath), `.patch-${token}`);
                yield* snapshotReadOnlyWorktree(gitRoot, worktreePath, patchPath).pipe(
                  Effect.provideContext(bun),
                  Effect.tapError(() => cleanupHelperWorktree(worktreePath, gitRoot)),
                );
              }
              helperCwd = worktreePath;
            }

            const generation = yield* registry.resolve({ project: helperCwd, id: "helper" }).pipe(
              Effect.tapError(() => cleanupHelperWorktree(worktreePath, gitRoot)),
              Effect.mapError(
                (cause) =>
                  new ThreadTargetUnavailable({
                    target: "helper",
                    reason: `could not resolve built-in helper workflow: ${reason(cause)}`,
                  }),
              ),
            );

            const requestedBy =
              spawnInput.actor.run !== null
                ? {
                    run: spawnInput.actor.run,
                    agent: spawnInput.actor.agent ?? spawnInput.actor.name,
                    machine: { installation, name: machineName() },
                  }
                : undefined;

            const started = yield* registry
              .start({
                generation,
                by: spawnInput.actor.name,
                caller: spawnInput.actor.origin,
                requestedBy,
                project: helperCwd,
                request: `${spawnInput.request}:helper`,
                input: {
                  goal: spawnInput.goal,
                  mode: spawnInput.mode,
                  thread: spawnInput.thread,
                  ...(spawnInput.parentRunId !== null && { parent: spawnInput.parentRunId }),
                },
                options: {
                  ...(spawnInput.model !== undefined && { model: spawnInput.model }),
                },
                task: spawnInput.task,
                parent: spawnInput.parentRunId ?? undefined,
              })
              .pipe(
                Effect.tapError(() => cleanupHelperWorktree(worktreePath, gitRoot)),
                Effect.mapError(
                  (cause) =>
                    new ThreadTargetUnavailable({
                      target: "helper",
                      reason: `could not start helper child Run: ${reason(cause)}`,
                    }),
                ),
              );

            const runId = started.runId;
            return {
              runId,
              worktreePath,
              teardown: Effect.forkIn(
                Effect.yieldNow.pipe(
                  Effect.andThen(stopHelperRun(runId, "helper closed")),
                  Effect.andThen(cleanupHelperWorktree(worktreePath, gitRoot)),
                ),
                controls,
              ).pipe(Effect.asVoid),
            };
          }).pipe(Effect.provideContext(hosted)),
      };

      const collaboration = Context.get(
        yield* Layer.buildWithScope(
          collaborationLayer(threadDeliverer, { syncTaskSpec, inbox, delegation: delegationHooks }),
          layerScope,
        ).pipe(Effect.provideContext(hosted)),
        Collaboration,
      );

      const reconcileDelegations = Effect.gen(function* () {
        const active = yield* collaboration.activeDelegationRuns;
        if (active.length === 0) {
          return;
        }
        const parentIds = Arr.dedupe(
          Arr.filterMap(active, (entry) =>
            entry.parentRunId !== null ? Result.succeed(entry.parentRunId) : Result.failVoid,
          ),
        );
        const helperIds = Arr.map(active, (entry) => entry.runId);
        const allRunIds = Arr.dedupe([...parentIds, ...helperIds]);
        const views = yield* registry.scoped({ _tag: "runs", runs: allRunIds });
        const viewById = new Map(Arr.map(views, (view) => [view.runId, view] as const));
        const stoppedParents = yield* stoppedRunIds(parentIds).pipe(
          Effect.provideService(SqlClient.SqlClient, hostSql),
        );
        const settledParents = new Set<string>();
        for (const parentId of parentIds) {
          const parentView = viewById.get(parentId) ?? null;
          if (
            stoppedParents.has(parentId) ||
            (parentView !== null && isRunSettledView(parentView))
          ) {
            settledParents.add(parentId);
            yield* collaboration.onRunSettled(parentId);
          }
        }
        const remaining =
          settledParents.size === 0 ? active : yield* collaboration.activeDelegationRuns;
        for (const entry of remaining) {
          const view = viewById.get(entry.runId) ?? null;
          if (view !== null && isRunSettledView(view)) {
            const summary =
              view.status.status === "complete" &&
              isJsonObject(view.status.value) &&
              isString(view.status.value.summary)
                ? view.status.value.summary
                : null;
            yield* collaboration.onRunSettled(entry.runId, summary);
          }
        }
      });

      yield* Effect.forkScoped(
        reconcileDelegations.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("startup delegation reconciliation failed", cause),
          ),
        ),
      );

      yield* Effect.forkScoped(
        Stream.runForEach(writes, () =>
          reconcileDelegations.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("delegation reconciliation failed", cause),
            ),
          ),
        ),
      );
      const parseRunTargetId = (target: string | undefined) => {
        if (target === undefined) {
          return null;
        }
        if (Str.startsWith("run:")(target)) {
          const rest = Str.slice(4)(target);
          const colon = Str.indexOf(":")(rest);
          return Option.isSome(colon) ? Str.slice(0, colon.value)(rest) : rest;
        }
        if (Str.startsWith("run-")(target)) {
          return target;
        }
        return null;
      };
      const peerFromRoute = (peerInstallation: string, peerName: string) =>
        Effect.map(peerByInstallation(peerInstallation), (found) =>
          found !== undefined
            ? { installation: found.installation, name: found.name }
            : { installation: peerInstallation, name: peerName },
        );
      const resolveRemoteOwner = Effect.fn("Host.resolveRemoteOwner")(function* (opts: {
        readonly thread?: string;
        readonly task?: string;
        readonly run?: string;
        readonly target?: string;
        readonly project?: string;
      }) {
        const paired = yield* peersOf(dir);
        if (paired.length === 0) {
          return null;
        }
        const unreachable = new Map<
          string,
          { readonly installation: string; readonly name: string }
        >();
        const noteProbeFailure = (peer: Peer, cause: unknown) => {
          if (isTransientPeerError(cause)) {
            unreachable.set(peer.installation, {
              installation: peer.installation,
              name: peer.name,
            });
          }
        };
        if (opts.thread !== undefined && opts.thread !== "") {
          const local = yield* collaboration
            .threads({ thread: opts.thread, limit: 1 })
            .pipe(Effect.orElseSucceed(() => ({ threads: [], lastSeq: 0 })));
          if (local.threads.length > 0) {
            return null;
          }
          const cached = yield* threadOutbox.routeOf("thread", opts.thread);
          if (cached !== null) {
            return yield* peerFromRoute(cached.peerInstallation, cached.peerName);
          }
          for (const peer of paired) {
            const probed = yield* Effect.scoped(
              connectPeer(dir, peer.name, {
                as: "host",
                client: machineName(),
                stamp,
              }).pipe(
                Effect.flatMap((remote) => remote.threadList({ thread: opts.thread, limit: 1 })),
              ),
            ).pipe(Effect.result);
            if (Result.isSuccess(probed)) {
              if (probed.success.threads.length > 0) {
                yield* threadOutbox.rememberRoute(
                  "thread",
                  opts.thread,
                  peer.installation,
                  peer.name,
                );
                return { installation: peer.installation, name: peer.name };
              }
            } else {
              noteProbeFailure(peer, probed.failure);
            }
          }
        }
        if (opts.task !== undefined && opts.task !== "") {
          const localTask = yield* readTask(opts.task).pipe(Effect.provideContext(hosted));
          if (localTask !== null) {
            return null;
          }
          const cached = yield* threadOutbox.routeOf("task", opts.task);
          if (cached !== null) {
            return yield* peerFromRoute(cached.peerInstallation, cached.peerName);
          }
          for (const peer of paired) {
            const probed = yield* Effect.scoped(
              connectPeer(dir, peer.name, {
                as: "host",
                client: machineName(),
                stamp,
              }).pipe(Effect.flatMap((remote) => remote.tasks())),
            ).pipe(Effect.result);
            if (Result.isSuccess(probed)) {
              if (Arr.some(probed.success, (one) => one.id === opts.task)) {
                yield* threadOutbox.rememberRoute("task", opts.task, peer.installation, peer.name);
                return { installation: peer.installation, name: peer.name };
              }
            } else {
              noteProbeFailure(peer, probed.failure);
            }
          }
        }
        const targetRun = opts.run ?? parseRunTargetId(opts.target);
        if (targetRun !== null && targetRun !== "") {
          if ((yield* registry.view(targetRun)) !== null) {
            return null;
          }
          const cached = yield* threadOutbox.routeOf("run", targetRun);
          if (cached !== null) {
            return yield* peerFromRoute(cached.peerInstallation, cached.peerName);
          }
          for (const peer of paired) {
            const probed = yield* Effect.scoped(
              connectPeer(dir, peer.name, {
                as: "host",
                client: machineName(),
                stamp,
              }).pipe(Effect.flatMap((remote) => remote.run({ runId: targetRun }))),
            ).pipe(Effect.result);
            if (Result.isSuccess(probed)) {
              if (probed.success !== null) {
                yield* threadOutbox.rememberRoute("run", targetRun, peer.installation, peer.name);
                return { installation: peer.installation, name: peer.name };
              }
            } else {
              noteProbeFailure(peer, probed.failure);
            }
          }
        }
        if (opts.project !== undefined && opts.project !== "") {
          const localProject = yield* readProject(opts.project).pipe(Effect.provideContext(hosted));
          if (localProject !== null) {
            return null;
          }
          const cached = yield* threadOutbox.routeOf("project", opts.project);
          if (cached !== null) {
            return yield* peerFromRoute(cached.peerInstallation, cached.peerName);
          }
          for (const peer of paired) {
            const probed = yield* Effect.scoped(
              connectPeer(dir, peer.name, {
                as: "host",
                client: machineName(),
                stamp,
              }).pipe(Effect.flatMap((remote) => remote.projects())),
            ).pipe(Effect.result);
            if (Result.isSuccess(probed)) {
              if (Arr.some(probed.success, (one) => one.id === opts.project)) {
                yield* threadOutbox.rememberRoute(
                  "project",
                  opts.project,
                  peer.installation,
                  peer.name,
                );
                return { installation: peer.installation, name: peer.name };
              }
            } else {
              noteProbeFailure(peer, probed.failure);
            }
          }
        }
        if (unreachable.size === 1) {
          const [only] = unreachable.values();
          return only ?? null;
        }
        return null;
      });
      const recordRemoteWait = (actor: ThreadActor, thread: string, waitingOn: string) =>
        actor.run === null
          ? Effect.void
          : Effect.gen(function* () {
              const since = yield* nowIso;
              yield* runRecords.setControl(
                THREAD_WAIT,
                actor.run!,
                encodeThreadWait({ thread, waitingOn, since }),
                actor.agent ?? "",
              );
            });
      const idleHerdr = new Herdr(env);
      const wasBusy = (status: AgentStatus | undefined) =>
        status === "working" || status === "blocked";
      const watchIdle = <A>(
        stream: Stream.Stream<ReadonlyArray<A>, never, PlatformServices>,
        keyOf: (item: A) => string,
        statusOf: (item: A) => AgentStatus,
        onIdle?: (item: A) => Effect.Effect<void, never, PlatformServices>,
      ) => {
        const previous = new Map<string, AgentStatus>();
        return Stream.runForEach(stream, (items) =>
          Effect.forEach(
            items,
            (item) => {
              const key = keyOf(item);
              const next = statusOf(item);
              const before = previous.get(key);
              previous.set(key, next);
              if (wasBusy(before) && next === "idle") {
                return Effect.andThen(
                  onIdle === undefined ? Effect.void : onIdle(item).pipe(Effect.ignore),
                  collaboration.onAgentIdle(key).pipe(Effect.ignore),
                );
              }
              return Effect.void;
            },
            { discard: true },
          ),
        ).pipe(Effect.provideContext(platform), Effect.ignore, Effect.forkIn(layerScope));
      };
      yield* watchIdle(
        idleHerdr.agentRoster(),
        (a) => a.name,
        (a) => a.status,
      );
      yield* watchIdle(
        idleHerdr.taskChats(),
        (c) => c.terminal,
        (c) => c.status,
        (c) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            taskChatIdleAt.set(c.task, now);
            yield* touchTaskChatSession(env.stateDir, c.task, yield* nowIso).pipe(Effect.ignore);
            yield* cacheTtlResolver.invalidate({
              id: c.task,
              harness: c.harness || "claude",
              role: "task_chat",
            });
          }),
      );
      yield* watchIdle(
        idleHerdr.managers(),
        (m) => m.terminal,
        (m) => m.status,
        (m) =>
          cacheTtlResolver.invalidate({
            id: m.project,
            harness: m.harness || "claude",
            role: "pm",
          }),
      );
      return ServedFrontDoorRpcs.of({
        declare: (
          { frontDoor, session: _herdrSession, from, stamp: stamped, step, ...voice },
          { client },
        ) => {
          // WARNING: Which Machine a channel came from is said by this host's own link, never by the channel.
          if (from?.machine !== undefined && stamped !== stamp) {
            return Effect.fail(
              new HostRefused({
                reason: "a channel cannot say which Machine it came from",
              }),
            );
          }
          if (frontDoor === "host" && stamped !== stamp) {
            return Effect.fail(new HostRefused({ reason: "only a host's own link is host" }));
          }
          const already = declared.get(client.id);
          if (frontDoor === "schedule") {
            return Effect.fail(
              new HostRefused({
                reason: "only the host starts a Run as a Schedule",
              }),
            );
          }
          if (frontDoor === "collie") {
            return Effect.fail(
              new HostRefused({
                reason: "only the host acts as Collie on its own",
              }),
            );
          }
          if (already !== undefined && already.frontDoor !== frontDoor) {
            return Effect.fail(
              new HostRefused({
                reason: `this channel is already ${already.frontDoor}`,
              }),
            );
          }
          return Effect.gen(function* () {
            let where = from;
            const spoken = voiceOf(voice);
            const manager =
              frontDoor === "agent" && from === undefined && spoken.project !== undefined;
            if (frontDoor === "agent" && from?.machine === undefined && !manager) {
              const entry =
                from?.agent === undefined
                  ? undefined
                  : (yield* registeredNamed([from.agent])).at(-1);
              if (entry === undefined || (from?.run !== undefined && from.run !== entry.runId)) {
                return yield* new HostRefused({
                  reason: "this agent's Run could not be named from its registration",
                });
              }
              where = {
                ...from,
                run: entry.runId,
                agent: entry.agent,
                machine: { installation, name: machineName() },
              };
            }
            const voices = new Map(already?.voices);
            if (spoken.conversation !== undefined) {
              voices.set(spoken.conversation, spoken);
            }
            const voiced = frontDoor === "chat" || manager ? { voice: spoken, voices } : {};
            if (already !== undefined) {
              declared.set(client.id, { ...already, ...voiced });
              return;
            }
            declared.set(client.id, {
              frontDoor,
              from: where,
              ...voiced,
              ...(step !== undefined && { step }),
            });
          }).pipe(
            Effect.mapError((cause) =>
              Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
            ),
            Effect.provideContext(bun),
          );
        },
        start: (
          {
            project,
            id,
            request,
            inferred,
            root,
            options,
            task,
            parent,
            verify,
            attachments,
            ...given
          },
          { client },
        ) => {
          const scrubbed = scrubJson(given);
          const { input, text, taskLabel, intent } = scrubbed.value;
          return attachedFor(attachments, (asked) =>
            fresh(
              (started) => started.runId,
              {
                operation: "start",
                request,
                ...whoOf(client),
                asked,
                result: Started,
              },
              startCheckout(
                env,
                project,
                options,
                whoOf(client).from?.machine !== undefined &&
                  whoOf(client).from?.machine?.installation !== installation,
                root,
              ).pipe(
                Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
                Effect.flatMap((placed) =>
                  "error" in placed
                    ? Effect.fail(
                        new HostRefused({
                          reason: `${REFUSED_INPUT}: ${placed.error}`,
                        }),
                      )
                    : Effect.all([
                        registry.resolve({ project: placed.project, id }),
                        Effect.succeed(task),
                      ]).pipe(
                        Effect.flatMap(([generation, task]) =>
                          registry.start({
                            generation,
                            by: actorName({ ...whoOf(client), requestId: request }),
                            caller: canonical({
                              origin: whoOf(client).origin,
                              from: whoOf(client).from,
                            }),
                            started: startedOf(
                              whoOf(client).origin,
                              whoOf(client).said,
                              input,
                              text,
                            ),
                            requestedBy:
                              whoOf(client).origin === "agent"
                                ? Option.getOrUndefined(
                                    Schema.decodeUnknownOption(RequestedBy)(whoOf(client).from),
                                  )
                                : undefined,
                            project: placed.project,
                            request,
                            input,
                            text,
                            inferred,
                            root: placed.root ?? root,
                            options: placed.options,
                            branchBase: placed.branchBase,
                            task,
                            taskLabel,
                            parent,
                            intent,
                            verify,
                            attachments,
                          }),
                        ),
                        Effect.tap((started) =>
                          Effect.gen(function* () {
                            const view = yield* registry.view(started.runId);
                            if (
                              view?.requestedBy === undefined ||
                              view.requestedBy.machine.installation === installation
                            ) {
                              return;
                            }
                            const { notifyRunLink } = yield* Effect.promise(
                              () => import("./run-link-delivery"),
                            );
                            yield* notifyRunLink(
                              { ...env, hostStamp: stamp },
                              installation,
                              view,
                              "admitted",
                            );
                          }).pipe(Effect.ignore({ log: "Unhandled" }), Effect.forkIn(controls)),
                        ),
                        Effect.map(saying(scrubbed.removed)),
                      ),
                ),
              ),
            ),
          );
        },
        answer: ({ runId, decision, value: given, request }, { client }) => {
          const { text: value, removed } = scrub(given);
          const caller = whoOf(client);
          return serve(
            fresh(
              () => runId,
              {
                operation: "answer",
                request,
                ...caller,
                result: Answered,
              },
              Effect.gen(function* () {
                if (!isHuman(caller)) {
                  const asked = yield* hostStore.asked(runId);
                  const open = Arr.filter(
                    asked,
                    (row) => row.answer === null && row.superseded === null,
                  );
                  const target =
                    decision !== null
                      ? Option.getOrUndefined(
                          Arr.findFirst(asked, (row) => row.decision === decision),
                        )
                      : open.length === 1
                        ? open[0]
                        : undefined;
                  if (
                    target !== undefined &&
                    target.humans_say !== null &&
                    Str.startsWith("thread:")(target.decision)
                  ) {
                    return yield* new HostRefused({
                      reason: `Grant "${target.humans_say}" on decision "${target.decision}" is locked to human approval and cannot be answered from origin "${caller.origin}".`,
                    });
                  }
                }
                return yield* registry.answer({ runId, decision, value, request, by: caller }).pipe(
                  Effect.tap((answered) => {
                    const linked = threadDecisionOf(answered.decision);
                    return linked !== null
                      ? collaboration
                          .reply(
                            { thread: linked.thread, answer: value },
                            {
                              request: `${request}:thread-decision`,
                              actor: threadActorOf(client),
                              expectedTurn: linked.turn,
                              expectedDecision: answered.decision,
                            },
                          )
                          .pipe(Effect.ignore)
                      : Effect.void;
                  }),
                  Effect.map(saying(removed)),
                );
              }),
            ),
          );
        },
        control: ({ runId, control, set, request, reason, before, shown }, { client }) =>
          serve(
            Effect.andThen(
              stepStill(runId, before, shown),
              auditedControl(
                runId,
                `${set ? "" : "un"}${control}${before === undefined ? "" : `:before:${before}`}`,
                request,
                whoOf(client),
                reason,
              )(() =>
                registry.control({
                  runId,
                  control,
                  set,
                  before,
                  by: whoActed(actorOf(whoOf(client), request)),
                }),
              ),
            ),
          ),
        publish: (
          {
            runId,
            title,
            file,
            onto,
            pushOnly,
            skipCi,
            replaceDescription,
            forceWithLease,
            head,
            branch,
            request,
          },
          { client },
        ) =>
          Effect.gen(function* () {
            const cwd = (yield* known(runId)).cwd;
            if ((head === undefined) !== (branch === undefined)) {
              return yield* new HostRefused({
                reason: "a publish names its commit and its branch together, or neither",
              });
            }
            const pin =
              head === undefined || branch === undefined ? yield* pinOf(cwd) : { head, branch };
            if (pin === null) {
              return yield* new HostRefused({
                reason: "the commit this Run's checkout is at could not be read",
              });
            }
            if (head !== undefined && !(yield* isCommitIn(cwd, head))) {
              return yield* new HostRefused({
                reason: `${head} is not a full commit id`,
              });
            }
            const asked = {
              title,
              file,
              onto: onto ?? null,
              pushOnly: pushOnly ?? false,
              skipCi: skipCi ?? false,
              head: pin.head,
              branch: pin.branch,
            };
            return yield* once(
              runDir(dir, runId),
              {
                operation: "publish",
                request,
                ...whoOf(client),
                asked: {
                  ...asked,
                  ...(replaceDescription && { replaceDescription }),
                  ...(forceWithLease && { forceWithLease }),
                },
                result: Schema.Struct({ url: Schema.String }),
              },
              Effect.gen(function* () {
                const published = yield* (yield* Host)
                  .publish({
                    runId,
                    title,
                    file,
                    onto,
                    pushOnly,
                    skipCi,
                    replaceDescription,
                    forceWithLease,
                    branch: pin.branch,
                  })
                  .pipe(
                    Effect.provideService(PinnedPublishHead, pin.head),
                    Effect.mapError((error) => new HostRefused({ reason: error.reason })),
                  );
                if (!pushOnly) {
                  yield* registry.mergeRequest(runId, published.url);
                }
                // WARNING: a push reaches its card on the forge syncer's next round, not its next minute.
                if (published.url !== "") {
                  nudged.set(published.url, yield* Clock.currentTimeMillis);
                  Queue.offerUnsafe(nudges, undefined);
                }
                return published;
              }),
            );
          }).pipe(Effect.provideContext(hosted)),
        withdrawNote: ({ runId, note, request }, { client }) =>
          once(
            runDir(dir, runId),
            {
              operation: "withdraw_note",
              request,
              ...whoOf(client),
              asked: { note },
              result: Schema.Boolean,
            },
            Effect.andThen(known(runId), withdrawStepNote(runDir(dir, runId), note)).pipe(
              Effect.flatMap((removed) =>
                removed
                  ? cancelQueued(launchDir(dir, runId), note).pipe(Effect.ignore, Effect.as(true))
                  : Effect.fail(
                      new HostRefused({
                        reason: `Note ${note} has already been read or is absent`,
                      }),
                    ),
              ),
            ),
          ).pipe(Effect.provideContext(hosted)),
        endAgent: ({ runId, agent, request }, { client }) =>
          once(
            runDir(dir, runId),
            {
              operation: "end_agent",
              request,
              ...whoOf(client),
              asked: { agent },
              result: Schema.Struct({ ended: Schema.Boolean }),
            },
            Effect.andThen(
              known(runId),
              Effect.flatMap(Agents, (agents) => agents.endOne(runId, agent)),
            ).pipe(
              Effect.mapError((failure) =>
                failure._tag === "AgentKept"
                  ? new HostRefused({ reason: failure.reason })
                  : failure,
              ),
              Effect.map((ended) => ({ ended })),
            ),
          ).pipe(Effect.provideContext(hosted)),
        resume: ({ runId, request }, { client }) =>
          auditedControl(
            runId,
            "resume",
            request,
            whoOf(client),
          )((view) =>
            Effect.flatMap(parkHealedBy(client), (healing) => takeUpRun(view, undefined, healing)),
          ),
        offers: ({ runId }) => serve(offersOn(runId)),
        workflows: ({ project }) =>
          Effect.gen(function* () {
            const resolved = yield* startIn(env, project);
            if ("error" in resolved) {
              return yield* new HostRefused({ reason: resolved.error });
            }
            const where = resolved.where;
            if (where !== null && "error" in where) {
              return yield* new HostRefused({ reason: where.error });
            }
            const at = resolved.atRoot
              ? (yield* projectsRoot(env)).path
              : (where?.found.cwd ?? env.cwd);
            return yield* onSyncedRevisions(
              discover(
                searchPath({
                  pluginRoot: env.pluginRoot,
                  userDir: env.userDir,
                  project: at,
                }),
              ),
            ).pipe(
              Effect.map(({ entries }) =>
                Arr.map(entries, ({ id, title, description, inputs }) => ({
                  id,
                  title,
                  description,
                  inputs: Arr.map(
                    Arr.filter(inputs, (one) => one.strategy !== "internal"),
                    ({ name, required, schema, strategy }) =>
                      strategy === null || strategy === undefined
                        ? { name, required, schema }
                        : { name, required, schema, strategy },
                  ),
                })),
              ),
            );
          }).pipe(
            Effect.mapError((cause) =>
              Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
            ),
            Effect.provideContext(bun),
          ),
        taskContext: ({ task, revision, before, limit, compare }) =>
          readTaskContext({
            task,
            stateDir: dir,
            revision,
            before,
            limit,
            compare,
          }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
            Effect.provideService(Registry, registry),
          ),
        taskRuns: ({ task, before, limit }) =>
          Effect.gen(function* () {
            const read = yield* readTaskRuns({
              installation,
              machine: env.machine ?? machineName(),
              runs: registry
                .scoped({ _tag: "task", task })
                .pipe(Effect.map(Arr.map(shared.factsOf))),
              known: (runs) =>
                registry
                  .scoped({ _tag: "runs", runs })
                  .pipe(Effect.map(Arr.map((view) => shared.factsOf(view).id))),
              evidence: (run) => Effect.map(artefacts.cached(run), (read) => read.items),
              task,
              before,
              limit,
            });
            if (read === null) {
              return null;
            }
            if (read.page.length > 0) {
              const archive = yield* CardRows.use((rows) => rows.archiveOf([task]));
              if (archive.get(task)?.archived != null) {
                yield* artefacts.scheduleDiscovery(read.page).pipe(Effect.forkIn(controls));
              }
            }
            return read.record;
          }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        taskRunEvidence: ({ runs }) =>
          artefacts.changed(runs).pipe(
            Stream.merge(
              Stream.fromEffectDrain(
                Effect.gen(function* () {
                  const facts: Array<RunFacts> = [];
                  for (const run of runs) {
                    const view = yield* registry.view(run);
                    if (view !== null) {
                      facts.push(shared.factsOf(view));
                    }
                  }
                  const tasks = [
                    ...new Set(Arr.flatMap(facts, (run) => (run.task === null ? [] : [run.task]))),
                  ];
                  const archive = yield* CardRows.use((rows) => rows.archiveOf(tasks));
                  yield* artefacts.follow(
                    Arr.filter(
                      facts,
                      (run) => run.task !== null && archive.get(run.task)?.archived != null,
                    ),
                  );
                }).pipe(Effect.provideContext(bun)),
              ),
            ),
            Stream.debounce("100 millis"),
            Stream.mapEffect(() =>
              Effect.forEach(
                runs,
                (run) =>
                  Effect.map(artefacts.cached({ id: run }), ({ items }) => ({
                    run,
                    evidence: taskEvidence(items),
                  })),
                { concurrency: 4 },
              ),
            ),
          ),
        taskChanges: ({ task }) =>
          readTaskChanges({
            installation,
            runs: registry.scoped({ _tag: "task", task }).pipe(Effect.map(Arr.map(shared.factsOf))),
            task,
          }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        projectRepositories: () =>
          listProjects.pipe(
            Effect.flatMap((projects) => projectRepositories(env, projects)),
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        sharedBranches: ({ project }) =>
          Effect.gen(function* () {
            const found = Arr.findFirst(yield* listProjects, (one) => one.id === project);
            if (Option.isNone(found)) {
              return yield* Effect.fail(`No Project "${project}" here.`);
            }
            return {
              project,
              branches: yield* readSharedBranches(env, found.value, (yield* shared.latest).views),
            };
          }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        projectSuggestions: () =>
          projectSuggestions(env).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        projectBacklog: ({ project, after }) =>
          projectBacklog(env, project, after, taskRuns, (id, link, finishing, unjudged, refs) =>
            suggestFinished(env, id, link, finishing, unjudged, refs).pipe(
              Effect.provideContext(bun),
            ),
          ).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        finishedTasks: ({ project, q, before, limit }) =>
          readFinishedTasks({ installation, project, q, before, limit }).pipe(
            Effect.provideContext(bun),
          ),
        definitions: () =>
          readDefinitions(env).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        refresh: ({ request }, { client }) =>
          once(
            `${env.stateDir}/host`,
            {
              operation: "refresh",
              request,
              ...whoOf(client),
              result: Schema.Boolean,
            },
            Effect.gen(function* () {
              const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
              const child = yield* spawner.spawn(
                ChildProcess.make("collie", ["--json", "machine", "list"], {
                  detached: true,
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                  extendEnv: true,
                }),
              );
              yield* Effect.asVoid(child.unref);
              return true;
            }).pipe(
              Effect.uninterruptible,
              Effect.scoped,
              Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            ),
          ).pipe(Effect.provideContext(bun)),
        shell: ({ script, stdin, request }, { client }) =>
          plainly(
            recordingShell
              .withPermits(1)(
                once(
                  `${env.stateDir}/shell`,
                  {
                    operation: "shell",
                    request,
                    ...whoOf(client),
                    asked: {
                      script,
                      stdinHash: stdin === undefined ? null : sha256Hex(stdin),
                    },
                    result: ShellResult,
                  },
                  runShell(script, stdin),
                ),
              )
              .pipe(
                Effect.timeoutOrElse({
                  duration: "10 minutes",
                  orElse: () =>
                    Effect.fail(
                      new HostRefused({
                        reason: "the shell did not finish within 10 minutes",
                      }),
                    ),
                }),
              ),
          ),
        reviewIntake: ({ claim }) => answerIntake(shared.requested.claimed, claim, machineName()),
        settings: () =>
          sharedSettings(env.userDir).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        machineOwn: () =>
          buildMachineOwn(env).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        ownInventory: () =>
          ownInventory({ home: env.home, stateDir: env.stateDir }).pipe(Effect.provideContext(bun)),
        ownWords: (_, { client }) =>
          whoOf(client).origin === "desktop"
            ? Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  readOwnWords({ home: env.home, stateDir: env.stateDir }, now),
                ),
                Effect.provideContext(bun),
              )
            : Effect.fail(
                new HostRefused({
                  reason:
                    "the human's own words are given only to Desktop, on their click there; no chat, agent or command reads them",
                }),
              ),
        setSettings: ({ settings, request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              const who = whoOf(client);
              if (
                who.origin === "agent" &&
                Arr.some(settings, ({ key }) => key === "standing_direction")
              ) {
                return yield* new HostRefused({
                  reason:
                    "a Run's agent cannot set standing_direction: it reads repositories and trackers, and what it wrote there would reach every chat as the human's words",
                });
              }
              const createAgain = Arr.some(settings, ({ key }) => key === CREATE_SUGGESTED);
              if (createAgain) {
                failedSuggestions.clear();
              }
              const trail = (yield* Path.Path).join(env.stateDir, "settings");
              const taken = yield* once(
                trail,
                {
                  operation: "settings",
                  request,
                  ...who,
                  asked: { settings },
                  result: SharedSettings,
                },
                takeShared(
                  env.userDir,
                  settings,
                  who.origin === "host"
                    ? (who.from?.machine?.name ?? who.origin)
                    : who.origin === "desktop"
                      ? (who.from?.client ?? who.origin)
                      : null,
                  yield* nowIso,
                ).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HostRefused({
                        reason:
                          cause instanceof SettingRefused
                            ? `${REFUSED_INPUT}: ${cause.reason}`
                            : reason(cause),
                      }),
                  ),
                ),
              );
              yield* trimAudit(trail, SETTINGS_TRAIL).pipe(Effect.orDie);
              yield* offerShared;
              if (createAgain) {
                yield* Effect.forkIn(createWaiting, layerScope);
              }
              return taken;
            }),
          ),
        sharedDefinitions: (_, { client }) =>
          Effect.gen(function* () {
            const held = yield* sharedDefinitions(env.userDir, yield* nowIso);
            const trail = (yield* Path.Path).join(env.stateDir, "definitions");
            yield* recordAudit(trail, {
              operation: "definitions",
              request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
              ...whoOf(client),
              result: Schema.Finite,
              value: held.length,
            }).pipe(Effect.andThen(trimAudit(trail, DEFINITIONS_TRAIL)), Effect.orDie);
            return held;
          }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.provideContext(bun),
          ),
        setSharedDefinitions: ({ definitions, request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              const who = whoOf(client);
              const trail = (yield* Path.Path).join(env.stateDir, "definitions");
              const held = yield* once(
                trail,
                {
                  operation: "share definitions",
                  request,
                  ...who,
                  asked: { definitions },
                  result: Schema.Array(SharedDefinition),
                },
                takeDefinitions(
                  env.userDir,
                  definitions,
                  who.from?.machine?.name ?? who.from?.client ?? who.origin,
                  yield* nowIso,
                ).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HostRefused({
                        reason:
                          cause instanceof DefinitionRefused
                            ? `${REFUSED_INPUT}: ${cause.reason}`
                            : reason(cause),
                      }),
                  ),
                ),
              );
              yield* trimAudit(trail, DEFINITIONS_TRAIL).pipe(Effect.orDie);
              yield* offerShared;
              return held;
            }),
          ),
        usage: (_, { client }) =>
          plainly(
            Effect.gen(function* () {
              const readings = yield* usage.readings;
              const trail = (yield* Path.Path).join(env.stateDir, "usage");
              const request = yield* (yield* SecureRandom.SecureRandom).uuidV4();
              const value = usagePhrase(readings, yield* Clock.currentTimeMillis).text;
              yield* recordingUsage.withPermits(1)(
                recordAudit(trail, {
                  operation: "usage",
                  request,
                  ...whoOf(client),
                  result: Schema.String,
                  value,
                }).pipe(Effect.andThen(trimAudit(trail, USAGE_TRAIL)), Effect.orDie),
              );
              return readings;
            }),
          ),
        fallbacks: () =>
          plainly(
            Effect.gen(function* () {
              const unfinished = Arr.filter(
                yield* registry.scoped({ _tag: "live" }),
                (view) => !settled(factsOfView(env.stateDir, view)),
              );
              const launches = yield* launchesOf(Arr.map(unfinished, (view) => view.runId));
              const live = new Set(Arr.map(yield* shared.alive, (agent) => agent.name));
              return fallbacksOf(Arr.flatten([...launches.values()]), live);
            }),
          ),
        models: () => harnesses.catalogues,
        connections: () =>
          connectionsOnMachine(env).pipe(
            Effect.tap((readings) =>
              Effect.forEach(
                readings,
                ({ id, reading }) => recordHostConnectionNews(env, id, reading),
                { discard: true },
              ),
            ),
          ),
        slackChoices: () => Effect.fail(new HostRefused({ reason: SLACK_BOT_RETIRED })),
        connectionLogin: ({ id }) =>
          readConnectionLogin(env, id).pipe(
            Effect.mapError(
              () =>
                new HostRefused({
                  reason: `Could not read ${id}'s login; sign in on this Machine`,
                }),
            ),
            Effect.provideContext(bun),
          ),
        cleanup: () => plainly(judge(listed, env.stateDir)),
        schedules: () => schedules.list,
        changeSchedule: ({ change, request }, { client }) =>
          schedules.change(change, request, whoOf(client)),
        sweep: ({ request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              const who = whoOf(client);
              const spoken = { origin: who.origin, request, ...voiceOf(who) };
              const actor: SweptBy =
                who.from === undefined ? spoken : { ...spoken, from: who.from };
              const trail = (yield* Path.Path).join(env.stateDir, "cleanup");
              const swept = yield* sweepAsked(
                trail,
                { operation: "cleanup", request, ...who, asked: {} },
                manualSweepers,
                env.stateDir,
                actor,
              );
              yield* trimAudit(trail, CLEANUP_TRAIL).pipe(Effect.orDie);
              return swept;
            }),
          ),
        claimedInHelle: ({ slug, request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              const who = whoOf(client);
              const helleTrail = (yield* Path.Path).join(env.stateDir, "helle");
              const dropped = yield* once(
                helleTrail,
                {
                  operation: "helle_claimed",
                  request,
                  ...who,
                  asked: { slug },
                  result: Schema.Array(Schema.String),
                },
                Effect.gen(function* () {
                  const runs = yield* registry.forgetClaim(slug);
                  for (const runId of runs) {
                    yield* recordAudit(trail(runId), {
                      operation: "helle_claimed",
                      request,
                      ...who,
                      asked: { slug },
                      result: Schema.String,
                      value: slug,
                    }).pipe(Effect.orDie);
                  }
                  return runs;
                }),
              );
              yield* trimAudit(helleTrail, HELLE_TRAIL).pipe(Effect.orDie);
              return dropped;
            }),
          ),
        invoke: (
          { runId, offer, input: given, request, attachments, head, reviewed },
          { client },
        ) => {
          const { value: input, removed } = scrubJson(given);
          return attachedFor(attachments, (asked) =>
            fresh(
              () => runId,
              { operation: "invoke", request, ...whoOf(client), asked, result: Started },
              Effect.gen(function* () {
                let started = startedOf(whoOf(client).origin, whoOf(client).said, input, undefined);
                if (reviewed !== undefined) {
                  const card = Arr.findFirst((yield* shared.latest).views, (one) =>
                    one.runs.includes(runId),
                  );
                  const members = Option.getOrUndefined(card)?.releaseSet?.members ?? [];
                  if (
                    Rec.keys(reviewed).length < 2 ||
                    !Arr.some(
                      members,
                      (one) =>
                        one.run === runId && one.offer === offer && reviewed[one.mr] === one.head,
                    ) ||
                    !Rec.every(reviewed, (sha, mr) =>
                      Arr.some(members, (one) => one.mr === mr && one.head === sha),
                    )
                  ) {
                    return yield* new HostRefused({
                      reason: "The release set changed. Review the ready heads again.",
                    });
                  }
                  if (started !== undefined) {
                    const approvers: Record<string, ReadonlyArray<string>> = {};
                    yield* Effect.forEach(
                      Rec.keys(reviewed),
                      (mr) =>
                        Effect.gen(function* () {
                          const ref = readMrRef(mr);
                          if (ref === null) {
                            return;
                          }
                          const read = yield* forgeOf(ref).readReview(ref, env.cwd, shell);
                          if (read.ok && read.state === "open" && read.head === reviewed[mr]) {
                            approvers[mr] = read.approvers;
                          }
                        }),
                      { concurrency: 4, discard: true },
                    ).pipe(Effect.provideService(ForgeHttp, forgeHttp));
                    started = { ...started, reviewed, approvers };
                  }
                }
                return yield* registry.invoke({
                  runId,
                  offer,
                  input,
                  request,
                  attachments,
                  head,
                  by: actorName({ ...whoOf(client), requestId: request }),
                  caller: canonical({ origin: whoOf(client).origin, from: whoOf(client).from }),
                  reviewed,
                  started,
                });
              }).pipe(Effect.map(saying(removed))),
            ),
          );
        },
        upload: (part, { client }) =>
          refusedPlainly(
            Effect.gen(function* () {
              const got = yield* receive(env.stateDir, part);
              if (got.path !== null && (got.complete || part.offset === 0)) {
                yield* recordAudit(uploadsDir(env.stateDir), {
                  operation: "upload",
                  request: part.sha256,
                  ...whoOf(client),
                  asked: {
                    name: part.name,
                    size: part.size,
                    sha256: part.sha256,
                  },
                  result: Schema.String,
                  value: got.path,
                }).pipe(
                  Effect.andThen(trimAudit(uploadsDir(env.stateDir), UPLOADS_TRAIL)),
                  Effect.orDie,
                );
              }
              return { path: got.path };
            }),
          ),
        readFile: ({ path, offset, length }, { client }) =>
          readPart(path, offset, length, closedTo(client)).pipe(Effect.provideContext(bun)),
        glob: ({ pattern, path }, { client }) =>
          refusedPlainly(globFiles(pattern, path ?? env.home, undefined, closedTo(client))),
        grep: ({ path, ...asked }, { client }) =>
          refusedPlainly(
            grepFiles({ ...asked, path: path ?? env.home }, undefined, closedTo(client)),
          ),
        writeFile: ({ path, content, request }, { client }) =>
          refusedPlainly(
            filesOnce(
              {
                operation: "write",
                request,
                ...whoOf(client),
                asked: {
                  path,
                  sha256: sha256Hex(content),
                },
                result: Written,
              },
              writeWhole(path, content, env.stateDir),
            ),
          ),
        editFile: ({ path, oldString, newString, replaceAll, request }, { client }) =>
          refusedPlainly(
            filesOnce(
              {
                operation: "edit",
                request,
                ...whoOf(client),
                asked: {
                  path,
                  oldString,
                  newString,
                  replaceAll: replaceAll ?? false,
                },
                result: Edited,
              },
              editString({ path, oldString, newString, replaceAll }, env.stateDir),
            ),
          ),
        confirm: ({ proposal, hash, request, text, skip, ...pick }, { client }) =>
          answeredOnce(proposal, hash, request, "confirmed", whoOf(client), pick, (file, lines) =>
            lines === null
              ? carryProposal(proposal, request, pick, () =>
                  carryOut(
                    askerEnv(client),
                    proposal,
                    hash,
                    { ...whoOf(client), requestId: request },
                    false,
                    text,
                    skip,
                    taskRuns,
                    pick,
                  ),
                )
              : Effect.suspend(
                  () =>
                    carriedBy(proposal, request, pick) ??
                    Effect.gen(function* () {
                      const now = yield* readProposals(file);
                      const results = stepResults(now, proposal);
                      const hasIncomplete = Arr.some(
                        results,
                        (step) => step.state === "unknown" || step.note === "not_run",
                      );
                      if (hasIncomplete) {
                        return yield* carryProposal(proposal, request, pick, () =>
                          carryOut(
                            askerEnv(client),
                            proposal,
                            hash,
                            { ...whoOf(client), requestId: request },
                            false,
                            text,
                            skip,
                            taskRuns,
                            pick,
                          ),
                        );
                      }
                      const found = Option.getOrUndefined(
                        Arr.findFirst(
                          now,
                          (line): line is ProposalRecord =>
                            line.kind === "proposal" && line.id === proposal,
                        ),
                      );
                      const prior = answeredBy(now, request);
                      if (found !== undefined && prior !== undefined) {
                        yield* completeEscalationAnswer(env, file, found, prior, results);
                      }
                      return { proposal, results };
                    }),
                ),
          ),
        guidance: ({ project }) => guidanceListing(project),
        projectAbout: ({ project }) =>
          projectAbout(project).pipe(
            Effect.filterOrFail(
              Predicate.isNotNull,
              () => new HostRefused({ reason: `No Project "${project}" here.` }),
            ),
          ),
        projectDescriptionSources: ({ project, repository }) =>
          descriptionSources(env, { project, repository }).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.filterOrFail(
              Predicate.isNotNull,
              () => new HostRefused({ reason: `No Project "${project}" here.` }),
            ),
            Effect.map((sources) => ({ sources })),
            Effect.provideContext(bun),
          ),
        decline: ({ proposal, hash, request }, { client }) =>
          answeredOnce(proposal, hash, request, "declined", whoOf(client), {}, (file, lines) =>
            lines === null
              ? declineEscalation(env, file, proposal, {
                  ...whoOf(client),
                  requestId: request,
                }).pipe(
                  Effect.flatMap((done) =>
                    done.refused === null
                      ? Effect.succeed({ proposal })
                      : Effect.fail(
                          new ProposalRefused({
                            refused: done.refused,
                            detail: done.detail,
                          }),
                        ),
                  ),
                )
              : Effect.gen(function* () {
                  const now = yield* readProposals(file);
                  const found = Option.getOrUndefined(
                    Arr.findFirst(
                      now,
                      (line): line is ProposalRecord =>
                        line.kind === "proposal" && line.id === proposal,
                    ),
                  );
                  const prior = answeredBy(now, request);
                  if (found !== undefined && prior !== undefined) {
                    yield* completeEscalationAnswer(env, file, found, prior, []);
                  }
                  return { proposal };
                }),
          ),
        propose: ({ herd, request: requestId, ...given }, { client }) => {
          const scrubbed = scrubJson(given);
          const { interpretation, actions, escalate, why, evidence } = scrubbed.value;
          const removed = scrubbed.removed;
          return Effect.gen(function* () {
            const asker = askerEnv(client);
            const decoded = Schema.decodeUnknownOption(Schema.Array(ActionSchema))(actions);
            if (Option.isNone(decoded)) {
              return outcomeOf(err("invalid_input", `${refusedAction(actions)}.`));
            }
            const waiting = escalate === undefined ? undefined : decodeEscalation(escalate);
            if (waiting !== undefined && Option.isNone(waiting)) {
              return outcomeOf(
                err(
                  "invalid_input",
                  "Name a Task or give an Escalation with a question and options with valid actions.",
                ),
              );
            }
            if (herd !== null && !isHerdName(herd)) {
              return outcomeOf(err("invalid_input", `"${herd}" is not a Herd.`));
            }
            const key = herd ?? (yield* askersHerd(client));
            if (key === null) {
              return outcomeOf(err("invalid_state", "No Herd to keep the request in."));
            }
            const actor = { ...whoOf(client), requestId, why, evidence };
            return yield* once(
              yield* herdDir(env.stateDir, key),
              {
                operation: "propose",
                request: requestId,
                ...whoOf(client),
                reason: why,
                asked:
                  escalate === undefined
                    ? { interpretation, actions }
                    : { interpretation, actions, escalate },
                result: SteerOutcome,
              },
              // WARNING: A refusal is not kept against its request, so it can be asked again corrected.
              request(asker, key, {
                interpretation,
                actions: decoded.value,
                actor,
                escalate: waiting?.value,
              }).pipe(
                Effect.flatMap((result) =>
                  !result.ok && REJECTED.includes(result.error.code)
                    ? Effect.fail(new SteerUnanswered({ outcome: outcomeOf(result) }))
                    : Effect.succeed(outcomeSaying(removed, outcomeOf(result))),
                ),
              ),
            );
          }).pipe(
            Effect.catch((cause) =>
              Effect.succeed(
                Schema.is(SteerUnanswered)(cause)
                  ? outcomeSaying(removed, cause.outcome)
                  : Schema.is(RequestConflict)(cause)
                    ? outcomeOf(err("invalid_input", cause.reason))
                    : outcomeOf(
                        err("operation_failed", `Collie could not do it: ${reason(cause)}.`),
                      ),
              ),
            ),
            Effect.provideContext(bun),
            Effect.provideContext(hosted),
          );
        },
        act: ({ actions: given, request, shown, why, evidence }, { client }) => {
          const scrubbed = Arr.map(given, (one) => scrubJson(one));
          const actions = Arr.map(scrubbed, (one) => one.value);
          const targets = Arr.map(actions, (one) => Option.getOrUndefined(targetOf(one)));
          const checked = Effect.forEach(
            targets,
            (target) =>
              target === undefined
                ? Effect.void
                : stepStill(target.run, target.step ?? target.before, shown),
            { discard: true },
          );
          return serve(
            checked.pipe(
              Effect.andThen(
                plainly(
                  Schema.decodeUnknownEffect(Schema.Array(ActionSchema))(actions).pipe(
                    Effect.mapError(
                      () =>
                        new HostRefused({
                          reason: `${REFUSED_INPUT}: ${refusedAction(actions)}`,
                        }),
                    ),
                    Effect.tap((decoded) =>
                      Effect.forEach(decoded, (action) =>
                        Effect.gen(function* () {
                          if (action.kind === "task_chat") {
                            if ((yield* readTask(action.task)) === null) {
                              return yield* new HostRefused({
                                reason: `${REFUSED_INPUT}: No Task "${action.task}" here; \`collie task list\` names them.`,
                              });
                            }
                            const where = yield* taskChatWhere(
                              askerEnv(client),
                              action.workspace,
                            ).pipe(Effect.orElseSucceed(() => null));
                            if (where !== null && "error" in where) {
                              return yield* new HostRefused({
                                reason: `${REFUSED_INPUT}: ${where.error}`,
                              });
                            }
                          } else if (action.kind === "task_start") {
                            const ready = yield* handOverReady(askerEnv(client), action).pipe(
                              Effect.orElseSucceed(() => null),
                            );
                            if (ready !== null && "error" in ready) {
                              return yield* new HostRefused({
                                reason: `${REFUSED_INPUT}: ${ready.error}`,
                              });
                            }
                          } else if (
                            action.kind === "task_archive" ||
                            action.kind === "project_archive"
                          ) {
                            const refused = yield* action.kind === "task_archive"
                              ? archiveRefusal(whoOf(client), action.task)
                              : projectArchiveRefusal(whoOf(client));
                            if (refused !== null) {
                              return yield* new HostRefused({
                                reason: refused,
                              });
                            }
                          }
                        }),
                      ),
                    ),
                    Effect.flatMap((decoded) => {
                      const proposed = Arr.filter(
                        decoded,
                        (action) => !ACTED_KINDS.has(action.kind),
                      );
                      return proposed.length > 0
                        ? Effect.fail(
                            new HostRefused({
                              reason: `${REFUSED_INPUT}: ${Arr.join([...new Set(Arr.map(proposed, (a) => a.kind))], ", ")} is carried out through propose, so it is on the record as asked for`,
                            }),
                          )
                        : carryOutAsked(
                            askerEnv(client),
                            decoded,
                            {
                              ...whoOf(client),
                              requestId: request,
                              why,
                              evidence,
                            },
                            (index, result) => {
                              const notice = removedNotice(scrubbed[index]?.removed ?? []);
                              const run = targets[index]?.run;
                              const revised =
                                record === undefined || run === undefined
                                  ? result
                                  : {
                                      ...result,
                                      revision: revisionOfAct(
                                        request,
                                        index,
                                        record.model.revision(run),
                                      ),
                                    };
                              return notice === null
                                ? revised
                                : {
                                    ...revised,
                                    note: Arr.join(
                                      Arr.filter([result.note ?? "", notice], Boolean),
                                      "; ",
                                    ),
                                  };
                            },
                          ).pipe(
                            Effect.flatMap((results) =>
                              Option.match(
                                Arr.findFirstIndex(
                                  results,
                                  (result) =>
                                    (result.kind === "task_archive" ||
                                      result.kind === "project_archive") &&
                                    result.state === "failed",
                                ),
                                {
                                  onNone: () => Effect.succeed(results),
                                  onSome: (index) =>
                                    Effect.fail(
                                      new HostRefused({
                                        reason:
                                          index === 0
                                            ? results[index]!.note
                                            : `${results[index]!.note} Before it, ${Arr.join(
                                                Arr.map(
                                                  results.slice(0, index),
                                                  (one) =>
                                                    `${one.kind} was ${one.state === "applied" ? "carried out" : one.state}${one.note === "" ? "" : ` (${one.note})`}`,
                                                ),
                                                "; ",
                                              )}.`,
                                      }),
                                    ),
                                },
                              ),
                            ),
                          );
                    }),
                  ),
                ),
              ),
            ),
          );
        },
        reconcile: ({ proposal, index, as, request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              const file = yield* journalOf(proposal);
              if (file === null) {
                return yield* new ProposalRefused({
                  refused: "not_found",
                  detail: `no proposal "${proposal}"`,
                });
              }
              const path = yield* Path.Path;
              return yield* once(
                path.dirname(file),
                {
                  operation: "reconcile",
                  request,
                  ...whoOf(client),
                  asked: { proposal, index, as },
                  result: Schema.Struct({ proposal: Schema.String }),
                },
                Effect.gen(function* () {
                  const done = yield* reconcileStep(file, proposal, index, as, {
                    ...whoOf(client),
                    requestId: request,
                  });
                  if (done.refused !== null) {
                    return yield* new ProposalRefused({
                      refused: done.refused,
                      detail: done.detail,
                    });
                  }
                  return { proposal };
                }),
              );
            }),
          ),
        verify: (
          { runId, name, executable, argv, cwd, expect, again, isolated, prepare },
          { client },
        ) =>
          Stream.concat(
            Stream.sync(() => ({
              _tag: "Output" as const,
              stream: "stderr" as const,
              text: verifyAsked(name, checks.runningCount(), machineName()),
            })),
            Stream.unwrap(
              Effect.gen(function* () {
                const view = yield* known(runId);
                const { collect, insideRun, missSaid } = yield* Effect.promise(
                  () => import("./verify"),
                );
                const { baseTreesDir } = yield* Effect.promise(() => import("./base-tree"));
                const isolation =
                  isolated === true || prepare !== undefined ? { prepare } : undefined;
                const { noteVerification } = yield* Effect.promise(() => import("./metrics"));
                const where = cwd ?? view.cwd;
                if (!(yield* insideRun(where, { cwd: view.cwd, worktree: null }))) {
                  return yield* new HostRefused({
                    reason: `${REFUSED_INPUT}: "${where}" is not inside run ${runId}; a verification names the tree it ran on.`,
                  });
                }
                const check = yield* reliance.relied(runId, {
                  executable,
                  argv,
                  cwd: where,
                });
                if (check !== null) {
                  const { record } = check;
                  if (record === null) {
                    return yield* new HostRefused({
                      reason: `invalid_state: "${check.check}" is one of this Run's Checks and no record answers for it (${missSaid(check.miss)}); Collie's gate runs it itself, on the final tree.`,
                    });
                  }
                  const log = record.log === undefined ? "" : `; its log is ${record.log}`;
                  return Stream.make(
                    {
                      _tag: "Output" as const,
                      stream: "stderr" as const,
                      text: `not run again: verification ${record.id} of "${check.check}" ${record.result === "pass" ? "passed" : "failed"} on this tree${log}\n`,
                    },
                    {
                      _tag: "Result" as const,
                      verification: record,
                      ran: false,
                    },
                  );
                }
                const found =
                  again === true
                    ? null
                    : yield* reliance.recorded(runId, {
                        name,
                        executable,
                        argv,
                        cwd: where,
                        expect,
                        ...(isolation !== undefined && { isolated: isolation }),
                      });
                const recorded = found?.record ?? null;
                if (recorded !== null) {
                  const log = recorded.log === undefined ? "" : `; its log is ${recorded.log}`;
                  return Stream.make(
                    {
                      _tag: "Output" as const,
                      stream: "stderr" as const,
                      text: `not run again: verification ${recorded.id} of "${name}" ${recorded.result === "pass" ? "passed" : "failed"} on this tree${log}; --again runs it anyway\n`,
                    },
                    {
                      _tag: "Result" as const,
                      verification: recorded,
                      ran: false,
                    },
                  );
                }
                return Stream.callback<typeof VerifyEvent.Type, HostRefused>(
                  (queue) =>
                    Effect.gen(function* () {
                      const echo = (stream: "stdout" | "stderr") => (text: string) =>
                        Queue.offer(queue, {
                          _tag: "Output",
                          stream,
                          text,
                        }).pipe(Effect.asVoid);
                      if (found?.miss) {
                        yield* echo("stderr")(`running it: ${missSaid(found.miss)}\n`);
                      }
                      const from = whoOf(client).from;
                      const step =
                        from?.run === runId
                          ? Option.getOrUndefined(
                              Arr.findLast(
                                yield* readLaunches(runId),
                                (one) => one.agent === from.agent,
                              ),
                            )?.step
                          : undefined;
                      const fs = yield* FileSystem.FileSystem;
                      const runRecords = yield* RunRecords;
                      const stopped = controlSet(runId, STOP).pipe(
                        Effect.provideService(RunRecords, runRecords),
                      );
                      const untilStopped = untilControlSet(runId, STOP).pipe(
                        Effect.provideService(RunRecords, runRecords),
                      );
                      // WARNING: the slot needs a scope of its own: the stream's outlives the verify, so it would never be freed.
                      const collected = yield* Effect.scoped(
                        Effect.gen(function* () {
                          const slot: CheckSlot = {
                            recorded: null,
                            admit: null,
                          };
                          const memory = yield* waitForMemory({
                            env,
                            stateDir: env.stateDir,
                            runId,
                            what: `collie verify "${name}"`,
                            checkout: where,
                            reserve: "disk-intensive",
                            asker:
                              whoOf(client).origin === "agent" && from?.run === runId
                                ? (from.agent ?? null)
                                : null,
                            stopped,
                            untilStopped,
                            say: (sentence) => echo("stderr")(`${sentence}\n`),
                            checkSlot: { scope: yield* Effect.scope, slot },
                          });
                          if (memory === "stopped") {
                            return "stopped" as const;
                          }
                          const started = pipe(yield* nowIso, Str.replaceAll(/[:.]/g, "-"));
                          const log = `${evidenceDir(env.stateDir, runId)}/verify/${started}-${pipe(name, Str.replaceAll(/[^\w.-]/g, "_"))}.log`;
                          return yield* Effect.raceFirst(
                            collect(
                              evidenceDir(env.stateDir, runId),
                              {
                                run: runId,
                                name,
                                executable,
                                argv,
                                cwd: where,
                                by: "agent",
                                expect,
                                log,
                                step: step?.step,
                                place: step?.place,
                                ...(isolation !== undefined && {
                                  isolated: {
                                    ...isolation,
                                    checkouts: baseTreesDir(env.stateDir, runId),
                                  },
                                }),
                              },
                              {
                                stdout: echo("stdout"),
                                stderr: echo("stderr"),
                                started: (check) =>
                                  Queue.offer(queue, {
                                    _tag: "Started",
                                    check,
                                  }).pipe(Effect.asVoid),
                                said: (line) =>
                                  echo("stderr")(`${line}\n`).pipe(
                                    Effect.andThen(appendLog(runDir(env.stateDir, runId), line)),
                                    Effect.ignore({ log: "Warn" }),
                                    Effect.provideService(RunRecords, runRecords),
                                    Effect.provideService(FileSystem.FileSystem, fs),
                                  ),
                              },
                            ).pipe(
                              Effect.mapError(
                                (cause) =>
                                  new HostRefused({
                                    reason: `${cause.state ? "invalid_state" : REFUSED_INPUT}: ${cause.why}`,
                                  }),
                              ),
                              Effect.result,
                              Effect.provideService(CurrentCheckSlot, slot),
                            ),
                            // WARNING: Ending the race ends the command's process group with its scope.
                            untilStopped.pipe(
                              Effect.as(
                                Result.fail(
                                  new HostRefused({
                                    reason: `invalid_state: run ${runId} was stopped while "${name}" ran, so it was ended and recorded nothing.`,
                                  }),
                                ),
                              ),
                            ),
                          );
                        }),
                      );
                      if (collected === "stopped") {
                        yield* Queue.fail(
                          queue,
                          new HostRefused({
                            reason: `invalid_state: run ${runId} was stopped while "${name}" waited to start, so it did not run.`,
                          }),
                        );
                        return;
                      }
                      if (collected._tag === "Failure") {
                        yield* Queue.fail(queue, collected.failure);
                        return;
                      }
                      yield* noteVerification(evidenceDir(env.stateDir, runId), collected.success);
                      yield* recordAudit(trail(runId), {
                        operation: "verify",
                        request: collected.success.id,
                        ...whoOf(client),
                        asked: { name, executable, argv, cwd: where, expect },
                        result: Schema.Json,
                        value: fromText(toText(collected.success)),
                      }).pipe(Effect.orDie);
                      yield* Queue.offer(queue, {
                        _tag: "Result",
                        verification: collected.success,
                        ran: true,
                      });
                      yield* toldVerifyEnded(client, collected.success);
                      yield* Queue.end(queue);
                    }).pipe(Effect.provideContext(hosted)),
                  { bufferSize: 16 },
                );
              }),
            ),
          ),
        verifyFollow: ({ check }) => {
          const done = followed.get(check);
          return done === undefined
            ? Stream.fail(
                new HostRefused({
                  reason: `invalid_state: check ${check} is not one this host took over.`,
                }),
              )
            : awaitingEvents(
                Stream.fromEffect(
                  Effect.map(Deferred.await(done), (verification) => ({
                    _tag: "Result" as const,
                    verification,
                    ran: true,
                  })),
                ),
              );
        },
        measure: ({ runId, base, cwd, plan, pass, reason }, { client }) =>
          awaitingEvents(
            Stream.unwrap(
              Effect.gen(function* () {
                const view = yield* known(runId);
                const { insideRun } = yield* Effect.promise(() => import("./verify"));
                const { measure } = yield* Effect.promise(() => import("./measurement"));
                const where = cwd ?? view.cwd;
                if (!(yield* insideRun(where, { cwd: view.cwd, worktree: null }))) {
                  return yield* new HostRefused({
                    reason: `${REFUSED_INPUT}: "${where}" is not inside run ${runId}; a Measurement's candidate is the Run's own tree.`,
                  });
                }
                return Stream.callback<typeof MeasureEvent.Type, HostRefused>(
                  (queue) =>
                    Effect.gen(function* () {
                      const runRecords = yield* RunRecords;
                      const answered = yield* measure({
                        stateDir: env.stateDir,
                        env,
                        ask: {
                          runId,
                          base,
                          cwd: where,
                          plan,
                          pass,
                          ...(reason !== undefined && { reason }),
                        },
                        evidence: evidenceDir(env.stateDir, runId),
                        awaiting: controlOf(runRecords, AWAITING, runId),
                        stopped: controlSet(runId, STOP).pipe(
                          Effect.provideService(RunRecords, runRecords),
                        ),
                        untilStopped: untilControlSet(runId, STOP).pipe(
                          Effect.provideService(RunRecords, runRecords),
                        ),
                        say: (text) =>
                          Queue.offer(queue, { _tag: "Said", text }).pipe(Effect.asVoid),
                      }).pipe(
                        Effect.mapError(
                          (cause) =>
                            new HostRefused({
                              reason: `${REFUSED_INPUT}: ${cause.why}`,
                            }),
                        ),
                        Effect.result,
                      );
                      if (answered._tag === "Failure") {
                        return yield* Queue.fail(queue, answered.failure);
                      }
                      if (answered.success === "stopped") {
                        return yield* Queue.fail(
                          queue,
                          new HostRefused({
                            reason: `invalid_state: run ${runId} was stopped before its Measurement finished, so none was recorded.`,
                          }),
                        );
                      }
                      const { measurement, ran } = answered.success;
                      if (ran) {
                        yield* recordAudit(trail(runId), {
                          operation: "measure",
                          request: measurement.id,
                          ...whoOf(client),
                          asked: {
                            base,
                            cwd: where,
                            plan,
                            pass,
                            ...(reason !== undefined && { reason }),
                          },
                          result: Schema.Json,
                          value: {
                            measurement: measurement.id,
                            result: measurement.result._tag,
                          },
                        }).pipe(Effect.orDie);
                      }
                      yield* Queue.offer(queue, {
                        _tag: "Result",
                        measurement,
                        ran,
                      });
                      yield* Queue.end(queue);
                    }).pipe(Effect.provideContext(hosted)),
                  { bufferSize: 16 },
                );
              }),
            ),
          ),
        rememberVerification: ({ runId, replace, request }, { client }) =>
          plainly(
            once(
              trail(runId),
              {
                operation: "remember-verification",
                request,
                ...whoOf(client),
                asked: { runId, replace },
                result: Schema.Json,
              },
              Effect.gen(function* () {
                const view = yield* known(runId);
                const { rememberChecks } = yield* Effect.promise(() => import("./lifecycle"));
                return fromText(
                  toText(
                    yield* rememberChecks(askerEnv(client), {
                      runId,
                      replace,
                      checkouts: [view.cwd, view.project],
                    }),
                  ),
                );
              }),
            ),
          ),
        clearOverride: ({ runId, agent, request }, { client }) =>
          plainly(
            once(
              trail(runId),
              {
                operation: "clear-override",
                request,
                ...whoOf(client),
                asked: { runId, agent },
                result: Schema.Json,
              },
              known(runId).pipe(
                Effect.andThen(
                  clearOverride(
                    env.stateDir,
                    herdr,
                    runId,
                    agent,
                    actorName({ ...whoOf(client), requestId: request }),
                    voiceOf(whoOf(client)),
                  ),
                ),
                Effect.map((value) => fromText(toText(value))),
              ),
            ),
          ),
        changeIntent: (
          { runId, change: given, propagate: spread, request, expected },
          { client },
        ) => {
          const scrubbed =
            given.kind === "set-goal" || given.kind === "add-constraint"
              ? scrubJson(given)
              : { value: given, removed: [] };
          const change = scrubbed.value;
          return plainly(
            Effect.gen(function* () {
              const edit = Effect.gen(function* () {
                const view = yield* registry.view(runId);
                if (view === null) {
                  return yield* new HostRefused({
                    reason: `No Run "${runId}".`,
                  });
                }
                if (change.kind === "set-outcome") {
                  const asked = change.outcome;
                  if (asked !== null && !REQUESTABLE.includes(asked)) {
                    return yield* new HostRefused({
                      reason: `${REFUSED_INPUT}: "${asked}" is not an outcome; a Run is held to one of ${Arr.join(REQUESTABLE, ", ")}`,
                    });
                  }
                  const fixed = Option.getOrNull(
                    yield* registry
                      .resolve({ project: view.project, id: view.workflow })
                      .pipe(Effect.option),
                  )?.fixedOutcome;
                  if (fixed !== null && fixed !== undefined) {
                    return yield* new HostRefused({
                      reason: `${REFUSED_INPUT}: "${view.workflow}" always proves ${fixed}`,
                    });
                  }
                }
                const by = { ...whoOf(client), requestId: request };
                const approved =
                  change.kind === "verification"
                    ? yield* once(
                        trail(runId),
                        {
                          operation: "grant",
                          request,
                          ...whoOf(client),
                          asked: {
                            name: change.name,
                            command: fromText(toText(change.command)),
                          },
                          result: Schema.Array(VerifySpecSchema),
                        },
                        registry.grant({
                          runId,
                          name: change.name,
                          command: change.command,
                        }),
                      )
                    : undefined;
                const updated = yield* updateIntent(runDir(env.stateDir, runId), (current) =>
                  Effect.gen(function* () {
                    if (current === null) {
                      return null;
                    }
                    if (expected !== undefined && current.version !== expected) {
                      return yield* new HostRefused({
                        reason: `the Intent is v${current.version}, not v${expected}`,
                      });
                    }
                    const recorded =
                      change.kind === "verification"
                        ? Option.getOrUndefined(
                            Arr.findFirst(
                              yield* readAudit(trail(runId)),
                              (one) => one.request === request,
                            ),
                          )
                        : undefined;
                    const amendedBy = recorded?.actor ?? by;
                    if (
                      change.kind === "verification" &&
                      Arr.some(current.history, (one) => one.by === actorName(amendedBy))
                    ) {
                      return null;
                    }
                    const wanted =
                      change.kind === "verification"
                        ? verificationGrant(current, change.name, change.command)
                        : change;
                    const amended = amend(
                      current,
                      wanted,
                      actorName(amendedBy),
                      yield* nowIso,
                      voiceOf(amendedBy),
                    );
                    return amended === current ? null : amended;
                  }),
                ).pipe(Effect.result);
                if (updated._tag === "Failure") {
                  if (approved === undefined) {
                    return yield* new HostRefused({
                      reason: Schema.is(HostRefused)(updated.failure)
                        ? updated.failure.reason
                        : reason(updated.failure),
                    });
                  }
                  return {
                    version: null,
                    propagated: [],
                    approved,
                    warning: `The grant holds, but intent show will not list it: ${reason(updated.failure)}`,
                  };
                }
                const next = updated.success;
                if (next === null && change.kind !== "verification") {
                  return yield* new HostRefused({
                    reason: `Run "${runId}" has no Intent to amend.`,
                  });
                }
                const propagated: Array<string> = [];
                if (spread && next !== null) {
                  for (const child of Arr.filter(
                    yield* registry.scoped({ _tag: "children", parent: runId }),
                    (view) => !terminalStatus(view.status),
                  )) {
                    yield* updateIntent(runDir(env.stateDir, child.runId), (current) => {
                      if (current === null) {
                        return Effect.succeed(null);
                      }
                      const carried = propagateIntent(next, current);
                      propagated.push(
                        `  ${child.runId}: propagated${carried.conflicts.length ? ` (${Arr.join(carried.conflicts, "; ")})` : ""}`,
                      );
                      return Effect.succeed(carried.intent);
                    }).pipe(
                      Effect.catchTag("IntentUnreadable", () => Effect.void),
                      Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
                    );
                  }
                }
                const answer = { version: next?.version ?? null, propagated };
                return approved === undefined ? answer : { ...answer, approved };
              }).pipe(Effect.map(saying(scrubbed.removed)));
              return yield* change.kind === "verification"
                ? edit
                : once(
                    trail(runId),
                    {
                      operation: `intent-${change.kind}`,
                      request,
                      ...whoOf(client),
                      asked: { runId, change, propagate: spread },
                      result: ChangedIntent,
                    },
                    edit,
                  );
            }),
          );
        },
        settleDelivery: ({ runId, delivery, as, request }, { client }) =>
          plainly(
            once(
              trail(runId),
              {
                operation: "settle-delivery",
                request,
                ...whoOf(client),
                asked: { delivery, as },
                result: Schema.Json,
              },
              Effect.gen(function* () {
                const found = Option.getOrUndefined(
                  Arr.findFirst(yield* deliveriesOf(runId), (one) => one.id === delivery),
                );
                if (!found) {
                  return yield* new HostRefused({
                    reason: `${REFUSED_INPUT}: no delivery "${delivery}" for this Run`,
                  });
                }
                const settled = reconcileDelivery(
                  yield* readLedger(found.incarnation),
                  delivery,
                  as,
                  actorName({ ...whoOf(client), requestId: request }),
                  yield* nowIso,
                );
                if ("error" in settled) {
                  return yield* new HostRefused({
                    reason: `${REFUSED_INPUT}: ${settled.error}`,
                  });
                }
                yield* appendLine(settled);
                facts?.tell({ runs: [runId], agents: [] });
                return fromText(toText(settled));
              }),
            ),
          ),
        manager: ({ project, before, limit }) =>
          plainly(
            Effect.map(
              Effect.all([managerReport(env, project), logPage(project, before, limit)]),
              ([report, log]) => ({ ...report, log }),
            ),
          ),
        threadAsk: ({ request, preferredThread, ...input }, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            let task = input.task;
            let project = input.project;
            if (actor.run !== null) {
              const view = yield* registry.view(actor.run);
              if (view !== null) {
                const callerTask = view.task;
                const callerTaskRecord =
                  callerTask === null
                    ? null
                    : yield* readTask(callerTask).pipe(Effect.provideContext(hosted));
                if (callerTaskRecord !== null || callerTask === null) {
                  const callerProject = callerTaskRecord?.project?.id ?? "";
                  if (project !== undefined && project !== "" && project !== callerProject) {
                    return yield* new ThreadCrossProject({
                      fromProject: callerProject || "unsorted",
                      targetProject: project,
                      target: input.to,
                      reason: `Cross-Project inquiry refused: Project "${callerProject || "unsorted"}" cannot claim Project "${project}".`,
                    });
                  }
                  if (task !== undefined && task !== "") {
                    const suppliedTaskRecord = yield* readTask(task).pipe(
                      Effect.provideContext(hosted),
                    );
                    if (suppliedTaskRecord !== null) {
                      const suppliedTaskProject = suppliedTaskRecord.project?.id ?? "";
                      if (suppliedTaskProject !== callerProject) {
                        return yield* new ThreadCrossProject({
                          fromProject: callerProject || "unsorted",
                          targetProject: suppliedTaskProject || "unsorted",
                          target: input.to,
                          reason: `Cross-Project inquiry refused: Project "${callerProject || "unsorted"}" cannot ask under Task "${task}" in Project "${suppliedTaskProject || "unsorted"}".`,
                        });
                      }
                    }
                  } else if (callerTask !== null) {
                    task = callerTask;
                  }
                  if (project === undefined && (task === undefined || task === callerTask)) {
                    project = callerProject;
                  }
                } else if (task === undefined || task === "") {
                  task = callerTask;
                }
              } else if (project === undefined && task !== undefined) {
                const taskProject = yield* projectIdOfTask(task).pipe(
                  Effect.provideContext(hosted),
                );
                if (taskProject !== "") {
                  project = taskProject;
                }
              }
            } else if (project === undefined && task !== undefined) {
              const taskProject = yield* projectIdOfTask(task).pipe(Effect.provideContext(hosted));
              if (taskProject !== "") {
                project = taskProject;
              }
            }
            if (!fromRemote) {
              const remoteOwner = yield* resolveRemoteOwner({
                ...(input.thread !== undefined && { thread: input.thread }),
                ...(task !== undefined && { task }),
                target: input.to,
              });
              if (remoteOwner !== null) {
                const autoThread = input.thread === undefined && preferredThread === undefined;
                const chosenThread =
                  input.thread ?? preferredThread ?? (yield* newPreferredThreadId);
                yield* threadOutbox.rememberRoute(
                  "thread",
                  chosenThread,
                  remoteOwner.installation,
                  remoteOwner.name,
                );
                if (task !== undefined && task !== "") {
                  yield* threadOutbox.rememberRoute(
                    "task",
                    task,
                    remoteOwner.installation,
                    remoteOwner.name,
                  );
                }
                const payload = {
                  ...input,
                  ...(task !== undefined && { task }),
                  ...(project !== undefined && { project }),
                  request,
                  ...(input.thread === undefined && { preferredThread: chosenThread }),
                };
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.threadAsk(payload)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  const res = remoteRes.success;
                  yield* threadOutbox.rememberRoute(
                    "thread",
                    res.thread,
                    remoteOwner.installation,
                    remoteOwner.name,
                  );
                  if (res.status === "waiting") {
                    yield* recordRemoteWait(actor, res.thread, res.waitingOn);
                  }
                  return res;
                }
                if (isTransientPeerError(remoteRes.failure)) {
                  const enqueued = yield* enqueueOutbox({
                    request,
                    peerInstallation: remoteOwner.installation,
                    peerName: remoteOwner.name,
                    operation: "ask",
                    thread: chosenThread,
                    autoThread,
                    task: task ?? null,
                    senderOrigin: actor.origin,
                    senderRun: actor.run,
                    senderAgent: actor.agent,
                    payload: encodeOutboxAsk(payload),
                  });
                  const queuedThread = enqueued.thread ?? chosenThread;
                  yield* recordRemoteWait(actor, queuedThread, input.to);
                  const queued: AskResult = {
                    status: "waiting",
                    thread: queuedThread,
                    seq: 0,
                    turn: 1,
                    waitingOn: input.to,
                  };
                  return queued;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure) ||
                  Schema.is(RequestConflict)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            return yield* collaboration.ask(
              {
                ...input,
                ...(task !== undefined && { task }),
                ...(project !== undefined && { project }),
              },
              {
                request,
                actor,
                ...(preferredThread !== undefined && { preferredThread }),
              },
            );
          }),
        threadReply: ({ request, ...input }, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            if (!fromRemote) {
              const remoteOwner = yield* resolveRemoteOwner({ thread: input.thread });
              if (remoteOwner !== null) {
                const payload = { ...input, request };
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.threadReply(payload)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  return remoteRes.success;
                }
                if (isTransientPeerError(remoteRes.failure)) {
                  yield* enqueueOutbox({
                    request,
                    peerInstallation: remoteOwner.installation,
                    peerName: remoteOwner.name,
                    operation: "reply",
                    thread: input.thread,
                    senderOrigin: actor.origin,
                    senderRun: actor.run,
                    senderAgent: actor.agent,
                    payload: encodeOutboxReply(payload),
                  });
                  const queued: ReplyResult = {
                    status: "answered",
                    thread: input.thread,
                    seq: 0,
                    turn: 0,
                    woke: false,
                  };
                  return queued;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure) ||
                  Schema.is(RequestConflict)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            return yield* collaboration.reply(input, { request, actor }).pipe(
              Effect.tap((replied) =>
                Effect.gen(function* () {
                  const listed = yield* collaboration.threads({ thread: replied.thread, limit: 1 });
                  const record = listed.threads[0]?.thread;
                  const decisionName = record?.decision ?? null;
                  if (
                    record === undefined ||
                    decisionName === null ||
                    !Str.startsWith("thread:")(decisionName)
                  ) {
                    return;
                  }
                  const candidates: Array<string> = [];
                  if (record.requester.run !== null) {
                    candidates.push(record.requester.run);
                  }
                  if (record.task !== null) {
                    const allRuns = yield* hostStore.runs;
                    for (const one of allRuns) {
                      if (one.task === record.task && !Arr.contains(candidates, one.run)) {
                        candidates.push(one.run);
                      }
                    }
                  }
                  const answerer = actorOf(whoOf(client), request);
                  for (const candidateRun of candidates) {
                    const asked = yield* hostStore.asked(candidateRun);
                    if (
                      Arr.some(
                        asked,
                        (row) =>
                          row.decision === decisionName &&
                          row.answer === null &&
                          row.superseded === null,
                      )
                    ) {
                      yield* hostStore.settle({
                        run: candidateRun,
                        decision: decisionName,
                        value: input.answer,
                        request: `${request}:thread-reply`,
                        answerer,
                      });
                      break;
                    }
                  }
                }).pipe(Effect.ignore),
              ),
            );
          }),
        threadEscalate: ({ request, ...input }, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            if (!fromRemote) {
              const remoteOwner = yield* resolveRemoteOwner({ thread: input.thread });
              if (remoteOwner !== null) {
                const payload = { ...input, request };
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.threadEscalate(payload)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  return remoteRes.success;
                }
                if (isTransientPeerError(remoteRes.failure)) {
                  yield* enqueueOutbox({
                    request,
                    peerInstallation: remoteOwner.installation,
                    peerName: remoteOwner.name,
                    operation: "escalate",
                    thread: input.thread,
                    senderOrigin: actor.origin,
                    senderRun: actor.run,
                    senderAgent: actor.agent,
                    payload: encodeOutboxEscalate(payload),
                  });
                  const queued: EscalateResult = {
                    status: "escalated",
                    thread: input.thread,
                    seq: 0,
                    turn: 0,
                    hopCount: 0,
                    owner: input.to,
                    decision: null,
                  };
                  return queued;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure) ||
                  Schema.is(RequestConflict)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            return yield* collaboration.escalate(input, { request, actor });
          }),
        threadNotify: ({ request, preferredThread, ...input }, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            let task = input.task;
            let project = input.project;
            if (actor.run !== null) {
              const view = yield* registry.view(actor.run);
              if (view !== null) {
                const callerTask = view.task;
                const callerTaskRecord =
                  callerTask === null
                    ? null
                    : yield* readTask(callerTask).pipe(Effect.provideContext(hosted));
                if (callerTaskRecord !== null || callerTask === null) {
                  const callerProject = callerTaskRecord?.project?.id ?? "";
                  if (project !== undefined && project !== "" && project !== callerProject) {
                    return yield* new ThreadCrossProject({
                      fromProject: callerProject || "unsorted",
                      targetProject: project,
                      target: input.to,
                      reason: `Cross-Project notification refused: Project "${callerProject || "unsorted"}" cannot claim Project "${project}".`,
                    });
                  }
                  if (task !== undefined && task !== "") {
                    const suppliedTaskRecord = yield* readTask(task).pipe(
                      Effect.provideContext(hosted),
                    );
                    if (suppliedTaskRecord !== null) {
                      const suppliedTaskProject = suppliedTaskRecord.project?.id ?? "";
                      if (suppliedTaskProject !== callerProject) {
                        return yield* new ThreadCrossProject({
                          fromProject: callerProject || "unsorted",
                          targetProject: suppliedTaskProject || "unsorted",
                          target: input.to,
                          reason: `Cross-Project notification refused: Project "${callerProject || "unsorted"}" cannot notify under Task "${task}" in Project "${suppliedTaskProject || "unsorted"}".`,
                        });
                      }
                    }
                  } else if (callerTask !== null) {
                    task = callerTask;
                  }
                  if (project === undefined && (task === undefined || task === callerTask)) {
                    project = callerProject;
                  }
                } else if (task === undefined || task === "") {
                  task = callerTask;
                }
              } else if (project === undefined && task !== undefined) {
                const taskProject = yield* projectIdOfTask(task).pipe(
                  Effect.provideContext(hosted),
                );
                if (taskProject !== "") {
                  project = taskProject;
                }
              }
            } else if (project === undefined && task !== undefined) {
              const taskProject = yield* projectIdOfTask(task).pipe(Effect.provideContext(hosted));
              if (taskProject !== "") {
                project = taskProject;
              }
            }
            if (!fromRemote) {
              const remoteOwner = yield* resolveRemoteOwner({
                ...(input.thread !== undefined && { thread: input.thread }),
                ...(task !== undefined && { task }),
                target: input.to,
              });
              if (remoteOwner !== null) {
                const autoThread = input.thread === undefined && preferredThread === undefined;
                const chosenThread =
                  input.thread ?? preferredThread ?? (yield* newPreferredThreadId);
                yield* threadOutbox.rememberRoute(
                  "thread",
                  chosenThread,
                  remoteOwner.installation,
                  remoteOwner.name,
                );
                if (task !== undefined && task !== "") {
                  yield* threadOutbox.rememberRoute(
                    "task",
                    task,
                    remoteOwner.installation,
                    remoteOwner.name,
                  );
                }
                const payload = {
                  ...input,
                  ...(task !== undefined && { task }),
                  ...(project !== undefined && { project }),
                  request,
                  ...(input.thread === undefined && { preferredThread: chosenThread }),
                };
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.threadNotify(payload)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  return remoteRes.success;
                }
                if (isTransientPeerError(remoteRes.failure)) {
                  const enqueued = yield* enqueueOutbox({
                    request,
                    peerInstallation: remoteOwner.installation,
                    peerName: remoteOwner.name,
                    operation: "notify",
                    thread: chosenThread,
                    autoThread,
                    task: task ?? null,
                    senderOrigin: actor.origin,
                    senderRun: actor.run,
                    senderAgent: actor.agent,
                    payload: encodeOutboxNotify(payload),
                  });
                  const queued: NotifyResult = {
                    status: "notified",
                    thread: enqueued.thread ?? chosenThread,
                    seq: 0,
                    queued: true,
                  };
                  return queued;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure) ||
                  Schema.is(RequestConflict)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            const fromProject = project ?? "";
            let peerRunId: string | null = null;
            if (Str.startsWith("run:")(input.to)) {
              const rest = Str.slice(4)(input.to);
              const colon = Str.indexOf(":")(rest);
              peerRunId = Option.isSome(colon) ? Str.slice(0, colon.value)(rest) : rest;
            } else if (Str.startsWith("agent:")(input.to)) {
              const wanted = Str.slice(6)(input.to);
              const found = (yield* registeredNamed([wanted]).pipe(
                Effect.provideContext(hosted),
              )).at(-1);
              peerRunId = found?.runId ?? null;
            } else if (Str.startsWith("run-")(input.to)) {
              peerRunId = input.to;
            }
            if (peerRunId !== null) {
              const targetView = yield* registry.view(peerRunId);
              if (targetView !== null) {
                const targetProject = yield* projectIdOfTask(targetView.task).pipe(
                  Effect.provideContext(hosted),
                );
                if (
                  (actor.origin === "agent" || fromProject !== "") &&
                  (fromProject !== "" || targetProject !== "") &&
                  fromProject !== targetProject
                ) {
                  return yield* new ThreadCrossProject({
                    fromProject: fromProject || "unsorted",
                    targetProject: targetProject || "unsorted",
                    target: input.to,
                    reason: `Cross-Project notification refused: Project "${fromProject || "unsorted"}" cannot notify target in Project "${targetProject || "unsorted"}".`,
                  });
                }
              }
            }
            return yield* collaboration.notify(
              {
                ...input,
                ...(task !== undefined && { task }),
                ...(project !== undefined && { project }),
              },
              {
                request,
                actor,
                ...(preferredThread !== undefined && { preferredThread }),
              },
            );
          }),
        threadDelegate: ({ request, ...input }, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            let task = input.task;
            let project = input.project;
            if (actor.run !== null) {
              const view = yield* registry.view(actor.run);
              if (view !== null) {
                const callerTask = view.task;
                const callerTaskRecord =
                  callerTask === null
                    ? null
                    : yield* readTask(callerTask).pipe(Effect.provideContext(hosted));
                if (callerTaskRecord !== null || callerTask === null) {
                  const callerProject = callerTaskRecord?.project?.id ?? "";
                  if (project !== undefined && project !== "" && project !== callerProject) {
                    return yield* new ThreadCrossProject({
                      fromProject: callerProject || "unsorted",
                      targetProject: project,
                      target: "helper",
                      reason: `Cross-Project delegation refused: Project "${callerProject || "unsorted"}" cannot claim Project "${project}".`,
                    });
                  }
                  if (task !== undefined && task !== "") {
                    const suppliedTaskRecord = yield* readTask(task).pipe(
                      Effect.provideContext(hosted),
                    );
                    if (suppliedTaskRecord !== null) {
                      const suppliedTaskProject = suppliedTaskRecord.project?.id ?? "";
                      if (suppliedTaskProject !== callerProject) {
                        return yield* new ThreadCrossProject({
                          fromProject: callerProject || "unsorted",
                          targetProject: suppliedTaskProject || "unsorted",
                          target: "helper",
                          reason: `Cross-Project delegation refused: Project "${callerProject || "unsorted"}" cannot delegate under Task "${task}" in Project "${suppliedTaskProject || "unsorted"}".`,
                        });
                      }
                    }
                  } else if (callerTask !== null) {
                    task = callerTask;
                  }
                  if (project === undefined && (task === undefined || task === callerTask)) {
                    project = callerProject;
                  }
                } else if (task === undefined || task === "") {
                  task = callerTask;
                }
              }
            } else if (project === undefined && task !== undefined) {
              const taskProject = yield* projectIdOfTask(task).pipe(Effect.provideContext(hosted));
              if (taskProject !== "") {
                project = taskProject;
              }
            }
            return yield* collaboration.delegate(
              {
                ...input,
                ...(task !== undefined && { task }),
                ...(project !== undefined && { project }),
              },
              { request, actor },
            );
          }),
        threadList: (input, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            if (
              !fromRemote &&
              (input.thread !== undefined ||
                input.task !== undefined ||
                input.run !== undefined ||
                input.project !== undefined)
            ) {
              const remoteOwner = yield* resolveRemoteOwner({
                ...(input.thread !== undefined && { thread: input.thread }),
                ...(input.task !== undefined && { task: input.task }),
                ...(input.run !== undefined && { run: input.run }),
                ...(input.project !== undefined && { project: input.project }),
              });
              if (remoteOwner !== null) {
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.threadList(input)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  return remoteRes.success;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            if (
              fromRemote ||
              input.thread !== undefined ||
              input.task !== undefined ||
              input.run !== undefined ||
              input.project !== undefined
            ) {
              return yield* collaboration.threads(input);
            }
            const paired = yield* peersOf(dir);
            if (paired.length === 0) {
              return yield* collaboration.threads(input);
            }
            if ((input.lastSeq ?? 0) > 0 && input.cursors === undefined) {
              return yield* new ThreadInvalidInput({
                reason:
                  "Unfiltered incremental reads across paired Machines require per-host `cursors` (from result.cursors) or a scope filter (`thread`, `task`, `run`, or `project`).",
              });
            }
            const { cursors: inputCursors, ...restInput } = input;
            const localCursor = inputCursors?.[installation] ?? 0;
            const local = yield* collaboration.threads({ ...restInput, lastSeq: localCursor });
            const nextCursors = {
              [installation]: Math.max(localCursor, local.lastSeq),
            };
            const byId = new Map<
              string,
              { readonly entry: (typeof local.threads)[number]; readonly host: string }
            >(
              Arr.map(
                local.threads,
                (entry) => [entry.thread.id, { entry, host: installation }] as const,
              ),
            );
            for (const peer of paired) {
              const peerCursor = inputCursors?.[peer.installation] ?? 0;
              const remoteRes = yield* Effect.scoped(
                connectPeer(dir, peer.name, relayHeaderForActor(actor)).pipe(
                  Effect.flatMap((remote) =>
                    remote.threadList({ ...restInput, lastSeq: peerCursor }),
                  ),
                ),
              ).pipe(Effect.result);
              if (Result.isSuccess(remoteRes)) {
                nextCursors[peer.installation] = Math.max(peerCursor, remoteRes.success.lastSeq);
                for (const entry of remoteRes.success.threads) {
                  const prev = byId.get(entry.thread.id);
                  if (
                    prev === undefined ||
                    epochMs(entry.thread.updatedAt) > epochMs(prev.entry.thread.updatedAt)
                  ) {
                    byId.set(entry.thread.id, { entry, host: peer.installation });
                  }
                }
              } else {
                nextCursors[peer.installation] = peerCursor;
              }
            }
            const ascending = inputCursors !== undefined;
            type MergedItem = {
              readonly entry: (typeof local.threads)[number];
              readonly host: string;
            };
            const timeOrder = Order.combine(
              Order.mapInput(Order.Number, (item: MergedItem) =>
                epochMs(item.entry.thread.updatedAt),
              ),
              Order.mapInput(Order.String, (item: MergedItem) => item.entry.thread.id),
            );
            const merged = Arr.sort(
              Arr.fromIterable(byId.values()),
              ascending ? timeOrder : Order.flip(timeOrder),
            );
            const kept =
              input.limit !== undefined && merged.length > input.limit
                ? Arr.take(merged, input.limit)
                : merged;
            if (kept.length < merged.length) {
              const dropped = Arr.drop(merged, kept.length);
              const minDropped = new Map<string, number>();
              for (const item of dropped) {
                const current = minDropped.get(item.host);
                if (current === undefined || item.entry.thread.lastSeq < current) {
                  minDropped.set(item.host, item.entry.thread.lastSeq);
                }
              }
              const bounded = {
                [installation]: minDropped.has(installation)
                  ? localCursor
                  : (nextCursors[installation] ?? localCursor),
              };
              for (const peer of paired) {
                const peerCursor = inputCursors?.[peer.installation] ?? 0;
                bounded[peer.installation] = minDropped.has(peer.installation)
                  ? peerCursor
                  : (nextCursors[peer.installation] ?? peerCursor);
              }
              for (const item of kept) {
                const floor = minDropped.get(item.host);
                if (floor === undefined) {
                  continue;
                }
                const prev = bounded[item.host] ?? 0;
                if (item.entry.thread.lastSeq < floor && item.entry.thread.lastSeq > prev) {
                  bounded[item.host] = item.entry.thread.lastSeq;
                }
              }
              return {
                threads: Arr.map(kept, (item) => item.entry),
                lastSeq: bounded[installation] ?? localCursor,
                cursors: bounded,
              };
            }
            return {
              threads: Arr.map(kept, (item) => item.entry),
              lastSeq: nextCursors[installation] ?? local.lastSeq,
              cursors: nextCursors,
            };
          }),
        taskRoomFeed: (input) => collaboration.taskRoomFeed(input),
        taskChatFocus: ({ task }) => collaboration.taskChatFocus(task),
        taskChatFlush: ({ task }) => collaboration.taskChatFlush(task),
        taskRoom: (input, { client }) =>
          Effect.gen(function* () {
            const actor = threadActorOf(client);
            const fromRemote = actor.machine !== undefined && actor.machine !== null;
            if (!fromRemote) {
              const remoteOwner = yield* resolveRemoteOwner({ task: input.task });
              if (remoteOwner !== null) {
                const remoteRes = yield* Effect.scoped(
                  connectPeer(dir, remoteOwner.name, relayHeaderForActor(actor)).pipe(
                    Effect.flatMap((remote) => remote.taskRoom(input)),
                  ),
                ).pipe(Effect.result);
                if (Result.isSuccess(remoteRes)) {
                  return remoteRes.success;
                }
                if (
                  Schema.is(CollaborationError)(remoteRes.failure) ||
                  Schema.is(HostRefused)(remoteRes.failure)
                ) {
                  return yield* remoteRes.failure;
                }
                return yield* new HostRefused({ reason: reason(remoteRes.failure) });
              }
            }
            return yield* collaboration.taskRoom(input);
          }),
        news: ({ herd, conversation, as, request, keys }, { client }) =>
          plainly(
            Effect.gen(function* () {
              if (herd !== null && !isHerdName(herd)) {
                return yield* new HostRefused({
                  reason: `${REFUSED_INPUT}: "${herd}" is not a Herd`,
                });
              }
              const key = herd ?? (yield* askersHerd(client));
              if (key === null) {
                return yield* new HostRefused({
                  reason: "invalid_state: no Herd to read News for",
                });
              }
              const trail = yield* newsTrail(env.stateDir, key);
              const batch = yield* once(
                trail,
                {
                  operation: "news",
                  request,
                  ...whoOf(client),
                  asked: keys === undefined ? { conversation, as } : { conversation, as, keys },
                  result: NewsBatch,
                },
                Effect.gen(function* () {
                  const file = yield* newsPath(env.stateDir, key);
                  const lines = yield* readNews(file);
                  if (keys === undefined) {
                    const batch = pendingNews(lines, conversation);
                    for (const item of batch.items) {
                      yield* settleNews(file, item.key, as, conversation);
                    }
                    return batch;
                  }
                  const batch = pendingNews(lines, conversation, Infinity);
                  for (const item of batch.items) {
                    if (keys.includes(item.key)) {
                      yield* settleNews(file, item.key, as, conversation);
                    }
                  }
                  return batch;
                }),
              );
              yield* trimAudit(trail, NEWS_TRAIL).pipe(Effect.orDie);
              const items = yield* Effect.forEach(batch.items, (item) =>
                item.escalation !== undefined
                  ? Effect.succeed(item)
                  : Effect.map(newsOwner(item.run), (project) =>
                      project === null ? item : { ...item, project },
                    ),
              );
              return { ...batch, items };
            }),
          ),
        runFindings: ({ runId }) =>
          known(runId).pipe(Effect.andThen(findingsWithStatus(trail(runId))), plainly),
        setFinding: ({ runId, id, status, reason, request }, { client }) =>
          known(runId).pipe(
            Effect.andThen(
              once(
                trail(runId),
                {
                  operation: "finding",
                  request,
                  ...whoOf(client),
                  asked: { id, status, reason },
                  result: FindingDisposition,
                },
                changingFindings(
                  setFinding(
                    trail(runId),
                    id,
                    status,
                    reason,
                    actorName({ ...whoOf(client), requestId: request }),
                  ),
                ),
              ),
            ),
            plainly,
          ),
        dispose: ({ runId, kind, ref, note, request }, { client }) =>
          known(runId).pipe(
            Effect.flatMap(disposedOn(kind, ref)),
            Effect.filterOrFail(
              (kept) =>
                kind !== "superseded" ||
                !Arr.contains(refRuns(kept.ref, env.machine ?? machineName()), kept.run),
              (kept) =>
                new HostRefused({
                  reason: `${REFUSED_INPUT}: a superseded line cannot name ${kept.run}, the Run it is recorded on`,
                }),
            ),
            Effect.flatMap((kept) =>
              once(
                trail(runId),
                {
                  operation: "disposition",
                  request,
                  ...whoOf(client),
                  asked: { kind, ref, note },
                  result: Disposition,
                },
                Effect.gen(function* () {
                  const targetView = kind === "superseded" ? yield* known(kept.run) : null;
                  const handoff =
                    targetView === null
                      ? undefined
                      : ((yield* successorOn(targetView, kept.ref)) ??
                        (yield* localSuccessorOn(targetView, kept.ref)));
                  const plain: Disposition = {
                    at: yield* nowIso,
                    by: actorName({ ...whoOf(client), requestId: request }),
                    kind,
                    ref: kept.ref,
                    note,
                  };
                  const line: Disposition =
                    handoff === undefined ? plain : { ...plain, successor: handoff.successor };
                  yield* recordDisposition(trail(handoff?.carrier ?? kept.run), line);
                  return line;
                }),
              ),
            ),
            plainly,
          ),
        seen: ({ runId, request }, { client }) =>
          known(runId).pipe(
            Effect.andThen(
              seeing.withPermits(1)(
                once(
                  trail(runId),
                  {
                    operation: "seen",
                    request,
                    ...whoOf(client),
                    asked: {},
                    result: Seen,
                  },
                  Effect.gen(function* () {
                    const [first] = yield* readSeen(trail(runId));
                    if (first !== undefined) {
                      return first;
                    }
                    const line = {
                      at: yield* nowIso,
                      by: actorName({ ...whoOf(client), requestId: request }),
                    };
                    yield* recordSeen(trail(runId), line);
                    return line;
                  }),
                ),
              ),
            ),
            plainly,
          ),
        focus: ({ runId, agent, request }, { client }) =>
          plainly(
            Effect.gen(function* () {
              yield* known(runId);
              const agents = Arr.filter(
                yield* registeredForRuns([runId]),
                (entry) => agent === undefined || entry.agent === agent,
              ).reverse();
              const sessions = yield* liveHerds(herdr, env);
              return yield* once(
                trail(runId),
                {
                  operation: "focus",
                  request,
                  ...whoOf(client),
                  asked: agent === undefined ? {} : { agent },
                  result: PaneAt,
                },
                focusPane(sessions, agents).pipe(
                  Effect.filterOrFail(
                    (at) => at !== null,
                    () =>
                      new HostRefused({
                        reason: `${runId} has no live agent on core`,
                      }),
                  ),
                ),
              );
            }),
          ),
        steerAbout: ({ runId, text: given, from, dryRun, request }, { client }) => {
          const { text, removed } = scrub(given);
          return Effect.gen(function* () {
            const view = yield* registry.view(runId);
            if (view === null) {
              return {
                ok: false,
                code: "run_not_found",
                human: `No Run "${runId}".`,
                data: {},
              };
            }
            const task = view.task === null ? null : yield* readTask(view.task);
            return yield* once(
              trail(runId),
              {
                operation: "steer",
                request,
                ...whoOf(client),
                asked: { text, from, dryRun },
                result: SteerOutcome,
              },
              Effect.gen(function* () {
                const asker = askerEnv(client);
                const deps = yield* evaluationDeps({
                  pluginRoot: asker.pluginRoot,
                  herdKey: task?.herd ?? (yield* machineHerd(asker)),
                });
                const said = yield* steer(asker, deps, {
                  text,
                  target: runId,
                  from,
                  dryRun,
                  requestId: request,
                  ...voiceOf(askerOf(client)),
                  origin: doorOf(client),
                });
                if (!said.ok) {
                  return yield* new SteerUnanswered({
                    outcome: {
                      ok: false,
                      code: said.error.code,
                      human: said.error.message,
                      data: fromText(toText(said.error.details)),
                    },
                  });
                }
                return outcomeSaying(removed, {
                  ok: true,
                  code: null,
                  human: said.human,
                  data: fromText(toText(said.data)),
                });
              }),
            );
          }).pipe(
            Effect.catch((cause) =>
              Effect.succeed(
                Schema.is(SteerUnanswered)(cause)
                  ? outcomeSaying(removed, cause.outcome)
                  : Schema.is(RequestConflict)(cause)
                    ? {
                        ok: false,
                        code: "invalid_input",
                        human: cause.reason,
                        data: {},
                      }
                    : {
                        ok: false,
                        code: "operation_failed",
                        human: `Collie could not answer: ${reason(cause)}.`,
                        data: {},
                      },
              ),
            ),
            Effect.provideContext(bun),
          );
        },
        followUp: ({ runId, text: given, request, attachments }, { client }) => {
          const { text, removed } = scrub(given);
          return attachedFor(attachments, (asked) =>
            fresh(
              () => runId,
              {
                operation: "followup",
                request,
                ...whoOf(client),
                asked,
                result: Started,
              },
              Effect.gen(function* () {
                const view = yield* known(runId);
                if (!settled(factsOfView(env.stateDir, view))) {
                  return yield* new HostRefused({
                    reason: "a follow-up is a child of a finished run, and this one is still going",
                  });
                }
                const offered = Option.getOrUndefined(
                  Arr.findFirst(yield* registry.offers(runId), (one) => one.kind === "follow-up"),
                );
                if (offered === undefined) {
                  return yield* new HostRefused({
                    reason: `${runId} declares no follow-up, so there is nothing to carry on with`,
                  });
                }
                const into =
                  offered.textField === undefined
                    ? followUpField(offered.arguments)
                    : { field: offered.textField };
                if ("refused" in into) {
                  return yield* new HostRefused({
                    reason: `${runId}'s follow-up "${offered.id}" ${into.refused}`,
                  });
                }
                return yield* registry.invoke({
                  runId,
                  offer: offered.id,
                  input: { [into.field]: text },
                  request,
                  attachments,
                });
              }).pipe(Effect.map(saying(removed))),
            ),
          );
        },
        read: ({ tool, input }, { client }) =>
          Effect.promise(() => import("./tools")).pipe(
            Effect.flatMap(({ answerRead }) =>
              Effect.gen(function* () {
                if (tool !== "collie_run") {
                  return yield* answerRead(askerEnv(client), tool, input, undefined, taskRuns);
                }
                const { describeOffers, refusal } = yield* Effect.promise(
                  () => import("./lifecycle"),
                );
                const runs = Effect.map(shared.live, newestFirst);
                const runId = Option.getOrUndefined(
                  Schema.decodeUnknownOption(Schema.String)(input.run),
                );
                const related = yield* Effect.cached(
                  record !== undefined && runId !== undefined
                    ? record
                        .related(runId, [
                          ...record.model.planned(runId),
                          ...descendantsOf(
                            Arr.flatMap([...record.model.indexes().byParent], ([parent, runs]) =>
                              Arr.map([...runs], (child) => ({
                                runId: child,
                                parent,
                              })),
                            ),
                            runId,
                          ),
                        ])
                        .pipe(Effect.map(newestFirst))
                    : runId === undefined
                      ? runs
                      : registry
                          .scoped({ _tag: "related", run: runId })
                          .pipe(
                            Effect.map((views) =>
                              newestFirst(
                                Arr.map(views, (view) => factsOfView(env.stateDir, view)),
                              ),
                            ),
                          ),
                );
                const offers = (id: string) =>
                  registry.offers(id).pipe(Effect.provideContext(hosted));
                return yield* answerRead(askerEnv(client), tool, input, {
                  runs: record === undefined ? related : runs,
                  related,
                  offers: (id) =>
                    offers(id).pipe(
                      Effect.map((listed) =>
                        listed.length === 0 ? "Nothing is offered." : describeOffers(listed),
                      ),
                      Effect.catch((cause) => Effect.succeed(refusal(cause).error.message)),
                    ),
                  progress: (id) => progressFor(id).pipe(Effect.provideContext(bun)),
                  launches: (id) =>
                    readLaunches(id).pipe(
                      Effect.orElseSucceed(() => []),
                      Effect.provideContext(bun),
                    ),
                  flow: (id) =>
                    record !== undefined
                      ? recordFlow(record, id).pipe(
                          Effect.orElseSucceed(() => null),
                          Effect.provideContext(bun),
                        )
                      : Effect.gen(function* () {
                          return yield* taskFlowOf(
                            {
                              env: askerEnv(client),
                              runs: yield* related,
                              alive: yield* shared.aliveNow,
                              offers: (run) => offers(run).pipe(Effect.orElseSucceed(() => [])),
                            },
                            id,
                          );
                        }).pipe(
                          Effect.orElseSucceed(() => null),
                          Effect.provideContext(bun),
                        ),
                });
              }),
            ),
            Effect.provideContext(bun),
          ),
        progress: ({ runId }) => progressFor(runId),
        runDetail: (key) => {
          const { runId, tail, pages, refreshMr } = key;
          // WARNING: whole records say their minutes as of their read, so they follow the tick.
          if (record !== undefined) {
            return recordFrames(record, key, key.parts === true ? writes : changed).pipe(
              markFirst("host:emit", runId),
              Stream.provideContext(bun),
              Stream.orDie,
            );
          }
          let fresh = refreshMr;
          const detail = Effect.gen(function* () {
            const view = yield* registry.view(runId);
            if (view === null) {
              return null;
            }
            const run = factsOfView(env.stateDir, view);
            const target = mrOf(run);
            const mr =
              target === null
                ? null
                : yield* watchedMr({
                    stateDir: env.stateDir,
                    panels,
                    target,
                    cwd: env.cwd,
                    run: shell,
                    now: yield* Clock.currentTimeMillis,
                    fresh,
                    revive: CardRows.use((rows) => rows.revive([run.task ?? run.id])),
                  });
            fresh = false;
            const runs = Arr.map(yield* registry.scoped({ _tag: "related", run: runId }), (one) =>
              factsOfView(env.stateDir, one),
            );
            const hosted = yield* Effect.context<HostServices>();
            const flow = yield* taskFlowOf(
              {
                env,
                runs,
                alive: yield* shared.alive,
                offers: (id) =>
                  registry.offers(id).pipe(
                    Effect.provideContext(hosted),
                    Effect.orElseSucceed(() => []),
                  ),
              },
              runId,
            ).pipe(Effect.orElseSucceed(() => null));
            return yield* buildRunDetail({
              env,
              runId,
              runs,
              mr,
              tail,
              pages,
              flow,
            });
          }).pipe(Effect.provideContext(bun));
          return followDetail(detail, changed).pipe(Stream.orDie);
        },
        artefacts: ({ runId, project, refresh }) =>
          ownerAsked({ runId, project }).pipe(
            Effect.flatMap(({ facts, run }) =>
              run === undefined
                ? Effect.map(artefacts.list(facts.id), (items) => ({
                    items: Arr.filter(items, (item) => item.removed === undefined),
                  }))
                : refresh === true
                  ? timePass("reconcile_artefacts", artefacts.reconcile(run))
                  : artefacts
                      .cached(run)
                      .pipe(
                        Effect.tap(() => artefacts.schedule(run).pipe(Effect.forkIn(controls))),
                      ),
            ),
            Effect.provideContext(bun),
          ),
        artefactSearch: (asked) => artefacts.search(asked),
        artefactRead: ({ runId, project, id, revision, offset }) =>
          ownerAsked({ runId, project }).pipe(
            Effect.flatMap(({ facts }) => artefacts.read(facts, id, revision, offset)),
            Effect.provideContext(bun),
          ),
        submitOutput: ({ runId, output }, { client }) => {
          const who = whoOf(client);
          return who.origin === "agent" && who.from?.run === runId && who.from.agent !== undefined
            ? submitOutput(runId, who.from.agent, output).pipe(
                Effect.mapError(
                  (cause) =>
                    new HostRefused({
                      reason: `Your Output could not be written: ${cause.message}`,
                    }),
                ),
                Effect.provideContext(bun),
              )
            : Effect.fail(
                new HostRefused({
                  reason: `Only an agent of ${runId} submits its Output.`,
                }),
              );
        },
        artefactRegister: ({ runId, project, request, ...input }, { client }) =>
          ownerAsked({ runId, project }).pipe(
            Effect.flatMap((owner) =>
              artefacts
                .register(
                  owner.facts,
                  installation,
                  input,
                  request,
                  actorOf(whoOf(client), request),
                )
                .pipe(
                  Effect.tap((answer) =>
                    answer.fresh
                      ? recordAudit(owner.trail, {
                          operation: "artefact-register",
                          request,
                          ...whoOf(client),
                          asked: parseJson(Schema.Json, stringifyJson(input)),
                          result: Artefact,
                          value: answer.item,
                        }).pipe(Effect.orDie)
                      : Effect.void,
                  ),
                  Effect.map(({ item }) => ({
                    address: { installation, ...owner.address, id: item.id },
                    item,
                    retained: {
                      revision: item.revision,
                      digest: item.digest,
                      size: item.size,
                    },
                  })),
                ),
            ),
            Effect.provideContext(bun),
          ),
        artefactSeen: ({ runId, project, id, revision, request }, { client }) =>
          ownerAsked({ runId, project }).pipe(
            Effect.flatMap((owner) =>
              artefacts
                .seen(owner.facts.id, id, revision, request, actorOf(whoOf(client), request))
                .pipe(
                  Effect.tap((answer) =>
                    answer.fresh
                      ? recordAudit(owner.trail, {
                          operation: "artefact-seen",
                          request,
                          ...whoOf(client),
                          asked: { id, revision },
                          result: Artefact,
                          value: answer.item,
                        }).pipe(Effect.orDie)
                      : Effect.void,
                  ),
                ),
            ),
            Effect.map((answer) => answer.item),
            Effect.provideContext(bun),
          ),
        runFile: ({ runId, ref, offset, length }) =>
          registry.view(runId).pipe(
            Effect.flatMap((view) =>
              view === null
                ? Effect.fail(new HostRefused({ reason: `no Run ${runId}` }))
                : fetchRef(
                    factsOfView(env.stateDir, view),
                    ref,
                    { offset: offset ?? 0, length: length ?? PART_BYTES },
                    env.cwd,
                  ),
            ),
            Effect.provideContext(bun),
            Effect.provideService(ForgeHttp, forgeHttp),
          ),
        changeDiff: ({ runId, mr, head }) =>
          changeOf(runId, mr).pipe(
            Effect.flatMap((ref) => forgeOf(ref).changeDiff(ref, head, env.cwd)),
            Effect.provideContext(bun),
            Effect.provideService(ForgeHttp, forgeHttp),
          ),
        changeThreads: ({ runId, mr }) =>
          changeOf(runId, mr).pipe(
            Effect.flatMap((ref) => forgeOf(ref).changeThreads(ref, env.cwd)),
            Effect.provideContext(bun),
            Effect.provideService(ForgeHttp, forgeHttp),
          ),
        changeThreadWrite: ({ runId, mr, write }) =>
          changeOf(runId, mr).pipe(
            Effect.flatMap((ref) => forgeOf(ref).writeThread(ref, write, env.cwd)),
            Effect.provideContext(bun),
            Effect.provideService(ForgeHttp, forgeHttp),
          ),
        toasts: () => awaitingEvents(Stream.fromPubSub(toasted)),
        wrote: ({ paths, fromHook }) =>
          Effect.andThen(
            Effect.sync(() => {
              if (fromHook === true) {
                factMoved("notice");
                facts?.tell({
                  runs: [],
                  agents: agentsWriting(env.stateDir, paths),
                });
              }
            }),
            told(paths),
          ).pipe(Effect.provideContext(bun)),
        board: () => published.subscribe,
        boardFresh: () => published.fresh,
        faces: () => faces.subscribe,
        capabilities: () => Effect.succeed(OFFERED),
        cardDetail: ({ task, held }) =>
          Effect.gen(function* () {
            const view = Option.getOrUndefined(
              Arr.findFirst((yield* shared.latest).views, (one) => one.id === task),
            );
            if (view === undefined) {
              return null;
            }
            const detail = yield* detailOf(view, lastLinesOf);
            return detail.revision === held
              ? { _tag: "Unchanged" as const, revision: detail.revision }
              : detail;
          }),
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

const hostRefuses = Config.Boolean("COLLIE_HOST_REFUSES").pipe(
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

const stopGrace = Config.Duration("COLLIE_HOST_STOP_GRACE").pipe(
  Config.withDefault(Duration.seconds(5)),
  Effect.orDie,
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
    const outboxLinked = yield* Queue.unbounded<Peer>();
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
        linked: (peer) =>
          Queue.offer(linked, peer).pipe(
            Effect.andThen(Queue.offer(outboxLinked, peer)),
            Effect.asVoid,
          ),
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
                  outboxLinked,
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
                    taskChatInboxLayer,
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

// WARNING: A newer host is reported, not replaced: the client is what is stale.
export const connect: (
  dir: string,
  options?: {
    readonly build?: string;
    readonly hostEnv?: Readonly<Record<string, string>>;
    readonly pingTimeout?: Duration.Input;
  },
) => Effect.Effect<
  HostClient,
  HostUnavailable | HostVersionMismatch,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> = (dir, options?) =>
  Effect.gen(function* () {
    const build = options?.build ?? BUILD;
    const hostEnv = options?.hostEnv ?? {};
    let who = yield* ensureRunning(dir, hostEnv, build);
    // WARNING: Only a newer copy of the same installation upgrades the host; a dev checkout is not one.
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    const ours = who.root === undefined || sameInstallation(who.root, install);
    const replaced = ours && newer(build, who.build);
    if (replaced) {
      yield* replaceOwner(dir, who.pid, build);
      who = yield* ensureRunning(dir, hostEnv, build);
    }
    if (who.build !== build) {
      return yield* new HostVersionMismatch({
        dir,
        host: who.build,
        client: build,
        pid: who.pid,
        restart: newer(who.build, build)
          ? newerHostSaid(dir, who.build, build)
          : ours
            ? `the host for ${dir} is collie ${who.build} and this is ${build}: run \`collie host restart\` and run this again`
            : `the host for ${dir} serves ${who.root} and this is collie ${build} from ${install}: point COLLIE_STATE_DIR at a directory of its own`,
      });
    }
    return yield* open(dir, options?.pingTimeout);
  });

export interface HostSeen {
  readonly pid: number;
  readonly build: string | null;
}

const restartingOf = (dir: string) => `${dir}/host.restarting`;
const RESTART_TURN = Duration.minutes(2);

type RestartOptions = {
  readonly build?: string;
  readonly hostEnv?: Readonly<Record<string, string>>;
};

// WARNING: Held until the started host answers, so no other client spawns a host in the gap.
export const restartHost = Effect.fn("Host.restart")(function* (
  dir: string,
  options?: RestartOptions,
) {
  const marker = restartingOf(dir);
  const busy = Effect.flatMap(lockHolder(marker), (holder) =>
    Effect.fail(
      unavailable(
        dir,
        `pid ${holder?.pid ?? "unknown"} is restarting the host and did not finish within ${Duration.format(RESTART_TURN)}`,
      ),
    ),
  );
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(withLock(marker, busy, restarting(dir, options), RESTART_TURN)),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(unavailable(dir, String(cause))),
      SchemaError: (cause) => Effect.fail(unavailable(dir, String(cause))),
    }),
  );
});

const restarting = Effect.fn("Host.restarting")(function* (dir: string, options?: RestartOptions) {
  const owner = yield* liveOwner(dir);
  const build = options?.build ?? BUILD;
  let before: HostSeen | null = null;
  if (owner !== null) {
    const answered = yield* ask(dir).pipe(Effect.option);
    const seen =
      Option.match(answered, {
        onNone: () => null,
        onSome: (who) => ({ build: who.build, root: who.root }),
      }) ?? (yield* recordedOwnerWithin(dir, owner));
    before = { pid: owner.pid, build: seen?.build ?? null };
    if (seen === null) {
      return yield* unavailable(
        dir,
        `pid ${owner.pid} owns the directory and has not said which build it is`,
      );
    }
    if (newer(seen.build, build)) {
      return yield* new HostVersionMismatch({
        dir,
        host: seen.build,
        client: build,
        pid: owner.pid,
        restart: newerHostSaid(dir, seen.build, build),
      });
    }
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    const ours = seen.root === undefined || sameInstallation(seen.root, install);
    const upgrades = newer(build, seen.build);
    if (atLeast(build, seen.build) && (ours || upgrades)) {
      yield* replaceOwner(dir, owner.pid, build);
    } else {
      yield* stopOwner(dir, owner.pid);
    }
  }
  const who = yield* startOwn(dir, options?.hostEnv ?? {});
  return { before, after: { pid: who.pid, build: who.build } };
});

const answeringOwner = Effect.fn("Host.answeringOwner")(function* (dir: string) {
  const who = yield* ask(dir);
  const owner = yield* liveOwner(dir);
  if (owner?.pid !== who.pid) {
    return yield* unavailable(
      dir,
      `pid ${who.pid} answers on ${socketOf(dir)} but does not own the directory`,
    );
  }
  return who;
});

const startOwn = Effect.fn("Host.startOwn")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
) {
  const { spawned, who } = yield* Effect.scoped(
    Effect.gen(function* () {
      const host = yield* spawnHost(dir, hostEnv);
      const coming = Effect.all([
        host.isRunning.pipe(Effect.orElseSucceed(() => true)),
        liveOwner(dir),
      ]).pipe(Effect.map(([running, owner]) => running || owner !== null));
      const who = yield* answeringOwner(dir).pipe(
        retryingOnHost("20 millis", { while: () => coming }),
      );
      return { spawned: host.pid, who };
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: HOST_START_TIMEOUT,
      orElse: () => diagnose(dir),
    }),
    Effect.catch(() => diagnose(dir)),
  );
  if (who.pid !== spawned) {
    return yield* unavailable(
      dir,
      `pid ${who.pid} answers for ${dir} but did not start with this restart's environment: this restart started pid ${spawned}`,
    );
  }
  return who;
});

export const restartSaid = (
  dir: string,
  restarted: { readonly before: HostSeen | null; readonly after: HostSeen },
) => {
  const named = (host: HostSeen) =>
    `pid ${host.pid} (${host.build === null ? "build unknown" : `collie ${host.build}`})`;
  return restarted.before === null
    ? `No host was running for ${dir}; started ${named(restarted.after)}.`
    : `Restarted the host for ${dir}: ${named(restarted.before)} → ${named(restarted.after)}.`;
};

const STOP_SLACK = Duration.seconds(5);

// WARNING: Waits by the clock, not a poll count, so load cannot stretch it.
const stopOwner = Effect.fn("Host.stopOwner")(function* (dir: string, pid: number) {
  const goneWithin = (duration: Duration.Input) =>
    untilHost(liveOwner(dir), (owner) => owner?.pid !== pid, "100 millis").pipe(
      Effect.timeoutOption(duration),
      Effect.map(Option.isSome),
    );
  yield* signalProcess(pid, "SIGTERM");
  if (yield* goneWithin(Duration.sum(yield* stopGrace, STOP_SLACK))) {
    return;
  }
  yield* signalProcess(pid, "SIGKILL");
  if (yield* goneWithin(STOP_SLACK)) {
    return;
  }
  return yield* unavailable(dir, `pid ${pid} owns the directory and did not stop`);
});

const replaceOwner = (dir: string, pid: number, build: string) =>
  askHandOver(dir, pid, build).pipe(
    Effect.andThen(stopOwner(dir, pid)),
    Effect.ensuring(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(handOverAskedOf(dir), { force: true })),
        Effect.ignore,
      ),
    ),
  );

const FOLLOW_FOR = "2 minutes";

type VerifyEventOf = typeof VerifyEvent.Type;
type Followed<E, D> = E | D | HostRefused | HostUnavailable | RpcClientError.RpcClientError;

export const followVerify: <E, R, D>(
  dir: string,
  events: Stream.Stream<VerifyEventOf, E, R>,
  declare: (client: HostClient) => Effect.Effect<unknown, D>,
) => Stream.Stream<VerifyEventOf, Followed<E, D>, R> = <E, R, D>(
  dir: string,
  events: Stream.Stream<VerifyEventOf, E, R>,
  declare: (client: HostClient) => Effect.Effect<unknown, D>,
) =>
  Stream.suspend(() => {
    let check: string | null = null;
    return events.pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event._tag === "Started") {
            check = event.check;
          }
        }),
      ),
      Stream.catchCause((cause) => {
        const taken = check;
        const returned: Stream.Stream<VerifyEventOf, Followed<E, D>> = taken === null ||
        Option.exists(Cause.findErrorOption(cause), Schema.is(HostRefused))
          ? Stream.failCause(cause)
          : Stream.unwrap(
              open(dir).pipe(
                Effect.tap(declare),
                Effect.map((client) => client.verifyFollow({ check: taken })),
              ),
            ).pipe(Stream.retry(reconnectingToHost("500 millis", FOLLOW_FOR)));
        return returned;
      }),
    );
  });

const openGroup = <Rpcs extends Rpc.Any>(
  socket: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  through: Layer.Layer<Socket.Socket, Socket.SocketError> = BunSocket.layerNet({
    path: socket,
  }),
  pingTimeout?: Duration.Input,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      RpcClient.layerProtocolSocket({ pingTimeout }).pipe(
        Layer.provide(through),
        Layer.provide(serialization),
      ),
    );
    return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
  }).pipe(Effect.mapError((cause) => unavailable(socket, String(cause))));

const open = (dir: string, pingTimeout?: Duration.Input) =>
  openGroup(socketOf(dir), AllRpcs, undefined, pingTimeout);

// WARNING: Nothing is started or stopped from here, so a remote client cannot reach a process of its own.
export const frontDoor = (socket: string) => openGroup(socket, FrontDoorRpcs);

export const peerChannel = (stateDir: string, name: string, header: RelayHeader) =>
  Effect.uninterruptibleMask((restore) =>
    restore(
      Effect.callback<NetSocket, HostUnavailable | MachineUnreachable>((resume) => {
        const path = relayOf(stateDir, name);
        const conn = createConnection(path);
        let seen = Buffer.alloc(0);
        const take = (chunk: Buffer) => {
          seen = Buffer.concat([seen, chunk]);
          const end = seen.indexOf(10);
          if (end === -1) {
            return;
          }
          conn.off("data", take);
          conn.pause();
          const line = seen.subarray(0, end).toString("utf8");
          const answer = decodeAnswer(line);
          if (
            Option.isNone(answer) ||
            (!answer.value.ok && answer.value.unreachable === undefined)
          ) {
            conn.destroy();
            const said = Option.isSome(answer) ? (answer.value.refused ?? line) : line;
            return resume(Effect.fail(unavailable(path, `the relay to ${name} refused: ${said}`)));
          }
          if (!answer.value.ok) {
            conn.destroy();
            const { unreachable, waits } = answer.value;
            return resume(
              Effect.fail(
                waits === undefined
                  ? new MachineUnreachable({
                      machine: name,
                      seen: unreachable!,
                    })
                  : new MachineUnreachable({
                      machine: name,
                      seen: unreachable!,
                      waits,
                    }),
              ),
            );
          }
          const rest = seen.subarray(end + 1);
          if (rest.length > 0) {
            conn.unshift(rest);
          }
          resume(Effect.succeed(conn));
        };
        conn.on("data", take);
        conn.once("connect", () => conn.write(`${encodeHeader(header)}\n`));
        conn.once("error", (cause) =>
          resume(
            Effect.fail(
              unavailable(path, `${name} is not paired with this Machine: ${cause.message}`),
            ),
          ),
        );
        conn.once("close", () =>
          resume(Effect.fail(unavailable(path, `the relay to ${name} hung up`))),
        );
        return Effect.sync(() => conn.destroy());
      }),
    ).pipe(Effect.tap((conn) => Effect.addFinalizer(() => Effect.sync(() => conn.destroy())))),
  );

const encodeHeader = Schemaflow(Schema.encodeResult(RelayHeaderJson), Result.getOrThrow);

export const connectPeer: (
  stateDir: string,
  name: string,
  header: RelayHeader,
  options?: { readonly build?: string; readonly pingTimeout?: Duration.Input },
) => Effect.Effect<
  HostClient,
  HostUnavailable | HostVersionMismatch | MachineUnreachable,
  Scope.Scope
> = (stateDir, name, header, options?) => {
  const build = options?.build ?? BUILD;
  let mismatch: HostVersionMismatch | undefined;
  let hereIsRelease: boolean | undefined;
  return Effect.gen(function* () {
    const conn = yield* peerChannel(stateDir, name, header);
    const socket = yield* BunSocket.fromDuplex(Effect.succeed(conn));
    const client = yield* openGroup(
      relayOf(stateDir, name),
      AllRpcs,
      Layer.succeed(Socket.Socket, socket),
      options?.pingTimeout,
    );
    const who = yield* client.identity().pipe(
      Effect.timeoutOrElse({
        duration: ASK_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new MachineUnreachable({
              machine: name,
              seen: `no answer within ${ASK_TIMEOUT}`,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        Schema.is(MachineUnreachable)(cause) ? cause : unavailable(stateDir, reason(cause)),
      ),
    );
    if (who.build !== build && header.as !== "host") {
      return yield* new HostVersionMismatch({
        development: who.development,
        dir: who.dir,
        host: who.build,
        client: build,
        pid: who.pid,
        restart:
          who.development !== undefined
            ? `${name} runs a development checkout of collie (${who.development}) and this is ${build}; nothing upgrades a development checkout`
            : `${name} runs collie ${who.build} and this is ${build}`,
      });
    }
    return client;
  }).pipe(
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        if (cause instanceof HostVersionMismatch) {
          mismatch = cause;
          hereIsRelease ??= yield* isRelease(stateDir);
        }
      }),
    ),
    // WARNING: Only a release's host upgrades the far one (levelPeer), so only then is a wait rewarded.
    retryingOnHost("200 millis", {
      while: () =>
        hereIsRelease === true &&
        mismatch !== undefined &&
        mismatch.development === undefined &&
        RELEASE_TAG.test(build) &&
        RELEASE_TAG.test(mismatch.host) &&
        newer(build, mismatch.host),
    }),
    Effect.timeoutOrElse({
      duration: REACH_TIMEOUT,
      orElse: () =>
        Effect.fail(
          mismatch ??
            new MachineUnreachable({
              machine: name,
              seen: `no answer within ${Duration.format(REACH_TIMEOUT)}`,
            }),
        ),
    }),
  );
};

const unavailable = (dir: string, reason: string) => new HostUnavailable({ dir, reason });

const isRelease = (dir: string) =>
  Effect.scoped(open(dir).pipe(Effect.flatMap((client) => client.identity()))).pipe(
    Effect.map((who) => who.development === undefined),
    Effect.orElseSucceed(() => true),
  );

export const herdOfHost = Effect.fn("Host.herdOfHost")(function* (dir: string) {
  const owner = yield* liveOwner(dir);
  if (owner === null) {
    return undefined;
  }
  const recorded = yield* (yield* FileSystem.FileSystem)
    .readFileString(recordOf(dir))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HostRecord)), Effect.option);
  return Option.isSome(recorded) && recorded.value.pid === owner.pid
    ? recorded.value.herd
    : undefined;
});

export const ownerOf: (
  dir: string,
) => Effect.Effect<LockHolder | null, never, FileSystem.FileSystem> = (dir) =>
  lockHolder(lockOf(dir));

const liveOwner = (dir: string) =>
  ownerOf(dir).pipe(
    Effect.flatMap((owner) =>
      owner === null
        ? Effect.succeed(null)
        : Effect.map(holderLives(owner), (lives) => (lives ? owner : null)),
    ),
  );

const HOST_START_TIMEOUT = "30 seconds";
const ASK_TIMEOUT = "5 seconds";
const REACH_TIMEOUT = Duration.sum(
  Duration.fromInputUnsafe(LADDER_BOUND),
  Duration.fromInputUnsafe(ASK_TIMEOUT),
);

const recordedOwnerOf = Effect.fn("Host.recordedOwner")(function* (dir: string, owner: LockHolder) {
  const fs = yield* FileSystem.FileSystem;
  const recorded = yield* fs
    .readFileString(recordOf(dir))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HostRecord)), Effect.option);
  if (Option.isNone(recorded)) {
    return null;
  }
  const { pid, build, root, started } = recorded.value;
  const identified = started !== null && started !== undefined && started === owner.start;
  return pid === owner.pid && identified ? { build, root } : null;
});

// WARNING: A successor takes the lock before it writes its record, and may already have adopted a check.
const recordedOwnerWithin = (dir: string, owner: LockHolder) =>
  untilHost(recordedOwnerOf(dir, owner), (seen) => seen !== null, "20 millis").pipe(
    Effect.timeoutOption(ASK_TIMEOUT),
    Effect.map(Option.getOrNull),
  );

const sameInstallation = (served: string, install: string) =>
  served === install || install === `${served}/release`;

// WARNING: Asking is the whole probe: a socket that opens proves a file, and only an answer proves a host.
const ensureRunning = Effect.fn("Host.ensureRunning")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
  build: string,
) {
  const first = yield* ask(dir).pipe(Effect.result);
  if (first._tag === "Success") {
    return first.success;
  }
  const marker = restartingOf(dir);
  const fs = yield* FileSystem.FileSystem;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(HOST_START_TIMEOUT);
  // WARNING: The marker is claimed before deciding to spawn, so a restart never races a client's host.
  for (;;) {
    const started = yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.andThen(
        withLock(
          marker,
          awaitStarter(dir, marker, deadline),
          startRunning(dir, hostEnv, build).pipe(Effect.asSome),
          1,
        ),
      ),
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(unavailable(dir, String(cause))),
        SchemaError: (cause) => Effect.fail(unavailable(dir, String(cause))),
      }),
    );
    if (Option.isSome(started)) {
      return started.value;
    }
  }
});

const awaitStarter = Effect.fn("Host.awaitStarter")(function* (
  dir: string,
  marker: string,
  deadline: number,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.readFileString(marker).pipe(
    Effect.asVoid,
    Effect.catchTag("PlatformError", (cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.fail(unavailable(dir, `${marker} cannot be read: ${cause.message}`)),
    ),
  );
  const holder = yield* lockHolder(marker);
  const held = Effect.flatMap(lockHolder(marker), (now) =>
    now === null ? Effect.succeed(false) : holderLives(now),
  );
  const left = deadline - (yield* Clock.currentTimeMillis);
  // WARNING: A released marker is none, to be claimed again; only the deadline is a timeout.
  const answered =
    left > 0
      ? yield* ask(dir).pipe(
          retryingOnHost("100 millis", { while: () => held }),
          Effect.option,
          Effect.timeoutOption(Duration.millis(left)),
        )
      : Option.none();
  if (Option.isSome(answered)) {
    return answered.value;
  }
  return yield* unavailable(
    dir,
    `pid ${holder?.pid ?? "unknown"} is starting the host, and none answered within ${HOST_START_TIMEOUT}`,
  );
});

const startRunning = Effect.fn("Host.startRunning")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
  build: string,
) {
  const answered = yield* ask(dir).pipe(Effect.result);
  if (answered._tag === "Success") {
    return answered.success;
  }
  const owner = yield* liveOwner(dir);
  const silent = owner === null ? null : yield* recordedOwnerOf(dir, owner);
  if (owner !== null && silent !== null) {
    if (newer(silent.build, build)) {
      return yield* new HostVersionMismatch({
        dir,
        host: silent.build,
        client: build,
        pid: owner.pid,
        restart: newerHostSaid(dir, silent.build, build),
      });
    }
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    if (newer(build, silent.build) && sameInstallation(silent.root, install)) {
      // WARNING: Too slow to answer is not gone: it still hears its signal and hands its checks over.
      yield* replaceOwner(dir, owner.pid, build);
    }
  }
  const started = Effect.scoped(
    Effect.gen(function* () {
      const host = yield* spawnHost(dir, hostEnv);
      const coming = Effect.all([
        host.isRunning.pipe(Effect.orElseSucceed(() => true)),
        liveOwner(dir),
      ]).pipe(Effect.map(([running, owner]) => running || owner !== null));
      return yield* ask(dir).pipe(retryingOnHost("20 millis", { while: () => coming }));
    }),
  );
  return yield* started.pipe(
    Effect.retry({
      times: 2,
      while: () => Effect.map(liveOwner(dir), (owner) => owner === null),
    }),
    Effect.timeoutOrElse({
      duration: HOST_START_TIMEOUT,
      orElse: () => diagnose(dir),
    }),
    Effect.catch(() => diagnose(dir)),
  );
});

const ask = (dir: string) =>
  Effect.scoped(open(dir).pipe(Effect.flatMap((client) => client.identity()))).pipe(
    Effect.timeoutOrElse({
      duration: ASK_TIMEOUT,
      orElse: () => unavailable(dir, `no answer on ${socketOf(dir)} within ${ASK_TIMEOUT}`),
    }),
  );

const diagnose = Effect.fn("Host.diagnose")(function* (dir: string) {
  const owner = yield* liveOwner(dir);
  return yield* unavailable(
    dir,
    owner === null
      ? "no host started, and nothing owns the directory"
      : `pid ${owner.pid} owns the directory and is not answering on ${socketOf(dir)}`,
  );
});

const UNSUPPORTED_LOGIN_SHELLS = new Set([
  "fish",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "pwsh",
  "elvish",
  "xonsh",
  "ion",
  "nologin",
  "false",
]);

const hostLauncher = Effect.fn("Host.launcher")(function* (shell: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  if (shell !== undefined && Str.startsWith("/")(shell)) {
    const name = Option.getOrElse(Arr.last(Arr.filter(Str.split(shell, "/"), Boolean)), () => "");
    if (name.length > 0 && !UNSUPPORTED_LOGIN_SHELLS.has(name)) {
      const info = yield* fs.stat(shell).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "File" && (info.value.mode & 0o111) !== 0) {
        return { shell, flag: "-lc" as const };
      }
    }
  }
  return { shell: "/bin/sh", flag: "-c" as const };
});

// WARNING: Detached and unreferenced: the host must outlive whoever started it.
const spawnHost = Effect.fn("Host.spawn")(function* (
  named: string,
  hostEnv: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const command = yield* hostCommand;
  const env = yield* currentEnv.pipe(Effect.orDie);
  const { pluginRoot, userDir } = env;
  return yield* Effect.gen(function* () {
    yield* fs.makeDirectory(named, { recursive: true });
    // WARNING: Resolved before the host starts in it, so a relative path would name somewhere else.
    const dir = yield* fs.realPath(named);
    yield* rotateInPlace(outputOf(dir));
    // WARNING: A client started by Desktop may carry its launcher's LD_PRELOAD.
    const spawnEnv = withoutLauncher(
      withoutHerdrOne(
        withoutOwnMarks(
          {
            ...process.env,
            ...hostEnv,
            COLLIE_ROOT: pluginRoot,
            COLLIE_USER_DIR: userDir,
          },
          [named, dir],
        ),
      ),
    );
    const launcher = yield* hostLauncher(spawnEnv.SHELL);
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        launcher.shell,
        [
          launcher.flag,
          'out=$1; shift; exec "$@" >>"$out" 2>&1',
          "sh",
          outputOf(dir),
          ...command,
          "host",
          "--dir",
          dir,
        ],
        {
          cwd: dir,
          env: spawnEnv,
          extendEnv: false,
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      ),
    );
    // WARNING: Unreferenced before the caller's scope closes, or the spawner's finalizer kills the host.
    yield* Effect.asVoid(handle.unref);
    return handle;
  }).pipe(Effect.catch((cause) => unavailable(named, String(cause))));
});

const CommandJson = Schema.fromJsonString(Schema.Array(Schema.String));

const hostCommand: Effect.Effect<ReadonlyArray<string>> = Effect.gen(function* () {
  const override = yield* Config.option(Config.String("COLLIE_HOST"));
  if (override._tag === "Some") {
    const value = override.value;
    if (!pipe(Str.trimStart(value), Str.startsWith("["))) {
      return [value];
    }
    return yield* Schema.decodeEffect(CommandJson)(value).pipe(Effect.orElseSucceed(() => [value]));
  }
  // WARNING: A compiled binary's entry lives under /$bunfs: passing that path would be read as a subcommand.
  return pipe(Bun.main, Str.startsWith("/$bunfs/"))
    ? [process.execPath]
    : [process.execPath, Bun.main];
}).pipe(Effect.orDie);
