import { writeStageProof } from "./shipping";
import { Artefacts } from "./artefacts";
import {
  grantOf,
  hostInstallation,
  isArchived,
  listProjects,
  readProject,
  releasePolicyOf,
} from "./project";
import type { ProjectRecord, ProjectRef } from "./project";
import { logPut } from "./manager-log";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { readAudit, recordAudit } from "./audit";
import type { AuditLine } from "./audit";
import { appendLogLine } from "./run-log";
import { readReplies, recordReply } from "./replies";
import {
  Cache,
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Semaphore,
  Stream,
  flow,
  Result,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ChildProcessSpawner } from "effect/process";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { waitForAgents } from "./agent-wait";
import type * as AgentsSdk from "./agents";
import { HOLD, STOP, controlOf, controlSet } from "./controls";
import manifest from "../package.json";
import { Agents } from "./agents";
import type * as Sdk from "./sdk";
import {
  Recovery,
  recoveryFrom,
  reviewScope,
  recordReview,
  sourceEvidence,
  takePushed,
} from "./recovery";
import { Host, Run, WorkflowError } from "./sdk";
import type { InputFields, WorkflowAgentPreferences, Registration } from "./sdk";
import { configValue, loadDefaults, readConfig, worktreesDirectory } from "./config";
import { handoffsDir } from "./handoffs";
import type { UsageReading } from "./usage-model";
import { currentEnv } from "./env";
import { CurrentCheckSlot } from "./check-slot";
import type { CheckSlot } from "./check-slot";
import { waitForMemory } from "./memory-wait";
import { measure, readMeasurements } from "./measurement";
import { baseTreesDir } from "./base-tree";
import type { Measurement } from "./measurement-model";
import { projectsRoot, repositoryCheckout } from "./projects";
import { gitDirOf, publicationCheckouts, throughAliases, remoteOf } from "./issue-privacy";
import {
  HelleClaimSchema,
  HelleError,
  credentials,
  helleHolders,
  releaseClaim,
  waitForHelle,
} from "./helle";
import type { HelleClaim } from "./helle";
import { helleUrlOf } from "./helle-url";
import { skillDirs, skillFile } from "./definitions";
import type { CheckoutKind, InputStrategy } from "./definitions";
import {
  appendMetric,
  noteRound,
  noteSlice,
  noteVerification,
  readMetrics,
  recoveriesIn,
} from "./metrics";
import type { Metric } from "./metrics";
import { ForgeHttp } from "./forge/http";
import { ciJob, sharedFailure, takeTarget } from "./ci-job";
import { conflictTarget, parkEvidence, rememberFailedCi } from "./park-recheck";
import { GRANTED_MERGE_GO, land, readLanding, writeLanding } from "./landing";
import type { MergeGoGrant } from "./landing";
import {
  carried,
  fastForward,
  readMergeRequest,
  retarget,
  readProduction,
  readRollback,
  readStage,
  readTag,
} from "./releasing";
import type { MergeRequestRead, ProductionRead, RollbackRead, StageRead } from "./releasing";
import { registeredForRuns } from "./registry";
import type { AgentEntry } from "./registry";
import type { AgentInfo } from "./herdr";
import { blockedLine, conflictsWithTarget, reviewWaitOf, standingOf } from "./review-wait";
import type { ReviewStanding } from "./review-wait";
import { NOTHING_TO_LAND } from "./standing";
import { AwaitingJson, THE_AUTHOR, overdueLine } from "./awaiting";
import type { Awaiting } from "./awaiting";
import { collieRunOf } from "./mr-watch-model";
import { readingOf } from "./mr-watch";
import {
  autoMergingHere,
  branchTargetHead,
  fetchOriginBranch,
  whatItSaid,
  forgeHere,
  mrIdIn,
  prepareMergeRequest,
  postNote,
  productionCarries,
  projectHere,
  shell as runShell,
} from "./mr";
import { redact } from "./redact";
import { leaksIn, marker, ownRepository, refusal } from "./public-text";
import { releasesOf } from "./releases";
import {
  Park,
  ParkCause,
  healInFlight,
  parkOf,
  parkWithRecovery,
  healNth,
  healOwed,
  parkIdentity,
} from "./park-cause";
import { healOn, healRequest, healerFor, passedOver } from "./heal";
import type { Solution, ManagerLogEntry, MrRef } from "./board-model";
import {
  forgeOfRef,
  mrId,
  mrLabel,
  mrRefOf,
  mrWords,
  parseMrTarget,
  readMrRef,
  RecordedSolution,
} from "./board-model";
import { readForge } from "./merges";
import { MergeRequests } from "./merge-requests";
import { COLLIE_REPOSITORY, FORGES, forgeOf } from "./forge/forge";
import { links } from "./forge/review";
import { integrateDefault, integratedLine } from "./integrate";
import type { Integration } from "./integrate";
import { ontoOf, planRunOf } from "./strategies";
import { chosenTargetOf, forgeTargetOf, mergeRequestIn, unreadableTarget } from "./target-branch";
import type { TargetUnreadable } from "./target-branch";
import { Notifier, SOUND, notificationTitle, openedSubject, wanted } from "./notify";
import type { Sound } from "./notify";
import {
  Oversight,
  cardCheckpoints,
  checkDrift,
  familyOf,
  grantedToRun,
  MERGE_REQUEST,
  appendLog,
  said,
  settleAtFinish,
  standForElection,
  writeCard,
} from "./oversight";
import type { Correcting, Watched } from "./oversight";
import { evaluationDeps } from "./evaluator";
import { budgetPath, herdOf } from "./steering";
import type { Records } from "./records";
import { addressOf, RunRecords } from "./run-records";
import { featuresOf } from "./run-features";
import type { JudgementDeps } from "./drift";
import { writeCheckpoint } from "./cards";
import type { Card } from "./cards";
import { taskTitleOf, unsafePathComponent } from "./naming";
import { readIntent, withOutcome } from "./intent";
import { findingsWithStatus } from "./finding-status";
import { changeKey, planReposOf, prerequisitesOf, stackedBranch } from "./plan";
import { judgePrerequisites, mergeRequestFor } from "./prerequisites";
import type { MrLanding, PrerequisiteStanding, RunDetail } from "./prerequisites";
import type { Declared } from "./offers";
import { MovedFacts } from "./store-writes";
import { Store, isUnanswered } from "./store";
import type { DecisionRow, RunRow, StoreApi } from "./store";
import { mrIdProject } from "./board-model";
import { lastPushOf, recordPush } from "./pushes";
import type { TaskApproval } from "./board-model";
import {
  branchFor,
  checkoutFor,
  checkoutRefusal,
  defaultStart,
  isTheOneMade,
  pinnedCheckout,
  repositoryName,
} from "./worktree";
import type { RecordedBy } from "./worktree";
import { Herdr } from "./herdr";
import type { PluginEnv } from "./env";
import { connectionOnMachine } from "./connections";
import { recordHostConnectionNews } from "./environment-news";
import { Branches } from "./branches";
import { isDirectMessage, slackApi, slackText } from "./slack";
import { slackUserToken } from "./slack-credentials";
import {
  REVIEW_SLACK,
  reconcileReviewSlack,
  reviewSlackTrouble,
  targetFromSlack,
} from "./review-slack";
import { withoutCredentials } from "./automode";
import type { RunAuthority, Started } from "./automode";
import type { WorktreeRecord } from "./run";
import { isOpen, listTasks, readTask } from "./task";
import { sharedNamed } from "./project-model";
import { nowIso, epochMs, isoAt } from "./time";
import { recordWatchEvent } from "./watch-journal";
import type { WatchEvent } from "./watch-journal";
import { reachPause } from "./step-steering";
import { CurrentStep, appendStepLine, readStepLines } from "./steps";
import type { StepNote } from "./steps";
import { HasLeftStep } from "../workflows/step-history";
import { classifyWorkSource, defaultBase } from "./inputs";
import type { PlatformServices } from "./platform";
import { updateApproved, approvedFrom, approvedIn, PROJECT_FILE } from "./verify-spec";
import type { VerifySpec } from "./verify-spec";
import { rerunArgv } from "./bun-tests";
import { branchChange, ownTests } from "./own-tests";
import {
  checkCwd,
  commandOf,
  encodeVerifying,
  fingerprint,
  insideRun,
  contentOf,
  ranCommand,
  readVerifications,
  missSaid,
  recordFor,
  recordedFor,
  reliedFor,
  rerunTest,
  resolveExecutable,
  runApproved,
  VERIFYING,
} from "./verify";
import type { Isolation, Reuse } from "./verify";
import type { CheckPass, CheckRun, FailedTest, Verification } from "./verify";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { forgeAgainAfter } from "./syncers/forge";
import { untilExecution } from "./syncers/executions";
import {
  TERMINAL,
  WAKE_INTERVAL,
  WorkflowHints,
  decodePlaced,
  decodePlacing,
  encodePlaced,
  isText,
  isWorkflowError,
  runDir,
} from "./engine-sdk";
import type { Placed } from "./engine-sdk";

const GrantedMergeGoWithBranches = Schema.Struct({
  project: Schema.Struct({ installation: Schema.String, id: Schema.String }),
  projectName: Schema.String,
  branch: Schema.String,
  branches: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  mrs: Schema.Array(Schema.String),
  head: Schema.String,
  at: Schema.String,
});

const decodeGrantedMergeGoWithBranches = Schema.decodeOption(
  Schema.fromJsonString(GrantedMergeGoWithBranches),
);

const encodeGrantedMergeGoWithBranches = Schema.encodeEffect(
  Schema.fromJsonString(GrantedMergeGoWithBranches),
);

const decodeInvokeResult = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }));

// WARNING: an external module's `effect` must resolve here, or it is a second copy whose service keys differ.
export const decodeAwaiting = Schema.decodeUnknownEffect(AwaitingJson);

const encodeAwaiting = Schema.encodeEffect(AwaitingJson);

export const noteStep = (dir: string, note: StepNote) =>
  Effect.gen(function* () {
    yield* appendStepLine(dir, { ...note, at: yield* nowIso });
  });

const RECOVERY_PARENT = "recovery-parent";

export const HAND_OVER_TIMEOUT = "30 seconds";

export const PARKED = "parked";

// WARNING: read only beside PARKED; the host clears both together.
export const PARK_CAUSE = "park-cause";

export const PARK_INFO = "park-info";

const ParkJson = Schema.fromJsonString(Park);

export const parkInfoOf = (text: string | null) =>
  text === null
    ? Effect.succeed(null)
    : Schema.decodeEffect(ParkJson)(text).pipe(Effect.orElseSucceed(() => null));

export const AWAITING = "awaiting";

export const USAGE = "usage";

export const AWAITED = "awaited";

const NOTIFIED = "notified";

// WARNING: the round the workflow said it began is kept here; a wake is only the offer, so it is never read back from the journal.
const STARTED_ROUND = "started-round";

export const TARGET_BRANCH = "target-branch";

const GIVEN_MERGE_REQUEST = "given-merge-request";

const BeganRound = Schema.Struct({ name: Schema.String, head: Schema.String });

const BeganRoundJson = Schema.fromJsonString(BeganRound);

const decodeParkCause = Schema.decodeUnknownOption(ParkCause);

export const parkCauseOf: (text: string | null) => ParkCause = (text) =>
  text === null
    ? "unknown"
    : Option.getOrElse(decodeParkCause(text), () => {
        const returned: ParkCause = "unknown";
        return returned;
      });

export const UsageWaitSchema = Schema.Struct({
  account: Schema.String,
  resetsAt: Schema.NullOr(Schema.String),
});

export const UsageWaitJson = Schema.fromJsonString(UsageWaitSchema);

export const UNSPECIFIED = "unspecified";

export const evidenceDir: (dir: string, runId: string) => string = (dir, runId) =>
  `${dir}/evidence/${runId}`;

export const lineageIn = (store: StoreApi) =>
  Effect.fn("Engine.lineageOf")(function* (runId: string) {
    const lineage = [runId];
    for (let at = 0; at < lineage.length; at++) {
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Sequential parent-pointer walk; each step discovers the next parent id.
      const row = yield* store.run(lineage[at]!);
      if (row === null) {
        continue;
      }
      const input = yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({})));
      const plan = Arr.map(Arr.filter(Rec.values(input), Schema.is(Schema.String)), planRunOf);
      for (const from of [row.parent, ...plan]) {
        if (from != null && !lineage.includes(from)) {
          lineage.push(from);
        }
      }
    }
    return lineage;
  });

export const decodeAskedAttachments = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ attachments: Schema.optional(Schema.Array(Schema.String)) }),
  ),
);

export const checkoutRefusedFile = (dir: string) => `${dir}/checkout-refused`;

const reviewedAsk = (
  dir: string,
  runId: string,
  cwd: string,
  target: string,
  login: string | null,
) => ({
  cwd,
  name: runId,
  inputs: { [REVIEWED]: target, work: runDir(dir, runId), work_kind: "review" },
  strategies: { [REVIEWED]: "diff-target", work: "work-source" },
  login,
});

const recordedIn: (store: StoreApi) => RecordedBy = (store) => (at) =>
  store.runs.pipe(
    Effect.map((rows) => {
      const one = Option.getOrUndefined(
        Arr.findFirst(rows, (row) => placedOf(row, {}).worktree?.path === at),
      );
      return one === undefined
        ? null
        : {
            run: one.run,
            worktree: placedOf(one, {}).worktree ?? null,
            live: Effect.succeed(null),
            release: Effect.succeed("a review's fix round takes over nothing"),
          };
    }),
  );

export const refusedCheckout = (o: {
  readonly dir: string;
  readonly store: StoreApi;
  readonly placing: { readonly herdr: Herdr; readonly env: PluginEnv };
  readonly starter: RunRow;
  readonly target: string;
  readonly awaits: boolean;
}) =>
  Effect.gen(function* () {
    const launch = yield* decodeStrings(o.starter.options ?? "{}").pipe(
      Effect.orElseSucceed(() => {
        const returned: Record<string, string> = {};
        return returned;
      }),
    );
    const placed = placedOf(o.starter, launch);
    const { herdr, env } = o.placing;
    const ask: Parameters<typeof checkoutRefusal>[1] = {
      ...reviewedAsk(o.dir, o.starter.run, placed.cwd, o.target, env.gitlabLogin),
      recordedBy: recordedIn(o.store),
    };
    if (o.awaits && placed.worktree !== null) {
      ask.starting = { run: o.starter.run, cwd: placed.cwd };
    }
    const refused = yield* Effect.result(checkoutRefusal(herdr, ask));
    return refused._tag === "Failure"
      ? `no checkout could be made: ${String(refused.failure)}`
      : refused.success;
  });

export const recordedMergeRequest = (runId: string) =>
  RunRecords.use((records) => records.fact(runId, MERGE_REQUEST)).pipe(
    Effect.map((url) => (url === null ? null : Str.trim(url) || null)),
  );

export const startOf = (cwd: string) =>
  defaultStart(cwd, runShell).pipe(
    Effect.flatMap((ref) =>
      runShell("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd).pipe(
        Effect.map((found) => (found.code === 0 ? ref : null)),
      ),
    ),
  );

// WARNING: checks are read at the start ref, or from the working tree where there is no ref.
export const approvedAt = Effect.fn("Engine.approvedAt")(function* (
  cwd: string,
  userDir: string,
  ref: string | null,
) {
  const shown =
    ref === null ? null : yield* runShell("git", ["show", `${ref}:./${PROJECT_FILE}`], cwd);
  return yield* approvedFrom({
    cwd,
    userDir,
    project: yield* projectHere(cwd, runShell),
    base: ref === null ? undefined : { ref, text: shown?.code === 0 ? shown.stdout : null },
  });
});

// WARNING: frozen at admission, so editing the checks file changes the next Run only.
export const freezeApproved = Effect.fn("Engine.freezeApproved")(function* (options: {
  readonly dir: string;
  readonly runId: string;
  readonly project: string;
  readonly userDir: string;
  readonly approved?: ReadonlyArray<VerifySpec>;
}) {
  const evidence = evidenceDir(options.dir, options.runId);
  const frozen = yield* RunRecords.use((records) =>
    records.fact(options.runId, `${addressOf(evidence).prefix}approved.json`),
  );
  if (frozen !== null) {
    return;
  }
  const approved =
    options.approved ??
    (yield* approvedAt(options.project, options.userDir, yield* startOf(options.project)).pipe(
      Effect.orElseSucceed(() => {
        const returned: ReadonlyArray<VerifySpec> = [];
        return returned;
      }),
    ));
  yield* updateApproved(evidence, (was) => was ?? approved);
});

export const approvedOf = (dir: string, runId: string) => approvedIn(evidenceDir(dir, runId));

const ciJobsOfIn = (dir: string, runId: string) =>
  Effect.map(approvedOf(dir, runId), (approved) =>
    Arr.flatMap(approved, (spec) => (spec.ci === undefined ? [] : [spec.ci])),
  );

export const claimPath = (dir: string, runId: string) => `${runDir(dir, runId)}/helle.json`;

// WARNING: an older host recorded one claim, not a list; decode both shapes.
const decodeClaims = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([HelleClaimSchema, Schema.Array(HelleClaimSchema)])),
);

const encodeClaims = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Array(HelleClaimSchema))),
  Result.getOrThrow,
);

export const recordedClaims: (
  file: string,
) => Effect.Effect<ReadonlyArray<HelleClaim>, never, FileSystem.FileSystem> = (file) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(file)),
    Effect.flatMap(decodeClaims),
    Effect.map((read) => ("slug" in read ? [read] : read)),
    Effect.orElseSucceed(() => {
      const returned: ReadonlyArray<HelleClaim> = [];
      return returned;
    }),
  );

const writeClaims = (file: string, claims: ReadonlyArray<HelleClaim>) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      claims.length === 0
        ? fs.remove(file, { force: true })
        : fs.writeFileString(file, encodeClaims(claims)),
    ),
  );

// WARNING: serialises claim changes, which several Runs make to one record at once.
const changingClaims = Semaphore.makeUnsafe(1);

export const updateClaims = (
  file: string,
  change: (claims: ReadonlyArray<HelleClaim>) => ReadonlyArray<HelleClaim>,
) =>
  changingClaims.withPermits(1)(
    recordedClaims(file).pipe(Effect.flatMap((claims) => writeClaims(file, change(claims)))),
  );

const DeclaredSchema = Schema.fromJsonString(
  Schema.Struct({ projects: Schema.Array(Schema.String) }),
);

const declaredProjects = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${cwd}/.collie/helle.json`;
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    const read = yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(DeclaredSchema)),
      Effect.mapError(
        (cause) =>
          new HelleError({ message: `${file} is not {"projects": [...]}: ${String(cause)}` }),
      ),
    );
    return read.projects;
  });

const helleWhere = (
  cwd: string,
  deploys:
    | { readonly applications: ReadonlyArray<string>; readonly jobs: ReadonlyArray<string> }
    | undefined,
) =>
  Effect.gen(function* () {
    const env = yield* currentEnv.pipe(Effect.orDie);
    return {
      home: env.home,
      envFile: env.raw.HELLE_ENV_FILE ?? null,
      url: helleUrlOf(env.raw),
      repositoryPath: yield* projectHere(cwd, runShell),
      // WARNING: a checkout's name does not identify its Helle project.
      repoName: (yield* repositoryName(runShell, cwd)) ?? (yield* Path.Path).basename(cwd),
      deploys: deploys ?? null,
      declared: yield* declaredProjects(cwd),
    };
  });

export class Reliance extends Context.Service<
  Reliance,
  {
    readonly relied: (
      runId: string,
      command: Pick<Verification, "executable" | "argv" | "cwd">,
    ) => Effect.Effect<({ readonly check: string } & Reuse) | null>;
    readonly recorded: (
      runId: string,
      command: Pick<Verification, "name" | "executable" | "argv" | "cwd" | "expect"> & {
        readonly isolated?: Isolation;
      },
    ) => Effect.Effect<Reuse>;
  }
>()("collie/Reliance") {}

export class Executions extends Context.Service<
  Executions,
  {
    readonly stop: (runId: string) => Effect.Effect<{
      readonly runs: ReadonlyArray<string>;
      readonly left: ReadonlyArray<string>;
    }>;
    readonly stopped: (runId: string) => Effect.Effect<boolean>;
  }
>()("collie/Executions") {}

// WARNING: the old record goes only after its Runs stop and their agents close, or they keep changing what the claim guards.
export const handOverClaim = Effect.fn("Engine.handOverClaim")(function* (options: {
  readonly dir: string;
  readonly slug: string;
  readonly to: string;
  readonly runs: ReadonlyArray<string>;
  readonly stop: typeof Executions.Service.stop;
  readonly stopped: typeof Executions.Service.stopped;
  readonly halt: (runId: string) => Effect.Effect<AgentsSdk.Halted>;
  readonly patience?: { readonly everyMs: number; readonly forMs: number };
}) {
  const patience = options.patience ?? { everyMs: 250, forMs: 60_000 };
  const handed: Array<string> = [];
  for (const runId of options.runs) {
    if (runId === options.to) {
      continue;
    }
    const file = claimPath(options.dir, runId);
    const record = yield* recordedClaims(file);
    if (!Arr.some(record, (one) => one.slug === options.slug)) {
      continue;
    }
    const refused = (left: ReadonlyArray<string>) =>
      new HelleError({
        message: `the claim on ${options.slug} is ${runId}'s, and its agents did not all close (${Arr.join(left, "; ")}); close them, then resume ${options.to}`,
      });
    const tree = yield* options.stop(runId);
    if (tree.left.length > 0) {
      return yield* refused(tree.left);
    }
    const deadline = (yield* Clock.currentTimeMillis) + patience.forMs;
    for (const one of tree.runs) {
      const stopped = yield* untilExecution(
        options.stopped(one),
        (stopped) => stopped,
        patience.everyMs,
        deadline,
      );
      if (!stopped) {
        return yield* new HelleError({
          message: `the claim on ${options.slug} is ${runId}'s, and ${one} is still running a step its stop has not reached; resume ${options.to} once ${one} has stopped`,
        });
      }
    }
    const late: Array<string> = [];
    for (const one of tree.runs) {
      late.push(...(yield* options.halt(one)).left);
    }
    if (late.length > 0) {
      return yield* refused(late);
    }
    yield* updateClaims(file, (now) => Arr.filter(now, (one) => one.slug !== options.slug)).pipe(
      Effect.orDie,
    );
    yield* appendLog(
      runDir(options.dir, runId),
      `claim on ${options.slug} taken over by ${options.to}; its agents were closed`,
    ).pipe(Effect.orDie);
    handed.push(runId);
  }
  return handed;
});

const AWAY_FILE = "away-from";

// WARNING: a crash mid-comparison leaves the checkout at the base; this puts it back.
const restoreCheckout = (cwd: string, away: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const back = yield* fs.readFileString(away).pipe(Effect.orElseSucceed(() => ""));
    if (back === "") {
      return;
    }
    if ((yield* runShell("git", ["checkout", "-q", back], cwd)).code !== 0) {
      return yield* new WorkflowError({ reason: `the checkout could not be put back on ${back}` });
    }
    yield* fs.remove(away).pipe(Effect.ignore);
  });

const passAsked: (asked: Parameters<Sdk.HostApi["verify"]>[0]) => CheckPass = (asked) => {
  if (asked.at === "default-base") {
    return { pass: "baseline" };
  }
  if (asked.pass === "fix" && asked.round !== undefined) {
    return { pass: "fix", round: asked.round };
  }
  return { pass: asked.pass ?? "check" };
};

type MergesInto = (
  mr: string,
  cwd: string,
) => Effect.Effect<
  string,
  TargetUnreadable,
  ChildProcessSpawner.ChildProcessSpawner | ForgeHttp | MergeRequests
>;

export const liveMergesInto: MergesInto = (mr, cwd) => forgeTargetOf(mr, cwd, runShell);

export const keptMergesInto: MergesInto = (mr, cwd) =>
  Effect.gen(function* () {
    const id = yield* mrIdIn(mr, cwd, runShell);
    const saved = id === null ? undefined : (yield* readForge("", [id])).get(id)?.target;
    return saved || (yield* unreadableTarget(mr, "its forge has not been read yet"));
  });

// WARNING: Oversight reads the saved forge reading, as the Run Diff does, so a checkpoint never asks the forge; only a merge request not read yet is asked live.
const savedMergesInto: MergesInto = (mr, cwd) =>
  Effect.gen(function* () {
    const id = yield* mrIdIn(mr, cwd, runShell);
    const saved = id === null ? undefined : (yield* readForge("", [id])).get(id)?.target;
    return saved || (yield* liveMergesInto(mr, cwd));
  });

// WARNING: anything acting for a Run asks this, never defaultBase, or it judges an onto Run against the wrong branch.
export const targetBranchOf = (
  store: StoreApi,
  runId: string,
  cwd: string,
  mergesInto: MergesInto = liveMergesInto,
) =>
  Effect.gen(function* () {
    return (
      (yield* chosenTarget(store, runId, cwd, mergesInto)) ?? (yield* defaultBase(runShell, cwd))
    );
  });

// WARNING: a target that cannot be read is no shared branch, so Release and Stage are refused only on what the forge or a Run's onto says.
export const sharedTargetOf = (
  store: StoreApi,
  mr: string,
  cwd: string,
  carriers: ReadonlyArray<string>,
  mergesInto: MergesInto,
) =>
  Effect.gen(function* () {
    const repository = mrRefOf(mr)?.project ?? null;
    const projects = yield* listProjects;
    const targets = [
      mergesInto(mr, cwd),
      ...Arr.map(carriers, (run) => chosenTarget(store, run, cwd, mergesInto)),
    ];
    for (const target of targets) {
      const branch = yield* target.pipe(Effect.orElseSucceed(() => null));
      const shared = branch === null ? null : sharedNamed(projects, repository, branch);
      if (shared !== null) {
        return shared;
      }
    }
    return null;
  });

export const keepTarget = (
  runId: string,
  strategies: Readonly<Record<string, string>> | undefined,
  input: Readonly<Record<string, Schema.Json>>,
) =>
  Effect.gen(function* () {
    const onto = ontoOf({
      inputs: Rec.filterMap(input, (value) =>
        isText(value) ? Result.succeed(value) : Result.failVoid,
      ),
      strategies,
    });
    const records = yield* RunRecords;
    if (onto !== null) {
      yield* records.setControl(TARGET_BRANCH, runId, onto);
    }
    const given = mergeRequestIn(pointedAt({ hints: strategies ?? {} }, input));
    if (given !== null) {
      yield* records.setControl(GIVEN_MERGE_REQUEST, runId, given);
    }
  });

export const chosenTarget = (
  store: StoreApi,
  runId: string,
  cwd: string,
  mergesInto: MergesInto = liveMergesInto,
) =>
  Effect.gen(function* () {
    const records = yield* RunRecords;
    const seen = new Set<string>();
    for (let at: string | null = runId; at !== null && !seen.has(at);) {
      seen.add(at);
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Chosen target walks the stacked-blocker chain, whose next Run is named only by this step's row; usually one step.
      const row: RunRow | null = yield* store.run(at);
      if (row === null) {
        return null;
      }
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Chosen target walks the stacked-blocker chain, whose next Run is named only by this step's row; usually one step.
      const onto: string | null = yield* records.control(TARGET_BRANCH, at);
      if (onto !== null) {
        return onto;
      }
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Chosen target walks the stacked-blocker chain, whose next Run is named only by this step's row; usually one step.
      const pointed: string | null = yield* records.control(GIVEN_MERGE_REQUEST, at);
      const given: string | null = mergeRequestIn(pointed);
      const opened: string | null = yield* recordedMergeRequest(at);
      const target: string | null = yield* chosenTargetOf({ onto, mr: opened ?? given }, (mr) =>
        mergesInto(mr, cwd),
      );
      if (target === null) {
        return null;
      }
      const blocker: string | null = yield* blockerOn(store, row, target);
      if (blocker === null) {
        return target;
      }
      at = blocker;
    }
    const returned: string | null = null;
    return returned;
  });

const blockerOn = (store: StoreApi, row: RunRow, target: string) =>
  Effect.gen(function* () {
    const options = yield* decodeStrings(row.options ?? "{}").pipe(
      Effect.orElseSucceed(() => {
        const none: Record<string, string> = {};
        return none;
      }),
    );
    const own = placedOf(row, options).branch;
    const stacked = options.stacked;
    const blocker =
      stacked === undefined || own === null
        ? null
        : stackedBranch(own, { repo: options.repo ?? ".", change: options.change, stacked });
    if (blocker !== target) {
      const returned: string | null = null;
      return returned;
    }
    const held = Arr.findFirst(
      yield* store.onBranch([blocker]),
      (one) => one.parent === row.parent,
    );
    const returned: string | null = Option.isSome(held) ? held.value.run : null;
    return returned;
  });

const targetMergeBase = (cwd: string, branch: string | null) =>
  Effect.gen(function* () {
    const git = (...args: Array<string>) => runShell("git", args, cwd);
    if (branch === null) {
      return { found: false, why: "no default branch" } as const;
    }
    const ref = yield* defaultStart(cwd, runShell, branch);
    const merged = yield* git("merge-base", "--", "HEAD", ref);
    if (merged.code !== 0) {
      return { found: false, why: `no merge-base with ${branch}` } as const;
    }
    return { found: true, branch, base: Str.trim(merged.stdout) } as const;
  });

const localHead = (target: string, cwd: string) =>
  runShell(
    "git",
    ["rev-parse", "--verify", "--quiet", `${branchTargetHead(target) ?? "HEAD"}^{commit}`],
    cwd,
  ).pipe(
    Effect.map((said) => (said.code === 0 ? Str.trim(said.stdout) : "")),
    Effect.orElseSucceed(() => ""),
  );

const localChanges = (cwd: string, previous: string, head: string, base: string) =>
  Effect.gen(function* () {
    const git = (...args: Array<string>) => runShell("git", args, cwd);
    const range = `${previous}..${head}`;
    const commits = yield* git(
      "log",
      "--no-merges",
      "--format=- %h %s",
      range,
      ...(base === "" ? [] : ["--not", base]),
    );
    const files = yield* git("diff", "--name-status", previous, head);
    const own = base === "" ? null : yield* git("diff", "--name-only", `${base}...${head}`);
    const failed = Arr.filter(
      [commits, files, ...(own === null ? [] : [own])],
      (one) => one.code !== 0,
    );
    if (failed.length > 0) {
      return yield* new WorkflowError({
        reason: `the changes from ${previous} to ${head} could not be read: ${Str.trim(
          Arr.join(
            Arr.map(failed, (one) => one.stderr ?? ""),
            " ",
          ),
        )}`,
      });
    }
    const lines = (text: string) => (Str.trim(text) === "" ? [] : Str.split(Str.trim(text), "\n"));
    const owned = own === null ? null : new Set(lines(own.stdout));
    const changed = Arr.filter(
      Arr.map(lines(files.stdout), (one) => Str.split(one, "\t")),
      (fields) => owned === null || owned.has(fields.at(-1) ?? ""),
    );
    const listed = (all: ReadonlyArray<string>) =>
      all.length === 0 ? "(none)" : Arr.join(all, "\n");
    return Arr.join(
      [
        base === ""
          ? `Changed since it, in full with \`git diff ${previous} ${head}\`.`
          : `Changed since it, commit by commit with \`git log -p --no-merges ${range} --not ${base}\`.`,
        `Commits:\n${listed(lines(commits.stdout))}`,
        `Files:\n${listed(Arr.map(changed, (fields) => `- ${Arr.join(fields, " ")}`))}`,
      ],
      "\n\n",
    );
  });

const branchOwns = (cwd: string, test: FailedTest, branch: string | null) =>
  Effect.gen(function* () {
    return branch !== null && ownTests([test], yield* branchChange(cwd, branch)).length > 0;
  });

// WARNING: a checkout with changes of its own is refused; they would travel to the base.
const atDefaultBase = <A, R>(
  cwd: string,
  target: string | null,
  away: string,
  body: (branch: string) => Effect.Effect<A, WorkflowError, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = (...args: Array<string>) => runShell("git", args, cwd);
    const refuse = (why: string) =>
      new WorkflowError({ reason: `not compared at the default branch: ${why}` });
    if (Str.trim((yield* git("status", "--porcelain")).stdout) !== "") {
      return yield* refuse("the checkout has changes of its own");
    }
    const found = yield* targetMergeBase(cwd, target);
    if (!found.found) {
      return yield* refuse(found.why);
    }
    const { branch, base } = found;
    const head = Str.trim((yield* git("rev-parse", "HEAD")).stdout);
    const named = yield* git("symbolic-ref", "-q", "--short", "HEAD");
    const back = named.code === 0 ? Str.trim(named.stdout) : head;
    yield* fs.writeFileString(away, back).pipe(Effect.orDie);
    if ((yield* git("checkout", "-q", "--detach", base)).code !== 0) {
      yield* fs.remove(away).pipe(Effect.ignore);
      return yield* refuse(`${base} could not be checked out`);
    }
    return yield* body(branch).pipe(Effect.ensuring(restoreCheckout(cwd, away).pipe(Effect.orDie)));
  });

export const SYNCED_RECOVERY = "synced-recovery";

const RecoveryJson = Schema.fromJsonString(Recovery);

export const encodeRecovery = flow(Schema.encodeResult(RecoveryJson), Result.getOrThrow);

export const decodeRecovery = (text: string) =>
  Option.getOrUndefined(Schema.decodeOption(RecoveryJson)(text));

export const recoveryFor = Effect.fn("Engine.recoveryFor")(function* (
  store: StoreApi,
  dir: string,
  runId: string,
  parent: string,
  source: string,
) {
  const id = Str.split(parent, "/").at(-1) ?? parent;
  const from = yield* store.run(id);
  const own = yield* store.run(runId);
  const options =
    own === null
      ? {}
      : yield* decodeStrings(own.options ?? "{}").pipe(
          Effect.orElseSucceed(() => {
            const returned: Record<string, string> = {};
            return returned;
          }),
        );
  const candidates = Arr.filter(
    yield* store.runs,
    (row) => row.run === id || (from?.task != null && row.task === from.task),
  );
  const cwd = own === null ? dir : workingPlace(own).cwd;
  return yield* recoveryFrom({
    cwd,
    target: yield* targetBranchOf(store, runId, cwd).pipe(
      Effect.catchTag("TargetUnreadable", () => Effect.succeed(null)),
    ),
    dir: runDir(dir, runId),
    parent: runDir(dir, id),
    candidates: from === null ? [] : Arr.map(candidates, (row) => runDir(dir, row.run)),
    source,
    outcome: Rec.get(options, "outcome").pipe(Option.getOrElse(() => "")),
    risks: Rec.get(options, "risks").pipe(Option.getOrElse(() => "")),
  });
});

export const PinnedPublishHead = Context.Reference<string | undefined>("collie/PinnedPublishHead", {
  defaultValue: () => undefined,
});

export type RemoteProjectResult =
  | { readonly _tag: "Found"; readonly project: ProjectRecord }
  | { readonly _tag: "Denied"; readonly reason: string };

export type RemoteProjectLookup = (ref: ProjectRef) => Effect.Effect<RemoteProjectResult>;

export type RemoteManagerLogger = (
  ref: ProjectRef,
  request: string,
  entry: Omit<ManagerLogEntry, "id">,
) => Effect.Effect<void>;

export const hostLayer: (options: {
  readonly dir: string;
  readonly userDir?: string;
  readonly toast?: Toast;
  readonly slack?: typeof slackApi;
  readonly herd?: Herd;
  readonly readings?: Effect.Effect<ReadonlyArray<UsageReading>>;
  readonly placing?: { readonly herdr: Herdr; readonly env: PluginEnv };
  readonly productionPoll?: Duration.Input;
  readonly issuePrivacyBudget?: Duration.Input;
  readonly reviewPoll?: Duration.Input;
  readonly collectMs?: Duration.Input;
  readonly remoteProject?: RemoteProjectLookup;
  readonly remoteManagerLog?: RemoteManagerLogger;
}) => Layer.Layer<
  Host | Notifier | Oversight | Reliance,
  never,
  Store | Records | PlatformServices | ForgeHttp
> = (options) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const dir = options.dir;
      const fs = yield* FileSystem.FileSystem;
      const store = yield* Store;
      type Collecting =
        | FileSystem.FileSystem
        | Path.Path
        | ChildProcessSpawner.ChildProcessSpawner
        | ForgeHttp
        | Records;
      const services = yield* Effect.context<Collecting>();
      const bun = yield* Effect.context<PlatformServices | Records>();
      const runRecords = yield* RunRecords;
      const facts = Option.getOrUndefined(yield* Effect.serviceOption(MovedFacts));
      const mergeRequestOf = (runId: string) =>
        recordedMergeRequest(runId).pipe(Effect.provideService(RunRecords, runRecords));
      const under = <A, E>(effect: Effect.Effect<A, E, Collecting>) =>
        Effect.provideContext(effect, services);
      const targetOf = (runId: string, cwd: string) =>
        under(
          targetBranchOf(store, runId, cwd).pipe(Effect.provideService(RunRecords, runRecords)),
        );
      // WARNING: null where the target cannot be read, which every caller but Integration treats as nothing to judge against.
      const knownTargetOf = (runId: string, cwd: string) =>
        targetOf(runId, cwd).pipe(Effect.catchTag("TargetUnreadable", () => Effect.succeed(null)));
      const oversightTargetOf = (runId: string, cwd: string) =>
        under(
          targetBranchOf(store, runId, cwd, savedMergesInto).pipe(
            Effect.provideService(RunRecords, runRecords),
          ),
        ).pipe(Effect.catchTag("TargetUnreadable", () => Effect.succeed(null)));
      const journalWatch = (event: WatchEvent) => under(recordWatchEvent(dir)(event));
      const beganRoundOf = (runId: string) =>
        Effect.flatMap(runRecords.control(STARTED_ROUND, runId), (text) =>
          text === null
            ? Effect.succeed(null)
            : Schema.decodeEffect(BeganRoundJson)(text).pipe(Effect.orElseSucceed(() => null)),
        );
      const parkReview = (reason: string) =>
        Effect.gen(function* () {
          const run = yield* Effect.serviceOption(Run);
          const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance);
          if (Option.isSome(run) && Option.isSome(instance)) {
            yield* host.parked(run.value.id, reason, "forge-unavailable");
            return yield* Workflow.suspend(instance.value);
          }
        });
      const completedRoundAt = (runId: string, mr: string) =>
        Effect.gen(function* () {
          const began = yield* beganRoundOf(runId);
          if (began === null) {
            return;
          }
          yield* journalWatch({
            _tag: "completed",
            at: yield* nowIso,
            mr,
            run: runId,
            name: began.name,
            head: began.head,
          });
          yield* runRecords.setControl(STARTED_ROUND, runId, null);
        });
      const reviewForge = <A, E>(effect: Effect.Effect<A, E, Collecting>) =>
        Effect.gen(function* () {
          const run = yield* Effect.serviceOption(Run);
          const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance);
          if (Option.isNone(run) || Option.isNone(instance)) {
            return yield* under(effect);
          }
          const parking = yield* Semaphore.make(1);
          return yield* under(
            effect.pipe(
              Effect.updateService(ForgeHttp, (http) =>
                ForgeHttp.of({
                  attempts: http.attempts,
                  recheck: http.recheck,
                  ask: (login, cwd, call) =>
                    http
                      .ask(login, cwd, call)
                      .pipe(
                        Effect.tap((answer) =>
                          !answer.ok && answer.transient
                            ? parkReview(answer.reason).pipe(parking.withPermits(1))
                            : Effect.void,
                        ),
                      ),
                }),
              ),
            ),
          );
        });
      const anySet = (runId: string, ...controls: ReadonlyArray<string>) =>
        controlSet(runId, ...controls).pipe(Effect.provideService(RunRecords, runRecords));
      const set = (control: string, runId: string) => anySet(runId, control);
      const untilSet = (runId: string, ...controls: ReadonlyArray<string>) =>
        runRecords.untilControl(runId, controls).pipe(Effect.as(true));
      const untilStopped = (runId: string) => untilSet(runId, STOP);
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
      const toast = options.toast;
      const notifying = yield* Semaphore.make(1);
      const passedOverHere = (runId: string, cause: ParkCause, recoveries: ReadonlyArray<Metric>) =>
        Effect.gen(function* () {
          const row = yield* store.run(runId);
          const placing = Option.getOrUndefined(decodePlacing(row?.placing ?? ""));
          const env = Option.getOrUndefined(yield* currentEnv.pipe(Effect.option));
          const userDir = options.userDir ?? env?.userDir ?? dir;
          const audit = yield* under(readAudit(runDir(dir, runId))).pipe(
            Effect.orElseSucceed(() => []),
          );
          const questions = yield* askedQuestions(yield* store.asked(runId), audit);
          const features = yield* featuresOf(runId).pipe(
            Effect.provideService(RunRecords, runRecords),
          );
          const passed = passedOver({
            cause,
            isHeal: placing?.heals !== undefined,
            slices: features.slices === true,
            on: yield* under(healOn(userDir)).pipe(Effect.orElseSucceed(() => true)),
            waitsOnYou:
              (yield* anySet(runId, HOLD, STOP)) ||
              Arr.some(questions, (one) => one.answer === null),
            recoveries,
          });
          if (passed !== null) {
            return passed;
          }
          const healer =
            row === null || env === undefined
              ? null
              : yield* under(healerFor({ pluginRoot: env.pluginRoot, userDir }, row.project));
          return healer === null ? "no workflow declares itself the healer" : null;
        });
      const notify: Notifier["Service"]["notify"] = (runId, kind, body, about = {}) =>
        under(
          Effect.gen(function* () {
            const settings =
              options.userDir === undefined
                ? {}
                : (yield* loadDefaults(options.userDir)).notifications;
            if (!wanted(settings, kind)) {
              return;
            }
            const raw = yield* readConfig(options.userDir ?? dir);
            const configured = configValue(raw, "slack.notification_channel");
            const channel = isText(configured) ? Str.trim(configured) : "";
            const row = yield* store.run(runId);
            if (toast === undefined && (channel === "" || row === null)) {
              return;
            }
            // WARNING: mark before delivery, so a replay never repeats an attempted post.
            const said = `${kind}:${pipe(about.key ?? "", Str.replaceAll("\n", " "))}`;
            if ((yield* runRecords.control(NOTIFIED, runId, said)) !== null) {
              return;
            }
            yield* runRecords.setControl(NOTIFIED, runId, "", said);
            const cwd =
              row === null
                ? dir
                : placedOf(
                    row,
                    yield* decodeStrings(row.options ?? "{}").pipe(
                      Effect.orElseSucceed(() => {
                        const returned: Record<string, string> = {};
                        return returned;
                      }),
                    ),
                  ).cwd;
            const task =
              row?.task == null
                ? null
                : yield* readTask(row.task).pipe(Effect.orElseSucceed(() => null));
            const title = notificationTitle(
              kind,
              cwd,
              task === null ? runId : taskTitleOf(task.label),
              about.subject,
            );
            if (toast !== undefined) {
              yield* toast(title, body, SOUND[kind], runId).pipe(Effect.ignore);
            }
            if (channel === "" || row === null) {
              return;
            }
            yield* Effect.gen(function* () {
              const reading = yield* host.connection("slack");
              if (reading.state !== "ok") {
                if (reading.state === "broken") {
                  yield* appendLog(
                    runDir(dir, runId),
                    `Slack notification (${kind}) was not posted: ${reading.detail}`,
                  );
                }
                return;
              }
              if (isDirectMessage(channel)) {
                return yield* Effect.fail("direct messages are no longer sent; pick a channel");
              }
              const { env } = yield* placing;
              const slack = options.slack ?? slackApi;
              yield* slack(yield* slackUserToken(env, slack)).post(
                channel,
                slackText(`${title}\n${body}`),
              );
            }).pipe(
              Effect.catch((reason) =>
                appendLog(
                  runDir(dir, runId),
                  `Slack notification (${kind}) was not posted: ${isText(reason) ? reason : "Slack's credential file could not be read"}`,
                ).pipe(Effect.ignore),
              ),
            );
          }),
        ).pipe(notifying.withPermits(1), Effect.ignore);
      const lineageOf = lineageIn(store);
      const recoveryLineage = Effect.fnUntraced(function* (runId: string) {
        const lineage: Array<string> = [];
        let from = runId;
        while (from !== "" && !lineage.includes(from)) {
          lineage.unshift(from);
          // oxlint-disable-next-line collie/no-n-plus-one-query -- Sequential recovery-parent pointer chain; each hop discovers the next id.
          from = (yield* runRecords.fact(from, RECOVERY_PARENT)) ?? "";
        }
        return lineage;
      });
      const inheritedEvidence: (
        runs: ReadonlyArray<string>,
        cwd: string,
        seen: ReadonlySet<string>,
      ) => Effect.Effect<ReadonlyArray<Verification>, never, Collecting> = (runs, cwd, seen) =>
        Effect.map(
          Effect.forEach(runs, (runId) =>
            Effect.gen(function* () {
              // oxlint-disable-next-line collie/no-n-plus-one-query -- Small lineage slice cached in RunRow HeldRecords once Wave 1 Ticket 05 lands.
              const row = yield* store.run(runId).pipe(Effect.orDie);
              const consumed =
                row === null
                  ? undefined
                  : Option.getOrUndefined(decodePlacing(row.placing ?? ""))?.continues;
              if (consumed === undefined || seen.has(consumed.run)) {
                return [];
              }
              const own = yield* sourceEvidence({
                cwd,
                consumed,
                sourceDir: runDir(dir, consumed.run),
                sourceEvidence: evidenceDir(dir, consumed.run),
              });
              if (own === null) {
                return [];
              }
              const lineage = yield* recoveryLineage(consumed.run);
              const before = yield* inheritedEvidence(lineage, cwd, new Set([...seen, ...lineage]));
              return [...before, ...own];
            }),
          ),
          Arr.flatten,
        );
      const hostStarted = yield* nowIso;
      const relyOn = (runId: string, run: CheckRun, spec: VerifySpec, recorded: CheckPass) =>
        Effect.gen(function* () {
          const { record, miss } = yield* reliedFor(
            evidenceDir(dir, runId),
            run,
            spec,
            hostStarted,
          );
          const said =
            record !== null
              ? `relies on verification ${record.id}`
              : miss === null
                ? null
                : `runs: ${missSaid(miss)}`;
          if (said !== null) {
            yield* appendLog(runDir(dir, runId), `${recorded.pass}: ${spec.name} ${said}`).pipe(
              Effect.orDie,
            );
          }
          return record;
        });
      const check = (asked: Parameters<Sdk.HostApi["verify"]>[0], recorded: CheckPass) => {
        const slot: CheckSlot = { recorded: null, admit: null };
        return under(
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const approved = yield* approvedOf(dir, asked.runId);
            const spec = Option.getOrUndefined(
              Arr.findFirst(approved, (entry) => entry.name === asked.name),
            );
            if (spec === undefined) {
              return yield* new WorkflowError({
                reason: `"${asked.name}" is not among this Run's checks`,
              });
            }
            const own = yield* treeOf(yield* store.run(asked.runId), asked.runId, dir);
            if (!(yield* insideRun(asked.cwd, own))) {
              return yield* new WorkflowError({
                reason: `"${asked.cwd}" is not inside run ${asked.runId}`,
              });
            }
            const journal = evidenceDir(dir, asked.runId);
            const marker = controlOf(runRecords, VERIFYING, asked.runId);
            const away = `${runDir(dir, asked.runId)}/${AWAY_FILE}`;
            yield* restoreCheckout(asked.cwd, away);
            const rerun =
              asked.pass === "rerun" || asked.at === "default-base" ? asked.test : undefined;
            if (asked.pass === "rerun" && rerun === undefined) {
              return yield* new WorkflowError({ reason: "a rerun names the one test it runs" });
            }
            if (asked.at === undefined && asked.expect !== "fail" && rerun === undefined) {
              const kept = yield* relyOn(asked.runId, { ...own, cwd: asked.cwd }, spec, recorded);
              if (kept !== null) {
                return kept;
              }
            }
            const env = yield* currentEnv.pipe(Effect.option);
            const { CheckProcesses } = yield* Effect.promise(() => import("./check-processes"));
            // WARNING: a replay that claims the Check handed over to it needs no slot; `run` admits it only when it cannot (D5).
            const handedOver = Arr.some(
              yield* (yield* CheckProcesses).takenOver,
              (one) =>
                one.run === asked.runId &&
                one.name === spec.name &&
                one.pass === recorded.pass &&
                one.round === recorded.round,
            );
            let deferred: Effect.Effect<boolean> | null = null;
            if (Option.isSome(env)) {
              const admission = waitForMemory({
                env: { ...env.value, userDir: options.userDir ?? env.value.userDir },
                stateDir: dir,
                runId: asked.runId,
                what: `${recorded.pass}: ${spec.name}`,
                checkout: asked.cwd,
                reserve: "disk-intensive",
                stopped: set(STOP, asked.runId),
                untilStopped: untilSet(asked.runId, STOP).pipe(Effect.asVoid),
                checkSlot: { scope, slot },
              });
              if (handedOver) {
                deferred = admission.pipe(
                  Effect.map((memory) => memory !== "stopped"),
                  Effect.provideContext(yield* Effect.context<Effect.Services<typeof admission>>()),
                );
              }
              const memory = handedOver ? "free" : yield* admission;
              if (memory === "stopped") {
                return yield* new WorkflowError({
                  reason: `${spec.name} did not run: the Run was stopped while it waited to start`,
                });
              }
            }
            const verified = (base: string | null) =>
              Effect.gen(function* () {
                const head = yield* runShell("git", ["rev-parse", "HEAD"], asked.cwd);
                if (base !== null && rerun !== undefined) {
                  const checkDir = yield* checkCwd({ ...own, cwd: asked.cwd }, spec);
                  const known = Option.getOrUndefined(
                    Arr.findLast(
                      yield* readVerifications(journal).pipe(Effect.orDie),
                      (v) =>
                        v.pass === "baseline" &&
                        v.name === spec.name &&
                        v.cwd === checkDir &&
                        v.test?.file === rerun.file &&
                        v.test.name === rerun.name &&
                        v.start.head_sha === Str.trim(head.stdout),
                    ),
                  );
                  if (known !== undefined) {
                    return known;
                  }
                }
                const started = yield* nowIso;
                const log = `${journal}/checks/${pipe(started, Str.replaceAll(/[:.]/g, "-"))}-${pipe(spec.name, Str.replaceAll(/[^\w.-]/g, "_"))}.log`;
                const publish = (at: string) =>
                  marker.set(
                    encodeVerifying({
                      name: spec.name,
                      executable: rerun === undefined ? spec.executable : "bun",
                      argv: rerun === undefined ? spec.argv : rerunArgv(rerun),
                      pass: recorded.pass,
                      round: recorded.round ?? null,
                      revision: head.code === 0 ? Str.trim(head.stdout) : "",
                      base,
                      started: at,
                      checkout: asked.cwd,
                      log,
                    }),
                  );
                if (deferred === null) {
                  yield* publish(started);
                } else {
                  const admission = deferred;
                  const services =
                    yield* Effect.context<Effect.Services<ReturnType<typeof publish>>>();
                  // WARNING: the marker says the Check runs, so a deferred one publishes it only once claimed or admitted.
                  slot.admit = (claimed) =>
                    (claimed ? Effect.succeed(true) : admission).pipe(
                      Effect.tap((admitted) =>
                        admitted ? nowIso.pipe(Effect.flatMap(publish)) : Effect.void,
                      ),
                      Effect.provideContext(services),
                    );
                }
                return yield* (
                  rerun === undefined
                    ? runApproved(
                        journal,
                        { ...own, cwd: asked.cwd, checkouts: baseTreesDir(dir, asked.runId) },
                        approved,
                        spec,
                        asked.expect ?? "pass",
                        recorded,
                        log,
                      )
                    : rerunTest(
                        journal,
                        { ...own, cwd: asked.cwd },
                        spec,
                        rerun,
                        asked.at === "default-base"
                          ? { pass: "baseline" }
                          : {
                              pass: "rerun",
                              own: yield* branchOwns(
                                asked.cwd,
                                rerun,
                                yield* knownTargetOf(asked.runId, asked.cwd),
                              ),
                            },
                        log,
                      )
                ).pipe(
                  Effect.tap((record) => noteVerification(journal, record)),
                  Effect.mapError((refused) => new WorkflowError({ reason: refused.why })),
                );
              });
            const ran = yield* Effect.raceFirst(
              (asked.at === "default-base"
                ? atDefaultBase(
                    asked.cwd,
                    yield* knownTargetOf(asked.runId, asked.cwd),
                    away,
                    verified,
                  )
                : verified(null)
              ).pipe(Effect.asSome),
              untilStopped(asked.runId).pipe(Effect.as(Option.none<Verification>())),
            ).pipe(
              Effect.ensuring(
                Effect.andThen(
                  marker.set(null),
                  Effect.sync(() => facts?.tell({ runs: [asked.runId], agents: [] })),
                ),
              ),
            );
            if (Option.isSome(ran)) {
              return ran.value;
            }
            const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance);
            if (Option.isSome(instance)) {
              return yield* Workflow.suspend(instance.value);
            }
            return yield* new WorkflowError({
              reason: `${spec.name} did not finish: the Run was stopped while it ran`,
            });
          }).pipe(Effect.scoped, Effect.provideService(CurrentCheckSlot, slot)),
        );
      };
      const placing = options.placing
        ? Effect.succeed(options.placing)
        : currentEnv.pipe(
            Effect.map((env) => ({ herdr: new Herdr(env), env })),
            Effect.orDie,
          );
      const publicRefusal = <E, R>(text: string, project: Effect.Effect<string | null, E, R>) =>
        Effect.gen(function* () {
          const leaks = leaksIn(text);
          if (leaks.length === 0) {
            return null;
          }
          const { env } = yield* placing;
          const bound = yield* project;
          return bound === COLLIE_REPOSITORY || bound === ownRepository(releasesOf(env.raw))
            ? null
            : refusal(leaks);
        });
      const waitingForAgents = (runId: string, cwd: string) =>
        Effect.gen(function* () {
          const mine = yield* under(registeredForRuns([runId]));
          if (mine.length === 0) {
            return "clear" as const;
          }
          const { herdr } = yield* placing;
          return yield* waitForAgents({
            budget: Duration.toMillis(options.collectMs ?? Duration.minutes(120)),
            rosterBudget: AGENT_LIST_BUDGET,
            working: herdr.agentList().pipe(
              Effect.provideContext(bun),
              Effect.map((roster) =>
                Arr.map(
                  Arr.filter(mine, (one) => workingIn(one, roster, cwd)),
                  (one) => one.agent,
                ),
              ),
              Effect.orElseSucceed(() => null),
            ),
            moved: herdr.agentRoster().pipe(Stream.provideContext(bun), Stream.as(undefined)),
            untilStopped: untilSet(runId, STOP).pipe(Effect.asVoid),
            tell: (names, unknown) =>
              under(
                appendLog(
                  runDir(dir, runId),
                  `waiting for ${Arr.join(
                    unknown ? Arr.map(mine, (one) => one.agent) : names,
                    ", ",
                  )} to stop working in ${cwd}${
                    unknown ? `, where core cannot list its agents yet` : ""
                  }`,
                ),
              ).pipe(Effect.orDie),
          });
        });
      const madeByCollie = (cwd: string) =>
        Effect.gen(function* () {
          for (const row of yield* store.runs) {
            const worktree = placedOf(row, {}).worktree;
            if (
              worktree !== null &&
              worktree.path === cwd &&
              (yield* under(isTheOneMade(cwd, worktree)))
            ) {
              return true;
            }
          }
          return false;
        });
      const reviewing = (runId: string) =>
        Effect.gen(function* () {
          const row = yield* store.run(runId);
          if (row === null) {
            return { refused: `there is no Run ${runId}` };
          }
          const launch = yield* decodeStrings(row.options ?? "{}").pipe(
            Effect.orElseSucceed(() => {
              const returned: Record<string, string> = {};
              return returned;
            }),
          );
          const placed = placedOf(row, launch);
          const input = yield* decodeInput(row.input).pipe(
            Effect.orElseSucceed(() => {
              const returned: Readonly<Record<string, Schema.Json>> = {};
              return returned;
            }),
          );
          const field = fieldWith(yield* WorkflowHints, "diff-target");
          const target = field === undefined ? undefined : input[field];
          const { herdr, env } = yield* placing;
          return {
            row,
            placed,
            herdr,
            env,
            ask: reviewedAsk(dir, runId, placed.cwd, isText(target) ? target : "", env.gitlabLogin),
          };
        });
      const reviewedBranch = (runId: string) =>
        Effect.gen(function* () {
          const asked = yield* reviewing(runId);
          if (asked.refused !== undefined) {
            return { refused: asked.refused };
          }
          const { placed } = asked;
          if (placed.worktree !== null) {
            return { branch: placed.branch ?? placed.worktree.branch };
          }
          const plan = yield* Effect.result(branchFor(asked.ask));
          if (plan._tag === "Failure") {
            return { refused: `no branch could be established: ${String(plan.failure)}` };
          }
          return plan.success.refused
            ? { refused: plan.success.refused }
            : { branch: plan.success.branch };
        }).pipe(Effect.provideContext(bun), under);
      const startingCheckout = (row: RunRow) =>
        Effect.gen(function* () {
          const parent = row.parent === null ? null : yield* store.run(row.parent);
          if (parent === null) {
            return {};
          }
          const placed = placedOf(parent, {});
          if (placed.worktree === null) {
            return {};
          }
          const awaited = yield* runRecords.controlsOf(AWAITED, parent.run);
          return awaited.length === 1 && awaited[0]!.key === row.run
            ? { starting: { run: parent.run, cwd: placed.cwd } }
            : {};
        });
      const checkoutReviewed = (runId: string, opts?: { readonly inStarter?: boolean }) =>
        Effect.gen(function* () {
          const asked = yield* reviewing(runId);
          if (asked.refused !== undefined) {
            return { refused: asked.refused };
          }
          const { row, placed, herdr, env } = asked;
          if (
            placed.worktree !== null &&
            (yield* fs.exists(placed.cwd).pipe(Effect.orElseSucceed(() => false)))
          ) {
            return { cwd: placed.cwd, branch: placed.branch ?? placed.worktree.branch };
          }
          const starting = opts?.inStarter === true ? yield* startingCheckout(row) : {};
          const made = yield* Effect.result(
            checkoutFor(herdr, {
              ...asked.ask,
              ...starting,
              stateDir: env.stateDir,
              workflow: row.workflow,
              checkout: "branch",
              recordedBy: recordedIn(store),
            }),
          );
          const refuse = (refused: string) =>
            fs
              .makeDirectory(runDir(dir, runId), { recursive: true })
              .pipe(
                Effect.andThen(
                  fs.writeFileString(checkoutRefusedFile(runDir(dir, runId)), `${refused}\n`),
                ),
                Effect.orDie,
                Effect.as({ refused }),
              );
          if (made._tag === "Failure") {
            return yield* refuse(`no checkout could be made: ${String(made.failure)}`);
          }
          const checkout = made.success;
          if (checkout.refused !== null) {
            return yield* refuse(checkout.refused);
          }
          if (checkout.note !== "") {
            yield* appendLog(runDir(dir, runId), checkout.note).pipe(Effect.orDie);
          }
          yield* store.place(runId, {
            checkout: encodePlaced({
              ...placed,
              cwd: checkout.cwd,
              branch: checkout.branch,
              worktree: checkout.worktree,
            }),
            task: null,
          });
          return { cwd: checkout.cwd, branch: checkout.branch ?? "" };
        }).pipe(Effect.provideContext(bun), under);
      const unstopped = (runId: string, what: string) =>
        Effect.flatMap(set(STOP, runId), (stopped) =>
          stopped
            ? Effect.fail(new WorkflowError({ reason: `${runId} is stopped, so it ${what}` }))
            : Effect.void,
        );
      const issueCheckout = Effect.fn("Host.issueCheckout")(function* (
        runId: string,
        on?: "collie",
      ) {
        if (on === "collie") {
          const { env } = yield* placing;
          const reading = yield* connectionOnMachine({ ...env, cwd: env.home }, "github");
          yield* recordHostConnectionNews(env, "github", reading);
          if (reading.state !== "ok") {
            return yield* new WorkflowError({
              reason: `${reading.detail}. Fix: ${reading.fix}`,
            });
          }
          return {
            ok: true as const,
            forge: FORGES.github,
            project: COLLIE_REPOSITORY,
            cwd: env.home,
            env,
            collie: true,
          };
        }
        const row = yield* store.run(runId);
        if (row === null) {
          return yield* new WorkflowError({ reason: `there is no Run ${runId}` });
        }
        const launch = yield* decodeStrings(row.options ?? "{}").pipe(
          Effect.mapError(
            (cause) =>
              new WorkflowError({ reason: `issue checkout could not be read: ${String(cause)}` }),
          ),
        );
        const cwd = placedOf(row, launch).cwd;
        const { env } = yield* placing;
        const defaults = yield* loadDefaults(options.userDir ?? env.userDir).pipe(
          Effect.mapError(
            (cause) =>
              new WorkflowError({
                reason: `issue configuration could not be read: ${String(cause)}`,
              }),
          ),
        );
        const here = yield* forgeHere(cwd, runShell, defaults.gitlabHost);
        if (!here.ok) {
          return yield* new WorkflowError({ reason: here.reason });
        }
        const reading = yield* connectionOnMachine({ ...env, cwd }, here.forge.name);
        yield* recordHostConnectionNews(env, here.forge.name, reading);
        if (reading.state !== "ok") {
          return yield* new WorkflowError({
            reason: `${reading.detail}. Fix: ${reading.fix}`,
          });
        }
        return { ...here, cwd, env, collie: false };
      });
      const issuePrivacyBudget = Duration.fromInputUnsafe(options.issuePrivacyBudget ?? "1 minute");
      const walks = yield* Cache.makeWith(
        (root: string) =>
          Effect.gen(function* () {
            const { env } = yield* placing;
            const roots = [root];
            // WARNING: checkouts made before the setting stay where herdr put them, so both directories are searched.
            for (const dir of [yield* worktreesDirectory(env), `${env.home}/.herdr/worktrees`]) {
              if (yield* fs.exists(dir)) {
                roots.push(dir);
              }
            }
            return yield* publicationCheckouts(roots);
          }).pipe(Effect.provideContext(bun)),
        { capacity: 4, timeToLive: (exit) => (Exit.isSuccess(exit) ? "2 minutes" : 0) },
      );
      const remotesOf = (checkout: string) =>
        Effect.gen(function* () {
          const remotes = yield* runShell("git", ["remote", "-v"], checkout);
          if (remotes.code !== 0) {
            return yield* new WorkflowError({
              reason: `issue privacy check could not read remotes: ${checkout}`,
            });
          }
          return Arr.flatMap(Str.split(remotes.stdout, "\n"), (line) => {
            const name = remoteOf(
              Option.getOrUndefined(
                Option.map(Option.fromNullishOr(Str.split(line, "\t")[1]), (present__) =>
                  pipe(present__, Str.replace(/\s+\((?:fetch|push)\)$/, "")),
                ),
              ) ?? "",
            );
            return name === null ? [] : [name];
          });
        });
      const inventoryOf = (root: string) =>
        Effect.gen(function* () {
          const walked = yield* Cache.get(walks, root);
          const known = yield* publicationCheckouts(
            [],
            [
              ...new Set(
                Arr.filter(
                  Arr.flatMap(yield* store.runs, (row) => {
                    const placed = placedOf(row, {});
                    return [row.project, placed.cwd, placed.worktree?.path ?? ""];
                  }),
                  (dir) => pipe(dir, Str.startsWith("/")),
                ),
              ),
            ],
          );
          const checkouts = yield* Effect.forEach(
            [...new Set([...walked.checkouts, ...known.checkouts])].sort(),
            (checkout) =>
              Effect.gen(function* () {
                const gitDir = yield* gitDirOf(checkout);
                return {
                  checkout,
                  canonical: yield* fs.realPath(checkout),
                  repository: gitDir !== null,
                  names: gitDir === null ? [] : yield* remotesOf(checkout),
                };
              }),
            { concurrency: 8 },
          );
          return { aliases: [...walked.aliases, ...known.aliases], checkouts };
        }).pipe(
          Effect.timeoutOrElse({
            duration: issuePrivacyBudget,
            orElse: () =>
              Effect.fail(
                new WorkflowError({
                  reason: `issue privacy check did not finish within ${Duration.format(issuePrivacyBudget)}`,
                }),
              ),
          }),
          Effect.provideContext(bun),
        );
      const checkIssueText = Effect.fn("Host.checkIssueText")(
        function* (here: Effect.Success<ReturnType<typeof issueCheckout>>, text: string) {
          const root = yield* projectsRoot({
            ...here.env,
            userDir: options.userDir ?? here.env.userDir,
          });
          const inventory = yield* inventoryOf(root.path);
          const expanded = yield* Effect.try(() => throughAliases(text, inventory.aliases));
          let own: string | null = null;
          if (!here.collie) {
            const common = yield* runShell(
              "git",
              ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              here.cwd,
            );
            if (common.code !== 0) {
              return yield* new WorkflowError({
                reason: "issue checkout's Git identity could not be read",
              });
            }
            own = yield* fs.realPath(pipe(common.stdout, Str.replace(/\n$/, "")));
          }
          const ownRemote = Arr.join(Str.split(here.project, "/").slice(1), "/");
          for (const { checkout, canonical, repository, names } of inventory.checkouts) {
            if (!(
              pipe(text, Str.includes(checkout)) ||
              pipe(expanded, Str.includes(canonical)) ||
              Arr.some(
                names,
                (name) =>
                  (name.project !== here.project &&
                    (pipe(text, Str.includes(name.project)) ||
                      pipe(text, Str.includes(pipe(name.project, Str.replace("/", ":")))))) ||
                  (name.path !== ownRemote && pipe(text, Str.includes(name.path))),
              )
            )) {
              continue;
            }
            if (!repository) {
              return yield* new WorkflowError({
                reason: `issue text names another checkout: ${checkout}`,
              });
            }
            const shared = yield* runShell(
              "git",
              ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              canonical,
            );
            if (shared.code !== 0) {
              return yield* new WorkflowError({
                reason: `issue privacy check could not identify checkout: ${checkout}`,
              });
            }
            if ((yield* fs.realPath(pipe(shared.stdout, Str.replace(/\n$/, "")))) === own) {
              continue;
            }
            return yield* new WorkflowError({
              reason: `issue text names another checkout: ${checkout}`,
            });
          }
        },
        Effect.mapError((cause) =>
          isWorkflowError(cause)
            ? cause
            : new WorkflowError({ reason: `issue privacy check failed: ${String(cause)}` }),
        ),
      );
      const waitOn = (
        runId: string,
        wait:
          | {
              readonly on: string;
              readonly who: string | null;
              readonly approval?: TaskApproval;
            }
          | { readonly repair: string; readonly cause: ParkCause }
          | null,
      ) =>
        Effect.gen(function* () {
          const stored = yield* runRecords.control(AWAITING, runId);
          const before = yield* decodeAwaiting(stored).pipe(Effect.option);
          const parked = (yield* runRecords.control(PARKED, runId)) !== null;
          if (wait === null) {
            if (Option.isSome(before)) {
              yield* runRecords.setControl(AWAITING, runId, null);
            }
            if (parked) {
              yield* host.parked(runId, null);
            } else if (Option.isSome(before)) {
              yield* store.announce;
            }
            return;
          }
          if ("repair" in wait) {
            if (Option.isSome(before) && before.value.approval !== undefined) {
              const { approval: _stale, ...waited } = before.value;
              yield* runRecords.setControl(
                AWAITING,
                runId,
                yield* encodeAwaiting(waited).pipe(Effect.orDie),
              );
            }
            return yield* host.parked(runId, wait.repair, wait.cause);
          }
          const awaiting: Awaiting = {
            on: wait.on,
            who: wait.who,
            since: Option.isSome(before) ? before.value.since : yield* nowIso,
            ...(wait.approval !== undefined && { approval: wait.approval }),
          };
          const overdue = overdueLine(awaiting, yield* Clock.currentTimeMillis);
          const written = yield* encodeAwaiting(awaiting).pipe(Effect.orDie);
          if (Option.isNone(before) || written !== stored) {
            yield* runRecords.setControl(AWAITING, runId, written);
            if (overdue === null && !parked) {
              yield* store.announce;
            }
          }
          if (overdue !== null || parked) {
            yield* host.parked(runId, overdue);
          }
        }).pipe(Effect.orDie);
      const reviewRead = (asked: {
        readonly runId: string;
        readonly cwd: string;
        readonly proved: string;
        readonly seen: ReadonlyArray<string>;
        readonly returnConflicts?: boolean;
        readonly returnFailedCi?: boolean;
      }) =>
        Effect.gen(function* () {
          const mr = yield* mergeRequestOf(asked.runId);
          const ref = mr === null ? null : mrRefOf(mr);
          if (mr === null || ref === null) {
            return yield* new WorkflowError({
              reason: "this Run has recorded no merge request to read the review of",
            });
          }
          const read = yield* under(forgeOf(ref).readReview(ref, asked.cwd, runShell));
          if (read.ok && read.pipeline.state === "failed") {
            yield* under(
              rememberFailedCi(runDir(dir, asked.runId), {
                head: read.head,
                name: read.pipeline.name,
                mr,
                cwd: asked.cwd,
              }),
            ).pipe(Effect.orDie);
          }
          return { mr, ref, read, standing: standingOf(read, asked) };
        });
      const unrecorded = "this Run recorded no merge request to read deployments of";
      const linkStage = (
        runId: string,
        ref: MrRef,
        links: ReadonlyArray<{ readonly name: string; readonly url?: string }>,
      ) =>
        Effect.gen(function* () {
          const artefacts = Context.get(bun, Artefacts);
          const installation = (yield* under(hostInstallation(dir))) ?? "";
          const kept = yield* artefacts.list(runId).pipe(Effect.provideContext(bun));
          for (const { name, url } of links) {
            const prior = Arr.findFirst(
              kept,
              (one) => one.role === "stage" && one.provider?.resource === name,
            );
            const request = `stage-link:${name}:${Option.match(prior, { onNone: () => 0, onSome: (one) => one.revision })}:${url ?? ""}`;
            yield* artefacts
              .register(
                { id: runId, dir: runDir(dir, runId) },
                installation,
                {
                  kind: "link",
                  role: "stage",
                  title: name,
                  provider: { name: forgeOfRef(ref), namespace: ref.project ?? "", resource: name },
                  url,
                },
                request,
                { origin: "host", requestId: request },
              )
              .pipe(
                Effect.provideContext(bun),
                Effect.catch((refused) =>
                  host.record(runId, `${name}'s stage link was not kept: ${refused.reason}`),
                ),
              );
          }
        });
      const recordedRef = (runId: string) =>
        Effect.map(mergeRequestOf(runId), (mr) => (mr === null ? null : mrRefOf(mr)));
      const readable = (asked: { readonly runId: string; readonly cwd: string }) =>
        Effect.gen(function* () {
          const { mr, ref, read } = yield* reviewRead({ ...asked, proved: "", seen: [] });
          if (!read.ok) {
            return yield* new WorkflowError({ reason: `${mr} could not be read: ${read.reason}` });
          }
          return { mr, ref, read };
        });
      const landingOf = (mr: string, cwd: string, branch: string | null) =>
        under(
          Effect.gen(function* () {
            const ref = mrRefOf(mr);
            if (ref === null) {
              const returned: MrLanding = { _tag: "Unreadable" };
              return returned;
            }
            const read = yield* forgeOf(ref).readReview(ref, cwd, runShell);
            if (!read.ok) {
              const returned: MrLanding = { _tag: "Unreadable" };
              return returned;
            }
            if (read.state === "open") {
              const returned: MrLanding = { _tag: "Open" };
              return returned;
            }
            if (read.state === "closed") {
              const returned: MrLanding = { _tag: "Closed" };
              return returned;
            }
            const sha = read.merged?.sha ?? "";
            if (sha === "" || branch === null) {
              const returned: MrLanding = { _tag: "Merged", onTarget: false };
              return returned;
            }
            const fetched = yield* fetchOriginBranch(runShell, cwd, branch);
            if (fetched.code !== 0) {
              const returned: MrLanding = { _tag: "Merged", onTarget: false };
              return returned;
            }
            const carried = yield* runShell(
              "git",
              ["merge-base", "--is-ancestor", sha, fetched.ref],
              cwd,
            );
            const returned: MrLanding = { _tag: "Merged", onTarget: carried.code === 0 };
            return returned;
          }),
        );
      const prerequisitesRead = (asked: {
        readonly runId: string;
        readonly cwd: string;
        readonly ticket: string;
      }) =>
        Effect.gen(function* () {
          const text = yield* fs.readFileString(asked.ticket).pipe(
            Effect.mapError(
              (cause) =>
                new WorkflowError({
                  reason: `the ticket ${asked.ticket} could not be read: ${cause.message}`,
                }),
            ),
          );
          const prerequisites = prerequisitesOf(text);
          if (prerequisites === null) {
            return {
              _tag: "Never",
              why: `the **Needs merged:** line of ${asked.ticket} cannot be read, so nothing it names can be waited on`,
            } satisfies PrerequisiteStanding;
          }
          if (prerequisites.length === 0) {
            return { _tag: "Landed" } satisfies PrerequisiteStanding;
          }
          const live = yield* store.runs;
          const named = Arr.map(prerequisites, (one) => one.run);
          const others: ReadonlyArray<RunRow> = [
            ...(yield* store.ofRuns(named)),
            ...Arr.flatten(yield* Effect.forEach(named, store.descendants)),
          ];
          const rows: ReadonlyArray<RunRow> = Arr.dedupeWith(
            Arr.sort(
              [...live, ...others],
              Order.mapInput(Order.String, (row: RunRow) => `${row.admitted}\0${row.run}`),
            ),
            (a, b) => a.run === b.run,
          );
          const optionsOf = (run: string) =>
            decodeStrings(
              Option.getOrUndefined(Arr.findFirst(rows, (row) => row.run === run))?.options ?? "{}",
            ).pipe(
              Effect.orElseSucceed(() => {
                const returned: Record<string, string> = {};
                return returned;
              }),
            );
          const details = new Map<string, RunDetail>();
          for (const run of Arr.dedupe(
            Arr.flatMap(prerequisites, (one) => [one.run, ...descendantsOf(rows, one.run)]),
          )) {
            const options = yield* optionsOf(run);
            details.set(run, {
              repo: options.repo || ".",
              change: options.change || null,
              // oxlint-disable-next-line collie/no-n-plus-one-query -- Held Run family lookup; served from HeldRecords.
              ended: (yield* set(STOP, run)) || (yield* runRecords.fact(run, TERMINAL)) !== null,
              mr: yield* mergeRequestOf(run),
            });
          }
          const repo = (yield* optionsOf(asked.runId)).repo || ".";
          const landings = new Map<string, MrLanding>();
          const target = yield* knownTargetOf(asked.runId, asked.cwd);
          for (const prerequisite of prerequisites) {
            const mr = mergeRequestFor(prerequisite, repo, rows, details);
            if (mr !== null && !landings.has(mr)) {
              landings.set(mr, yield* landingOf(mr, asked.cwd, target));
            }
          }
          return judgePrerequisites({
            asking: { run: asked.runId, repo },
            prerequisites,
            rows,
            details,
            landings,
          });
        });
      const mergeRequestHere = (asked: Parameters<Sdk.HostApi["mr"]>[0], describing: boolean) =>
        Effect.gen(function* () {
          const { env } = yield* placing;
          const gitlabHost = (yield* loadDefaults(options.userDir ?? dir)).gitlabHost;
          const ref = asked.target === undefined ? null : parseMrTarget(asked.target);
          const here = yield* forgeHere(asked.cwd, runShell, gitlabHost);
          const provider =
            ref?.project != null ? forgeOfRef(ref) : here.ok ? here.forge.name : null;
          if (provider !== null) {
            const reading = yield* connectionOnMachine({ ...env, cwd: asked.cwd }, provider);
            yield* recordHostConnectionNews(env, provider, reading);
            if (reading.state !== "ok") {
              const refused: Sdk.MrReady = {
                ok: false,
                provider,
                cause:
                  reading.state === "absent"
                    ? ("login-missing" as const)
                    : ("forge-unavailable" as const),
                reason: `${reading.detail}. Fix: ${reading.fix}`,
                assignee: "",
                template: "",
                issues: [],
              };
              return { here, ready: refused };
            }
          }
          const ready = yield* prepareMergeRequest(
            {
              ...asked,
              here,
              describing,
              assignees: {
                gitlab: configValue(yield* readConfig(options.userDir ?? dir), "gitlab.assignee"),
                github: configValue(yield* readConfig(options.userDir ?? dir), "github.assignee"),
              },
              gitlabHost,
            },
            runShell,
          );
          return { here, ready };
        }).pipe(
          Effect.orElseSucceed(() => ({
            here: null,
            ready: {
              ok: false,
              reason: "this checkout could not be read",
              assignee: "",
              template: "",
              issues: [],
            } satisfies Sdk.MrReady,
          })),
        );
      const host = Host.of({
        findings: (runId) =>
          under(findingsWithStatus(runDir(dir, runId)).pipe(Effect.provideContext(bun))),
        reviewFix: (runId, target) =>
          under(
            reviewFacts(store, dir, runId, target, (ref, cwd) =>
              Effect.gen(function* () {
                const forge = forgeOf(ref);
                const panel = yield* forge.details(ref, cwd, runShell);
                if (panel._tag !== "Details") {
                  return null;
                }
                return {
                  mr: { ...panel, head: panel.head ?? "" },
                  me: yield* forge.login(cwd, runShell, ref.project),
                };
              }),
            ).pipe(Effect.provideContext(bun)),
          ),
        dir,
        build: manifest.version,
        report: () =>
          Effect.fail(
            new WorkflowError({ reason: "Run reporting requires the host's workflow registry" }),
          ),
        issues: (runId, which, on) =>
          under(
            Effect.gen(function* () {
              const here = yield* issueCheckout(runId, on);
              const listed = yield* here.forge.issues(here.project, here.cwd, runShell, which);
              if (!listed.ok) {
                return yield* new WorkflowError({ reason: listed.reason });
              }
              return listed.issues;
            }),
          ),
        requests: (runId) =>
          under(
            Effect.gen(function* () {
              const here = yield* issueCheckout(runId);
              const listed = yield* here.forge.requests(here.project, here.cwd);
              if (!listed.ok) {
                return yield* new WorkflowError({ reason: listed.reason });
              }
              return listed.issues;
            }),
          ),
        releases: (runId) =>
          under(
            Effect.gen(function* () {
              const here = yield* issueCheckout(runId);
              const listed = yield* runShell(
                "git",
                [
                  "for-each-ref",
                  "--sort=-creatordate",
                  "--count=50",
                  "--format=%(refname:short) %(creatordate:iso-strict)",
                  "refs/tags",
                ],
                here.cwd,
              );
              if (listed.code !== 0) {
                return yield* new WorkflowError({ reason: Str.trim(listed.stderr ?? "") });
              }
              return Arr.getSomes(
                Arr.map(Str.split(Str.trim(listed.stdout), "\n"), (line) => {
                  const [tag, at] = Str.split(line, " ");
                  return tag === undefined || tag === "" || at === undefined
                    ? Option.none()
                    : Option.some({ tag, at: isoAt(epochMs(at)) });
                }),
              );
            }),
          ),
        fileIssue: (asked) =>
          under(
            Effect.gen(function* () {
              yield* unstopped(asked.runId, "files no issue");
              const here = yield* issueCheckout(asked.runId, asked.on);
              yield* checkIssueText(here, `${asked.title}\n${asked.body}`);
              const title = redact(asked.title);
              const body = redact(asked.body);
              const refused = yield* publicRefusal(
                `${title}\n${body}`,
                Effect.succeed(here.project),
              );
              if (refused !== null) {
                return yield* new WorkflowError({ reason: refused });
              }
              const filed = yield* here.forge.fileIssue(
                here.project,
                title,
                body,
                here.cwd,
                runShell,
              );
              if (!filed.ok) {
                return yield* new WorkflowError({ reason: filed.reason });
              }
              return { number: filed.number, url: filed.url };
            }),
          ),
        commentIssue: (asked) =>
          under(
            Effect.gen(function* () {
              yield* unstopped(asked.runId, "comments on no issue");
              const here = yield* issueCheckout(asked.runId, asked.on);
              yield* checkIssueText(here, asked.body);
              const body = redact(asked.body);
              const refused = yield* publicRefusal(body, Effect.succeed(here.project));
              if (refused !== null) {
                return yield* new WorkflowError({ reason: refused });
              }
              const commented = yield* here.forge.commentIssue(
                here.project,
                asked.number,
                body,
                here.cwd,
                runShell,
              );
              if (!commented.ok) {
                return yield* new WorkflowError({ reason: commented.reason });
              }
            }),
          ),
        usage: () => options.readings ?? Effect.succeed([]),
        skill: (name) =>
          unsafePathComponent(name) !== null
            ? Effect.succeed(null)
            : placing.pipe(
                Effect.flatMap(({ env }) => skillDirs(env)),
                Effect.flatMap((dirs) => skillFile(dirs, name)),
                Effect.orElseSucceed(() => null),
                Effect.provideContext(bun),
              ),
        place: (runId) =>
          under(
            Effect.zipWith(
              store.run(runId).pipe(
                Effect.flatMap((row) =>
                  row === null
                    ? Effect.succeed(null)
                    : decodeStrings(row.options ?? "{}").pipe(
                        Effect.orElseSucceed(() => {
                          const returned: Record<string, string> = {};
                          return returned;
                        }),
                        Effect.flatMap((admitted) => optionsNow(dir, runId, admitted)),
                        Effect.map((options) => ({
                          options,
                          task: row.task,
                          placed: placedOf(row, options),
                          started: Option.getOrUndefined(decodePlacing(row.placing ?? ""))?.started,
                          project: row.project,
                        })),
                      ),
                ),
                // WARNING: a Run with no row has no checkout; asking about one never started must leave nothing behind.
                Effect.tap((admitted) =>
                  admitted === null
                    ? Effect.void
                    : fs.makeDirectory(handoffsDir(runDir(dir, runId)), { recursive: true }),
                ),
                Effect.flatMap((admitted) =>
                  Effect.map(
                    admitted === null
                      ? Effect.succeed(authorityOf(null, undefined, dir))
                      : taskAuthority(
                          store,
                          authorityOf(admitted.placed.worktree, admitted.started, admitted.project),
                          admitted.task,
                          admitted.placed.branch,
                        ),
                    (authority) => ({
                      cwd: admitted?.placed.cwd ?? dir,
                      branch: admitted?.placed.branch ?? null,
                      dir: runDir(dir, runId),
                      options: admitted?.options ?? {},
                      task: admitted?.task ?? null,
                      workspace: admitted?.placed.workspace ?? null,
                      authority,
                    }),
                  ),
                ),
                Effect.orElseSucceed(() => ({
                  cwd: dir,
                  branch: null,
                  dir: runDir(dir, runId),
                  options: {},
                  task: null,
                  workspace: null,
                  authority: authorityOf(null, undefined, dir),
                })),
              ),
              Effect.zip(lineageOf(runId), featuresOf(runId)),
              (at, [lineage, features]) => ({ ...at, lineage, features }),
            ),
          ),
        reviewScope: (runId, source, outcome, risks) =>
          under(
            Effect.gen(function* () {
              const row = yield* store.run(runId);
              const cwd = row === null ? dir : workingPlace(row).cwd;
              return yield* reviewScope(
                cwd,
                runDir(dir, runId),
                source,
                outcome,
                risks,
                yield* knownTargetOf(runId, cwd),
              );
            }),
          ),
        recordReview: (runId, scope, base, review) =>
          under(
            Effect.gen(function* () {
              const row = yield* store.run(runId);
              const cwd = row === null ? dir : workingPlace(row).cwd;
              return yield* recordReview(
                cwd,
                runDir(dir, runId),
                scope,
                base,
                review,
                yield* knownTargetOf(runId, cwd),
              );
            }),
          ).pipe(Effect.orDie, Effect.andThen(store.announce)),
        recovery: (runId, parent, source) =>
          under(
            Effect.gen(function* () {
              const row = yield* store.run(runId);
              const why = yield* takePushed(row === null ? dir : workingPlace(row).cwd);
              if (why !== null) {
                return yield* new WorkflowError({ reason: why });
              }
              const facts = yield* recoveryFor(store, dir, runId, parent, source).pipe(
                Effect.provideService(RunRecords, runRecords),
              );
              const id = Str.split(parent, "/").at(-1) ?? parent;
              const from = yield* store.run(id);
              if (
                facts.implementation &&
                row !== null &&
                from !== null &&
                (row.parent === id || (row.task !== null && row.task === from.task))
              ) {
                yield* runRecords.put(runId, RECOVERY_PARENT, id);
              }
              return { ...facts, lineage: Arr.reverse(yield* recoveryLineage(id)) };
            }),
          ),
        reviewedBranch,
        checkoutReviewed,
        reviewedRefusal: (runId, failed, target) =>
          Effect.gen(function* () {
            if (!(yield* fs.exists(checkoutRefusedFile(runDir(dir, failed))).pipe(Effect.orDie))) {
              return null;
            }
            const starter = yield* store.run(runId);
            if (starter === null) {
              return `there is no Run ${runId}`;
            }
            const ref = readMrRef(target);
            return yield* refusedCheckout({
              dir,
              store,
              placing: yield* placing,
              starter,
              target: ref === null ? target : mrWords(ref).target,
              awaits: true,
            });
          }).pipe(Effect.provideContext(bun), under),
        held: (runId) => set(HOLD, runId),
        stopRequested: (runId) => set(STOP, runId),
        usageWait: (runId, wait) =>
          runRecords
            .setControl(
              USAGE,
              runId,
              wait === null
                ? null
                : flow(Schema.encodeResult(UsageWaitJson), Result.getOrThrow)(wait),
            )
            .pipe(Effect.andThen(store.announce)),
        step: (runId, note) =>
          Effect.gen(function* () {
            const where = runDir(dir, runId);
            if (note.kind === "enter") {
              if (
                Arr.some(
                  yield* readStepLines(where),
                  (one) => one.kind === "enter" && one.key === note.key,
                )
              ) {
                return;
              }
              const place =
                note.place === null
                  ? null
                  : "item" in note.place
                    ? note.place.item
                    : `Round ${note.place.round}`;
              const log = yield* appendLogLine(
                where,
                `── ${note.step.title}${place === null ? "" : ` · ${place}`} ──`,
              ).pipe(Effect.orDie);
              yield* noteStep(where, { ...note, log });
              if (note.place !== null && "round" in note.place && note.step.produces === "review") {
                yield* noteRound(
                  evidenceDir(dir, runId),
                  yield* nowIso,
                  note.key,
                  note.place.round,
                );
              }
              const pause = yield* reachPause(where, note.step.id);
              if (pause !== null) {
                yield* runRecords.setControl(
                  HOLD,
                  runId,
                  `Paused before ${note.step.title}, as ${pause.by} asked`,
                );
                yield* store.announce;
              }
              return;
            }
            const first =
              note.kind === "entry" &&
              note.cause === "restarted" &&
              !Arr.some(yield* readStepLines(where), (line) => line.kind === "entry");
            yield* noteStep(where, first ? { kind: "entry", cause: null } : note);
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(RunRecords, runRecords),
          ),
        checkpoint: (runId, checkpoint) =>
          Effect.flatMap(nowIso, (at) =>
            writeCheckpoint(runDir(dir, runId), { ...checkpoint, at }).pipe(
              Effect.andThen(
                noteSlice(evidenceDir(dir, runId), at, checkpoint.ticket, checkpoint.status),
              ),
            ),
          ).pipe(Effect.provideService(RunRecords, runRecords)),
        record: (runId, event) =>
          // WARNING: a replay writes its log again; the log records each run, not a deduplicated story.
          appendLog(runDir(dir, runId), event).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(RunRecords, runRecords),
            Effect.orDie,
          ),
        parked: (runId, why, cause = "unknown", eligible) => {
          const put = (control: string, text: string | null) =>
            runRecords.setControl(control, runId, text);
          // WARNING: a control or the Watch itself can go while the evidence is read, which leaves no park to commit.
          const ours = () =>
            cause !== "forge-unavailable"
              ? Effect.succeed(true)
              : Effect.all([anySet(runId, HOLD, STOP), eligible ?? Effect.succeed(true)]).pipe(
                  Effect.map(([controlled, watching]) => !controlled && watching),
                );
          return (
            why === null
              ? Effect.gen(function* () {
                  if ((yield* runRecords.control(PARKED, runId)) == null) {
                    return;
                  }
                  yield* put(PARKED, null);
                  yield* store.announce;
                })
              : Effect.gen(function* () {
                  const before = Option.fromNullishOr(yield* runRecords.control(PARKED, runId));
                  const causeBefore = parkCauseOf(yield* runRecords.control(PARK_CAUSE, runId));
                  let info = yield* parkInfoOf(yield* runRecords.control(PARK_INFO, runId));
                  const legacy =
                    info?.cause === cause &&
                    info.id !== undefined &&
                    !Str.startsWith(`${cause}-`)(info.id)
                      ? [info.id]
                      : [];
                  const read =
                    Option.isNone(before) || causeBefore !== cause || info === null
                      ? yield* Effect.gen(function* () {
                          const tree = yield* treeOf(yield* store.run(runId), runId, dir);
                          const id = parkIdentity(
                            runId,
                            cause,
                            yield* under(parkEvidence(dir, runId, tree.cwd, cause, why)).pipe(
                              Effect.provideContext(bun),
                            ),
                          );
                          return { ...parkOf(cause), id, since: yield* nowIso };
                        })
                      : null;
                  if (read !== null && !(yield* ours())) {
                    return;
                  }
                  if (read !== null) {
                    info = read;
                    yield* put(
                      PARK_INFO,
                      yield* Schema.encodeEffect(ParkJson)(info).pipe(Effect.orDie),
                    );
                  }
                  if (info === null || !(yield* ours())) {
                    return;
                  }
                  if (Option.getOrNull(before) === why && causeBefore === cause) {
                    return;
                  }
                  // WARNING: decided before the park shows; a resume arriving mid-call would be lost.
                  const recoveries = recoveriesIn(
                    yield* readMetrics(evidenceDir(dir, runId)).pipe(Effect.provideContext(bun)),
                  );
                  const park = parkWithRecovery(info, recoveries);
                  const healing = Arr.findFirst(recoveries, healInFlight);
                  const claims =
                    park.kind !== "rechecks" &&
                    healOwed([park.id!, ...legacy], recoveries) &&
                    // WARNING: a park its Heal caused again is that Heal's to settle.
                    !(healing._tag === "Some" && healing.value.cause === cause);
                  const passed = claims ? yield* passedOverHere(runId, cause, recoveries) : null;
                  if (!(yield* ours())) {
                    return;
                  }
                  yield* put(PARK_CAUSE, cause);
                  yield* put(PARKED, why);
                  yield* store.announce;
                  yield* under(
                    Effect.gen(function* () {
                      yield* appendMetric(evidenceDir(dir, runId), {
                        at: yield* nowIso,
                        kind: "halt",
                        subject: "",
                        value: 0,
                        note: why,
                        cause,
                        build: manifest.version,
                        park: info.id,
                        since: info.since,
                      });
                    }),
                  );
                  if (!claims) {
                    return;
                  }
                  yield* under(
                    appendMetric(evidenceDir(dir, runId), {
                      at: yield* nowIso,
                      kind: "recovery",
                      subject: runId,
                      value: 0,
                      note: passed ?? why,
                      cause,
                      build: manifest.version,
                      action: "healed",
                      outcome: passed === null ? "claimed" : "skipped",
                      recoveryId: healRequest(runId, park.id!, healNth(park.id!, recoveries)),
                      park: park.id,
                      since: park.since,
                    }),
                  );
                  if (passed === null) {
                    return;
                  }
                  yield* notify(
                    runId,
                    "needs-you",
                    Arr.join([why, ...(park.history ?? [])], "\n"),
                    { key: `parked:${cause}` },
                  );
                })
          ).pipe(Effect.withSpan("Engine.parked"));
        },
        asking: (runId, question, asker) =>
          Effect.gen(function* () {
            yield* store.asking({
              run: runId,
              decision: question.name,
              prompt: question.prompt,
              options: question.options,
              asker,
              shortfall: question.shortfall,
              shipping: question.shipping,
              humansSay: question.humansSay,
            });
            const existing = Option.getOrUndefined(
              Arr.findFirst(
                yield* store.asked(runId),
                (one) => one.decision === question.name && one.answer !== null,
              ),
            );
            if (existing?.answer != null) {
              return existing.answer;
            }
            const shipping = question.shipping;
            if (
              shipping !== undefined &&
              shipping.action === "merge" &&
              "head" in shipping &&
              question.options.length > 0
            ) {
              const autoAnswered = yield* under(
                Effect.gen(function* () {
                  const current = yield* store.run(runId);
                  if (current === null) {
                    return null;
                  }
                  const root =
                    current.parent === null
                      ? current
                      : ((yield* store.run(current.parent)) ?? current);
                  const claims = yield* store.releaseClaimsByRun(root.run);
                  if (
                    claims.length === 0 ||
                    !Arr.some(claims, (one) => one.policy === "automatic")
                  ) {
                    return null;
                  }
                  const taskId = current.task ?? root.task;
                  const task =
                    taskId == null
                      ? null
                      : yield* readTask(taskId).pipe(Effect.orElseSucceed(() => null));
                  const project =
                    task?.project == null
                      ? null
                      : yield* readProject(task.project.id).pipe(Effect.orElseSucceed(() => null));
                  if (project === null || releasePolicyOf(project) !== "automatic") {
                    return null;
                  }
                  const mr = yield* mergeRequestOf(runId);
                  const ref = mr === null ? null : readMrRef(mr);
                  const id = mr === null ? null : mrId(mr);
                  if (mr === null || ref === null || id === null) {
                    return null;
                  }
                  const { cwd } = yield* checkoutOf(current);
                  const panel = yield* forgeOf(ref).details(ref, cwd, runShell);
                  const panelState = panel._tag === "Details" ? Str.toLowerCase(panel.state) : "";
                  if (
                    panel._tag !== "Details" ||
                    (panelState !== "open" && panelState !== "opened") ||
                    panel.fork ||
                    panel.autoMerge ||
                    panel.head !== shipping.head ||
                    !panel.targetBranch
                  ) {
                    return null;
                  }
                  if (shipping.target !== undefined && panel.targetBranch !== shipping.target) {
                    return null;
                  }
                  const allProjects = yield* listProjects;
                  if (sharedNamed(allProjects, mrIdProject(id), panel.targetBranch)) {
                    return null;
                  }
                  const checked = yield* reviewRead({
                    runId,
                    cwd,
                    proved: shipping.head,
                    seen: [],
                    returnConflicts: true,
                    returnFailedCi: true,
                  }).pipe(Effect.orElseSucceed(() => null));
                  if (checked === null || checked.standing._tag !== "Ready") {
                    return null;
                  }
                  const firstOption = question.options[0]!;
                  const chosen = Predicate.isString(firstOption) ? firstOption : firstOption.id;
                  const request = `auto-go:${runId}:${question.name}`;
                  const actor = { origin: "host" as const, requestId: request };
                  const settled = yield* store.settle({
                    run: runId,
                    decision: question.name,
                    value: chosen,
                    request,
                    answerer: actor,
                  });
                  if (settled._tag === "repeat") {
                    return settled.row.answer;
                  }
                  if (settled._tag === "refused") {
                    const currentDecision = Option.getOrUndefined(
                      Arr.findFirst(
                        yield* store.asked(runId),
                        (one) => one.decision === question.name,
                      ),
                    );
                    return currentDecision?.answer ?? null;
                  }
                  yield* recordAudit(runDir(dir, runId), {
                    operation: "answer",
                    request,
                    origin: "host",
                    reason: "given by the Project's Release policy (automatic)",
                    result: Schema.Struct({
                      runId: Schema.String,
                      decision: Schema.String,
                      value: Schema.String,
                    }),
                    value: { runId, decision: question.name, value: chosen },
                  });
                  yield* appendLog(
                    runDir(dir, runId),
                    `go ${question.name} (${chosen}): given by the Project's Release policy (automatic) at ${Str.slice(0, 8)(shipping.head)} into ${panel.targetBranch}`,
                  );
                  const now = yield* nowIso;
                  const mrs = Arr.map(claims, (one) => one.mr);
                  const approvers = Arr.join(checked.standing.approvers, ",") || "none";
                  yield* logPut(project.id, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_go",
                      policy: "automatic",
                      mr: id,
                      head: shipping.head,
                      target: panel.targetBranch,
                      option: chosen,
                      mrs,
                      stack: mrs,
                    },
                    ...(task !== null && { task: task.id }),
                    run: runId,
                    why: "Project Release policy is automatic; merge Go given with current head, target, approvals and review proof",
                    evidence: [
                      `mr:${id}@${shipping.head}`,
                      `target:${panel.targetBranch}`,
                      `approvers:${approvers}`,
                      "mergeable:yes",
                      "review:ready",
                    ],
                    receipt: {
                      request,
                      state: "applied",
                      note: `gave ${chosen} for ${id}`,
                      run: runId,
                      ...(task !== null && { task: task.id }),
                    },
                  });
                  return chosen;
                }),
              ).pipe(Effect.orElseSucceed(() => null));
              if (autoAnswered !== null) {
                return autoAnswered;
              }
            }
            yield* notify(runId, "needs-you", `${question.name}: ${question.prompt}`, {
              key: `ask:${question.name}`,
            });
            return null;
          }),
        asked: (runId) =>
          Effect.gen(function* () {
            const rows = yield* store.asked(runId);
            const audit = yield* under(readAudit(runDir(dir, runId))).pipe(
              Effect.orElseSucceed(() => []),
            );
            return yield* askedQuestions(rows, audit);
          }),
        close: (runId, decision, value) =>
          store
            .settle({ run: runId, decision, value, request: `${runId}-${decision}-closed` })
            .pipe(Effect.asVoid),
        evidence: (runId, cwd) =>
          under(
            Effect.gen(function* () {
              const own = yield* treeOf(yield* store.run(runId), runId, dir);
              const lineage = yield* recoveryLineage(runId);
              const inherited = yield* inheritedEvidence(lineage, cwd, new Set(lineage));
              return yield* Effect.all({
                verifications: Effect.forEach(lineage, (from) =>
                  readVerifications(evidenceDir(dir, from)).pipe(
                    Effect.orElseSucceed(() => {
                      const returned: ReadonlyArray<Verification> = [];
                      return returned;
                    }),
                  ),
                ).pipe(
                  Effect.map((lines) =>
                    Arr.dedupeWith([...inherited, ...Arr.flatten(lines)], (a, b) => a.id === b.id),
                  ),
                ),
                final: fingerprint(cwd),
                commands: Effect.forEach(yield* approvedOf(dir, runId), (spec) =>
                  commandOf({ ...own, cwd }, spec),
                ),
                measurements: readMeasurements(evidenceDir(dir, runId)).pipe(
                  Effect.orElseSucceed(() => {
                    const returned: ReadonlyArray<Measurement> = [];
                    return returned;
                  }),
                ),
                mergeBase: Effect.map(
                  Effect.flatMap(knownTargetOf(runId, cwd), (branch) =>
                    targetMergeBase(cwd, branch),
                  ),
                  (found) => (found.found ? found.base : null),
                ),
                content: contentOf(cwd),
              });
            }),
          ).pipe(Effect.orDie),
        verify: (asked) =>
          Effect.gen(function* () {
            const at = yield* CurrentStep;
            if (at !== null) {
              yield* noteStep(runDir(dir, asked.runId), {
                kind: "check",
                key: at.key,
                name: asked.name,
              }).pipe(Effect.provideService(RunRecords, runRecords));
            }
            return yield* check(asked, passAsked(asked));
          }),
        approved: (runId) => under(approvedOf(dir, runId)),
        config: (dotted) =>
          under(
            readConfig(options.userDir ?? dir).pipe(
              Effect.map((raw) => {
                const value = configValue(raw, dotted);
                return Schema.is(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))(
                  value,
                )
                  ? String(value)
                  : "";
              }),
              Effect.orElseSucceed(() => ""),
            ),
          ),
        connection: (id) =>
          Effect.gen(function* () {
            const { env } = yield* placing;
            const run = yield* Effect.serviceOption(Run);
            const cwd = Option.isSome(run) ? (yield* host.place(run.value.id)).cwd : env.cwd;
            return yield* under(
              connectionOnMachine({ ...env, cwd }, id, options.slack).pipe(
                Effect.tap((reading) => recordHostConnectionNews(env, id, reading)),
              ),
            );
          }),
        shareForApproval: (asked) =>
          under(
            Effect.gen(function* () {
              const mr = yield* mergeRequestOf(asked.runId);
              const ref = mr === null ? null : mrRefOf(mr);
              if (mr === null || ref === null) {
                return { posted: false, why: "this Run recorded no merge request to share" };
              }
              const details = yield* forgeOf(ref).details(ref, asked.cwd, runShell);
              if (details._tag !== "Details") {
                return { posted: false, why: details.reason };
              }
              const title = redact(details.title);
              const refused = yield* publicRefusal(title, Effect.succeed(ref.project));
              if (refused !== null) {
                return { posted: false, why: refused };
              }
              const { env } = yield* placing;
              const slack = options.slack ?? slackApi;
              const api = slack(yield* slackUserToken(env, slack));
              const posted = yield* api.post(asked.channel, `<${mr}|${slackText(title)}>`);
              const link = yield* api.permalink(posted.channel, posted.ts).pipe(Effect.result);
              return link._tag === "Success"
                ? { posted: true, link: link.success }
                : { posted: true, why: `permalink missing: ${link.failure}` };
            }).pipe(
              Effect.orElseSucceed((reason) => ({
                posted: false,
                why: isText(reason) ? reason : "Slack approval post could not be completed",
              })),
            ),
          ),
        mr: (asked) => under(Effect.map(mergeRequestHere(asked, true), (found) => found.ready)),
        autoMerging: (cwd) =>
          under(
            Effect.gen(function* () {
              const { gitlabHost } = yield* loadDefaults(options.userDir ?? dir).pipe(
                Effect.mapError((cause) => `the configuration could not be read: ${cause.message}`),
              );
              return yield* autoMergingHere(cwd, runShell, gitlabHost);
            }).pipe(Effect.mapError((reason) => new WorkflowError({ reason }))),
          ),
        ciJob: (asked) =>
          under(
            Effect.gen(function* () {
              const spec = Option.getOrUndefined(
                Arr.findFirst(
                  yield* approvedOf(dir, asked.runId),
                  (one) => one.name === asked.name,
                ),
              );
              if (spec?.ci === undefined) {
                return {
                  unproved: `"${asked.name}" is not one of this Run's checks left to CI`,
                  state: null,
                  url: null,
                  log: null,
                };
              }
              const own = yield* treeOf(yield* store.run(asked.runId), asked.runId, dir);
              const stopped = untilStopped(asked.runId).pipe(
                Effect.as({
                  unproved: `${spec.name} is left to CI and unproved: the Run was stopped while job ${spec.ci} was read`,
                  state: null,
                  url: null,
                  log: null,
                }),
              );
              return yield* Effect.raceFirst(
                ciJob({
                  runId: asked.runId,
                  runDir: runDir(dir, asked.runId),
                  journal: evidenceDir(dir, asked.runId),
                  cwd: asked.cwd,
                  spec,
                  command: yield* commandOf({ ...own, cwd: asked.cwd }, spec),
                  mr: yield* mergeRequestOf(asked.runId),
                  wait: asked.wait ?? false,
                  settle: asked.settle ?? false,
                  verifying: controlOf(runRecords, VERIFYING, asked.runId),
                  run: runShell,
                }),
                stopped,
              );
            }),
          ).pipe(Effect.orDie),
        claimRepair: (runId, mr) =>
          changingClaims.withPermit(
            Effect.gen(function* () {
              const id = mrId(mr);
              if (id === null) {
                return yield* new WorkflowError({
                  reason: `Cannot identify the repository of ${mr}`,
                });
              }
              const control = `repair:${id}`;
              const [owner] = yield* runRecords.everyControl(control);
              if (owner?.run === runId) {
                return;
              }
              if (owner) {
                const busy = `${owner.run} already owns repair of ${mr}`;
                const stop = yield* runRecords.control(STOP, owner.run);
                if (stop !== null) {
                  const executions = yield* Effect.serviceOption(Executions);
                  const agents = yield* Effect.serviceOption(Agents);
                  if (
                    Option.isNone(executions) ||
                    Option.isNone(agents) ||
                    !(yield* executions.value.stopped(owner.run))
                  ) {
                    return yield* new WorkflowError({ reason: `${busy} and has not stopped yet` });
                  }
                  const { left } = yield* agents.value.halt(owner.run);
                  if (left.length > 0) {
                    return yield* new WorkflowError({ reason: `${busy}: ${Arr.join(left, "; ")}` });
                  }
                  if ((yield* runRecords.control(STOP, owner.run)) !== stop) {
                    return yield* new WorkflowError({ reason: busy });
                  }
                } else if ((yield* runRecords.fact(owner.run, TERMINAL)) === null) {
                  return yield* new WorkflowError({ reason: busy });
                }
                yield* runRecords.setControl(control, owner.run, null);
              }
              yield* runRecords.setControl(control, runId, mr);
            }),
          ),
        conflictTarget: (runId, cwd, mr, branch) => under(conflictTarget(runId, cwd, mr, branch)),
        targetFailure: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = mrRefOf(yield* mergeRequestOf(asked.runId));
              if (ref === null) {
                return null;
              }
              return yield* sharedFailure(
                ref,
                yield* ciJobsOfIn(dir, asked.runId),
                asked.cwd,
                runShell,
              );
            }),
          ).pipe(Effect.orDie),
        takeTarget: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = mrRefOf(yield* mergeRequestOf(asked.runId));
              if (ref === null) {
                return { _tag: "Take" } as const;
              }
              return yield* takeTarget(
                ref,
                yield* ciJobsOfIn(dir, asked.runId),
                asked.head,
                asked.cwd,
                runShell,
              );
            }),
          ).pipe(Effect.orDie),
        startPipeline: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = mrRefOf(yield* mergeRequestOf(asked.runId));
              if (ref === null) {
                return { _tag: "Failed", reason: "this Run has no merge request" } as const;
              }
              const head = (yield* fingerprint(asked.cwd)).head_sha;
              if (head === "") {
                return { _tag: "Failed", reason: `${asked.cwd}'s HEAD could not be read` } as const;
              }
              return yield* forgeOf(ref).startPipeline(ref, head, asked.cwd, runShell);
            }),
          ).pipe(Effect.orDie),
        publish: (asked) =>
          under(
            Effect.gen(function* () {
              const place = yield* host.place(asked.runId);
              const cwd = place.cwd;
              const { ready, here } = yield* mergeRequestHere(
                { cwd, onto: asked.onto, branch: asked.branch },
                false,
              );
              const fail = (reason: string) => new WorkflowError({ reason });
              if (asked.skipCi && !asked.pushOnly) {
                return yield* fail("--skip-ci requires --push-only");
              }
              if (asked.replaceDescription && asked.pushOnly) {
                return yield* fail("--replace-description cannot be used with --push-only");
              }
              if (!asked.pushOnly && !asked.file) {
                return yield* fail("a merge request needs --file");
              }
              if (!ready.ok) {
                return yield* fail(ready.reason);
              }
              if (!ready.branch) {
                return yield* fail("a detached checkout cannot be published");
              }
              const branch = asked.branch ?? ready.branch;
              if (asked.branch !== undefined) {
                const on = yield* runShell("git", ["symbolic-ref", "-q", "HEAD"], cwd);
                if (Str.trim(on.stdout) !== `refs/heads/${asked.branch}`) {
                  return yield* fail(`the checkout is no longer on ${asked.branch}; publish again`);
                }
              }
              if (ready.autoMerge) {
                return yield* fail(
                  "this branch's merge request merges automatically; turn off auto-merge before publishing",
                );
              }
              if (here === null || !here.ok) {
                return yield* fail(here?.reason ?? ready.reason);
              }
              const path = yield* Path.Path;
              const file = asked.pushOnly
                ? ""
                : yield* fs
                    .readFileString(path.resolve(cwd, asked.file))
                    .pipe(Effect.mapError(() => fail(`there is no ${asked.file} to publish`)));
              const title = redact(asked.title);
              const body = redact(file);
              const existing = ready.existing ? mrRefOf(ready.existing) : null;
              const panel =
                existing === null ? null : yield* here.forge.details(existing, cwd, runShell);
              if (
                ready.existing &&
                (panel === null || panel._tag !== "Details" || !panel.targetBranch)
              ) {
                return yield* fail("the existing merge request's target branch could not be read");
              }
              const named =
                panel?._tag === "Details"
                  ? panel.targetBranch
                  : (asked.onto ??
                    (yield* under(
                      chosenTarget(store, asked.runId, cwd).pipe(
                        Effect.provideService(RunRecords, runRecords),
                      ),
                    )) ??
                    undefined);
              const target =
                named ??
                Str.trim(
                  (yield* runShell(
                    "git",
                    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
                    cwd,
                  )).stdout,
                );
              if (!target) {
                return yield* fail("origin's default branch could not be read; name --onto");
              }
              const headRef = asked.head ?? "HEAD";
              const head =
                (yield* PinnedPublishHead) ??
                (yield* runShell(
                  "git",
                  ["rev-parse", "--verify", "--end-of-options", `${headRef}^{commit}`],
                  cwd,
                ).pipe(
                  Effect.map((resolved) => (resolved.code === 0 ? Str.trim(resolved.stdout) : "")),
                ));
              if (!head) {
                return yield* fail(`${headRef} could not be resolved to a commit in ${cwd}`);
              }
              const ref = named == null ? target : yield* defaultStart(cwd, runShell, named);
              const base = yield* runShell("git", ["merge-base", "--", ref, head], cwd);
              if (base.code !== 0 || !Str.trim(base.stdout)) {
                return yield* fail(whatItSaid(base) || `cannot find the merge base with ${target}`);
              }
              const commits = yield* runShell(
                "git",
                ["log", "--format=%h%x00%s%x00%B%x00", `${Str.trim(base.stdout)}..${head}`],
                cwd,
              );
              if (commits.code !== 0) {
                return yield* fail(whatItSaid(commits));
              }
              const texts = [
                { where: "title", text: title },
                {
                  where: ready.existing && !asked.replaceDescription ? "note" : "description",
                  text: body,
                },
              ];
              const parts = Str.split(commits.stdout, "\0");
              for (let i = 0; i + 2 < parts.length; i += 3) {
                texts.push({
                  where: `commit ${Str.trim(parts[i]!)} ${parts[i + 1]}`,
                  text: parts[i + 2]!,
                });
              }
              const refused: Array<string> = [];
              for (const one of texts) {
                const reason = yield* publicRefusal(one.text, Effect.succeed(here.project));
                if (reason !== null) {
                  refused.push(`${one.where}: ${reason}`);
                }
              }
              if (refused.length) {
                return yield* fail(Arr.join(refused, "\n"));
              }
              if (!asked.pushOnly && !ready.existing && !Str.trim(title)) {
                return yield* fail("a new merge request needs --title");
              }
              const lease = asked.forceWithLease
                ? yield* Effect.gen(function* () {
                    const rows =
                      place.task === null
                        ? yield* store.ofRuns([asked.runId])
                        : yield* store.inTask(place.task);
                    const remote = yield* runShell("git", ["remote", "get-url", "origin"], cwd);
                    const origin =
                      remote.code === 0 ? withoutCredentials(Str.trim(remote.stdout)) : null;
                    const created = Arr.some(
                      createdIn(rows, branch),
                      (made) => made.origin === origin,
                    );
                    if (!created) {
                      return yield* fail(
                        `no Run of this Task created ${branch} on origin, so --force-with-lease cannot publish it`,
                      );
                    }
                    const protects = yield* here.forge.protects(
                      here.project,
                      branch,
                      cwd,
                      runShell,
                    );
                    if (protects !== false) {
                      return yield* fail(
                        protects
                          ? `${branch} is protected on the forge, so --force-with-lease cannot publish it`
                          : `whether the forge protects ${branch} could not be read, so --force-with-lease cannot publish it`,
                      );
                    }
                    const expected = yield* lastPushOf(
                      Arr.map(rows, (row) => row.run),
                      branch,
                    ).pipe(Effect.provideService(RunRecords, runRecords));
                    if (expected === null) {
                      return yield* fail(
                        `no Run of this Task has published ${branch}, so --force-with-lease has no head to lease`,
                      );
                    }
                    return expected;
                  })
                : null;
              const pushed = yield* runShell(
                "git",
                [
                  "push",
                  ...(lease === null ? [] : [`--force-with-lease=refs/heads/${branch}:${lease}`]),
                  "origin",
                  `${head}^{commit}:refs/heads/${branch}`,
                  ...(asked.skipCi && here.forge.name === "gitlab" ? ["-o", "ci.skip"] : []),
                ],
                cwd,
              );
              if (pushed.code !== 0) {
                const said = whatItSaid(pushed);
                return yield* fail(
                  lease === null && Str.includes("non-fast-forward")(said)
                    ? `${said}\n--force-with-lease publishes a rebased head of a branch this Run's Task created`
                    : said,
                );
              }
              yield* Context.get(bun, Branches).want({
                cwd,
                dir: runDir(dir, asked.runId),
                branch,
                state: "",
              });
              yield* runShell("git", ["branch", `--set-upstream-to=origin/${branch}`, branch], cwd);
              const journalPush = (url: string | null, opened: boolean) =>
                Effect.flatMap(nowIso, (at) =>
                  recordPush(runDir(dir, asked.runId), {
                    at,
                    branch,
                    head,
                    mr: url === null ? null : mrId(url),
                    url,
                    opened,
                  }),
                ).pipe(Effect.provideService(RunRecords, runRecords));
              if (asked.pushOnly || ready.existing) {
                yield* journalPush(ready.existing || null, false);
              }
              if (asked.pushOnly) {
                return { url: ready.existing ?? "" };
              }
              const marked = `${body}\n\n${marker(asked.runId)}`;
              if (ready.existing) {
                const ref = mrRefOf(ready.existing);
                if (ref === null) {
                  return yield* fail(`cannot read ${ready.existing}`);
                }
                const posted = yield* (
                  asked.replaceDescription ? here.forge.replaceDescription : here.forge.post
                )(ref, marked, cwd, runShell);
                if (!posted.ok) {
                  return yield* fail(posted.message);
                }
                return { url: ready.existing };
              }
              const opened = yield* here.forge.create(
                {
                  project: here.project,
                  branch,
                  title,
                  body: marked,
                  assignee: ready.assignee,
                  onto: named ?? Str.replace(/^refs\/remotes\/origin\//, "")(target),
                },
                cwd,
                runShell,
              );
              if (!opened.ok) {
                yield* journalPush(null, false);
                return yield* fail(opened.reason);
              }
              yield* journalPush(opened.url, true);
              return { url: opened.url };
            }).pipe(
              Effect.mapError((error) =>
                Schema.is(WorkflowError)(error)
                  ? error
                  : new WorkflowError({ reason: String(error) }),
              ),
            ),
          ),
        note: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = mrRefOf(yield* mergeRequestOf(asked.runId));
              if (ref === null) {
                return { ok: false, message: "this Run has no merge request" };
              }
              const body = redact(asked.body);
              const refused = yield* publicRefusal(body, Effect.succeed(ref.project));
              if (refused !== null) {
                return { ok: false, message: refused, publicTextRefused: true };
              }
              return yield* forgeOf(ref).post(ref, body, asked.cwd, runShell);
            }),
          ).pipe(Effect.orDie),
        claim: <E, R>(asked: {
          readonly runId: string;
          readonly cwd: string;
          readonly adopting: Effect.Effect<boolean, E, R>;
          readonly say: (line: string) => Effect.Effect<void, E, R>;
          readonly deploys?: {
            readonly applications: ReadonlyArray<string>;
            readonly jobs: ReadonlyArray<string>;
          };
          readonly free?: boolean;
        }) => {
          const returned: Effect.Effect<Sdk.Claimed, WorkflowError | E, R> = Effect.gen(
            function* () {
              const file = claimPath(dir, asked.runId);
              const held = yield* waitForHelle({
                ...(yield* helleWhere(asked.cwd, asked.deploys)),
                free: asked.free ?? false,
                claimed: yield* recordedClaims(file),
                record: (claim) =>
                  Effect.gen(function* () {
                    if (claim.claim === "adopted") {
                      const agents = yield* Effect.serviceOption(Agents);
                      const executions = yield* Effect.serviceOption(Executions);
                      const from = yield* handOverClaim({
                        dir,
                        slug: claim.slug,
                        to: asked.runId,
                        runs: Arr.map(yield* store.runs, (row) => row.run),
                        stop: (runId) =>
                          Option.isSome(executions)
                            ? executions.value.stop(runId)
                            : Effect.succeed({ runs: [runId], left: ["nothing here can stop it"] }),
                        halt: (runId) =>
                          Option.isSome(agents)
                            ? agents.value.halt(runId)
                            : Effect.succeed({
                                stopped: [],
                                left: ["nothing here can close them"],
                              }),
                        stopped: (runId) =>
                          Option.isSome(executions)
                            ? executions.value.stopped(runId)
                            : Effect.succeed(false),
                      });
                      for (const runId of from) {
                        yield* asked.say(`took the claim on ${claim.slug} over from ${runId}`);
                      }
                    }
                    yield* fs
                      .makeDirectory(runDir(dir, asked.runId), { recursive: true })
                      .pipe(
                        Effect.andThen(
                          updateClaims(file, (before) => [
                            ...Arr.filter(before, (one) => one.slug !== claim.slug),
                            claim,
                          ]),
                        ),
                        Effect.orDie,
                      );
                  }),
                forget: (slug) =>
                  updateClaims(file, (before) =>
                    Arr.filter(before, (one) => one.slug !== slug),
                  ).pipe(Effect.orDie),
                out: asked.say,
                ask: () => asked.adopting.pipe(Effect.map((yes) => (yes ? "yes" : null))),
                queued: (slug, position) =>
                  waitOn(asked.runId, {
                    on: `its turn for the Helle claim on ${slug}, at ${position} in its queue`,
                    who: "whoever holds it",
                  }),
                ended: () => waitOn(asked.runId, null),
              });
              if (held._tag === "None") {
                return { none: held.why };
              }
              if (held._tag === "Unresolved") {
                return { unresolved: held.why };
              }
              return held.left === undefined
                ? { slugs: held.slugs }
                : { slugs: held.slugs, left: held.left };
            },
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideContext(services),
            // WARNING: a refusal by Helle means this Run cannot take the claim; the author's own failures pass through.
            Effect.mapError((cause: HelleError | E) =>
              cause instanceof HelleError ? new WorkflowError({ reason: cause.message }) : cause,
            ),
          );
          return returned;
        },
        holders: (asked) =>
          Effect.gen(function* () {
            return yield* helleHolders(yield* helleWhere(asked.cwd, asked.deploys));
          }).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideContext(services),
            Effect.mapError((cause) => new WorkflowError({ reason: cause.message })),
          ),
        release: (runId) =>
          Effect.gen(function* () {
            const env = yield* currentEnv.pipe(Effect.orDie);
            const file = claimPath(dir, runId);
            const held = yield* recordedClaims(file);
            if (held.length === 0) {
              return [];
            }
            const creds = yield* credentials({
              home: env.home,
              envFile: env.raw.HELLE_ENV_FILE ?? null,
              url: helleUrlOf(env.raw),
            });
            // WARNING: a claim Helle refuses to give back stays recorded, for a later release to retry.
            const given = new Set<string>();
            for (const one of held) {
              const released = yield* releaseClaim(creds, one.slug).pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.result,
              );
              if (released._tag === "Success") {
                given.add(one.slug);
              }
            }
            yield* updateClaims(file, (now) => Arr.filter(now, (one) => !given.has(one.slug)));
            return Arr.map(
              Arr.filter(held, (one) => !given.has(one.slug)),
              (one) => one.slug,
            );
          }).pipe(
            Effect.provideContext(services),
            Effect.catch(() =>
              recordedClaims(claimPath(dir, runId)).pipe(
                Effect.map((held) => Arr.map(held, (one) => one.slug)),
                Effect.provideContext(services),
              ),
            ),
          ),
        measure: (asked) =>
          under(
            Effect.gen(function* () {
              const own = yield* treeOf(yield* store.run(asked.runId), asked.runId, dir);
              if (!(yield* insideRun(asked.cwd, own))) {
                return yield* new WorkflowError({
                  reason: `"${asked.cwd}" is not inside run ${asked.runId}`,
                });
              }
              const env = yield* currentEnv.pipe(Effect.option);
              const answered = yield* measure({
                stateDir: dir,
                env: Option.isSome(env)
                  ? { ...env.value, userDir: options.userDir ?? env.value.userDir }
                  : null,
                ask: asked,
                evidence: evidenceDir(dir, asked.runId),
                awaiting: controlOf(runRecords, AWAITING, asked.runId),
                stopped: set(STOP, asked.runId),
                untilStopped: untilSet(asked.runId, STOP).pipe(Effect.asVoid),
              }).pipe(Effect.mapError((cause) => new WorkflowError({ reason: cause.why })));
              if (answered !== "stopped") {
                return answered;
              }
              const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance);
              if (Option.isSome(instance)) {
                return yield* Workflow.suspend(instance.value);
              }
              return yield* new WorkflowError({
                reason: "the Measurement did not finish: the Run was stopped while it ran",
              });
            }),
          ),
        integrate: (runId, cwd) =>
          under(
            targetOf(runId, cwd).pipe(
              Effect.flatMap((branch) => integrateDefault(runShell, cwd, branch)),
              Effect.catchTag("TargetUnreadable", (failure) =>
                Effect.succeed({
                  status: "unavailable",
                  branch: "",
                  ref: "",
                  sha: "",
                  files: [],
                  reason: failure.reason,
                  cause: "remote-unavailable",
                } satisfies Integration),
              ),
              Effect.tap((done) => {
                const line = integratedLine(done);
                return line === null ? Effect.void : appendLog(runDir(dir, runId), line);
              }),
              Effect.orDie,
            ),
          ),
        defaultHead: (cwd) =>
          under(runShell("git", ["ls-remote", "origin", "HEAD"], cwd)).pipe(
            Effect.flatMap((said) => {
              const sha = said.code === 0 ? (Str.split(Str.trim(said.stdout), /\s/)[0] ?? "") : "";
              return sha === ""
                ? Effect.fail(
                    new WorkflowError({
                      reason: `origin's default branch could not be read from ${cwd}: ${Str.trim(said.stderr ?? "")}`,
                    }),
                  )
                : Effect.succeed(sha);
            }),
          ),
        nothingToLand: (runId, cwd) =>
          under(
            Effect.gen(function* () {
              const git = (...args: Array<string>) => runShell("git", args, cwd);
              const found = yield* targetMergeBase(cwd, yield* knownTargetOf(runId, cwd));
              if (!found.found) {
                return null;
              }
              const ahead = yield* git("rev-list", "--count", `${found.base}..HEAD`);
              if (ahead.code !== 0 || Str.trim(ahead.stdout) !== "0") {
                return null;
              }
              const status = yield* git("status", "--porcelain");
              if (status.code !== 0 || Str.trim(status.stdout) !== "") {
                return null;
              }
              const why = `nothing to land: no commits over ${pipe(found.base, Str.slice(0, 12))}, where this branch leaves ${found.branch}, and nothing uncommitted`;
              yield* runRecords.put(runId, NOTHING_TO_LAND, `${why}\n`);
              yield* appendLog(runDir(dir, runId), why);
              return why;
            }),
          ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.orDie),
        merge: (asked) =>
          Effect.gen(function* () {
            const mr = yield* mergeRequestOf(asked.runId);
            const id = mr === null ? "" : (mrId(mr) ?? mr);
            const autoCtx = yield* under(
              Effect.gen(function* () {
                const current = yield* store.run(asked.runId);
                if (current === null) {
                  return null;
                }
                const root =
                  current.parent === null
                    ? current
                    : ((yield* store.run(current.parent)) ?? current);
                const claims = yield* store.releaseClaimsByRun(root.run);
                if (claims.length === 0 || !Arr.some(claims, (one) => one.policy === "automatic")) {
                  return null;
                }
                const taskId = current.task ?? root.task;
                const task =
                  taskId == null
                    ? null
                    : yield* readTask(taskId).pipe(Effect.orElseSucceed(() => null));
                const projectId = claims[0]?.project || task?.project?.id || null;
                if (projectId === null) {
                  return null;
                }
                const project = yield* readProject(projectId).pipe(
                  Effect.orElseSucceed(() => null),
                );
                return {
                  projectId,
                  policy: releasePolicyOf(project),
                  taskId,
                  mrs: Arr.map(claims, (one) => one.mr),
                };
              }),
            ).pipe(Effect.orElseSucceed(() => null));
            if (autoCtx !== null && autoCtx.policy !== "automatic") {
              const decisions = yield* store.asked(asked.runId);
              const latestMergeGo = Option.getOrUndefined(
                Arr.findLast(
                  decisions,
                  (one) => one.answer !== null && one.shipping?.action === "merge",
                ),
              );
              if (latestMergeGo?.answerer?.origin === "host") {
                const reason = "Project Release policy changed to manual before merge";
                const now = yield* nowIso;
                const request = `auto-merge:${asked.runId}:${asked.head}:policy-manual`;
                yield* under(
                  logPut(autoCtx.projectId, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_merge",
                      policy: "manual",
                      outcome: "Refused",
                      mr: id,
                      head: asked.head,
                      ...(asked.target !== undefined && { target: asked.target }),
                      mrs: autoCtx.mrs,
                      stack: autoCtx.mrs,
                    },
                    ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    run: asked.runId,
                    why: reason,
                    evidence: [`mr:${id}@${asked.head}`, "policy:manual"],
                    receipt: {
                      request,
                      state: "refused",
                      note: reason,
                      run: asked.runId,
                      ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    },
                  }),
                ).pipe(Effect.ignore({ log: "Unhandled" }));
                return { _tag: "Refused" as const, reason };
              }
            }
            const outcome = yield* land({
              target: asked.target,
              runDir: runDir(dir, asked.runId),
              mr,
              head: asked.head,
              cwd: asked.cwd,
              run: runShell,
            });
            if (outcome._tag === "Merged" && mr !== null) {
              const rawGrant = yield* runRecords.fact(asked.runId, GRANTED_MERGE_GO);
              const granted =
                rawGrant === null
                  ? null
                  : Option.getOrNull(decodeGrantedMergeGoWithBranches(rawGrant));
              const grantedBranch = granted?.branches?.[mr] ?? granted?.branch;
              if (
                granted !== null &&
                granted.head === asked.head &&
                granted.mrs.includes(mr) &&
                (asked.target === undefined || grantedBranch === asked.target)
              ) {
                const ref = mrRefOf(mr);
                const read =
                  ref === null
                    ? null
                    : yield* forgeOf(ref)
                        .readReview(ref, asked.cwd, runShell)
                        .pipe(Effect.orElseSucceed(() => null));
                const approvals =
                  read !== null && read.ok && read.approvers.length > 0
                    ? `approved by ${Arr.join(read.approvers, ", ")}`
                    : "approvals satisfied on the forge";
                const pipeline =
                  read !== null && read.ok
                    ? `pipeline ${read.pipeline.state}`
                    : "pipeline satisfied on the forge";
                const row = yield* store.run(asked.runId);
                const here = (yield* hostInstallation(dir)) ?? undefined;
                const label = mrLabel(mr);
                const request = `merge:${asked.runId}:${mr}:${outcome.sha}`;
                const at = yield* nowIso;
                const task = row?.task ?? undefined;
                const workspace = row?.project ?? undefined;
                const entry = {
                  at,
                  kind: "acted" as const,
                  title: `Merged ${label} into ${grantedBranch}`,
                  grant: "merge_shared" as const,
                  ...(task !== undefined && { task }),
                  run: asked.runId,
                  why: `The forge allowed the merge into ${grantedBranch}: ${approvals}; ${pipeline}`,
                  evidence: [mr, approvals, pipeline],
                  receipt: {
                    request,
                    state: "applied" as const,
                    note: `Merged ${label} into ${grantedBranch} at ${Str.slice(0, 7)(outcome.sha)}`,
                    run: asked.runId,
                    ...(task !== undefined && { task }),
                    sha: outcome.sha,
                    head: asked.head,
                  },
                  ...(here !== undefined && { ran: here }),
                  undo: {
                    label: "Revert the merge",
                    action: {
                      kind: "start" as const,
                      workflow: "revert-merge",
                      inputs: { mr },
                      ...(workspace !== undefined && { workspace }),
                      ...(task !== undefined && { task }),
                    },
                  },
                };
                if (here !== undefined && granted.project.installation === here) {
                  const written = yield* logPut(granted.project.id, request, entry);
                  const landed = yield* readLanding(runDir(dir, asked.runId));
                  if (landed !== null && landed.state === "landed") {
                    yield* writeLanding(runDir(dir, asked.runId), {
                      ...landed,
                      manager: { entry: written.id, at: written.at },
                    });
                  }
                } else if (options.remoteManagerLog !== undefined) {
                  yield* options.remoteManagerLog(granted.project, request, entry);
                }
              }
            }
            if (autoCtx !== null && outcome._tag !== "Transient") {
              const now = yield* nowIso;
              if (outcome._tag === "Merged") {
                const request = `auto-merge:${asked.runId}:${asked.head}`;
                yield* under(
                  logPut(autoCtx.projectId, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_merge",
                      policy: "automatic",
                      outcome: "merged",
                      mr: id,
                      head: asked.head,
                      sha: outcome.sha,
                      ...(asked.target !== undefined && { target: asked.target }),
                      mrs: autoCtx.mrs,
                      stack: autoCtx.mrs,
                    },
                    ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    run: asked.runId,
                    why: "Automatic Release merged the merge request; there is no undo for a merge already made",
                    evidence: [
                      `mr:${id}@${asked.head}`,
                      `sha:${outcome.sha}`,
                      ...(asked.target !== undefined ? [`target:${asked.target}`] : []),
                    ],
                    receipt: {
                      request,
                      state: "applied",
                      note: `merged ${id} at ${outcome.sha}; no undo for a merge already made`,
                      run: asked.runId,
                      ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    },
                  }),
                ).pipe(Effect.ignore({ log: "Unhandled" }));
              } else {
                const detail =
                  outcome._tag === "Refused"
                    ? outcome.reason
                    : outcome._tag === "HeadMoved"
                      ? `head moved to ${outcome.head}`
                      : outcome._tag === "TargetMoved"
                        ? `target moved to ${outcome.target}`
                        : `merged outside this Run by ${outcome.by}`;
                const request = `auto-merge:${asked.runId}:${asked.head}:${outcome._tag}`;
                yield* under(
                  logPut(autoCtx.projectId, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_merge",
                      policy: "automatic",
                      outcome: outcome._tag,
                      mr: id,
                      head: asked.head,
                      ...(asked.target !== undefined && { target: asked.target }),
                      mrs: autoCtx.mrs,
                      stack: autoCtx.mrs,
                    },
                    ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    run: asked.runId,
                    why: `Automatic Release merge did not land: ${detail}`,
                    evidence: [`mr:${id}@${asked.head}`, `outcome:${outcome._tag}`],
                    receipt: {
                      request,
                      state: "refused",
                      note: detail,
                      run: asked.runId,
                      ...(autoCtx.taskId !== null && { task: autoCtx.taskId }),
                    },
                  }),
                ).pipe(Effect.ignore({ log: "Unhandled" }));
              }
            }
            return outcome;
          }).pipe(
            Effect.catchTag("PlatformError", (cause) => Effect.die(cause)),
            Effect.provideContext(services),
          ),
        mergeGoGrant: (asked) =>
          Effect.gen(function* () {
            yield* runRecords.put(asked.runId, GRANTED_MERGE_GO, null);
            const deny = (reason: string) =>
              ({ _tag: "NotGranted", reason }) satisfies MergeGoGrant;
            if (!asked.mergeOnly) {
              return deny("this Run does more than merge");
            }
            if (asked.mrs.length === 0) {
              return deny("no merge requests to merge");
            }
            const starterOf = (
              id: string,
            ): Effect.Effect<
              { readonly installation: string; readonly id: string } | null,
              never,
              FileSystem.FileSystem | RunRecords
            > =>
              Effect.gen(function* () {
                const lines = yield* readAudit(runDir(dir, id)).pipe(
                  Effect.orElseSucceed(() => []),
                );
                const started = Option.getOrUndefined(
                  Arr.findFirst(lines, (line) => line.operation === "start"),
                );
                if (started !== undefined) {
                  return started.actor.project ?? null;
                }
                const row = yield* store.run(id);
                if (row?.parent === null || row?.parent === undefined) {
                  return null;
                }
                const parentLines = yield* readAudit(runDir(dir, row.parent)).pipe(
                  Effect.orElseSucceed(() => []),
                );
                const invoked = Option.getOrUndefined(
                  Arr.findFirst(parentLines, (line) => {
                    if (line.operation !== "invoke") {
                      return false;
                    }
                    const result = decodeInvokeResult(line.result);
                    return Option.isSome(result) && result.value.runId === id;
                  }),
                );
                if (invoked !== undefined) {
                  return invoked.actor.project ?? null;
                }
                return yield* starterOf(row.parent);
              });
            const row = yield* store.run(asked.runId);
            const task = row?.task == null ? null : yield* readTask(row.task);
            const startedBy = yield* starterOf(asked.runId);
            if (startedBy === null) {
              return deny("not started by a Project Manager");
            }
            // WARNING: gate on the Task's current Project so moving a Task out of a Project revokes its old Manager's grant.
            const owner = task === null ? startedBy : (task.project ?? null);
            if (owner === null) {
              return deny("the Task is no longer filed in a Project");
            }
            if (
              task !== null &&
              (owner.installation !== startedBy.installation || owner.id !== startedBy.id)
            ) {
              return deny(
                "the Task was moved to another Project since its Manager started this Run",
              );
            }
            const here = yield* hostInstallation(dir);
            let project: ProjectRecord | null;
            if (here !== null && owner.installation === here) {
              project = yield* readProject(owner.id);
            } else if (options.remoteProject !== undefined) {
              const remote = yield* options.remoteProject(owner);
              if (remote._tag === "Denied") {
                return deny(remote.reason);
              }
              project = remote.project;
            } else {
              return deny("the Manager belongs to another Machine");
            }
            if (project === null || isArchived(project)) {
              return deny("the Manager's Project is unavailable");
            }
            if (grantOf(project, "merge_shared") !== "own") {
              return deny(`${project.name}'s merge_shared grant is set to ask`);
            }
            const def = yield* defaultBase(runShell, asked.cwd);
            if (def === null) {
              return deny("the repository's default branch could not be read");
            }
            let branch = "";
            const branches: Record<string, string> = {};
            for (const mr of asked.mrs) {
              const ref = mrRefOf(mr);
              if (ref === null || ref.project === null) {
                return deny(`${mr} names no repository`);
              }
              const details = yield* forgeOf(ref).details(ref, asked.cwd, runShell);
              if (details._tag !== "Details" || !details.targetBranch) {
                return deny(`the target branch of ${mr} could not be read from the forge`);
              }
              if (details.targetBranch === def) {
                return deny(`${mr} targets the default branch ${def}`);
              }
              if (sharedNamed([project], ref.project, details.targetBranch) === null) {
                return deny(
                  `${mr} targets ${details.targetBranch}, which is not a shared branch of ${project.name}`,
                );
              }
              branch = details.targetBranch;
              branches[mr] = details.targetBranch;
            }
            const encoded = yield* encodeGrantedMergeGoWithBranches({
              project: owner,
              projectName: project.name,
              branch,
              branches,
              mrs: [...asked.mrs],
              head: asked.head,
              at: yield* nowIso,
            }).pipe(Effect.orDie);
            yield* runRecords.put(asked.runId, GRANTED_MERGE_GO, encoded);
            const granted: MergeGoGrant = {
              _tag: "Granted",
              grant: "merge_shared",
              project: owner,
              projectName: project.name,
              branch,
            };
            return granted;
          }).pipe(Effect.provideContext(services), Effect.orDie),
        review: (asked) => reviewRead(asked).pipe(Effect.map(({ standing }) => standing)),
        awaitReview: (asked) =>
          Effect.gen(function* () {
            const controlled = untilSet(asked.runId, HOLD, STOP).pipe(
              Effect.as({ _tag: "Held" } satisfies ReviewStanding),
            );
            const polled = Effect.gen(function* () {
              for (;;) {
                const { mr, ref, read, standing } = yield* reviewRead(asked);
                const wait = reviewWaitOf(mr, read);
                if (standing._tag === "Conflicting" || standing._tag === "FailedCi") {
                  return standing;
                }
                if (asked.whileConflicting === true) {
                  const conflicting =
                    read.ok && read.state === "open" && conflictsWithTarget(read.mergeable);
                  if (!conflicting && standing._tag !== "Unreadable") {
                    return standing;
                  }
                } else {
                  if (standing._tag !== "Waiting" && standing._tag !== "Unreadable") {
                    return standing;
                  }
                  if (wait._tag === "Blocked" && asked.untilBlocked === true) {
                    return standing;
                  }
                }
                yield* waitOn(
                  asked.runId,
                  wait._tag === "Awaiting"
                    ? {
                        ...wait,
                        ...(read.ok &&
                          read.approval !== undefined && {
                            approval: { mr, forge: forgeOfRef(ref), ...read.approval },
                          }),
                      }
                    : { repair: blockedLine(mr, wait.why), cause: wait.cause },
                );
                yield* forgeAgainAfter(
                  options.reviewPoll ??
                    Option.getOrElse(
                      yield* Config.option(Config.Duration("COLLIE_HOST_REVIEW_POLL")).pipe(
                        Effect.orElseSucceed(() => Option.none()),
                      ),
                      () => "5 minutes",
                    ),
                );
              }
            });
            const standing = yield* Effect.raceFirst(controlled, polled);
            yield* waitOn(asked.runId, null);
            return standing;
          }),
        watching: (asked) =>
          Effect.gen(function* () {
            const mr = mrId(asked.target);
            if (mr === null) {
              return yield* new WorkflowError({
                reason: `${asked.target} names no merge request the merge watch can read`,
              });
            }
            yield* store.watch({ run: asked.runId, mr, name: asked.name, cursor: asked.cursor });
            if (asked.asking === true) {
              return;
            }
            const slack = yield* reviewSlackTrouble(
              `${runDir(dir, asked.runId)}/${REVIEW_SLACK}`,
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
            yield* waitOn(asked.runId, {
              on: `${asked.author ?? THE_AUTHOR} to change ${mrLabel(asked.target)}${asked.approved === undefined ? "" : `, approved at ${Str.slice(0, 7)(asked.approved)}`}${slack === undefined ? "" : `. ${slack}`}`,
              who: THE_AUTHOR,
            });
          }),
        startedRound: (asked) =>
          Effect.gen(function* () {
            const mr = mrId(asked.target);
            if (mr === null) {
              return yield* new WorkflowError({
                reason: `${asked.target} names no merge request the merge watch can read`,
              });
            }
            yield* journalWatch({
              _tag: "started",
              at: yield* nowIso,
              mr,
              run: asked.runId,
              name: asked.name,
              head: asked.head,
            });
            yield* runRecords.setControl(
              STARTED_ROUND,
              asked.runId,
              yield* Schema.encodeEffect(BeganRoundJson)({
                name: asked.name,
                head: asked.head,
              }).pipe(Effect.orDie),
            );
          }),
        completedRound: (asked) =>
          Effect.gen(function* () {
            const mr = mrId(asked.target);
            // WARNING: a branch or worktree review starts no watched round, so its save has nothing to complete.
            if (mr === null) {
              return;
            }
            yield* completedRoundAt(asked.runId, mr);
          }),
        discardedRound: (asked) =>
          Effect.gen(function* () {
            const mr = mrId(asked.target);
            const ref = mrRefOf(asked.target);
            if (mr === null || ref === null) {
              return yield* new WorkflowError({
                reason: `${asked.target} names no merge request the merge watch can read`,
              });
            }
            const read = yield* under(forgeOf(ref).details(ref, asked.cwd, runShell));
            yield* journalWatch({
              _tag: "discarded",
              at: yield* nowIso,
              mr,
              run: asked.runId,
              head: asked.head,
              moved: read._tag === "Details" ? (read.head ?? "") : "",
            });
          }),
        mrDescription: (asked) =>
          Effect.gen(function* () {
            const ref = mrRefOf(asked.target);
            if (ref === null) {
              return null;
            }
            const read = yield* under(forgeOf(ref).description(ref, asked.cwd));
            return read.ok ? read.value : null;
          }),
        mrReading: (asked) =>
          Effect.gen(function* () {
            const ref = mrRefOf(asked.target);
            if (ref === null) {
              return yield* new WorkflowError({ reason: `${asked.target} is not a merge request` });
            }
            const panel = yield* reviewForge(forgeOf(ref).details(ref, asked.cwd, runShell));
            if (panel._tag !== "Details") {
              return yield* new WorkflowError({
                reason: `could not read ${mrLabel(asked.target)}: ${panel.reason}`,
              });
            }
            const id = mrId(asked.target);
            if (id !== null && panel.head !== null) {
              yield* Effect.gen(function* () {
                const requests = yield* MergeRequests;
                const existing = (yield* requests.entries).get(id);
                if (existing !== undefined && existing.head !== panel.head) {
                  const now = yield* nowIso;
                  yield* requests.merge(
                    new Map([
                      [
                        id,
                        {
                          ...existing,
                          head: panel.head,
                          author: panel.author,
                          source: panel.sourceBranch,
                          draft: panel.state === "draft",
                          read: now,
                          asked: now,
                        },
                      ],
                    ]),
                  );
                }
              }).pipe(Effect.provideContext(bun));
            }
            const read = readingOf(panel);
            const discussion = asked.replies
              ? yield* reviewForge(forgeOf(ref).readReview(ref, asked.cwd, runShell))
              : null;
            if (discussion !== null && !discussion.ok) {
              return yield* new WorkflowError({ reason: discussion.reason });
            }
            const replies = discussion?.ok
              ? Arr.map(
                  Arr.filter(discussion.comments, (one) => one.kind !== "system"),
                  (one) => ({
                    id: one.id,
                    author: one.author,
                    thread: one.thread,
                    body: one.body,
                    run: collieRunOf(one.body),
                  }),
                )
              : undefined;
            const reading = {
              state: discussion?.ok ? discussion.state : read.state,
              head: discussion?.ok ? discussion.head : read.head,
              author: panel.author,
              pipeline: read.pipeline,
              comments: Arr.map(replies ?? read.comments, (one) => one.id),
            };
            const url = panel.checks?.url;
            const judged =
              read.mergeable === undefined ? reading : { ...reading, mergeable: read.mergeable };
            const shown = url === undefined ? judged : { ...judged, pipelineUrl: url };
            return replies === undefined ? shown : { ...shown, replies };
          }),
        approvedAt: (asked) =>
          Effect.gen(function* () {
            const ref = mrRefOf(asked.target);
            if (ref === null) {
              return yield* new WorkflowError({ reason: `${asked.target} is not a merge request` });
            }
            const forge = forgeOf(ref);
            const me = yield* reviewForge(forge.login(asked.cwd, runShell, ref.project));
            if (me === null) {
              return yield* new WorkflowError({
                reason: `the forge did not say who is logged in to read ${mrLabel(asked.target)}'s approval`,
              });
            }
            const read = yield* reviewForge(
              forge.approvedAt(ref, me, asked.head, asked.cwd, runShell),
            );
            if (!read.ok) {
              return yield* new WorkflowError({
                reason: `could not read ${mrLabel(asked.target)}'s approval: ${read.reason}`,
              });
            }
            return read.value;
          }),
        pinHead: (asked) =>
          Effect.gen(function* () {
            const ref = mrRefOf(asked.target);
            const row = yield* store.run(asked.runId);
            if (ref === null || row === null) {
              return { refused: `${asked.target} is not a merge request of a Run here` };
            }
            const { env } = yield* placing;
            const pinned = yield* pinnedCheckout({
              repo: row.project,
              worktrees: yield* worktreesDirectory(env),
              runId: asked.runId,
              forge: forgeOf(ref).name,
              project: ref.project,
              iid: ref.iid,
              head: asked.head,
              run: runShell,
            });
            if (pinned.refused !== undefined) {
              return { refused: pinned.refused };
            }
            if (pinned.moved !== undefined) {
              const mr = mrId(asked.target);
              if (mr !== null) {
                yield* journalWatch({
                  _tag: "discarded",
                  at: yield* nowIso,
                  mr,
                  run: asked.runId,
                  head: asked.head,
                  moved: pinned.moved,
                });
              }
              return { moved: pinned.moved };
            }
            const launch = yield* decodeStrings(row.options ?? "{}").pipe(
              Effect.orElseSucceed(() => {
                const returned: Record<string, string> = {};
                return returned;
              }),
            );
            const placed = placedOf(row, launch);
            yield* store.place(asked.runId, {
              checkout: encodePlaced({
                ...placed,
                cwd: pinned.cwd,
                branch: null,
                worktree: pinned.worktree,
              }),
              task: null,
            });
            return { cwd: pinned.cwd };
          }).pipe(Effect.provideContext(bun)),
        descends: (asked) =>
          Effect.gen(function* () {
            const ref = mrRefOf(asked.target);
            if (ref === null) {
              return yield* new WorkflowError({ reason: `${asked.target} is not a merge request` });
            }
            const read = yield* reviewForge(
              forgeOf(ref).descends(ref, asked.previous, asked.head, asked.cwd, runShell),
            );
            if (!read.ok) {
              return yield* new WorkflowError({
                reason: `could not read whether ${asked.head} descends from ${asked.previous}: ${read.reason}`,
              });
            }
            return read.value;
          }),
        prerequisites: prerequisitesRead,
        awaitPrerequisites: (asked) =>
          Effect.gen(function* () {
            const controlled = untilSet(asked.runId, HOLD, STOP).pipe(
              Effect.as({ _tag: "Held" } satisfies PrerequisiteStanding),
            );
            const polled = Effect.gen(function* () {
              for (;;) {
                const standing = yield* prerequisitesRead(asked);
                if (standing._tag !== "Waiting") {
                  return standing;
                }
                yield* waitOn(asked.runId, standing);
                yield* forgeAgainAfter(
                  options.reviewPoll ??
                    Option.getOrElse(
                      yield* Config.option(Config.Duration("COLLIE_HOST_REVIEW_POLL")).pipe(
                        Effect.orElseSucceed(() => Option.none()),
                      ),
                      () => "5 minutes",
                    ),
                );
              }
            });
            const standing: PrerequisiteStanding = yield* Effect.raceFirst(controlled, polled);
            yield* waitOn(asked.runId, null);
            return standing;
          }),
        reply: (asked) =>
          Effect.gen(function* () {
            const { mr, ref, read } = yield* readable(asked);
            const comment = Option.getOrUndefined(
              Arr.findFirst(read.comments, (one) => one.id === asked.comment),
            );
            if (comment === undefined) {
              return yield* new WorkflowError({
                reason: `${mr} has no comment ${asked.comment} to reply to`,
              });
            }
            const signature = marker(asked.runId);
            const record = (body: string, at: string) =>
              under(
                recordReply(runDir(dir, asked.runId), {
                  at,
                  mr,
                  comment: comment.url,
                  ...(asked.kind !== undefined && { kind: asked.kind }),
                  body,
                }),
              ).pipe(Effect.orDie);
            if (comment.answered) {
              const others = Arr.filter(read.comments, (one) => one !== comment);
              const posted = Option.getOrUndefined(
                Arr.findFirst(
                  read.comments.slice(read.comments.indexOf(comment) + 1),
                  (one) =>
                    one.author === read.login &&
                    pipe(one.body, Str.includes(signature)) &&
                    (links(one.body, comment.url) ||
                      (comment.thread !== null &&
                        one.thread === comment.thread &&
                        !Arr.some(others, (other) => links(one.body, other.url)))),
                ),
              );
              const recorded = yield* under(readReplies(runDir(dir, asked.runId))).pipe(
                Effect.orDie,
              );
              if (
                posted !== undefined &&
                !Arr.some(recorded, (one) => one.comment === comment.url)
              ) {
                yield* record(posted.body, posted.at);
              }
              return "already" as const;
            }
            const said = redact(asked.body);
            const refused = yield* publicRefusal(said, Effect.succeed(ref.project));
            if (refused !== null) {
              return yield* new WorkflowError({ reason: refused });
            }
            const body = `${said}\n\n${signature}`;
            const replied = yield* under(
              forgeOf(ref).reply(ref, comment, body, asked.cwd, runShell),
            );
            if (!replied.ok) {
              return yield* new WorkflowError({
                reason: `the forge refused the reply to ${comment.url}: ${replied.reason}`,
              });
            }
            yield* record(body, yield* nowIso);
            return "posted" as const;
          }),
        reviewHead: (asked) =>
          Effect.gen(function* () {
            const { read } = yield* readable(asked);
            const carries = yield* under(
              carried({ cwd: asked.cwd, head: read.head, commits: asked.commits, run: runShell }),
            );
            return {
              head: read.head,
              carries,
              open: Arr.map(
                Arr.filter(read.comments, (one) => one.external && !one.answered),
                (one) => one.id,
              ),
            };
          }),
        fastForward: (asked) =>
          Effect.gen(function* () {
            if ((yield* waitingForAgents(asked.runId, asked.cwd)) === "stopped") {
              return yield* new WorkflowError({
                reason: `the checkout at ${asked.cwd} was not read: the Run was stopped while its agent was working there`,
              });
            }
            return yield* under(
              fastForward({
                runDir: runDir(dir, asked.runId),
                cwd: asked.cwd,
                head: asked.head,
                branch: asked.branch,
                createdByCollie: yield* madeByCollie(asked.cwd),
                run: runShell,
              }),
            );
          }).pipe(Effect.orDie),
        readTag: (asked) =>
          Effect.gen(function* () {
            const read = yield* under(
              readTag({
                cwd: asked.cwd,
                tag: asked.tag,
                merged: asked.merged,
                pipeline: asked.pipeline,
                proves: asked.proves,
                ref: yield* recordedRef(asked.runId),
                stage: asked.stage ?? [],
                production: asked.production ?? [],
                run: runShell,
              }),
            );
            if (asked.proves === "staged") {
              yield* under(
                writeStageProof(runDir(dir, asked.runId), {
                  head: asked.merged,
                  tag: asked.tag,
                  proved: read._tag === "Proved" || read._tag === "InProduction",
                  why: "why" in read ? read.why : null,
                }),
              );
            }
            yield* under(
              Effect.gen(function* () {
                const current = yield* store.run(asked.runId);
                if (current === null) {
                  return;
                }
                const root =
                  current.parent === null
                    ? current
                    : ((yield* store.run(current.parent)) ?? current);
                const claims = yield* store.releaseClaimsByRun(root.run);
                if (claims.length === 0 || !Arr.some(claims, (one) => one.policy === "automatic")) {
                  return;
                }
                const taskId = current.task ?? root.task;
                const task =
                  taskId == null
                    ? null
                    : yield* readTask(taskId).pipe(Effect.orElseSucceed(() => null));
                const projectId = claims[0]?.project || task?.project?.id || null;
                if (projectId === null) {
                  return;
                }
                const mrs = Arr.map(claims, (one) => one.mr);
                const now = yield* nowIso;
                if (read._tag === "Proved" || read._tag === "InProduction") {
                  const request = `auto-tag:${asked.runId}:${asked.tag}:${asked.merged}`;
                  yield* logPut(projectId, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_tag",
                      policy: "automatic",
                      outcome: read._tag === "InProduction" ? "in_production" : "proved",
                      tag: asked.tag,
                      merged: asked.merged,
                      mrs,
                      stack: mrs,
                    },
                    ...(taskId !== null && { task: taskId }),
                    run: asked.runId,
                    why: `Automatic Release proved tag ${asked.tag} for ${Str.slice(0, 8)(asked.merged)}; there is no undo for a tag already published`,
                    evidence: [
                      `tag:${asked.tag}`,
                      `merged:${asked.merged}`,
                      `outcome:${read._tag}`,
                    ],
                    receipt: {
                      request,
                      state: "applied",
                      note: `tagged ${asked.tag} at ${Str.slice(0, 8)(asked.merged)}; no undo`,
                      run: asked.runId,
                      ...(taskId !== null && { task: taskId }),
                    },
                  });
                } else {
                  const request = `auto-tag:${asked.runId}:${asked.tag}:${asked.merged}:${read._tag}`;
                  yield* logPut(projectId, request, {
                    at: now,
                    kind: "acted",
                    by: "host",
                    act: {
                      kind: "release_tag",
                      policy: "automatic",
                      outcome: read._tag === "StageFailed" ? "stage_failed" : "unproved",
                      tag: asked.tag,
                      merged: asked.merged,
                      mrs,
                      stack: mrs,
                    },
                    ...(taskId !== null && { task: taskId }),
                    run: asked.runId,
                    why: `Automatic Release tag ${asked.tag} did not prove (${read._tag}): ${read.why}`,
                    evidence: [
                      `tag:${asked.tag}`,
                      `merged:${asked.merged}`,
                      `outcome:${read._tag}`,
                    ],
                    receipt: {
                      request,
                      state: "refused",
                      note: `tag ${asked.tag} ${read._tag}: ${read.why}`,
                      run: asked.runId,
                      ...(taskId !== null && { task: taskId }),
                    },
                  });
                }
              }),
            ).pipe(Effect.ignore({ log: "Unhandled" }));
            return read;
          }),
        readMergeRequest: (asked) => {
          const ref = readMrRef(asked.mr);
          return ref === null
            ? Effect.succeed({
                _tag: "Unreadable",
                why: `${asked.mr} is not a merge request`,
              } satisfies MergeRequestRead)
            : Effect.gen(function* () {
                let read: MergeRequestRead = yield* under(
                  readMergeRequest({ ref, cwd: asked.cwd, run: runShell }),
                );
                if (
                  read._tag === "Read" &&
                  asked.checkout === true &&
                  ref.project !== null &&
                  (yield* under(projectHere(asked.cwd, runShell))) !== ref.project
                ) {
                  const { env } = yield* placing;
                  const found = yield* under(
                    repositoryCheckout({ ...env, cwd: asked.cwd }, `https://${ref.project}`),
                  ).pipe(Effect.orDie);
                  if (found !== null && "path" in found) {
                    read = { ...read, checkout: found.path };
                  }
                }
                const id = mrId(asked.mr);
                const wave =
                  read._tag === "Read" && id !== null ? yield* planWaveOf(id) : undefined;
                return wave === undefined ? read : { ...read, wave };
              });
        },
        readDefaultBranch: (asked) =>
          Effect.gen(function* () {
            const ref = readMrRef(asked.mr);
            const read =
              ref === null
                ? ({ ok: false, reason: `${asked.mr} is not a merge request` } as const)
                : yield* under(forgeOf(ref).defaultBranch(ref, asked.cwd));
            if (!read.ok) {
              return yield* new WorkflowError({
                reason: `${ref?.project ?? asked.mr}'s default branch could not be read: ${read.reason}`,
              });
            }
            return read.value;
          }),
        retargetMergeRequest: (asked) => {
          const ref = readMrRef(asked.mr);
          return ref === null
            ? Effect.succeed({ ok: false, message: `${asked.mr} is not a merge request` })
            : under(retarget({ ...asked, ref, run: runShell }));
        },
        readProduction: (asked) =>
          Effect.gen(function* () {
            const ref = yield* recordedRef(asked.runId);
            if (ref === null) {
              return { _tag: "Unproved", why: unrecorded } satisfies ProductionRead;
            }
            return yield* under(readProduction({ ...asked, ref, run: runShell }));
          }),
        readStage: (asked) =>
          Effect.gen(function* () {
            const ref = yield* recordedRef(asked.runId);
            const read: StageRead =
              ref === null
                ? { _tag: "Failed", why: unrecorded }
                : yield* under(readStage({ ...asked, ref, run: runShell }));
            if (asked.links === true && ref !== null && read._tag === "Staged") {
              yield* linkStage(asked.runId, ref, read.links ?? []);
            }
            yield* under(
              writeStageProof(runDir(dir, asked.runId), {
                head: asked.head,
                tag: null,
                proved: read._tag === "Staged",
                why: "why" in read ? read.why : read._tag === "Moved" ? "stage head moved" : null,
              }),
            );
            return read;
          }),
        readRollback: (asked) =>
          Effect.gen(function* () {
            const ref = yield* recordedRef(asked.runId);
            if (ref === null) {
              return { _tag: "Unshown", why: unrecorded } satisfies RollbackRead;
            }
            return yield* under(readRollback({ ...asked, ref, run: runShell }));
          }),
        takeOverLanding: () =>
          Effect.fail(
            new WorkflowError({
              reason: "Taking a landing over requires the host's workflow registry",
            }),
          ),
        awaitProduction: (asked) =>
          Effect.gen(function* () {
            const short = pipe(asked.sha, Str.slice(0, 8));
            const plays = Arr.map(
              asked.jobs,
              (job) => `\`${job.name}\` at ${job.url ?? asked.url}`,
            );
            const held = asked.slug === undefined ? null : `The claim on \`${asked.slug}\` is held`;
            const play = plays.length > 0 && asked.played !== true ? Arr.join(plays, ", ") : null;
            const playWhy = `Waiting for production: play ${play}. ${held ?? "The Run waits"} until the forge shows production carries \`${short}\`.`;
            const absentWhy = `Waiting for production: the forge lists no production environment for ${asked.url}, so nothing can show production carries \`${short}\`.${play === null ? "" : ` Play ${play}.`} ${held ?? "The Run waits"}.`;
            const awaited = waitOn(asked.runId, {
              on: `production to carry \`${short}\` of ${asked.url}${plays.length === 0 ? "" : `, from ${Arr.join(plays, ", ")}`}${asked.slug === undefined ? "" : `, holding the claim on \`${asked.slug}\``}`,
              who: null,
            });
            let absent = false;
            let shown: string | null = null;
            const show = Effect.suspend(() => {
              const why = absent ? absentWhy : play === null ? null : playWhy;
              if (why === null) {
                shown = null;
                return awaited;
              }
              if (why === shown) {
                return Effect.void;
              }
              shown = why;
              return host.parked(asked.runId, why, absent ? "production-absent" : undefined);
            });
            yield* show;
            const { gitlabHost } = yield* loadDefaults(options.userDir ?? dir).pipe(
              Effect.orElseSucceed(() => ({ gitlabHost: undefined })),
            );
            const controlled = untilSet(asked.runId, HOLD, STOP).pipe(Effect.as(false));
            const carried = Effect.gen(function* () {
              for (;;) {
                const read = yield* productionCarries(asked.cwd, asked.sha, runShell, gitlabHost);
                if (read === "carries") {
                  return true;
                }
                if (read !== "unread") {
                  absent = read === "none";
                }
                yield* show;
                yield* forgeAgainAfter(options.productionPoll ?? "5 minutes");
              }
            });
            const carries = yield* Effect.raceFirst(controlled, carried);
            yield* waitOn(asked.runId, null);
            return carries;
          }).pipe(Effect.provideContext(services)),
        recordedMergeRequest: (runId) => mergeRequestOf(runId).pipe(Effect.orDie),
        sharedTarget: (mr, cwd) =>
          under(
            Effect.gen(function* () {
              const id = mrId(mr);
              const carriers = id === null ? [] : yield* store.onMergeRequest(id);
              return yield* sharedTargetOf(
                store,
                mr,
                cwd,
                Arr.map(carriers, (row) => row.run),
                liveMergesInto,
              );
            }).pipe(Effect.provideService(RunRecords, runRecords)),
          ).pipe(Effect.orDie),
        releasePolicy: (runId) =>
          under(
            Effect.gen(function* () {
              const row = yield* store.run(runId);
              const taskId =
                row?.task ??
                (row?.parent == null ? null : ((yield* store.run(row.parent))?.task ?? null));
              const task =
                taskId == null
                  ? null
                  : yield* readTask(taskId).pipe(Effect.orElseSucceed(() => null));
              const project =
                task?.project == null
                  ? null
                  : yield* readProject(task.project.id).pipe(Effect.orElseSucceed(() => null));
              return releasePolicyOf(project);
            }),
          ).pipe(Effect.orElseSucceed(() => "manual" as const)),
        startedChild: (runId, invocation) =>
          store
            .run(`${runId}.${invocation}`)
            .pipe(Effect.map((row) => (row?.parent === runId ? row.run : null))),
        mergeRequest: (runId, url) =>
          runRecords.put(runId, MERGE_REQUEST, `${url}\n`).pipe(
            Effect.andThen(noteOpened(store, runId, url)),
            Effect.andThen(store.announce),
            Effect.orDie,
            Effect.andThen(
              notify(runId, "mr-opened", url, {
                key: url,
                subject: openedSubject(url),
              }),
            ),
          ),
        post: (asked) =>
          reviewForge(
            fs.readFileString(asked.file).pipe(
              Effect.map(redact),
              Effect.flatMap((body) =>
                Effect.flatMap(loadDefaults(options.userDir ?? dir), (defaults) =>
                  Effect.gen(function* () {
                    const refused = yield* publicRefusal(
                      body,
                      Effect.suspend(() => {
                        const project = parseMrTarget(asked.target)?.project ?? null;
                        return project !== null
                          ? Effect.succeed(project)
                          : Effect.map(
                              forgeHere(asked.cwd, runShell, defaults.gitlabHost),
                              (here) => (here.ok ? here.project : null),
                            );
                      }),
                    );
                    if (refused !== null) {
                      return { ok: false, message: refused };
                    }
                    const posted = yield* postNote(
                      {
                        target: asked.target,
                        cwd: asked.cwd,
                        body,
                        review: { runId: asked.runId, head: asked.head, round: asked.round },
                        gitlabHost: defaults.gitlabHost,
                      },
                      runShell,
                    );
                    const mr = mrId(asked.target);
                    if (mr !== null) {
                      const at = yield* nowIso;
                      if (posted.ok) {
                        yield* journalWatch({
                          _tag: "published",
                          at,
                          mr,
                          run: asked.runId,
                          head: asked.head,
                          round: asked.round,
                        });
                      } else if (posted.superseded !== undefined) {
                        yield* journalWatch({
                          _tag: "discarded",
                          at,
                          mr,
                          run: asked.runId,
                          head: asked.head,
                          moved: posted.superseded,
                        });
                      }
                    }
                    return posted;
                  }),
                ),
              ),
              Effect.orElseSucceed(() => ({
                ok: false,
                message: `there is no ${asked.file} to post`,
              })),
            ),
          ),
        slackTarget: (link, target) =>
          under(
            Effect.gen(function* () {
              const { env } = yield* placing;
              const slack = options.slack ?? slackApi;
              const api = slack(yield* slackUserToken(env, slack));
              return yield* targetFromSlack(link, api, target);
            }),
          ).pipe(Effect.mapError((reason) => new WorkflowError({ reason }))),
        reviewSlack: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = readMrRef(asked.target);
              if (ref?.project == null) {
                return "no Slack message found";
              }
              const forge = forgeOf(ref);
              const details = yield* forge.details(ref, asked.cwd, runShell);
              if (details._tag !== "Details") {
                return `Slack reactions deferred: ${details.reason}`;
              }
              if (!["open", "opened", "draft"].includes(details.state)) {
                return `no Slack reactions: merge request is ${details.state}`;
              }
              const { env } = yield* placing;
              const slack = options.slack ?? slackApi;
              const file = `${runDir(dir, asked.runId)}/${REVIEW_SLACK}`;
              const project = ref.project;
              const created = under(
                Effect.gen(function* () {
                  const branches = yield* forge.fromBranch(
                    project,
                    details.sourceBranch,
                    asked.cwd,
                    runShell,
                  );
                  if (!branches.ok) {
                    return yield* Effect.fail(branches.reason);
                  }
                  const created = Option.getOrUndefined(
                    Arr.findFirst(branches.mrs, (one) => one.iid === ref.iid),
                  )?.created;
                  if (!created || epochMs(created) <= 0) {
                    return yield* Effect.fail(
                      "the forge did not report when this merge request was created",
                    );
                  }
                  return created;
                }),
              );
              return yield* reconcileReviewSlack({
                file,
                url: details.url,
                created,
                permalink: asked.permalink,
                wanted: asked.wanted,
                api: slackUserToken(env, slack).pipe(Effect.map(slack)),
              });
            }),
          ),
        reviewedHead: (asked) =>
          reviewForge(
            Effect.gen(function* () {
              const ref = parseMrTarget(asked.target);
              if (ref === null) {
                return yield* localHead(asked.target, asked.cwd);
              }
              const details = yield* forgeOf(ref).details(ref, asked.cwd, runShell);
              return details._tag === "Details" ? (details.head ?? "") : "";
            }),
          ),
        reviewChanges: (asked) =>
          reviewForge(
            Effect.gen(function* () {
              const ref = parseMrTarget(asked.target);
              if (ref === null) {
                return yield* localChanges(asked.cwd, asked.previous, asked.head, asked.base ?? "");
              }
              const changes = yield* forgeOf(ref).reviewChanges(
                ref,
                asked.previous,
                asked.head,
                asked.cwd,
                runShell,
              );
              if (!changes.ok) {
                return yield* new WorkflowError({ reason: changes.reason });
              }
              return changes.value;
            }),
          ),
        approveReview: (asked) =>
          under(
            Effect.gen(function* () {
              const ref = parseMrTarget(asked.target);
              if (ref === null) {
                return { ok: false, message: `${asked.target} is not a merge request` };
              }
              const marker = `${runDir(dir, asked.runId)}/approval-${asked.attempt}.attempt`;
              const claimed = yield* fs
                .writeFileString(marker, `${asked.target}\n${asked.head}\n`, { flag: "wx" })
                .pipe(
                  Effect.as(true),
                  Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
                  Effect.orDie,
                );
              if (!claimed) {
                return {
                  ok: false,
                  message: `approval outcome is uncertain for ${asked.target} at ${asked.head}: an earlier attempt exists for ${asked.attempt}; approval or dismissal may already have applied; inspect the forge before starting another review`,
                };
              }
              const approved = yield* forgeOf(ref).approve(ref, asked.head, asked.cwd, runShell);
              if (approved.retryable) {
                yield* fs.remove(marker).pipe(Effect.orDie);
                yield* parkReview(approved.message);
              }
              return approved;
            }),
          ),
      });
      let herdSocket = options.herd?.socketPath ?? null;
      let locatedAt = Number.NEGATIVE_INFINITY;
      const hostHerd = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
          herdSocket === null &&
          options.herd?.locate !== undefined &&
          now - locatedAt >= 60_000
        ) {
          locatedAt = now;
          herdSocket = yield* options.herd.locate.pipe(Effect.provideContext(bun));
        }
        return yield* herdOf(herdSocket).pipe(
          Effect.provideContext(bun),
          Effect.orElseSucceed(() => null),
        );
      });
      const checkoutOf = (row: RunRow | null) =>
        Effect.gen(function* () {
          const placed =
            row === null
              ? null
              : placedOf(
                  row,
                  yield* decodeStrings(row.options ?? "{}").pipe(
                    Effect.orElseSucceed(() => {
                      const returned: Record<string, string> = {};
                      return returned;
                    }),
                  ),
                );
          const worktree = placed?.worktree?.path ?? null;
          return { worktree, cwd: worktree ?? placed?.cwd ?? dir };
        });
      const planWaveOf = (id: string) =>
        Effect.gen(function* () {
          const rows = yield* store.runs;
          for (const row of rows) {
            if (row.parent === null) {
              continue;
            }
            const opened = yield* mergeRequestOf(row.run);
            if (opened === null || mrId(opened) !== id) {
              continue;
            }
            const options = yield* decodeStrings(row.options ?? "{}").pipe(
              Effect.orElseSucceed(() => {
                const returned: Record<string, string> = {};
                return returned;
              }),
            );
            const parent = Arr.findFirst(rows, (one) => one.run === row.parent);
            if ((options.repo ?? "") === "" || Option.isNone(parent)) {
              return undefined;
            }
            const given = yield* decodeInput(parent.value.input).pipe(
              Effect.orElseSucceed(() => {
                const returned: Readonly<Record<string, Schema.Json>> = {};
                return returned;
              }),
            );
            const root = (yield* checkoutOf(parent.value)).cwd;
            for (const value of Rec.values(given)) {
              if (!isText(value)) {
                continue;
              }
              const source = yield* classifyWorkSource(value).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (source?.kind !== "plan-dir") {
                continue;
              }
              const plan = yield* planReposOf(source.value, root).pipe(
                Effect.orElseSucceed(() => null),
              );
              const key = changeKey({ path: options.repo!, change: options.change });
              const at =
                plan === null || plan.refusal !== null
                  ? -1
                  : Arr.findFirstIndex(plan.waves, (wave) => wave.includes(key)).pipe(
                      Option.getOrElse(() => -1),
                    );
              return at < 0 ? undefined : { plan: parent.value.run, at };
            }
            return undefined;
          }
          return undefined;
        }).pipe(Effect.provideContext(bun));
      const watched = (runId: string) => {
        const returned: Effect.Effect<Watched> = Effect.gen(function* () {
          const row = yield* store.run(runId);
          const task =
            row?.task == null
              ? null
              : yield* readTask(row.task).pipe(
                  Effect.provideContext(bun),
                  Effect.orElseSucceed(() => null),
                );
          const { worktree, cwd } = yield* checkoutOf(row);
          return {
            runId,
            stateDir: dir,
            runDir: runDir(dir, runId),
            evidenceDir: evidenceDir(dir, runId),
            agentsDir: `${dir}/agents/${runId}`,
            cwd,
            worktree,
            mr: yield* mergeRequestOf(runId),
            asking: Arr.some(yield* store.asked(runId), isUnanswered),
            held: yield* set(HOLD, runId),
            family:
              row === null
                ? Effect.succeed([runId])
                : store.runs.pipe(
                    Effect.flatMap((rows) => familyOf(rows, row)),
                    Effect.provideContext(bun),
                  ),
            dirOf: (id: string) => runDir(dir, id),
            cwdOf: (id: string) =>
              store.run(id).pipe(
                Effect.flatMap(checkoutOf),
                Effect.map((one) => one.cwd),
              ),
            targetOf: oversightTargetOf,
            herd: task?.herd ?? (yield* hostHerd),
          };
        });
        return returned;
      };
      const told = (runId: string, cards: ReadonlyArray<Card>) =>
        Effect.forEach(cards, (card) =>
          card.significance === "try-it"
            ? notify(runId, "slice-ready", card.readiness, { key: card.id })
            : Effect.void,
        );
      const judging = (at: Watched) =>
        Effect.gen(function* () {
          if (options.herd === undefined || at.herd === null) {
            return null;
          }
          const built = yield* evaluationDeps({ ...options.herd, herdKey: at.herd });
          return {
            evaluator: built.evaluator,
            budgetFile: yield* budgetPath(dir, built.herdKey),
            limits: built.limits,
            newId: SecureRandom.SecureRandom.pipe(Effect.flatMap((one) => one.uuidV4())),
            log: (line: string) => said(at, line).pipe(Effect.provideContext(services)),
          } satisfies JudgementDeps;
        }).pipe(Effect.orElseSucceed(() => null));
      const drift: Oversight["Service"]["drift"] = (runId, where, judged) =>
        Effect.gen(function* () {
          const at = yield* watched(runId);
          const deps =
            judged === "none" ? null : yield* judging(at).pipe(Effect.provideContext(bun));
          // WARNING: corrections go through the caller's own agents, never at the finish, where no next work exists.
          const agents = yield* Effect.serviceOption(Agents);
          const atWork =
            Option.isNone(agents) || judged === "finish" ? null : yield* agents.value.atWork(runId);
          const to =
            Option.isNone(agents) || atWork === null
              ? null
              : {
                  agent: atWork,
                  send: (correction: Parameters<Correcting["send"]>[0]) =>
                    agents.value.correct(runId, correction),
                };
          const done = yield* checkDrift(at, where, judged, deps, to).pipe(
            Effect.provideContext(bun),
          );
          // WARNING: the finish stands the cross-run check, writing an unanswered one down as owed.
          if (judged !== "none") {
            yield* standForElection(at, where, judged === "finish", deps).pipe(
              Effect.provideContext(bun),
            );
          }
          for (const constraint of done.sent) {
            yield* notify(runId, "correction-sent", constraint, {
              key: `correction:${constraint}`,
              subject: constraint,
            });
          }
          for (const constraint of done.escalated) {
            yield* notify(runId, "drift-unresolved", constraint, {
              key: `escalated:${constraint}`,
              subject: constraint,
            });
          }
        }).pipe(Effect.ignore({ log: "Unhandled" }));
      const oversight = Oversight.of({
        card: (runId, what) =>
          watched(runId).pipe(
            Effect.flatMap((at) => under(writeCard(at, what))),
            Effect.flatMap((card) => told(runId, [card])),
            Effect.ignore({ log: "Unhandled" }),
          ),
        checkpoints: (runId, step) =>
          watched(runId).pipe(
            Effect.flatMap((at) => under(cardCheckpoints(at, step))),
            Effect.flatMap((cards) => told(runId, cards)),
            Effect.ignore({ log: "Unhandled" }),
          ),
        drift,
        finish: (runId) =>
          Effect.gen(function* () {
            const at = yield* watched(runId);
            // WARNING: bounded, or a hung approved command holds the Run's ending forever.
            yield* Effect.forEach(
              yield* under(grantedToRun(at)),
              (name) =>
                Effect.gen(function* () {
                  const outcome = yield* check(
                    { runId, name, cwd: at.cwd },
                    { pass: "finish" },
                  ).pipe(
                    Effect.map((one) => `${one.result} (exit ${one.exit})`),
                    Effect.catch((cause) => Effect.succeed(`refused — ${cause.reason}`)),
                    Effect.timeoutOption(Duration.minutes(10)),
                  );
                  yield* under(
                    said(
                      at,
                      `verification ${name}: ${Option.getOrElse(outcome, () => "gave up after 10 minutes")}`,
                    ),
                  );
                }),
              { discard: true },
            );
            yield* drift(runId, "finish", "finish");
            const settled = yield* watched(runId);
            const proposed = yield* settleAtFinish(settled).pipe(Effect.provideContext(bun));
            if (proposed !== null) {
              yield* notify(runId, "proposal-pending", `a follow-up for what is still blocking`, {
                key: proposed,
              });
            }
            const card = yield* under(
              writeCard(settled, { kind: "final", step: "finish", claims: [] }),
            );
            yield* told(runId, [card]);
            // WARNING: at the finish only, the last moment an owed cross-run check can be reported.
            if (card.cross_run === "pending") {
              yield* notify(runId, "drift-unresolved", "cross_run_pending", { key: "cross_run" });
            }
          }).pipe(Effect.ignore({ log: "Unhandled" })),
      });
      const relied: Reliance["Service"]["relied"] = (runId, command) =>
        under(
          Effect.gen(function* () {
            const own = yield* treeOf(yield* store.run(runId), runId, dir);
            const executable = yield* resolveExecutable(command.executable, command.cwd);
            if (executable === null) {
              return null;
            }
            for (const spec of yield* approvedOf(dir, runId)) {
              if (!ranCommand({ ...command, executable }, yield* commandOf(own, spec))) {
                continue;
              }
              const found = yield* recordFor(evidenceDir(dir, runId), own, spec, hostStarted);
              yield* appendLog(
                runDir(dir, runId),
                found.record === null
                  ? `check: ${spec.name} not answered: ${missSaid(found.miss)}`
                  : `check: ${spec.name} answered by verification ${found.record.id}`,
              ).pipe(Effect.orDie);
              return { check: spec.name, ...found };
            }
            return null;
          }),
        ).pipe(Effect.orElseSucceed(() => null));
      const missed: Reuse = { record: null, miss: { reason: "none" } };
      const recorded: Reliance["Service"]["recorded"] = (runId, command) =>
        under(
          Effect.gen(function* () {
            const executable = yield* resolveExecutable(command.executable, command.cwd);
            if (executable === null) {
              return missed;
            }
            const found = yield* recordedFor(
              evidenceDir(dir, runId),
              { ...command, executable },
              hostStarted,
            );
            yield* appendLog(
              runDir(dir, runId),
              found.record === null
                ? `verify: ${command.name} runs: ${missSaid(found.miss)}`
                : `verify: ${command.name} answered by verification ${found.record.id}`,
            ).pipe(Effect.orDie);
            return found;
          }),
        ).pipe(Effect.orElseSucceed(() => missed));
      return Context.make(Host, host).pipe(
        Context.add(HasLeftStep, (runId, key) =>
          readStepLines(runDir(dir, runId)).pipe(
            Effect.map(Arr.some((line) => line.kind === "leave" && line.key === key)),
            Effect.provideService(RunRecords, runRecords),
          ),
        ),
        Context.add(Notifier, Notifier.of({ notify })),
        Context.add(Oversight, oversight),
        Context.add(Reliance, Reliance.of({ relied, recorded })),
      );
    }),
  );

export type Toast = (
  title: string,
  body: string,
  sound: Sound,
  runId: string,
) => Effect.Effect<void>;

export interface Herd {
  readonly socketPath: string | null;
  readonly pluginRoot: string;
  readonly locate?: Effect.Effect<string | null, never, PlatformServices>;
}

export const untilStopped = (registration: Registration, executionId: string) =>
  WorkflowEngine.WorkflowEngine.pipe(
    Effect.flatMap((engine) =>
      untilExecution(engine.poll(registration.workflow, executionId), Option.isSome, WAKE_INTERVAL),
    ),
    Effect.asVoid,
  );

// WARNING: the field's name is the author's; read it by strategy, never by name.
export const pointedAt: (
  generation: Pick<Generation, "hints">,
  input: Readonly<Record<string, Schema.Json>>,
) => string | null = (generation, input) => {
  const field = Option.getOrUndefined(
    Arr.findFirst(Rec.toEntries(generation.hints), ([, hint]) => hint === "diff-target"),
  )?.[0];
  const value = field === undefined ? undefined : input[field];
  return isText(value) && value !== "" ? value : null;
};

export const noteOpened = (store: StoreApi, runId: string, url: string) => {
  const mr = mrId(url);
  return mr === null ? Effect.void : store.noteMergeRequest(runId, mr);
};

// WARNING: the reviewed head reaches a Release by the invoke's own field, never as a drawn argument.
export const HEAD = "head";

export const fieldWith = (
  hints: Readonly<Record<string, InputStrategy>>,
  strategy: InputStrategy,
) =>
  Option.getOrUndefined(Arr.findFirst(Rec.toEntries(hints), ([, hint]) => hint === strategy))?.[0];

export const REVIEWED = "reviewed";

export const decodeInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

export const decodeStrings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const authorityOf: (
  worktree: WorktreeRecord | null,
  started: Started | undefined,
  repository: string,
) => RunAuthority = (worktree, started, repository) => ({
  created:
    worktree?.created_branch === true && worktree.created_on !== null
      ? [
          {
            branch: worktree.branch,
            checkout: worktree.path,
            repository,
            origin: worktree.created_on,
          },
        ]
      : [],
  roaming: worktree !== null && worktree.branch === "",
  started: started ?? null,
});

const createdIn = (rows: ReadonlyArray<RunRow>, branch: string) =>
  Arr.filter(
    Arr.flatMap(
      rows,
      (row) =>
        authorityOf(
          Option.getOrUndefined(decodePlaced(row.checkout ?? ""))?.worktree ?? null,
          undefined,
          row.project,
        ).created,
    ),
    (made) => made.branch === branch,
  );

const taskAuthority = (
  store: StoreApi,
  own: RunAuthority,
  task: string | null,
  branch: string | null,
) =>
  own.created.length > 0 || own.roaming || task === null || branch === null
    ? Effect.succeed(own)
    : Effect.map(store.inTask(task), (runs) => ({ ...own, created: createdIn(runs, branch) }));

export const unplaced = (row: RunRow) => row.checkout === null && row.placing !== null;

export const treeOf = Effect.fn("Engine.treeOf")(function* (
  row: RunRow | null,
  runId: string,
  dir: string,
) {
  const placed =
    row === null
      ? null
      : placedOf(
          row,
          yield* decodeStrings(row.options ?? "{}").pipe(
            Effect.orElseSucceed(() => {
              const returned: Record<string, string> = {};
              return returned;
            }),
          ),
        );
  return { id: runId, cwd: placed?.cwd ?? dir, worktree: placed?.worktree?.path ?? null };
});

export const workingPlace: (row: RunRow) => Placed = (row) => {
  if (!unplaced(row)) {
    return placedOf(row, {});
  }
  const receipt = Option.getOrUndefined(decodePlacing(row.placing ?? ""));
  return receipt?.checkout?.placed ?? { ...placedOf(row, {}), cwd: receipt?.from ?? row.project };
};

export const optionsNow = (dir: string, runId: string, options: Readonly<Record<string, string>>) =>
  readIntent(runDir(dir, runId)).pipe(
    Effect.map((intent) => withOutcome(options, intent)),
    Effect.orElseSucceed(() => options),
  );

interface ReviewedMr {
  readonly mr: {
    readonly state: string;
    readonly head: string;
    readonly author: string;
    readonly sourceBranch: string;
  };
  readonly me: string | null;
}

export const syncedReview = Effect.fn("Engine.syncedReview")(function* (
  target: string,
  cwd: string,
) {
  const id = yield* mrIdIn(target, cwd, runShell);
  if (id === null) {
    return null;
  }
  const requests = yield* MergeRequests;
  const entry = (yield* requests.entries).get(id);
  const login = yield* requests.login(Str.split(id, "/")[0] ?? "");
  if (entry?.read === undefined || entry.author === undefined || login === null) {
    return null;
  }
  return {
    mr: {
      state: entry.draft === true ? "draft" : (entry.state ?? "open"),
      head: entry.head ?? "",
      author: entry.author,
      sourceBranch: entry.source ?? "",
    },
    me: login.login,
  } satisfies ReviewedMr;
});

export const reviewFacts = <R>(
  store: StoreApi,
  dir: string,
  runId: string,
  target: string,
  said: (
    ref: NonNullable<ReturnType<typeof readMrRef>>,
    cwd: string,
  ) => Effect.Effect<ReviewedMr | null, never, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const row = yield* store.run(runId);
    const ref = readMrRef(target);
    const missing = {
      owned: false,
      head: "",
      reviewed: "",
      lineage: Arr.empty<string>(),
      following: false,
    };
    if (row === null || ref === null) {
      return missing;
    }
    const read = yield* said(ref, placedOf(row, {}).cwd);
    if (read === null || !["open", "opened", "draft"].includes(read.mr.state)) {
      return missing;
    }
    const { mr, me } = read;
    const runs = yield* store.runs;
    const tasks = new Map(
      Arr.map(
        yield* listTasks.pipe(Effect.orElseSucceed(() => [])),
        (one) => [one.id, one] as const,
      ),
    );
    const taskIds = new Set(row.task === null ? [] : [row.task]);
    let ownsBranch = false;
    for (const candidate of runs) {
      const task = candidate.task === null ? undefined : tasks.get(candidate.task);
      if (candidate.project !== row.project || task === undefined || !isOpen(task)) {
        continue;
      }
      const at = placedOf(candidate, {});
      if (at.branch === mr.sourceBranch && at.branch !== null) {
        ownsBranch = true;
        taskIds.add(task.id);
      }
    }
    return {
      owned: me !== null && (mr.author === me || ownsBranch),
      head: mr.head,
      reviewed: yield* fs
        .readFileString(`${runDir(dir, runId)}/review-head`)
        .pipe(Effect.orElseSucceed(() => "")),
      lineage: Arr.map(
        Arr.filter(runs, (one) => one.task !== null && taskIds.has(one.task)),
        (one) => one.run,
      ),
      following: Arr.some(yield* store.watches([mrId(target)!]), (one) => one.run === runId),
    };
  });

// WARNING: core answers a terminal.list with no deadline of its own, so a silent socket must not hold the wait.
const AGENT_LIST_BUDGET = 10_000;

const workingIn = (entry: AgentEntry, alive: ReadonlyArray<AgentInfo>, cwd: string) => {
  const at = Option.getOrUndefined(
    Arr.findFirst(
      alive,
      (one) =>
        one.terminalId === entry.incarnation?.terminalId ||
        one.paneId === entry.paneId ||
        one.name === entry.agent,
    ),
  );
  return (
    at !== undefined &&
    (at.status === "working" || at.status === "blocked") &&
    (at.cwd === cwd || at.foregroundCwd === cwd)
  );
};

export const placedOf: (row: RunRow, options: Readonly<Record<string, string>>) => Placed = (
  row,
  options,
) =>
  Option.getOrElse(decodePlaced(row.checkout ?? ""), () => ({
    cwd: Option.getOrElse(
      Option.filter(Option.fromNullishOr(options.workspace), Str.startsWith("/")),
      () => row.project,
    ),
    branch: null,
    workspace: null,
    worktree: null,
  }));

export interface Generation {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly entry: string;
  readonly fields: InputFields;
  readonly hints: Readonly<Record<string, InputStrategy>>;
  readonly fixedOutcome: string | null;
  readonly checkout: CheckoutKind;
  readonly closes?: "reported";
  readonly shipsOnStart?: "merge_default" | "release" | "stage";
  readonly follows?: string;
  readonly slices?: true;
  readonly releaseSet?: string;
  readonly source: string;
  readonly metadata: Schema.Json;
  readonly connections?: Sdk.WorkflowConnections;
  readonly offers: ReadonlyArray<Declared>;
  readonly agents: WorkflowAgentPreferences | undefined;
  readonly registration: Registration;
}

export const decodeOptions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RecordedSolution)),
);

export const askedQuestions = (rows: ReadonlyArray<DecisionRow>, audit: ReadonlyArray<AuditLine>) =>
  Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const actor =
        row.answerer ??
        Option.getOrUndefined(
          Arr.findFirst(
            audit,
            (line) => line.operation === "answer" && line.request === row.request,
          ),
        )?.actor;
      const asked = {
        name: row.decision,
        answer: row.answer,
        superseded: row.superseded,
        options: yield* decodeOptions(row.options).pipe(
          Effect.orElseSucceed(() => {
            const returned: ReadonlyArray<Solution> = [];
            return returned;
          }),
        ),
      };
      if (actor === undefined) {
        return asked;
      }
      const { requestId: _, schedule: __, ...by } = actor;
      return { ...asked, by };
    }),
  );

export const descendantsOf: (
  rows: ReadonlyArray<RunRow>,
  runId: string,
) => ReadonlyArray<string> = (rows, runId) => {
  const children = Arr.map(
    Arr.filter(rows, (row) => row.parent === runId && row.request === row.run),
    (row) => row.run,
  );
  return Arr.flatMap(children, (child) => [child, ...descendantsOf(rows, child)]);
};

export const lineageOf: (
  rows: ReadonlyArray<{ readonly decision: string; readonly revises: string | null }>,
  name: string,
) => ReadonlyArray<string> = (rows, name) => {
  const line: Array<string> = [];
  let at: string | null = name;
  while (at !== null && !Arr.contains(line, at)) {
    const current: string = at;
    line.push(current);
    const row = Option.getOrUndefined(Arr.findFirst(rows, (one) => one.decision === current));
    at = row?.revises ?? null;
  }
  return Arr.reverse(line);
};
