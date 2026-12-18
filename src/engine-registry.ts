import { syncerClock } from "./costs";
import { ShippingGo } from "./shipping";
import { Artefacts } from "./artefacts";
import { hostInstallation, listProjects } from "./project";
import { NarrativeReport } from "./narrative-model";
import * as Struct from "effect/Struct";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { speaksForHuman } from "./proposals";
import type { Asker } from "./proposals";
import { actorOf, readAudit, recordAudit, whoActed } from "./audit";
import type { ScheduledBy } from "./audit";
import { LinkDelivery, readLinkDeliveries } from "./run-links";
import type { Scope } from "effect";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  PubSub,
  RcMap,
  Schema,
  Semaphore,
  Stream,
  Tracer,
  flow,
  Result,
} from "effect";
import type { Types } from "effect";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ChildProcessSpawner } from "effect/process";
import type { ConfigError } from "effect/Config";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as DurableDeferred from "effect/workflow/DurableDeferred";
import type * as AgentsSdk from "./agents";
import { HOLD, STOP } from "./controls";
import { Agents } from "./agents";
import type * as Sdk from "./sdk";
import { consumedCard } from "./recovery";
import type { ConsumedCard } from "./recovery";
import {
  Children,
  Host,
  RESERVED_INPUTS,
  WORK_DOMAINS,
  AgentScopes,
  Run,
  WorkflowError,
  describeMetadata,
  isWorkDomain,
  jsonSchemaFor,
} from "./sdk";
import type {
  ChildAsk,
  ChildRun,
  ChildrenApi,
  ActionFacts,
  InputField,
  InputFields,
  HostWorkflow,
  Registration,
  WorkflowEntry,
} from "./sdk";
import { FALLBACK_DEFAULTS, gitlabHostOf, loadDefaults, readConfig } from "./config";
import { controlDir, unlistedServers } from "./compaction";
import { externalSubmits } from "./compactors";
import { foldPreferences, preferencesFromOptions, resolveChoice } from "./harness";
import type { MachineCatalogue } from "./harness-choice";
import { encodeSubagents, readSubagents } from "./subagents";
import { currentEnv } from "./env";
import { readMeasurements } from "./measurement";
import { finalMeasurementLine } from "./measurement-model";
import type { Measurement } from "./measurement-model";
import { PROJECTS_ROOT_OPTION } from "./projects";
import { currentPid, signalProcess } from "./lock";
import { EXCLUSIVE_STRATEGIES } from "./strategies";
import type { RunsAsked } from "./run-list";
import { MetricSchema, metricsOf, readMetrics, recoveriesIn } from "./metrics";
import { ForgeHttp } from "./forge/http";
import { followRequest } from "./follow-through";
import { EngineTouches, engineTouchesLayer, touching } from "./engine-touches";
import { LandingSchema, readLanding, takeOver } from "./landing";
import { NOTHING_TO_LAND } from "./standing";
import { AwaitingSchema } from "./awaiting";
import { Woke } from "./mr-watch-model";
import {
  fetchStartBranch,
  whatItSaid,
  forgeHere,
  forgeOfProject,
  mrIdIn,
  projectFromRemote,
  shell as runShell,
} from "./mr";
import { reportOf } from "./report";
import type { Recorded } from "./report";
import { outcomeRecordsOf } from "./outcomes";
import type { OutcomeRecords } from "./outcomes";
import { Park, parkOf, parkWithRecovery, recoveryLine } from "./park-cause";
import type { Metrics, Solution, Answered, Controlled } from "./board-model";
import {
  forgeOfRef,
  mrId,
  mrSet,
  mrsNamedIn,
  mrLabel,
  mrRefsIn,
  parseMrTarget,
  readMrRef,
  readMrUrl,
  RecordedSolution,
  recommendedFirst,
} from "./board-model";
import { readMrStates } from "./merges";
import { ontoOf, planRunOf, workSourceOf } from "./strategies";
import { forgeTargetOf } from "./target-branch";
import type { TargetUnreadable } from "./target-branch";
import { Notifier } from "./notify";
import { MERGE_REQUEST, said } from "./oversight";
import { humanSubmits, machineHerd } from "./steering";
import { hostDatabase } from "./records";
import type { Records } from "./records";
import { onSyncedRevisions } from "./module-revisions";
import { readAhead, RunRecords, runOfDir } from "./run-records";
import type { ControlRow, RunRecordsApi } from "./run-records";
import { recordFeatures } from "./run-features";
import type { Steered } from "./delivery-queue";
import { finishedOnRecord } from "./cards";
import { reason } from "./naming";
import { freshTaskLabel } from "./tasknames";
import { attachmentRefusal, attachmentsDir, copyInto, listAttachments } from "./attachments";
import { fromWorkSource, propagate, readIntent, seedIntent, writeIntent } from "./intent";
import type { IntentSeed } from "./intent";
import { latest, readDispositions } from "./disposition";
import { canonical } from "./canonical";
import { isRecord } from "./schema";
import {
  changingFindings,
  chooseFindings,
  findingGoal,
  finishSelection,
  findingsWithStatus,
  OPEN_FINDINGS,
  materializeFindings,
} from "./finding-status";
import type { Selection } from "./finding-status";
import { changeKey, changeOfKey, isSingleRepo, planIssuesIn, planReposOf } from "./plan";
import { SELF, argumentsWithout, inputsFor, offersFrom } from "./offers";
import type { Offer } from "./offers";
import { isOutcome, REQUESTABLE } from "./outcome";
import { Foreground } from "./foreground";
import { HeldRecords, StoreWrites } from "./store-writes";
import type { Named } from "./store-writes";
import { Store, isSetAside, isSuperseded, isUnanswered, sameRow, supersededReason } from "./store";
import type {
  Superseded,
  Admission,
  DecisionRow,
  HistoryScope,
  ReleaseClaimRow,
  RunRow,
  StillArchived,
} from "./store";
import { HostRefused, RequestConflict, RequestedBy, RunReport, namedOption } from "./board-model";
import type { Disposition } from "./board-model";
import { TASK_INPUT, branchFor, checkoutFor, repositoryName, workOf } from "./worktree";
import type { BranchAsk } from "./worktree";
import { Herdr } from "./herdr";
import type { PluginEnv } from "./env";
import { connectionOnMachine } from "./connections";
import { recordHostConnectionNews } from "./environment-news";
import { ConnectionRows } from "./connection-rows";
import { Branches } from "./branches";
import { slackMessageRef } from "./slack";
import { ConnectionId } from "./connection-model";
import type { ConnectionReading } from "./connection-model";
import type { Started } from "./automode";
import { WorktreeRecordSchema } from "./run";
import { isQueued, newTask, readTask, taskOfWorkspace, withTaskLock, writeTask } from "./task";
import { appendEvent, pinRun } from "./task-context";
import type { TaskRecord } from "./task";
import { sharingProjectOf } from "./shared-branches";
import { peersOf } from "./peers";
import { nowIso, epochMs } from "./time";
import {
  pauseBefore,
  clearReachedPause,
  stepTarget,
  leaveStepNote,
  readStepNote,
  readStepSteering,
  StepNote as SteeringNote,
} from "./step-steering";
import { launchesOf, launchesOfAgents, readLaunches } from "./launches";
import type { Launched } from "./launches";
import { steerTarget } from "./steer-target";
import { CurrentStep, readStepLines } from "./steps";
import { classifyGivenSet, classifyGivenTarget, classifyWorkSource, defaultBase } from "./inputs";
import type { PlatformServices } from "./platform";
import { markRefused, updateApproved } from "./verify-spec";
import type { VerifySpec } from "./verify-spec";
import { insideRun } from "./verify";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import { stringifyJson } from "./json";
import { untilExecution } from "./syncers/executions";
import {
  RunStatus,
  TERMINAL,
  WAKE_INTERVAL,
  WAKE_TRIES,
  asJsonText,
  clearGenerations,
  declaredByModule,
  decodePlacing,
  directoryOf,
  encodePlaced,
  encodePlacing,
  entriesOf,
  entryCauses,
  heldAtEntry,
  isJson,
  isJsonObject,
  isText,
  isWorkflowError,
  pollStatus,
  readStagedEntry,
  releaseEntry,
  runDir,
  sourceTree,
  stageFiles,
  terminalStatus,
  waitForEntry,
} from "./engine-sdk";
import type { Cut, EntryError, Placed, Placing, PlacingJson } from "./engine-sdk";
import {
  AWAITED,
  AWAITING,
  Executions,
  HAND_OVER_TIMEOUT,
  HEAD,
  PARKED,
  PARK_CAUSE,
  PARK_INFO,
  REVIEWED,
  SYNCED_RECOVERY,
  TARGET_BRANCH,
  UNSPECIFIED,
  USAGE,
  UsageWaitJson,
  UsageWaitSchema,
  approvedAt,
  approvedOf,
  askedQuestions,
  checkoutRefusedFile,
  chosenTarget,
  claimPath,
  decodeAskedAttachments,
  decodeAwaiting,
  decodeInput,
  decodeOptions,
  decodeRecovery,
  decodeStrings,
  descendantsOf,
  encodeRecovery,
  evidenceDir,
  fieldWith,
  freezeApproved,
  keepTarget,
  keptMergesInto,
  lineageIn,
  lineageOf,
  liveMergesInto,
  noteOpened,
  noteStep,
  optionsNow,
  parkCauseOf,
  parkInfoOf,
  placedOf,
  pointedAt,
  recordedClaims,
  recordedMergeRequest,
  recoveryFor,
  refusedCheckout,
  reviewFacts,
  sharedTargetOf,
  startOf,
  syncedReview,
  targetBranchOf,
  treeOf,
  unplaced,
  untilStopped,
  updateClaims,
  workingPlace,
} from "./engine-host";
import type { Generation } from "./engine-host";

export const REFUSED_INPUT = "invalid_input";

export const NEEDS_INPUT = "needs_input";

export const inputConnectionForges = (
  hints: Readonly<Record<string, string>>,
  input: Readonly<Record<string, Schema.Json>>,
  gitlabHost?: string,
) => {
  const diffFields: ReadonlyArray<string> = Arr.flatMap(Rec.toEntries(hints), ([field, strategy]) =>
    strategy === "diff-target" ? [field] : [],
  );
  const forges = new Set<"gitlab" | "github">(
    Arr.flatMap(diffFields, (field) => {
      const target = input[field];
      if (!isText(target)) {
        return [];
      }
      const single = parseMrTarget(target);
      if (single !== null) {
        return [forgeOfRef(single)];
      }
      const multi = mrSet(target);
      if (multi === null || "unresolved" in multi) {
        return [];
      }
      return Arr.flatMap(multi.mrs, (one) => {
        const ref = parseMrTarget(one.target);
        return ref === null ? [] : [forgeOfRef(ref)];
      });
    }),
  );
  if (forges.size === 0) {
    const repoFields: ReadonlyArray<string> = Arr.flatMap(
      Rec.toEntries(hints),
      ([field, strategy]) => (strategy === "repository" ? [field] : []),
    );
    const repo = Arr.findFirst(
      repoFields,
      (field) => isText(input[field]) && projectFromRemote(input[field]) !== null,
    );
    if (Option.isSome(repo)) {
      const value = input[repo.value];
      const project = isText(value) ? projectFromRemote(value) : null;
      const detected = project === null ? null : forgeOfProject(project, gitlabHost);
      if (detected?.ok) {
        forges.add(detected.forge.name);
      }
    }
  }
  return forges;
};

export const resolveConnectionIds = (
  ids: ReadonlyArray<string>,
  forges: ReadonlySet<"gitlab" | "github">,
) => {
  const wantGitlab = forges.has("gitlab");
  const wantGithub = forges.has("github");
  const valid: ReadonlyArray<ConnectionId> = Arr.filter(ids, Schema.is(ConnectionId));
  const resolved: ReadonlyArray<ConnectionId> = [
    ...new Set<ConnectionId>(
      Arr.flatMap(valid, (id) => {
        if (id === "gitlab") {
          const picked: ReadonlyArray<ConnectionId> =
            wantGitlab && wantGithub
              ? ["gitlab", "github"]
              : wantGithub && !wantGitlab
                ? ["github"]
                : ["gitlab"];
          return picked;
        }
        if (id === "github" && wantGitlab && !wantGithub && Arr.contains(ids, "gitlab")) {
          const empty: ReadonlyArray<ConnectionId> = [];
          return empty;
        }
        const single: ReadonlyArray<ConnectionId> = [id];
        return single;
      }),
    ),
  ];
  return resolved;
};

// WARNING: a placement may have changed things outside Collie, which nothing here can prove either way.
class PlacementUncertain extends Schema.TaggedError<
  PlacementUncertain,
  { readonly brand: unique symbol }
>()("PlacementUncertain", {
  reason: Schema.String,
}) {}

export function engineLayer(options: {
  readonly dir: string;
  readonly messagePoll?: Duration.Input | undefined;
  readonly terminationTimeout?: Duration.Input | undefined;
  readonly writer?: Context.Context<SqlClient.SqlClient | Reactivity.Reactivity> | undefined;
}) {
  // WARNING: engine tables and Collie's rows share one connection in one file.
  const sql =
    options.writer === undefined
      ? hostDatabase(options.dir).pipe(Layer.orDie, Layer.provideMerge(Reactivity.layer))
      : Layer.succeedContext(options.writer);
  const shardingConfig = {
    // WARNING: a stopped host lets a running workflow finish its step rather than killing it.
    preemptiveShutdown: false,
    // WARNING: infinite, so a missing module waits for repair instead of failing its messages after a minute.
    entityRegistrationTimeout: Duration.infinity,
    // WARNING: one shard: each is a lock row held by the one runner.
    shardsPerGroup: 1,
  };
  const polled =
    options.messagePoll === undefined
      ? shardingConfig
      : { ...shardingConfig, entityMessagePollInterval: options.messagePoll };
  const bounded =
    options.terminationTimeout === undefined
      ? polled
      : { ...polled, entityTerminationTimeout: options.terminationTimeout };
  // WARNING: built when a host builds it, never on import; client commands must not pay for the cluster.
  const engine = Layer.unwrap(
    Effect.promise(() =>
      Promise.all([
        import("effect/cluster/Sharding"),
        import("effect/cluster/Runners"),
        import("effect/cluster/RunnerHealth"),
        import("effect/cluster/ShardingConfig"),
        import("effect/cluster/MessageStorage"),
        import("effect/cluster/SqlMessageStorage"),
        import("effect/cluster/SqlRunnerStorage"),
        import("effect/cluster/ClusterWorkflowEngine"),
      ]),
    ).pipe(
      Effect.map(
        ([
          Sharding,
          Runners,
          RunnerHealth,
          ShardingConfig,
          MessageStorage,
          SqlMessageStorage,
          SqlRunnerStorage,
          ClusterWorkflowEngine,
        ]) => {
          const storage = Layer.effect(MessageStorage.MessageStorage)(
            Effect.gen(function* () {
              const inner = yield* MessageStorage.MessageStorage;
              const db = yield* SqlClient.SqlClient;
              yield* db`
                CREATE INDEX IF NOT EXISTS cluster_messages_wake_idx
                ON cluster_messages (shard_id, entity_type, entity_id, deliver_at)
                WHERE processed = 0
              `.pipe(Effect.orDie);
              yield* db`
                CREATE INDEX IF NOT EXISTS cluster_messages_entity_id_idx
                ON cluster_messages (entity_id, processed)
              `.pipe(Effect.orDie);
              return touching(inner, db, yield* EngineTouches);
            }),
          ).pipe(Layer.provide(SqlMessageStorage.layer));
          const cluster = Sharding.layer.pipe(
            Layer.provideMerge(Runners.layerNoop),
            Layer.provideMerge(storage),
            Layer.provide([Layer.orDie(SqlRunnerStorage.layer), RunnerHealth.layerNoop]),
            Layer.provide(ShardingConfig.layerFromEnv(bounded)),
            Layer.provide([oneShard.pipe(Layer.provideMerge(sql)), Digest.layerWebCrypto]),
            Layer.provide(syncerClock),
          );
          return ClusterWorkflowEngine.layer.pipe(Layer.provideMerge(cluster));
        },
      ),
    ),
  );
  const returned: Layer.Layer<
    | WorkflowEngine.WorkflowEngine
    | MessageStorage.MessageStorage
    | SqlClient.SqlClient
    | Reactivity.Reactivity
    | EngineTouches,
    ConfigError
  > = engine.pipe(Layer.provideMerge(sql), Layer.provideMerge(engineTouchesLayer));
  return returned;
}

const ONE_SHARD = "default:1";

// WARNING: a message on any other shard is never read again, so move them here before the cluster reads storage.
// WARNING: `<>` scans the whole table on every start; two ranges search the shard index.
const oneShard = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{
      readonly name: string;
    }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cluster_messages', 'cluster_locks')`;
    for (const { name } of tables) {
      yield* name === "cluster_messages"
        ? // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time startup shard migration over at most 2 table names.
          sql`UPDATE cluster_messages SET shard_id = ${ONE_SHARD} WHERE shard_id < ${ONE_SHARD} OR shard_id > ${ONE_SHARD}`
        : // oxlint-disable-next-line collie/no-n-plus-one-query -- One-time startup shard migration over at most 2 table names.
          sql`DELETE FROM cluster_locks WHERE shard_id < ${ONE_SHARD} OR shard_id > ${ONE_SHARD}`;
    }
  }).pipe(Effect.orDie),
);

export const forgetExecution = (name: string, execution: string) =>
  Effect.gen(function* () {
    const [cluster, entity, ids, types, shard] = yield* Effect.promise(() =>
      Promise.all([
        import("effect/cluster/MessageStorage"),
        import("effect/cluster/EntityAddress"),
        import("effect/cluster/EntityId"),
        import("effect/cluster/EntityType"),
        import("effect/cluster/ShardId"),
      ]),
    );
    const storage = yield* cluster.MessageStorage;
    const address = (entityType: string) =>
      entity.EntityAddress.make({
        entityType: types.make(entityType),
        entityId: ids.make(execution),
        shardId: shard.make("default", 0),
      });
    yield* Effect.all([
      storage.clearAddress(address(`Workflow/${name}`)),
      storage.clearAddress(address("Workflow/-/DurableClock")),
    ]).pipe(Effect.orDie);
  });

// WARNING: each load mints a new name, so a Run recovers under the name it started on.
export const nextRegistrationName: (
  known: ReadonlyArray<{ readonly workflow: string }>,
  id: string,
) => string = (known, id) =>
  `${id}@${Arr.filter(known, (entry) => entry.workflow === id).length + 1}`;

const wokeText = flow(Schema.encodeResult(Schema.fromJsonString(Woke)), Result.getOrThrow);

// WARNING: a Run may wake before reading its answer; the wake resumes whatever park it reaches next.
export const answerDecision: (
  registration: Registration,
  options: DecisionAnswer,
) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine> = (registration, options) =>
  untilStopped(registration, options.executionId).pipe(
    Effect.andThen(completeDecision(registration, options)),
  );

interface DecisionAnswer {
  readonly name: string;
  readonly executionId: string;
  readonly value: string;
}

const completeDecision = (registration: Registration, options: DecisionAnswer) => {
  const decision = DurableDeferred.make(options.name, { success: Schema.String });
  const token = DurableDeferred.tokenFromExecutionId(decision, {
    workflow: registration.workflow,
    executionId: options.executionId,
  });
  return DurableDeferred.done(decision, { token, exit: Exit.succeed(options.value) });
};

// WARNING: for a generation registered before its hints were kept, the diff target is the only Input whose whole value names a merge request.
const targetIn = (input: Readonly<Record<string, Schema.Json>>) => {
  const named = Arr.filter(
    Rec.toEntries(input),
    ([, value]) => isText(value) && (parseMrTarget(value) !== null || readMrUrl(value) !== null),
  );
  const [only, ...others] = named;
  return only !== undefined && others.length === 0 ? { [only[0]]: "diff-target" } : {};
};

const sameChange = (said: Schema.Json | undefined, mr: string | null) => {
  const own = mr === null ? null : readMrRef(mr);
  const ref = own === null || !Predicate.isString(said) ? null : readMrRef(said, own);
  return ref !== null && ref.project === own?.project && ref.iid === own.iid;
};

const mrIdOf = (said: string | null, cwd: string) =>
  said === null ? Effect.succeed(null) : mrIdIn(mrRefsIn(said)[0] ?? "", cwd, runShell);

const decodeInputOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

const decodeStringsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const decodeReportOption = Schema.decodeOption(Schema.fromJsonString(RunReport));

const decodeRecoveryMetrics = Schema.decodeOption(
  Schema.fromJsonString(Schema.Array(MetricSchema)),
);

interface DecodedRunRowFields {
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly placing: typeof PlacingJson.Type | undefined;
  readonly report: RunReport | undefined;
  readonly provenance: Readonly<Record<string, string>>;
  readonly options: Readonly<Record<string, string>>;
}

const decodedRunRowCache = new WeakMap<RunRow, DecodedRunRowFields>();

const decodedRowJsonByKey = new Map<string, DecodedRunRowFields>();

const DECODED_ROW_CACHE_LIMIT = 512;

const EMPTY_INPUT: Readonly<Record<string, Schema.Json>> = {};

const EMPTY_STRINGS: Readonly<Record<string, string>> = {};

const decodedRowFieldsOf = (row: RunRow) => {
  const byObj = decodedRunRowCache.get(row);
  if (byObj !== undefined) {
    return byObj;
  }
  const key = `${row.input}\0${row.placing ?? ""}\0${row.report ?? ""}\0${row.provenance ?? ""}\0${row.options ?? ""}`;
  const byText = decodedRowJsonByKey.get(key);
  if (byText !== undefined) {
    decodedRunRowCache.set(row, byText);
    return byText;
  }
  const decoded: DecodedRunRowFields = {
    input: Option.getOrElse(decodeInputOption(row.input), () => EMPTY_INPUT),
    placing: Option.getOrUndefined(decodePlacing(row.placing ?? "")),
    report: Option.getOrUndefined(decodeReportOption(row.report ?? "")),
    provenance: Option.getOrElse(decodeStringsOption(row.provenance ?? "{}"), () => EMPTY_STRINGS),
    options: Option.getOrElse(decodeStringsOption(row.options ?? "{}"), () => EMPTY_STRINGS),
  };
  if (decodedRowJsonByKey.size >= DECODED_ROW_CACHE_LIMIT) {
    decodedRowJsonByKey.delete(decodedRowJsonByKey.keys().next().value!);
  }
  decodedRowJsonByKey.set(key, decoded);
  decodedRunRowCache.set(row, decoded);
  return decoded;
};

export interface Given {
  readonly json: Readonly<Record<string, Schema.Json>>;
  readonly text: Readonly<Record<string, string>>;
  readonly inferred?: ReadonlyArray<string>;
}

export const GIVEN = "given";

export const TYPED = "typed";

export const INFERRED = "inferred";

// WARNING: text is tried as a string before JSON, so a string-or-number union keeps 12 as text.
export const settleInput: (
  fields: InputFields,
  given: Given,
) => Effect.Effect<Settled, HostRefused> = (fields, given) => {
  const undeclared = Arr.filter(
    [...Struct.keys(given.json), ...Struct.keys(given.text)],
    (name) => !(name in fields),
  ).sort();
  if (undeclared.length > 0) {
    const names = Arr.join(
      Arr.map(undeclared, (name) => `"${name}"`),
      ", ",
    );
    return refusedInput(
      `${names} ${undeclared.length === 1 ? "is not an input" : "are not inputs"}`,
    );
  }
  const input: Record<string, Schema.Json> = {};
  const provenance: Record<string, string> = {};
  for (const [name, field] of Rec.toEntries(fields)) {
    const typed = given.json[name];
    if (typed !== undefined) {
      input[name] = typed;
      provenance[name] = GIVEN;
      continue;
    }
    const text = given.text[name];
    if (text === undefined) {
      continue;
    }
    const settled = asText(field, text);
    if (settled === undefined) {
      return refusedInput(`"${name}" is not ${describe(field)}: ${text}`);
    }
    input[name] = settled.value;
    provenance[name] = given.inferred?.includes(name) ? INFERRED : TYPED;
  }
  return Effect.succeed({ input, provenance });
};

// WARNING: held encoded so the row stores exactly the admitted JSON.
export interface Settled {
  readonly input: Record<string, Schema.Json>;
  readonly provenance: Record<string, string>;
}

const asParsedJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));

const asText = (field: InputField, text: string) => {
  const decode = Schema.decodeUnknownResult(field);
  if (decode(text)._tag === "Success") {
    return { value: text };
  }
  const parsed = asParsedJson(text);
  if (parsed._tag === "Failure") {
    return undefined;
  }
  return decode(parsed.success)._tag === "Success" ? { value: parsed.success } : undefined;
};

const describe: (field: InputField) => string = (field) => {
  const drawn = jsonSchemaFor(field).document;
  if (!isDrawn(drawn)) {
    return "what this input takes";
  }
  const options = drawn.enum;
  if (Arr.isArray<typeof options>(options)) {
    return `one of ${Arr.join(Arr.map(options, asWord), ", ")}`;
  }
  const kind = drawn.type;
  return isWord(kind) ? `a ${kind}` : "what this input takes";
};

const isWord = Schema.is(Schema.String);

const asWord = (value: Schema.Json) => (isWord(value) ? value : asJsonText(value));

const isDrawn = Schema.is(Schema.Record(Schema.String, Schema.Json));

const refusedInput = (reason: string) =>
  Effect.fail(new HostRefused({ reason: `${REFUSED_INPUT}: ${reason}` }));

// WARNING: a fixed outcome cannot be overridden by the caller.
const refuseOptions: (
  generation: Generation,
  options: Readonly<Record<string, string>>,
) => Effect.Effect<void, HostRefused> = (generation, options) => {
  const strange = Arr.filter(
    Struct.keys(options),
    (name) => name !== "claudeSubagents" && !(name in RESERVED_INPUTS),
  );
  if (strange.length > 0) {
    return refusedInput(
      `no host option is called ${Arr.join(
        Arr.map(strange, (name) => `"${name}"`),
        ", ",
      )}: ` + `the host's own are ${Arr.join(Struct.keys(RESERVED_INPUTS), ", ")}`,
    );
  }
  const askedDomain = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(options.domain), (present) =>
      Str.toLowerCase(Str.trim(present)),
    ),
  );
  if (askedDomain !== undefined && askedDomain !== "" && !isWorkDomain(askedDomain)) {
    return refusedInput(
      `"${askedDomain}" is not a work domain a Run can be asked for; one of ${Arr.join(WORK_DOMAINS, ", ")}`,
    );
  }
  const asked = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(options.outcome), (present___) => Str.trim(present___)),
  );
  if (asked === undefined || asked === "") {
    return Effect.void;
  }
  const fixed = generation.fixedOutcome;
  if (fixed !== null && fixed !== asked) {
    return refusedInput(
      `"${generation.id}" always proves ${fixed}, so it cannot be asked for ${asked}`,
    );
  }
  if (fixed === null && asked !== UNSPECIFIED && !REQUESTABLE.includes(asked)) {
    return refusedInput(
      `"${asked}" is not an outcome a Run can be asked for; one of ${Arr.join(REQUESTABLE, ", ")}`,
    );
  }
  return Effect.void;
};

type CheckoutRequest =
  | { readonly kind: "declared" }
  | { readonly kind: "separate" }
  | { readonly kind: "existing"; readonly path: string };

const isSeparate = Schema.is(Schema.Literal("new"));

const checkoutRequest = Effect.fn("Engine.checkoutRequest")(function* (
  generation: Generation,
  asked: Readonly<Record<string, string>>,
  root: string | null,
) {
  const given =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(asked.workspace), (present____) => Str.trim(present____)),
    ) ?? "";
  if (given === "") {
    return { kind: "declared" } satisfies CheckoutRequest;
  }
  if (isSeparate(given)) {
    if (generation.checkout === "none") {
      return yield* refusedInput(
        `workspace: "new" asks for a worktree workspace, and "${generation.id}" makes no checkout: it works where it was started`,
      );
    }
    return { kind: "separate" } satisfies CheckoutRequest;
  }
  if (given === PROJECTS_ROOT_OPTION && root === null) {
    return yield* refusedInput(
      `workspace: "${PROJECTS_ROOT_OPTION}" came without the Projects root it names`,
    );
  }
  const path = given === PROJECTS_ROOT_OPTION ? (root ?? "") : given;
  if (!pipe(path, Str.startsWith("/"))) {
    return yield* refusedInput(
      `workspace: "${given}" is neither "new", "${PROJECTS_ROOT_OPTION}" nor the absolute path of a checkout`,
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const found = yield* fs.stat(path).pipe(Effect.option);
  if (Option.isNone(found) || found.value.type !== "Directory") {
    return yield* refusedInput(`workspace: ${path} is not a directory`);
  }
  return { kind: "existing", path } satisfies CheckoutRequest;
});

const CLAIM_STRIPES = 16;

const stripeOf = (key: string) => {
  let hash = 0;
  for (const char of key) {
    hash = (hash * 31 + Option.getOrElse(Str.charCodeAt(char, 0), () => Number.NaN)) >>> 0;
  }
  return hash % CLAIM_STRIPES;
};

const owing = new WeakMap<RunRow, boolean>();

export const owesReport = (row: RunRow) => {
  const known = owing.get(row);
  if (known !== undefined) {
    return known;
  }
  const owes = Option.match(decodePlacing(row.placing ?? ""), {
    onNone: () => false,
    onSome: (placing) => placing.requestedBy !== undefined || placing.closes === "reported",
  });
  owing.set(row, owes);
  return owes;
};

const branchInputs = Effect.fn("Engine.branchInputs")(function* (
  generation: Generation,
  input: Readonly<Record<string, Schema.Json>>,
  options: Readonly<Record<string, string>>,
) {
  const inputs: Record<string, string> = {};
  for (const [name, value] of Rec.toEntries(input)) {
    if (isText(value)) {
      inputs[name] = value;
    }
  }
  for (const [name, hint] of Rec.toEntries(generation.hints)) {
    const value = inputs[name];
    if (hint !== "work-source" || value === undefined) {
      continue;
    }
    const source = yield* classifyWorkSource(value).pipe(
      Effect.orElseSucceed(() => ({ kind: "text" })),
    );
    inputs[`${name}_kind`] = source.kind;
  }
  if (options.task !== undefined) {
    inputs[TASK_INPUT] = options.task;
  }
  return inputs;
});

const fanOutOf = Effect.fn("Engine.fanOutOf")(function* (
  generation: Generation,
  input: Readonly<Record<string, Schema.Json>>,
  options: Readonly<Record<string, string>>,
  root: string,
) {
  const field = fieldWith(generation.hints, "work-source");
  const value = field === undefined ? undefined : input[field];
  if ((options.repo ?? "") !== "" || !isText(value)) {
    return null;
  }
  const source = yield* classifyWorkSource(value).pipe(Effect.orElseSucceed(() => null));
  if (source?.kind !== "plan-dir") {
    return null;
  }
  const plan = yield* planReposOf(source.value, root).pipe(Effect.orElseSucceed(() => null));
  return plan === null || isSingleRepo(plan) ? null : plan;
});

const checksOfStart = Effect.fn("Engine.checksOfStart")(function* (o: {
  readonly generation: Generation;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly launch: Readonly<Record<string, string>>;
  readonly from: string;
  readonly project: string;
  readonly verify: ReadonlyArray<VerifySpec> | undefined;
  readonly userDir: string;
  readonly start: Effect.Effect<string | null, HostRefused, PlatformServices>;
}) {
  const readApproved = (cwd: string, ref: string | null) =>
    approvedAt(cwd, o.userDir, ref).pipe(Effect.catch((cause) => refusedInput(cause.message)));
  const approved = o.verify ?? (yield* readApproved(o.project, yield* o.start));
  const fanOut = yield* fanOutOf(o.generation, o.input, o.launch, o.from);
  if (fanOut === null || fanOut.refusal !== null) {
    return approved;
  }
  if (o.verify !== undefined) {
    return yield* refusedInput(
      "--verify gives one repository's checks, and this plan spans repositories: each is held to its own .collie/verify.json or remembered checks",
    );
  }
  const path = yield* Path.Path;
  for (const repo of fanOut.repos) {
    const cwd = path.join(o.from, repo.path);
    yield* readApproved(cwd, yield* startOf(cwd));
  }
  return approved;
});

const seedIntentOf = (options: {
  readonly dir: string;
  readonly row: RunRow;
  readonly generation: Generation;
  readonly seed: IntentSeed | undefined;
  readonly parent: RunRow | null;
}) =>
  writeSeed(options).pipe(
    Effect.catch((cause) =>
      said(
        { runDir: runDir(options.dir, options.row.run) },
        `intent v1 not written: ${reason(cause)}`,
      ),
    ),
  );

const writeSeed = Effect.fn("Engine.writeSeed")(function* (options: {
  readonly dir: string;
  readonly row: RunRow;
  readonly generation: Generation;
  readonly seed: IntentSeed | undefined;
  readonly parent: RunRow | null;
}) {
  const at = runDir(options.dir, options.row.run);
  if ((yield* readIntent(at).pipe(Effect.orElseSucceed(() => null))) !== null) {
    return;
  }
  const input = yield* decodeInput(options.row.input).pipe(
    Effect.orElseSucceed(() => {
      const returned: Readonly<Record<string, Schema.Json>> = {};
      return returned;
    }),
  );
  const textOf = (hint: string) => {
    const field = fieldWith(options.generation.hints, hint);
    const value = field === undefined ? undefined : input[field];
    return isText(value) ? value : "";
  };
  const source = textOf("work-source");
  const kind = yield* classifyWorkSource(source).pipe(
    Effect.map((found) => found.kind),
    Effect.orElseSucceed(() => null),
  );
  const work = yield* fromWorkSource(kind, source).pipe(
    Effect.orElseSucceed(() => ({ goal: null, constraints: [] })),
  );
  const seeded = seedIntent(options.row.run, {
    defaults: options.seed?.defaults ?? null,
    goal: options.seed?.goal ?? (textOf("goal") || work.goal),
    constraints: [...work.constraints, ...(options.seed?.constraints ?? [])],
    runVerification: yield* approvedOf(options.dir, options.row.run),
  });
  const inherited =
    options.parent === null
      ? null
      : yield* readIntent(runDir(options.dir, options.parent.run)).pipe(
          Effect.orElseSucceed(() => null),
        );
  yield* (yield* FileSystem.FileSystem).makeDirectory(at, { recursive: true });
  yield* writeIntent(at, inherited === null ? seeded : propagate(inherited, seeded).intent);
});

// WARNING: a card reads the outcome from here, never from the workflow id.
const launchOptions = (generation: Generation, asked: Readonly<Record<string, string>>) =>
  generation.fixedOutcome === null ? asked : { ...asked, outcome: generation.fixedOutcome };

export const OpenDecision = Schema.Struct({
  shipping: Schema.optionalKey(Schema.NullOr(ShippingGo)),
  name: Schema.String,
  prompt: Schema.String,
  options: Schema.Array(RecordedSolution),
  answer: Schema.NullOr(Schema.String),
  asked: Schema.optionalKey(Schema.String),
  answered: Schema.optionalKey(Schema.NullOr(Schema.String)),
  by: Schema.optionalKey(Schema.NullOr(Schema.String)),
  asker: Schema.optionalKey(Schema.NullOr(Schema.String)),
  superseded: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cause: Schema.optionalKey(Schema.NullOr(Schema.String)),
  messaged: Schema.optionalKey(Schema.Array(Schema.String)),
  revises: Schema.optionalKey(Schema.NullOr(Schema.String)),
  shortfall: Schema.optionalKey(Schema.NullOr(Schema.String)),
  steer: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type OpenDecision = typeof OpenDecision.Type;

const SupersedeRecord = Schema.Struct({ decision: Schema.String, agent: Schema.String });

export const RunView = Schema.Struct({
  narratives: Schema.optionalKey(Schema.Array(NarrativeReport)),
  requestedBy: Schema.optional(RequestedBy),
  heals: Schema.optionalKey(Schema.String),
  report: Schema.optional(RunReport),
  linkNotices: Schema.optional(Schema.Array(LinkDelivery)),
  stepNotes: Schema.optional(Schema.Array(SteeringNote)),
  closes: Schema.optional(Schema.Literal("reported")),
  runId: Schema.String,
  workflow: Schema.String,
  project: Schema.String,
  task: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.String),
  registration: Schema.String,
  entry: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
  provenance: Schema.Record(Schema.String, Schema.String),
  strategies: Schema.Record(Schema.String, Schema.String),
  options: Schema.Record(Schema.String, Schema.String),
  cwd: Schema.String,
  branch: Schema.NullOr(Schema.String),
  workspace: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(WorktreeRecordSchema),
  // WARNING: a stored fact, not read from the workflow id, so a renamed workflow is held to its declaration.
  outcome: Schema.String,
  created: Schema.String,
  status: RunStatus,
  waiting: Schema.Array(OpenDecision),
  controls: Schema.Array(Schema.String),
  diagnostic: Schema.NullOr(Schema.String),
  parked: Schema.NullOr(Schema.String),
  park: Schema.optionalKey(Schema.NullOr(Park)),
  recovery: Schema.optionalKey(Schema.Array(Schema.String)),
  awaiting: Schema.NullOr(AwaitingSchema),
  mr: Schema.NullOr(Schema.String),
  landing: Schema.NullOr(LandingSchema),
  wakes: Schema.optionalKey(Schema.NullOr(Schema.String)),
  usage: Schema.optionalKey(Schema.NullOr(UsageWaitSchema)),
  measurement: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type RunView = typeof RunView.Type;

const encodeView = flow(Schema.encodeResult(Schema.fromJsonString(RunView)), Result.getOrThrow);

const REPORT_PAGE = 500;

const VIEW_CONCURRENCY = 8;

const MRS_READ_BATCH = 200;

export interface KeptViews {
  readonly revision: (run: string) => number;
  readonly views: Map<
    string,
    {
      readonly row: RunRow;
      readonly decided: number;
      readonly revision: number;
      readonly engine: number | undefined;
      readonly view: RunView;
    }
  >;
}

export const Registrations = Schema.Struct({
  live: Schema.Array(Schema.String),
  unavailable: Schema.Array(Schema.String),
});

export type HostServices =
  | WorkflowEngine.WorkflowEngine
  | Host
  | Agents
  | Records
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | ForgeHttp;

interface TendScope {
  readonly runs: ReadonlySet<string>;
  readonly agents: ReadonlySet<string>;
}

export type Tending = "every" | Named;

export interface Graced {
  readonly at: number;
  readonly runs: ReadonlyArray<string>;
}

export interface RegistryApi {
  readonly load: (entry: string) => Effect.Effect<Generation, EntryError, HostServices>;
  readonly use: (options: {
    readonly entry: string;
    readonly revision: string;
  }) => Effect.Effect<Generation, EntryError, HostServices>;
  readonly registrations: Effect.Effect<typeof Registrations.Type>;
  readonly newest: (id: string) => Effect.Effect<Generation, HostRefused>;
  readonly resolve: (options: {
    readonly project: string;
    readonly id: string;
  }) => Effect.Effect<Generation, HostRefused, HostServices>;
  readonly start: (
    options: StartOptions,
  ) => Effect.Effect<Admitted, HostRefused | RequestConflict, HostServices>;
  readonly releaseStartInFlight: (request: string) => boolean;
  readonly check: (options: StartOptions) => Effect.Effect<void, HostRefused, HostServices>;
  readonly result: (runId: string) => Effect.Effect<unknown, WorkflowError>;
  readonly status: (
    runId: string,
  ) => Effect.Effect<typeof RunStatus.Type, HostRefused, HostServices>;
  readonly answer: (options: {
    readonly runId: string;
    readonly decision: string | null;
    readonly value: string;
    readonly request: string;
    readonly by?: Asker & { readonly schedule?: ScheduledBy | undefined };
  }) => Effect.Effect<typeof Answered.Type, HostRefused, HostServices>;
  readonly wake: (
    run: string,
    name: string,
    woke: Woke,
  ) => Effect.Effect<boolean, never, HostServices>;
  readonly supersede: (options: {
    readonly runId: string;
    readonly decision: string;
    readonly cause: string;
    readonly by: Asker;
    readonly agent: string;
  }) => Effect.Effect<Superseded, never, HostServices>;
  readonly control: (options: {
    readonly runId: string;
    readonly control: string;
    readonly set: boolean;
    readonly before?: string;
    readonly by?: string;
    readonly alone?: boolean;
    readonly reason?: string;
  }) => Effect.Effect<typeof Controlled.Type, HostRefused, HostServices>;
  readonly grant: (options: {
    readonly runId: string;
    readonly name: string;
    readonly command: Omit<VerifySpec, "name"> | null;
  }) => Effect.Effect<ReadonlyArray<VerifySpec>, HostRefused, HostServices>;
  readonly steer: (options: {
    readonly runId: string;
    readonly text: string;
    readonly request: string;
    readonly step?: string;
    readonly to?: string;
    readonly operation?: string;
    readonly agent?: string;
    readonly mode?: AgentsSdk.DeliveryMode;
    readonly actor?: Asker;
  }) => Effect.Effect<typeof Steered.Type, HostRefused, HostServices>;
  readonly tendQuestions: (moved: Tending) => Effect.Effect<Graced, never, HostServices>;
  readonly waiting: (runId: string) => Effect.Effect<ReadonlyArray<OpenDecision>>;
  readonly view: (runId: string) => Effect.Effect<RunView | null>;
  readonly targetBranch: (
    runId: string,
    cwd: string,
  ) => Effect.Effect<string | null, TargetUnreadable>;
  readonly forgetClaim: (slug: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly related: (
    runId: string,
    also: ReadonlyArray<string>,
    read?: FileSystem.FileSystem,
    kept?: KeptViews,
  ) => Effect.Effect<ReadonlyArray<RunView>>;
  readonly scoped: (
    asked: RunsAsked,
    read?: FileSystem.FileSystem,
    kept?: KeptViews,
  ) => Effect.Effect<ReadonlyArray<RunView>>;
  readonly liveOf: (
    runs: ReadonlyArray<string>,
    read: FileSystem.FileSystem,
    kept: KeptViews,
  ) => Effect.Effect<ReadonlyArray<RunView>>;
  readonly history: (
    after: { readonly admitted: string; readonly run: string } | null,
    limit: number,
    scope?: HistoryScope,
    read?: FileSystem.FileSystem,
    kept?: KeptViews,
  ) => Effect.Effect<ReadonlyArray<RunView>>;
  readonly mergeRequest: (runId: string, url: string) => Effect.Effect<void>;
  readonly retire: (
    runs: ReadonlyArray<string>,
    still?: StillArchived,
  ) => Effect.Effect<ReadonlyArray<string> | null, never, MessageStorage.MessageStorage>;
  readonly watch: (runId: string) => Stream.Stream<RunView | null>;
  readonly recover: Effect.Effect<typeof Registrations.Type, never, HostServices>;
  readonly resume: (
    runId: string,
    recoveryPark?: string,
    healing?: string,
  ) => Effect.Effect<typeof Controlled.Type, HostRefused, HostServices>;
  readonly offers: (
    runId: string,
  ) => Effect.Effect<ReadonlyArray<Offer>, HostRefused, HostServices>;
  readonly syncRecovery: (runId: string) => Effect.Effect<void, never, HostServices>;
  // WARNING: the offer, its eligibility and its arguments are all checked again, so a stale one starts nothing.
  readonly invoke: (options: {
    readonly runId: string;
    readonly offer: string;
    readonly input: Readonly<Record<string, Schema.Json>>;
    readonly request: string;
    readonly attachments?: ReadonlyArray<string> | undefined;
    readonly started?: Started | undefined;
    readonly head?: string | undefined;
    readonly by?: string;
    readonly caller?: string;
    readonly reviewed?: Readonly<Record<string, string>> | undefined;
  }) => Effect.Effect<Admitted, HostRefused | RequestConflict, HostServices>;
  readonly routed: (
    runId: string,
  ) => Effect.Effect<{ readonly generation: Generation; readonly execution: string }, HostRefused>;
}

export interface StartOptions {
  readonly by?: string | undefined;
  readonly caller?: string | undefined;
  readonly invoked?: string;
  readonly taking?: {
    readonly offer: string;
    readonly mode: "many" | "one";
    readonly given?: Schema.Json | undefined;
    readonly field?: string | undefined;
  };
  readonly requestedBy?: RequestedBy;
  readonly heals?: string;
  readonly started?: Started;
  readonly branchBase?: string | undefined;
  readonly generation: Generation;
  readonly request: string;
  readonly project: string;
  readonly runId?: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly text?: Readonly<Record<string, string>>;
  readonly inferred?: ReadonlyArray<string>;
  readonly root?: string | undefined;
  readonly options?: Readonly<Record<string, string>>;
  readonly task?: string | null;
  readonly taskLabel?: string | undefined;
  readonly parent?: string | null;
  readonly continues?: ConsumedCard | undefined;
  readonly intent?: IntentSeed;
  readonly verify?: ReadonlyArray<VerifySpec> | undefined;
  readonly attachments?: ReadonlyArray<string> | undefined;
  readonly handsOver?: boolean;
}

export interface Admitted {
  readonly runId: string;
  readonly registration: string;
  readonly execution: string;
  readonly fresh: boolean;
  readonly followed?: string;
}

export type CrashPoint =
  | "admitted"
  | "executed"
  | "answered"
  | "reported"
  | "recovery-park-cleared"
  | "recovery-entered";

// WARNING: a parent's child is located the same way, so a project override reaches its work.
export type Locate = (options: {
  readonly project: string;
  readonly id: string;
}) => Effect.Effect<
  { readonly entry: string; readonly revision: string },
  HostRefused,
  FileSystem.FileSystem
>;

export class Registry extends Context.Service<Registry, RegistryApi>()("collie/Registry") {}

export interface RegistryOptions {
  readonly catalogue?: Effect.Effect<MachineCatalogue>;
  readonly crashAt?: CrashPoint;
  readonly locate?: Locate;
  readonly userDir?: string;
  readonly placing?: { readonly herdr: Herdr; readonly env: PluginEnv };
  readonly namesTasks?: boolean;
  readonly supersedeGraceMs?: number | undefined;
  readonly settleTries?: number | undefined;
  readonly keep?:
    | { readonly revision: (run: string) => number; readonly reading: FileSystem.FileSystem }
    | undefined;
}

export const registryLayer: (
  dir: string,
  options?: RegistryOptions,
) => Layer.Layer<
  Registry,
  never,
  | HostServices
  | Store
  | SecureRandom.SecureRandom
  | ChildProcessSpawner.ChildProcessSpawner
  | PlatformServices
> = (dir, options?) => Layer.effect(Registry)(makeRegistry(dir, options));

export const detachSpan = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const detached: Effect.Effect<A, E, R> = Effect.updateContext(effect, (ctx) => {
    // WARNING: Tracer.ParentSpan is an ambient optional span, never required by R; omitting it preserves every service R expects.
    return Context.omit(Tracer.ParentSpan)(ctx) as typeof ctx;
  });
  return detached;
};

const makeRegistry: (
  dir: string,
  options?: RegistryOptions,
) => Effect.Effect<
  RegistryApi,
  never,
  | HostServices
  | Store
  | SecureRandom.SecureRandom
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | PlatformServices
> = Effect.fn("Engine.makeRegistry")(function* (dir: string, options?: RegistryOptions) {
  const crashAt = options?.crashAt;
  const locate = options?.locate;
  const userDir = options?.userDir ?? dir;
  const catalogue = options?.catalogue;
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const touches = Option.getOrUndefined(yield* Effect.serviceOption(EngineTouches));
  const fs = yield* FileSystem.FileSystem;
  const hostFs = fs;
  const store = yield* Store;
  const random = yield* SecureRandom.SecureRandom;
  const hostScope = yield* Effect.scope;
  const placing =
    options?.placing ??
    (yield* currentEnv.pipe(
      Effect.map((env) => ({ herdr: new Herdr(env), env })),
      Effect.orDie,
    ));
  const bun = yield* Effect.context<PlatformServices | SecureRandom.SecureRandom | Records>();
  const runRecords = Context.get(bun, RunRecords);
  const heldRecords = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
  const engineSql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const inHeldBatch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    heldRecords?.batch === undefined || engineSql === undefined
      ? effect
      : heldRecords.batch(engineSql, effect);
  const mergeRequestOf = (runId: string) =>
    recordedMergeRequest(runId).pipe(Effect.provideContext(bun));

  // WARNING: a branch Run's repository other than its checkout is refused, never ignored.
  const refuseElsewhere = Effect.fn("Engine.refuseElsewhere")(function* (
    generation: Generation,
    settled: Settled,
    cwd: string,
  ) {
    const field = fieldWith(generation.hints, "repository");
    const value = field === undefined ? undefined : settled.input[field];
    if (generation.checkout !== "branch" || !isText(value) || Str.trim(value) === "") {
      return;
    }
    const named = Str.trim(value);
    const top = (at: string) =>
      runShell("git", ["rev-parse", "--show-toplevel"], at).pipe(
        Effect.map((said) => (said.code === 0 ? Str.trim(said.stdout) : null)),
        Effect.orElseSucceed(() => null),
        Effect.provideContext(bun),
      );
    const there = pipe(named, Str.startsWith("/")) ? yield* top(named) : null;
    if (there !== null && there === (yield* top(cwd))) {
      return;
    }
    return yield* refusedInput(
      `"${field}" names ${named}, and a ${generation.id} Run works in the checkout it is started in, ${cwd}, and never clones: start it in that checkout, or from Home, which places it there`,
    );
  });

  const refuseUnknownTarget = Effect.fn("Engine.refuseUnknownTarget")(function* (
    generation: Generation,
    settled: Settled,
    cwd: string,
  ) {
    const field = fieldWith(generation.hints, "target-branch");
    const value = field === undefined ? undefined : settled.input[field];
    if (!isText(value) || Str.trim(value) === "") {
      return;
    }
    const named = Str.trim(value);
    const git = (...args: Array<string>) =>
      runShell("git", args, cwd).pipe(Effect.provideContext(bun));
    const ref = `refs/heads/${named}`;
    if (Str.startsWith("-")(named) || (yield* git("check-ref-format", ref)).code !== 0) {
      return yield* refusedInput(`"${field}" names ${named}, which is not a branch name`);
    }
    const listed = yield* git("ls-remote", "--exit-code", "--heads", "origin", ref);
    if (listed.code === 0 && Arr.some(Str.split(listed.stdout, "\n"), Str.endsWith(`\t${ref}`))) {
      return;
    }
    if (listed.code !== 0 && listed.code !== 2) {
      if (
        (yield* git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${named}`)).code === 0
      ) {
        return;
      }
      return yield* refusedInput(
        `"${field}" names ${named}, but origin could not be read: ${whatItSaid(listed)}`,
      );
    }
    return yield* refusedInput(`"${field}" names ${named}, a branch origin does not have`);
  });

  const settleTargets = Effect.fn("Engine.settleTargets")(function* (
    generation: Generation,
    settled: Settled,
    cwd: string,
    fresh = true,
  ) {
    yield* refuseElsewhere(generation, settled, cwd);
    if (fresh) {
      yield* refuseUnknownTarget(generation, settled, cwd);
    }
    const field = fieldWith(generation.hints, "diff-target");
    const value = field === undefined ? undefined : settled.input[field];
    if (field === undefined || !isText(value) || Str.trim(value) === "") {
      return settled;
    }
    const permalink = slackMessageRef(value) !== null ? value : settled.input.slack;
    if (isText(permalink) && permalink !== "") {
      const target = yield* Context.get(hostServices, Host)
        .slackTarget(permalink, permalink === value ? undefined : value)
        .pipe(Effect.mapError((error) => new HostRefused({ reason: error.reason })));
      return { ...settled, input: { ...settled.input, [field]: target, slack: permalink } };
    }
    const set = yield* classifyGivenSet(value, { cwd }).pipe(Effect.provideContext(bun));
    if (set !== null && "unresolved" in set) {
      return yield* refusedInput(
        `"${field}" names ${set.unresolved}, which is not a merge request`,
      );
    }
    if (set !== null) {
      return { ...settled, input: { ...settled.input, [field]: set.value } };
    }
    const target = yield* classifyGivenTarget(value, { cwd }).pipe(Effect.provideContext(bun));
    if (target === null) {
      return yield* refusedInput(
        `"${field}" is not a merge request, a branch diff or the working tree: ${value}`,
      );
    }
    return { ...settled, input: { ...settled.input, [field]: target.value } };
  });
  const live = new Map<string, Generation>();
  const unavailable = new Map<string, string>();
  const newestOf = new Map<string, string>();
  let known = yield* store.generations;
  // WARNING: staged copies are cleared on start, never restored.
  yield* clearGenerations(dir);
  const wakings = yield* RcMap.make({ lookup: (_run: string) => Semaphore.make(1) });
  // WARNING: a wake holds only its own Run's permit, so no other Run's answer or wake waits behind it.
  const wakingOf = <A, E, R>(effect: Effect.Effect<A, E, R>, run: string) =>
    Effect.scoped(Effect.flatMap(RcMap.get(wakings, run), (one) => one.withPermits(1)(effect)));
  const handWithin = (run: string, registration: Registration, options: DecisionAnswer) =>
    completeDecision(registration, options).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: HAND_OVER_TIMEOUT,
        orElse: () =>
          Effect.logWarning(
            `${options.name} was not handed to ${run} within ${HAND_OVER_TIMEOUT}; it is recorded, and the next wake or host start hands it`,
          ).pipe(Effect.as(false)),
      }),
    );
  // WARNING: the wait for a Run to stop holds no permit, since a Run may run for hours before it stops.
  const handWhenStopped = (run: string, registration: Registration, options: DecisionAnswer) =>
    untilStopped(registration, options.executionId).pipe(
      Effect.andThen(
        wakingOf(
          Effect.flatMap(engine.poll(registration.workflow, options.executionId), (polled) =>
            Option.isNone(polled) ? Effect.succeed(null) : handWithin(run, registration, options),
          ),
          run,
        ),
      ),
      Effect.repeat({ until: (handed) => handed !== null }),
      Effect.map((handed) => handed === true),
    );
  const controlling = yield* Semaphore.make(1);
  const wakingWatches = new Set<string>();
  const forgetWatch = (run: string, name?: string) =>
    Effect.gen(function* () {
      if (!(yield* store.unwatch(run, name))) {
        return;
      }
      yield* runRecords.setControl(AWAITING, run, null);
      yield* store.announce;
    });
  const parkedOf = (runId: string) =>
    Effect.map(runRecords.control(PARKED, runId), Option.fromNullishOr);
  const clearParked = (runId: string) =>
    runRecords.setControl(PARKED, runId, null).pipe(Effect.andThen(store.announce));

  const restoreParked = (runId: string, old: Option.Option<string>) =>
    Effect.gen(function* () {
      if (Option.isSome(old) && (yield* runRecords.control(PARKED, runId)) === null) {
        yield* runRecords.setControl(PARKED, runId, old.value);
        yield* store.announce;
      }
    });

  const stageEntry = Effect.fn("Engine.stageEntry")(function* (file: string) {
    const name = yield* random.uuidV4();
    const sources = yield* sourceTree(directoryOf(file));
    const staged = yield* stageFiles({ dir, name, entry: file }, sources);
    const entry = yield* readStagedEntry(file, {
      file: staged,
      root: `${dir}/generations/${name}`,
    });
    return { entry, source: `${file}@${sources.revision}` };
  });

  const register = Effect.fn("Engine.register")(function* (
    route: {
      readonly workflow: string;
      readonly name: string;
      readonly entry: string;
    },
    recovered?: Set<string>,
    prepared?: { readonly entry: WorkflowEntry; readonly source: string },
    reached: (run: string) => boolean = () => true,
  ) {
    const { entry, source } = prepared ?? (yield* stageEntry(route.entry));
    const registration = entry.make(route.name);
    const pending: Array<{ row: RunRow; parked: Option.Option<string> }> = [];
    const held: Array<string> = [];
    if (recovered !== undefined) {
      for (const row of yield* store.runs) {
        if (row.generation !== route.name || unplaced(row)) {
          continue;
        }
        if (Option.isNone(yield* payloadOf(registration, row).pipe(Effect.option))) {
          continue;
        }
        const status = pollStatus(
          yield* engine.poll(registration.workflow, row.execution),
          route.entry,
        ).status;
        if (status === "pending" && !reached(row.run)) {
          held.push(row.run);
        } else if (status === "pending") {
          pending.push({
            row,
            parked: yield* parkedOf(row.run),
          });
          yield* clearParked(row.run);
        }
      }
    }
    for (const run of held) {
      heldAtEntry.set(run, yield* Deferred.make<void>());
    }
    // WARNING: the only place a host binds services into a module's Layer; modules provide the rest themselves.
    yield* detachSpan(
      Layer.buildWithScope(
        registration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Children)(children),
              Layer.succeed(Executions)(executions),
              Layer.succeed(Host)(
                Host.of({
                  ...Context.get(hostServices, Host),
                  held: (runId) =>
                    boundary(
                      Context.get(hostServices, Host).held(runId),
                      HOLD,
                      runId,
                      registration.workflow,
                    ),
                  stopRequested: (runId) =>
                    boundary(
                      Context.get(hostServices, Host).stopRequested(runId),
                      STOP,
                      runId,
                      registration.workflow,
                    ),
                  report: machineReport,
                  takeOverLanding: landingTakeover,
                }),
              ),
            ),
          ),
        ),
        hostScope,
      ),
    ).pipe(
      Effect.onError(() =>
        Effect.forEach(held, releaseEntry).pipe(
          Effect.andThen(
            Effect.forEach(pending, ({ row, parked }) =>
              (entriesOf.get(registration.workflow)?.get(row.run) ?? 0) > 0
                ? Effect.void
                : restoreParked(row.run, parked),
            ),
          ),
        ),
      ),
    );
    const hints = entry.metadata?.hints ?? {};
    yield* store.remember({ ...route, hints });
    const generation: Generation = {
      id: route.workflow,
      name: route.name,
      title: entry.title,
      entry: route.entry,
      fields: entry.input,
      hints,
      fixedOutcome: entry.metadata?.outcome?.fixed ?? null,
      closes: entry.metadata?.closes,
      shipsOnStart: entry.metadata?.shipsOnStart,
      follows: entry.metadata?.follows,
      slices: entry.metadata?.slices,
      releaseSet: entry.metadata?.releaseSet,
      checkout: entry.metadata?.checkout ?? "none",
      source,
      metadata: describeMetadata(entry.metadata),
      connections: entry.metadata?.connections,
      offers: declaredByModule(entry.metadata),
      agents: entry.agents,
      registration,
    };
    live.set(route.name, generation);
    unavailable.delete(route.name);
    const indexOf = (name: string | undefined) =>
      Option.getOrElse(
        Arr.findFirstIndex(known, (one) => one.name === name),
        () => -1,
      );
    const at = indexOf(route.name);
    if (at === -1 || at >= indexOf(newestOf.get(route.workflow))) {
      newestOf.set(route.workflow, route.name);
    }
    for (const { row, parked } of pending) {
      const accepted = yield* handOver(row, false).pipe(
        Effect.catchTag("HostRefused", () => Effect.succeed(false)),
      );
      if (accepted || (entriesOf.get(registration.workflow)?.get(row.run) ?? 0) > 0) {
        recovered?.add(row.run);
      } else {
        yield* restoreParked(row.run, parked);
      }
    }
    return generation;
  });

  // WARNING: merging this way keeps the parent's instance and scope, which is what links child to parent.
  const hostServices = yield* Effect.context<HostServices>();
  const generationsRegistered = yield* Deferred.make<void>();
  const landingTakeover = Effect.fn("Host.takeOverLanding")(function* (asked: {
    readonly runId: string;
    readonly cwd: string;
  }) {
    const rows = Arr.filter(yield* store.runs, (row) => row.run !== asked.runId);
    const batch = yield* batchFor(rows);
    const runs = Arr.map(
      yield* Effect.forEach(rows, (row) => viewOf(row, undefined, false, batch)),
      (view) => ({
        runId: view.runId,
        landing: view.landing,
        ended:
          view.status.status === "complete"
            ? { succeeded: true, failure: "" }
            : view.status.status === "failed"
              ? { succeeded: false, failure: view.status.reason }
              : null,
      }),
    );
    return yield* takeOver({
      runDir: runDir(dir, asked.runId),
      mr: yield* mergeRequestOf(asked.runId),
      runs,
      cwd: asked.cwd,
      run: runShell,
    }).pipe(
      Effect.catchTag("PlatformError", (cause) => Effect.die(cause)),
      Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
      Effect.provideContext(bun),
    );
  });
  const machineReport = Effect.fn("Host.report")(function* (since: string) {
    yield* Deferred.await(generationsRegistered);
    const from = epochMs(since);
    if (!Number.isFinite(from)) {
      return yield* new WorkflowError({ reason: `since is not a date: ${since}` });
    }
    const rows: Array<RunRow> = [];
    let after: { readonly admitted: string; readonly run: string } | null = null;
    for (;;) {
      const page: ReadonlyArray<RunRow> = yield* store.history(after, REPORT_PAGE);
      const since = Arr.filter(page, (row) => epochMs(row.admitted) >= from);
      rows.unshift(...Arr.reverse(since));
      const last: RunRow | undefined = page.at(-1);
      if (last === undefined || since.length < page.length || page.length < REPORT_PAGE) {
        break;
      }
      after = { admitted: last.admitted, run: last.run };
    }
    const reportBatch = yield* batchFor(rows);
    const views = yield* Effect.forEach(rows, (row) => viewOf(row, undefined, false, reportBatch));
    const metrics = new Map<string, Metrics>();
    const recorded = new Map<string, Recorded>();
    for (const view of views) {
      const lines = yield* readMetrics(evidenceDir(dir, view.runId)).pipe(
        Effect.provideContext(bun),
      );
      const records = yield* outcomeRecordsOf(dir, view.runId).pipe(
        Effect.orElseSucceed(() => null satisfies OutcomeRecords | null),
        Effect.provideContext(bun),
      );
      metrics.set(view.runId, metricsOf(lines, view.created));
      recorded.set(view.runId, { records, metrics: lines });
    }
    return reportOf(views, metrics, since, recorded);
  });
  const lending: <A, E>(effect: Effect.Effect<A, E, HostServices>) => Effect.Effect<A, E> = <A, E>(
    effect: Effect.Effect<A, E, HostServices>,
  ) =>
    Effect.updateContext(effect, (caller: Context.Context<never>) =>
      Context.merge(hostServices, caller),
    );

  const childRunId = (ask: ChildAsk & { readonly runId: string }) =>
    `${ask.runId}.${ask.invocation}`;

  const refuseAgent = Effect.fn("Engine.refuseAgent")(function* (
    generation: Generation,
    options: Readonly<Record<string, string>>,
  ) {
    const asked = yield* preferencesFromOptions(options).pipe(
      Effect.catch((cause) => refusedInput(`claudeSubagents: ${String(cause)}`)),
    );
    if (Struct.keys(asked).length === 0) {
      return;
    }
    const defaults = yield* loadDefaults(userDir).pipe(
      Effect.orElseSucceed(() => FALLBACK_DEFAULTS),
    );
    const raw = (yield* readConfig(userDir).pipe(
      Effect.catch((cause) => refusedInput(String(cause))),
    )).claude_subagents;
    const policy =
      raw === undefined
        ? undefined
        : yield* readSubagents(raw).pipe(
            Effect.catch((cause) => refusedInput(`claude_subagents: ${String(cause)}`)),
          );
    const configured = {
      harness: defaults.harness,
      model: defaults.model,
      effort: defaults.effort,
      claudeSubagents: policy,
    };
    const resolved = resolveChoice(
      [configured, generation.agents, asked],
      defaults.models,
      catalogue === undefined ? undefined : yield* catalogue,
    );
    if (!resolved.ok) {
      return yield* refusedInput(resolved.problem);
    }
  });

  const refused = (reason: string) => new WorkflowError({ reason });

  const reviewedTarget = Effect.fn("Engine.reviewedTarget")(function* (dirOfRun: string) {
    const row = yield* store.run(
      Str.split(pipe(dirOfRun, Str.replace(/\/+$/, "")), "/").at(-1) ?? "",
    );
    const generation = row === null ? undefined : yield* onDemand(row.generation);
    if (row === null || generation === undefined) {
      return null;
    }
    return pointedAt(
      generation,
      yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({}))),
    );
  });

  const plannedOn = Effect.fn("Engine.plannedOn")(function* (planRun: string, runId: string) {
    const states = yield* readMrStates(dir).pipe(Effect.orElseSucceed(() => new Map()));
    let branch: string | null = null;
    for (const row of yield* store.runs) {
      const on = row.run === runId || unplaced(row) ? null : placedOf(row, {}).branch;
      if (on === null || (branch !== null && on !== branch)) {
        continue;
      }
      if (!(yield* lineageIn(store)(row.run)).includes(planRun)) {
        continue;
      }
      branch = on;
      const mr = yield* mergeRequestOf(row.run);
      const id = mr === null ? null : yield* mrIdIn(mr, placedOf(row, {}).cwd, runShell);
      const state = id === null ? undefined : states.get(id);
      if (state !== undefined && state !== "open") {
        return null;
      }
    }
    return branch;
  });

  const branchAskOf = Effect.fn("Engine.branchAskOf")(function* (ask: {
    readonly generation: Generation;
    readonly runId: string;
    readonly from: string;
    readonly input: Readonly<Record<string, Schema.Json>>;
    readonly provenance: Readonly<Record<string, string>>;
    readonly options: Readonly<Record<string, string>>;
  }) {
    const { generation } = ask;
    const inputs = yield* branchInputs(generation, ask.input, ask.options);
    const source = fieldWith(generation.hints, "work-source");
    const reviewed =
      source !== undefined &&
      inputs[`${source}_kind`] === "review" &&
      fieldWith(generation.hints, "diff-target") === undefined
        ? yield* reviewedTarget(inputs[source] ?? "")
        : null;
    if (reviewed !== null) {
      inputs[REVIEWED] = reviewed;
    }
    const planRun = planRunOf(workSourceOf({ inputs, strategies: generation.hints })?.value ?? "");
    const taskBranch = planRun === null ? null : yield* plannedOn(planRun, ask.runId);
    const given =
      ontoOf({ inputs, strategies: generation.hints }) === null
        ? yield* mrIdOf(pointedAt(generation, ask.input), ask.from)
        : null;
    const target =
      given === null
        ? null
        : yield* forgeTargetOf(given, ask.from, runShell).pipe(
            Effect.mapError(
              (failure) =>
                new HostRefused({
                  reason: `"${generation.id}" could not be given a checkout: ${failure.reason}`,
                }),
            ),
          );
    return {
      cwd: ask.from,
      name: ask.runId,
      inputs,
      strategies:
        reviewed === null ? generation.hints : { ...generation.hints, [REVIEWED]: "diff-target" },
      sources: ask.provenance,
      explicit: ask.options.branch ?? null,
      taskBranch,
      target,
      change: ask.options.change,
      stackedOn:
        ask.options.stacked === undefined
          ? undefined
          : changeOfKey(ask.options.repo ?? ".", ask.options.stacked),
      login: placing.env.gitlabLogin,
      githubLogin: placing.env.githubLogin,
      gitlabHost: yield* gitlabHostOf(placing.env).pipe(Effect.orElseSucceed(() => undefined)),
    } satisfies BranchAsk;
  });

  const startRefOf = Effect.fn("Engine.startRefOf")(function* (ask: {
    readonly generation: Generation;
    readonly runId: string;
    readonly from: string;
    readonly project: string;
    readonly branchBase?: string | undefined;
    readonly input: Readonly<Record<string, Schema.Json>>;
    readonly provenance: Readonly<Record<string, string>>;
    readonly options: Readonly<Record<string, string>>;
  }) {
    const { generation } = ask;
    if (
      generation.checkout === "branch" &&
      ask.from === ask.project &&
      (yield* fanOutOf(generation, ask.input, ask.options, ask.from)) === null
    ) {
      const plan = yield* branchAskOf(ask).pipe(
        Effect.flatMap((asked) =>
          branchFor({
            ...asked,
            fetches:
              asked.stackedOn === undefined && (ontoOf(asked) !== null || asked.target !== null),
          }),
        ),
        Effect.option,
      );
      if (Option.isSome(plan) && plan.value.refused === null) {
        return ask.branchBase ?? plan.value.base;
      }
    }
    const field = fieldWith(generation.hints, "target-branch");
    const onto = field === undefined ? undefined : ask.input[field];
    if (!isText(onto) || Str.trim(onto) === "") {
      return yield* startOf(ask.project);
    }
    const branch = Str.trim(onto);
    const fetched = yield* fetchStartBranch(runShell, ask.project, branch);
    if (fetched.code !== 0) {
      return yield* refusedInput(`could not fetch ${branch} from origin: ${whatItSaid(fetched)}`);
    }
    return fetched.ref;
  });

  // WARNING: a child merging into another branch than its parent was admitted for is held to that branch's checks.
  const targetChecks = Effect.fn("Engine.targetChecks")(function* (
    ask: Parameters<typeof startRefOf>[0] & {
      readonly parent: string;
      readonly inherited: ReadonlyArray<VerifySpec>;
    },
  ) {
    const field = fieldWith(ask.generation.hints, "target-branch");
    const onto = field === undefined ? undefined : ask.input[field];
    if (!isText(onto) || Str.trim(onto) === "") {
      return ask.inherited;
    }
    const admittedFor =
      (yield* runRecords.control(TARGET_BRANCH, ask.parent)) ??
      (yield* defaultBase(runShell, ask.project));
    if (Str.trim(onto) === admittedFor) {
      return ask.inherited;
    }
    const read = yield* approvedAt(ask.project, userDir, yield* startRefOf(ask)).pipe(
      Effect.provideContext(bun),
    );
    return [
      ...read,
      ...Arr.filter(ask.inherited, (one) => !Arr.some(read, (named) => named.name === one.name)),
    ];
  });

  // WARNING: a checkout that cannot be cut is refused now, before anything exists to clean up.
  const placeRun = Effect.fn("Engine.placeRun")(function* (ask: {
    readonly generation: Generation;
    readonly runId: string;
    readonly from: string;
    readonly branchBase?: string | undefined;
    readonly request: CheckoutRequest;
    readonly input: Readonly<Record<string, Schema.Json>>;
    readonly provenance: Readonly<Record<string, string>>;
    readonly options: Readonly<Record<string, string>>;
    readonly task: string | null;
    readonly taskLabel?: string | undefined;
    readonly workspace?: string | null | undefined;
    readonly checkout?: Cut | null | undefined;
    readonly record: (receipt: Partial<Placing>) => Effect.Effect<void>;
  }) {
    const { generation, from } = ask;
    const failed = (cause: unknown) =>
      new HostRefused({
        reason: `"${generation.id}" could not be given a checkout: ${String(cause)}`,
      });
    let placed: Placed = { cwd: from, branch: null, workspace: null, worktree: null };
    let opened: Cut["opened"] = null;
    const fanOut =
      ask.checkout === undefined && generation.checkout !== "none"
        ? yield* fanOutOf(generation, ask.input, ask.options, from)
        : null;
    if (fanOut?.refusal) {
      return yield* new HostRefused({
        reason: `"${generation.id}" cannot run here: ${fanOut.refusal.message}`,
      });
    }
    if (ask.checkout === null) {
      return yield* new PlacementUncertain({
        reason: `a checkout from ${from} may have been cut for ${ask.runId} before the host stopped, and nothing records where. Remove it if it is there, and start again under a new request id.`,
      });
    }
    if (ask.checkout !== undefined) {
      ({ placed, opened } = ask.checkout);
    } else if (generation.checkout !== "none" && fanOut === null) {
      const branchAsk = yield* branchAskOf(ask);
      if (
        generation.checkout === "branch" &&
        (yield* repositoryName(runShell, from).pipe(Effect.mapError(failed))) === null
      ) {
        return yield* refusedInput(
          `"${generation.id}" builds on a worktree of its own, and ${from} is not a git checkout to cut one from. Start it from a checkout, or name one with --input workspace=/path/to/checkout.`,
        );
      }
      yield* ask.record({ checkout: null });
      const checkout = yield* checkoutFor(placing.herdr, {
        ...branchAsk,
        stateDir: placing.env.stateDir,
        workflow: generation.id,
        checkout: generation.checkout,
        branchBase: ask.branchBase,
        recordedBy: (at) =>
          Effect.gen(function* () {
            const rows = yield* store.runs;
            const others = Arr.filter(rows, (row) => row.run !== ask.runId);
            const recorders = Arr.map(
              Arr.filter(others, (row) => workingPlace(row).worktree?.path === at),
              (row) => row.run,
            );
            const latest = Option.getOrUndefined(
              Arr.findLast(others, (row) => workingPlace(row).worktree?.path === at),
            );
            if (latest === undefined) {
              return null;
            }
            const real = (dir: string) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
            const here = yield* real(at);
            const users: Array<string> = [];
            for (const row of others) {
              const cwd = yield* real(workingPlace(row).cwd);
              if (cwd === here || pipe(cwd, Str.startsWith(`${here}/`))) {
                users.push(row.run);
              }
            }
            const runs = new Set(
              Arr.flatMap([...recorders, ...users], (run) => [run, ...descendantsOf(rows, run)]),
            );
            return {
              run: latest.run,
              worktree: workingPlace(latest).worktree ?? null,
              live: unended([...runs]),
              release: releaseRuns([...runs]).pipe(
                Effect.filterOrElse(
                  (why) => why !== null,
                  () => agentIn(here),
                ),
              ),
            };
          }),
        claimed: (worktree) =>
          ask.record({
            checkout: {
              placed: { cwd: worktree.path, branch: null, workspace: null, worktree },
              opened: null,
            },
          }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new PlacementUncertain({
              reason: `"${generation.id}" could not be given a checkout: ${String(cause)}`,
            }),
        ),
      );
      if (checkout.refused !== null) {
        return yield* new HostRefused({
          reason: `"${generation.id}" could not be given a checkout: ${checkout.refused}`,
        });
      }
      placed = {
        cwd: checkout.cwd,
        branch: checkout.branch,
        workspace: null,
        worktree: checkout.worktree,
      };
      yield* ask.record({ checkout: { placed, opened } });
      if (checkout.note !== "") {
        yield* said({ runDir: runDir(dir, ask.runId) }, checkout.note);
      }
    }
    const pointed = yield* mrIdOf(pointedAt(generation, ask.input), placed.cwd);
    if (pointed !== null) {
      yield* store.noteMergeRequest(ask.runId, pointed, "placement");
    }
    // WARNING: a Task working on a Project's shared branch and filed nowhere is filed in that Project, or the Project's page and progress lose it.
    const filedIn = (made: TaskRecord) =>
      Effect.gen(function* () {
        if (made.project != null) {
          return made;
        }
        const sharing = yield* sharingProjectOf(placing.env, placed.cwd, [
          placed.branch ?? placed.worktree?.branch ?? "",
          ontoOf({
            inputs: Rec.filterMap(ask.input, (value) =>
              isText(value) ? Result.succeed(value) : Result.failVoid,
            ),
            strategies: generation.hints,
          }) ?? "",
        ]).pipe(Effect.orElseSucceed(() => null));
        const installation =
          sharing === null ? null : yield* hostInstallation(placing.env.stateDir);
        if (sharing === null || installation === null) {
          return made;
        }
        const filed: TaskRecord = {
          ...made,
          project: { installation, id: sharing.id },
          membership_seq: 1,
        };
        return filed;
      });
    if (ask.taskLabel === undefined) {
      // WARNING: the first Run of a queued Task adopts where it was placed; until then the Task had none.
      const queued =
        ask.task == null ? null : yield* readTask(ask.task).pipe(Effect.orElseSucceed(() => null));
      if (queued !== null && isQueued(queued)) {
        const { queued_at: _, ...placedTask } = queued;
        yield* writeTask(
          yield* filedIn({
            ...placedTask,
            workspace: opened?.id ?? ask.workspace ?? null,
            cwd: placed.cwd,
            root_pane: opened === null ? null : (placed.worktree?.root_pane_id ?? null),
          }),
        ).pipe(Effect.orElseSucceed(() => queued));
      }
      return { placed, task: ask.task };
    }
    // WARNING: a start about a Task's work joins that Task's workspace, wherever it came from.
    if (ask.workspace === undefined && opened === null) {
      const joined = yield* taskWorking(generation, ask, placed, pointed);
      if (joined !== null) {
        return { placed, task: joined.id };
      }
    }
    const label = opened?.label ?? ask.taskLabel;
    // WARNING: only a Herdr 1 placement records a workspace; core records none.
    const workspace = opened?.id ?? ask.workspace ?? null;
    const rootPane = opened === null ? null : (placed.worktree?.root_pane_id ?? null);
    const known =
      ask.workspace === undefined ? null : yield* taskOfWorkspace(workspace).pipe(Effect.orDie);
    const task =
      known ??
      (yield* newTask({
        workspace,
        label,
        cwd: placed.cwd,
        rootPane,
        herd: yield* machineHerd(placing.env).pipe(Effect.orElseSucceed(() => null)),
      }).pipe(
        Effect.flatMap(filedIn),
        Effect.flatMap((made) => writeTask(made)),
        Effect.orDie,
      ));
    return { placed, task: task.id };
  }, Effect.provideContext(bun));

  const taskWorking = Effect.fn("Engine.taskWorking")(function* (
    generation: Generation,
    ask: {
      readonly runId: string;
      readonly input: Readonly<Record<string, Schema.Json>>;
      readonly provenance: Readonly<Record<string, string>>;
      readonly options: Readonly<Record<string, string>>;
    },
    placed: Placed,
    mr: string | null,
  ) {
    const about = (ask: Parameters<typeof workOf>[0]) =>
      workOf(ask, runShell).pipe(Effect.orElseSucceed(() => null));
    const branch = yield* about({
      cwd: placed.cwd,
      branch: placed.branch,
      name: ask.runId,
      inputs: yield* branchInputs(generation, ask.input, ask.options),
      strategies: generation.hints,
      sources: ask.provenance,
    });
    const taskOf = (row: RunRow) =>
      row.task === null || row.run === ask.runId
        ? Effect.succeed(null)
        : readTask(row.task).pipe(Effect.orElseSucceed(() => null));
    if (mr !== null) {
      for (const row of yield* store.onMergeRequest(mr)) {
        const task = yield* taskOf(row);
        if (task !== null) {
          return task;
        }
      }
    }
    if (branch === null) {
      return null;
    }
    // WARNING: a work key is `<repo>#<branch>` and either may hold a "#", so each split names a branch.
    const parts = Str.split(branch, "#");
    const named = Arr.map(Arr.range(1, Math.max(1, parts.length - 1)), (at) =>
      Arr.join(parts.slice(at), "#"),
    );
    for (const row of yield* store.onBranch(named)) {
      const task = yield* taskOf(row);
      if (task === null || task.workspace !== null || unplaced(row)) {
        continue;
      }
      const at = placedOf(row, {});
      if (at.branch === null) {
        continue;
      }
      const recorded = { branch: at.branch, name: row.run, inputs: {} };
      // WARNING: Cleanup removes a Finished Task's checkout, so its branch is read from the repository it was started in.
      if (
        ((yield* about({ ...recorded, cwd: at.cwd })) ??
          (yield* about({ ...recorded, cwd: row.project }))) === branch
      ) {
        return task;
      }
    }
    return null;
  }, Effect.provideContext(bun));

  const herdHere = Effect.suspend(() =>
    machineHerd(placing.env).pipe(Effect.orElseSucceed(() => null)),
  );

  const claiming = yield* Effect.forEach(Array.from({ length: CLAIM_STRIPES }), () =>
    Semaphore.make(1),
  );
  const claimingOf = (request: string) => claiming[stripeOf(request)]!;

  // WARNING: a claim found already made may have placed something, so it is kept on refusal.
  const placeClaimed = Effect.fn("Engine.placeClaimed")(function* (row: RunRow, fresh: boolean) {
    const generation = live.get(row.generation);
    if (generation !== undefined) {
      yield* keepTarget(
        row.run,
        generation.hints,
        yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({}))),
      ).pipe(Effect.provideService(RunRecords, runRecords));
    }
    const placing = decodePlacing(row.placing ?? "");
    if (!unplaced(row) || generation === undefined || Option.isNone(placing)) {
      return row;
    }
    let receipt = placing.value;
    const strings = (text: string | null) =>
      decodeStrings(text ?? "{}").pipe(
        Effect.orElseSucceed(() => ({}) satisfies Record<string, string>),
      );
    const options = yield* strings(row.options);
    const placement = yield* Effect.gen(function* () {
      return yield* placeRun({
        generation,
        runId: row.run,
        from: placing.value.from,
        branchBase: placing.value.branchBase,
        request: yield* checkoutRequest(generation, options, placing.value.root ?? null),
        input: yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({}))),
        provenance: yield* strings(row.provenance),
        options,
        task: row.task,
        taskLabel: placing.value.taskLabel ?? undefined,
        workspace: placing.value.workspace,
        checkout: placing.value.checkout,
        record: (change) => {
          receipt = { ...receipt, ...change };
          return store.recordPlacing(row.run, encodePlacing(receipt));
        },
      });
    }).pipe(
      // WARNING: an uncertain placement keeps its claim, so a retry cannot open a second Run.
      Effect.tapErrorTag("HostRefused", () => (fresh ? store.forget(row.run) : Effect.void)),
      Effect.catchTag("PlacementUncertain", (failure) =>
        Effect.fail(new HostRefused({ reason: failure.reason })),
      ),
    );
    const attach = (task: string | null) =>
      store.place(row.run, { checkout: encodePlaced(placement.placed), task });
    const joined = placement.task;
    if (joined === null) {
      return yield* attach(null);
    }
    // WARNING: retention forgets a Task under its lock, so a Task found or carried before then is read again under it; a carried Task may have no record yet.
    return yield* withTaskLock(
      joined,
      Effect.gen(function* () {
        if (
          (yield* readTask(joined)) !== null ||
          (joined === row.task && !(yield* store.forgotten(joined)))
        ) {
          return yield* attach(joined);
        }
        const made = yield* newTask({
          workspace: null,
          label: placing.value.taskLabel ?? row.workflow,
          cwd: placement.placed.cwd,
          herd: yield* herdHere,
        }).pipe(Effect.flatMap(writeTask));
        return yield* attach(made.id);
      }),
    ).pipe(Effect.orDie, Effect.provideContext(bun));
  });

  // WARNING: a Run admitted for a Task keeps the revision and the briefing it was admitted with, whatever the Task says later.
  const pinToTask = (row: RunRow) => {
    const task = row.task;
    return task === null
      ? Effect.void
      : Effect.gen(function* () {
          const installation = yield* hostInstallation(placing.env.stateDir);
          const machines = new Map(
            Arr.map(yield* peersOf(placing.env.stateDir), (peer) => [peer.installation, peer.name]),
          );
          yield* pinRun({
            task,
            run: row.run,
            here:
              installation === null
                ? undefined
                : { installation, machines, stateDir: placing.env.stateDir },
          }).pipe(Effect.orElseSucceed(() => null));
          yield* appendEvent({
            task,
            id: `run:${row.run}`,
            kind: "run_started",
            text: `Run ${row.run} started`,
            source: { kind: "run", run: row.run },
          }).pipe(Effect.orElseSucceed(() => null));
        });
  };

  const finishTaken = (row: RunRow) => {
    const selection = decodedRowFieldsOf(row).placing?.selection;
    return selection === undefined
      ? Effect.void
      : finishSelection(runDir(dir, selection.source), selection, row.run, row.admitted).pipe(
          Effect.provideContext(bun),
        );
  };

  const placeAdmission = Effect.fn("Engine.placeAdmission")(function* (admission: Admission) {
    const claimed = yield* store.admit(admission);
    const row = yield* placeClaimed(claimed.row, claimed.fresh);
    yield* finishTaken(row);
    if (claimed.fresh || liveExecutions.has(row.execution)) {
      remember(row);
    }
    yield* pinToTask(row);
    return { row, fresh: claimed.fresh };
  });

  const claimAndPlace = (admission: Admission) =>
    claimingOf(admission.request).withPermits(1)(placeAdmission(admission));

  const executions: typeof Executions.Service = {
    stop: (runId) => stopTree(runId).pipe(Effect.provideContext(hostServices), Effect.orDie),
    stopped: (runId) =>
      routed(runId).pipe(
        Effect.flatMap((found) =>
          engine.poll(found.generation.registration.workflow, found.execution),
        ),
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => true),
      ),
  };

  const children: ChildrenApi = {
    start: (ask: ChildAsk) => lending(admitChild(ask)),
    result: (child: ChildRun) => lending(runChild(child)),
  };

  const admitChild = Effect.fn("Engine.children.start")(function* (given: ChildAsk) {
    const parentId = Option.getOrUndefined(yield* Effect.serviceOption(Run))?.id;
    if (parentId === undefined) {
      return yield* refused("a child is started from inside a Run");
    }
    const ask = { ...given, runId: parentId };
    const runId = childRunId(ask);
    return yield* claimingOf(runId).withPermits(1)(admitInvocation(ask, runId));
  });

  const admitInvocation = Effect.fn("Engine.children.admitInvocation")(function* (
    ask: ChildAsk & { readonly runId: string },
    runId: string,
  ) {
    const parent = yield* store.run(ask.runId);
    if (parent === null) {
      return yield* refused(`no run "${ask.runId}" was started here`);
    }
    const generation = yield* resolve({
      project: parent.project,
      id: ask.workflow === "self" ? parent.workflow : ask.workflow,
    }).pipe(Effect.mapError((failure) => refused(failure.reason)));
    const parentOptions = yield* decodeStrings(parent.options ?? "{}").pipe(
      Effect.orElseSucceed(() => {
        const none: Record<string, string> = {};
        return none;
      }),
    );
    // WARNING: options are serialisable; no parent Context, service or Layer crosses to the child.
    const parentPreferences = yield* preferencesFromOptions(parentOptions).pipe(
      Effect.mapError((cause) => refused(`claudeSubagents: ${String(cause)}`)),
    );
    const { claudeSubagents, ...preferences } = foldPreferences([
      parentPreferences,
      ...(yield* AgentScopes),
    ]);
    const inherited: Record<string, string> = preferences;
    if (claudeSubagents !== undefined) {
      inherited.claudeSubagents = encodeSubagents(claudeSubagents);
    }
    const asked = { ...inherited, ...ask.options };
    yield* refuseOptions(generation, asked).pipe(
      Effect.mapError((failure) => refused(failure.reason)),
    );
    yield* refuseAgent(generation, asked).pipe(
      Effect.mapError((failure) => refused(failure.reason)),
    );
    const root = Option.match(decodePlacing(parent.placing ?? ""), {
      onNone: () => null,
      onSome: (receipt) => receipt.root ?? null,
    });
    const request = yield* checkoutRequest(generation, asked, root).pipe(
      Effect.mapError((failure) => refused(failure.reason)),
    );
    const from = request.kind === "existing" ? request.path : placedOf(parent, parentOptions).cwd;
    const previous = yield* store.requested(runId);
    const parentTarget: Record<string, string> =
      previous === null
        ? yield* inheritedTarget(generation, {
            input: ask.input,
            parent: parent.run,
            task: ask.ownTask === true ? null : parent.task,
          }).pipe(Effect.mapError((failure) => refused(failure.reason)))
        : {};
    const field = fieldWith(generation.hints, "target-branch");
    if (previous !== null && field !== undefined && unnamedTarget(ask.input[field])) {
      const sources = yield* decodeStrings(previous.provenance ?? "{}").pipe(Effect.orDie);
      if (sources[field] === TYPED) {
        const saved = (yield* decodeInput(previous.input).pipe(Effect.orDie))[field];
        if (isText(saved)) {
          parentTarget[field] = saved;
        }
      }
    }
    const settled = yield* settleInput(generation.fields, {
      json: Rec.filter(ask.input, (_, name) => !(name in parentTarget)),
      text: parentTarget,
    }).pipe(
      Effect.flatMap((given) => settleTargets(generation, given, from, previous === null)),
      Effect.mapError((failure) => refused(failure.reason)),
    );
    const payload = yield* Schema.decodeEffect(generation.registration.workflow.payloadSchema)({
      runId,
      input: settled.input,
    }).pipe(Effect.mapError((cause) => refused(`${REFUSED_INPUT}: ${cause.message}`)));
    const launch = Option.getOrUndefined(
      Arr.findFirst(Rec.toEntries(generation.hints), ([, strategy]) =>
        EXCLUSIVE_STRATEGIES.includes(strategy),
      ),
    )?.[0];
    const taskLabel =
      ask.ownTask === true && previous === null
        ? yield* freshTaskLabel(
            { ...placing.env, cwd: from },
            {
              workflow: generation.id,
              inputs: launch === undefined ? {} : { [launch]: settled.input[launch] ?? null },
            },
            options?.namesTasks === true,
          ).pipe(Effect.provideContext(bun))
        : null;
    const claimed = yield* placeAdmission({
      // WARNING: the invocation is the claim; changed input is refused, not run twice.
      request: runId,
      run: runId,
      workflow: generation.id,
      project: parent.project,
      input: settled.input,
      provenance: settled.provenance,
      options: launchOptions(generation, asked),
      placing: encodePlacing({ from, taskLabel, root, closes: generation.closes }),
      generation: generation.name,
      execution: yield* generation.registration.workflow.executionId(payload),
      task: ask.ownTask === true ? null : parent.task,
      parent: ask.runId,
    }).pipe(Effect.mapError((failure) => refused(failure.reason)));
    // WARNING: a child's checks are frozen from its parent, grants included, never read when it asks.
    const inheritedChecks = request.kind === "existing" ? [] : yield* approvedOf(dir, parent.run);
    const parentChecks =
      request.kind !== "existing" && previous === null
        ? yield* targetChecks({
            generation,
            runId,
            from,
            project: parent.project,
            parent: parent.run,
            input: settled.input,
            provenance: settled.provenance,
            options: asked,
            inherited: inheritedChecks,
          }).pipe(Effect.mapError((failure) => refused(failure.message)))
        : inheritedChecks;
    yield* freezeApproved({
      dir,
      runId: claimed.row.run,
      project: request.kind === "existing" ? request.path : parent.project,
      userDir,
      approved: parentChecks.length > 0 ? parentChecks : undefined,
    }).pipe(Effect.provideContext(bun), Effect.ignore({ log: "Unhandled" }));
    yield* seedIntentOf({ dir, row: claimed.row, generation, seed: undefined, parent }).pipe(
      Effect.provideContext(bun),
      Effect.ignore({ log: "Unhandled" }),
    );
    if (claimed.fresh) {
      yield* recordFeatures(claimed.row.run, generation.slices === true).pipe(
        Effect.provideContext(bun),
      );
    }
    if (claimed.row.accepted === null) {
      yield* attachInto(claimed.row);
    }
    // WARNING: a sweep must not dispatch a child with no parent to wake; the parent hands its children over here.
    yield* store.accepted(claimed.row.run);
    const at = yield* CurrentStep;
    if (at !== null && claimed.fresh) {
      yield* noteStep(runDir(dir, parent.run), {
        kind: "child",
        key: at.key,
        run: claimed.row.run,
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    }
    return {
      runId: claimed.row.run,
      workflow: generation.id,
      invocation: ask.invocation,
      fresh: claimed.fresh,
    };
  });

  const runChild = Effect.fn("Engine.children.result")(function* (child: ChildRun) {
    const found = yield* routed(child.runId).pipe(
      Effect.mapError((failure) => refused(failure.reason)),
    );
    const row = yield* store.run(child.runId);
    if (row === null) {
      return yield* refused(`no run "${child.runId}" was started here`);
    }
    const payload = yield* payloadOf(found.generation.registration, row).pipe(
      Effect.mapError(() => refused(`${found.generation.entry} no longer takes ${row.input}`)),
    );
    if (row.parent !== null) {
      yield* runRecords.setControl(AWAITED, row.parent, "", child.runId);
    }
    // WARNING: runs on the parent's fiber; a child's completion wakes the parent and interrupting the parent reaches the child.
    const workflow = found.generation.registration.workflow;
    const written = Schema.encodeUnknownOption(Schema.toCodecJson(workflow.errorSchema));
    // WARNING: no yield may sit between this and the engine's registration, or a finished child re-runs under the same id.
    const derived = row.execution === (yield* workflow.executionId(payload));
    return yield* Effect.suspend(() =>
      derived
        ? // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A loaded child's erased error schema is encoded and translated to WorkflowError below.
          workflow.execute(payload)
        : // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Saved execution ids use the same erased child error schema and translation below.
          engine.execute(workflow, {
            executionId: row.execution,
            payload,
            suspendedRetrySchedule: workflow.suspendedRetrySchedule,
          }),
    ).pipe(
      Effect.onExit((exit) =>
        row.parent === null || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
          ? Effect.void
          : runRecords.setControl(AWAITED, row.parent, null, child.runId),
      ),
      Effect.mapError((failure) => {
        if (isWorkflowError(failure)) {
          return failure;
        }
        const encoded = written(failure);
        const text =
          Option.isSome(encoded) && isJson(encoded.value) ? asJsonText(encoded.value) : "";
        return refused(`${child.workflow} failed: ${text}`);
      }),
    );
  });

  const crash = (point: CrashPoint) =>
    crashAt === point
      ? currentPid.pipe(
          Effect.flatMap((pid) => signalProcess(pid, "SIGKILL")),
          Effect.asVoid,
        )
      : Effect.void;

  const payloadOf = (registration: Registration, row: RunRow) =>
    decodeInput(row.input).pipe(
      Effect.flatMap((input) =>
        Schema.decodeEffect(registration.workflow.payloadSchema)({
          runId: row.run,
          input,
        }),
      ),
    );

  // WARNING: nothing happens where the module is unregistered or no longer takes its input; the row stays for a repair.
  const handOver = Effect.fn("Engine.handOver")(function* (row: RunRow, clear = true) {
    const generation = live.get(row.generation);
    if (generation === undefined || unplaced(row)) {
      return false;
    }
    const payload = yield* payloadOf(generation.registration, row).pipe(Effect.result);
    if (payload._tag === "Failure") {
      return false;
    }
    yield* attachInto(row);
    yield* crash("admitted");
    const before = entriesOf.get(generation.registration.workflow)?.get(row.run) ?? 0;
    const old = yield* parkedOf(row.run);
    if (clear) {
      yield* clearParked(row.run);
    }
    yield* releaseEntry(row.run);
    // WARNING: upstream retries a send it cannot route without end; the row stays unaccepted for the next host.
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The registered author's erased error schema reaches this discard call; failures become defects below.
    yield* engine
      .execute(generation.registration.workflow, {
        executionId: row.execution,
        payload: payload.success,
        discard: true,
      })
      .pipe(
        Effect.orDie,
        Effect.timeoutOrElse({
          duration: HAND_OVER_TIMEOUT,
          orElse: () => {
            const refusal = `the engine did not take ${row.run} within ${HAND_OVER_TIMEOUT}; it is recorded, and the next host start hands it over`;
            return Effect.logWarning(refusal).pipe(
              Effect.andThen(Effect.fail(new HostRefused({ reason: refusal }))),
            );
          },
        }),
        Effect.onError(() =>
          clear && (entriesOf.get(generation.registration.workflow)?.get(row.run) ?? 0) === before
            ? restoreParked(row.run, old)
            : Effect.void,
        ),
      );
    yield* crash("executed");
    yield* store.accepted(row.run);
    return true;
  });

  const attachInto = (row: RunRow) =>
    Effect.gen(function* () {
      const own = Option.match(decodeAskedAttachments(row.asked ?? "{}"), {
        onNone: () => [],
        onSome: (asked) => asked.attachments ?? [],
      });
      const inherited: Array<string> = [];
      for (const from of (yield* lineageIn(store)(row.run)).slice(1)) {
        for (const one of yield* listAttachments(attachmentsDir(runDir(dir, from)))) {
          inherited.push(one.path);
        }
      }
      yield* copyInto(attachmentsDir(runDir(dir, row.run)), [...own, ...inherited]);
    }).pipe(
      Effect.provideContext(bun),
      Effect.catch((cause) =>
        Effect.logWarning(`${row.run}'s attachments could not be copied: ${reason(cause)}`),
      ),
    );

  // WARNING: the row is read again under the claim, since another pass may have placed or handed it over.
  const recoverAdmission = (row: RunRow) =>
    claimingOf(row.request).withPermits(1)(
      store.run(row.run).pipe(
        Effect.flatMap((now) =>
          now === null || now.accepted !== null
            ? Effect.succeed(false)
            : placeClaimed(now, false).pipe(Effect.tap(finishTaken), Effect.flatMap(handOver)),
        ),
        Effect.catchTag("HostRefused", (failure) =>
          Effect.logWarning(`${row.run} was not started: ${failure.reason}`).pipe(Effect.as(false)),
        ),
      ),
    );

  // WARNING: the engine keeps one completion, so every recorded answer may be handed again.
  const reconcileAnswers = (reached: (run: string) => boolean = () => true) =>
    Effect.gen(function* () {
      const woken: Array<string> = [];
      for (const row of yield* store.runs) {
        if (!reached(row.run)) {
          continue;
        }
        const generation = live.get(row.generation);
        if (generation === undefined) {
          continue;
        }
        if (yield* wakingOf(reconcileRun(row, generation), row.run)) {
          woken.push(row.run);
        }
      }
      return woken;
    });

  // WARNING: every answer is handed while the Run is seen stopped; waiting for it to stop again after the first wakes it could take hours.
  const reconcileRun = (row: RunRow, generation: Generation) =>
    Effect.gen(function* () {
      const rows = yield* store.asked(row.run);
      const answered = Arr.filter(rows, (one) => one.answer !== null && one.asker === null);
      if (answered.length === 0) {
        return false;
      }
      const state = pollStatus(
        yield* engine.poll(generation.registration.workflow, row.execution),
        generation.entry,
      );
      if (state.status !== "suspended") {
        return false;
      }
      const before = entriesOf.get(generation.registration.workflow)?.get(row.run) ?? 0;
      const old = yield* parkedOf(row.run);
      yield* clearParked(row.run);
      for (const one of answered) {
        yield* handWithin(row.run, generation.registration, {
          name: rootOf(rows, one.decision),
          executionId: row.execution,
          value: one.answer ?? "",
        });
      }
      if (yield* waitForEntry(generation.registration.workflow, row.run, before)) {
        return true;
      }
      yield* restoreParked(row.run, old);
      return false;
    });

  const entryOf = (name: string) =>
    Option.getOrUndefined(Arr.findFirst(known, (route) => route.name === name))?.entry ?? "";
  const keptHints = (name: string) =>
    Option.getOrUndefined(Arr.findFirst(known, (route) => route.name === name))?.hints ?? undefined;

  const claimOf = (runId: string) =>
    recordedClaims(claimPath(dir, runId)).pipe(
      Effect.map((held) =>
        held.length === 0
          ? null
          : Arr.join(
              Arr.map(held, (one) => one.slug),
              ", ",
            ),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
    );

  // WARNING: only a Live Run's engine status is kept; a History Run's is read and dropped.
  const initialRuns = yield* store.runs;
  const liveExecutions = new Set(Arr.map(initialRuns, (row) => row.execution));
  const initialIds = Arr.map(initialRuns, (row) => row.run);
  yield* materializeFindings(dir, initialIds).pipe(Effect.provideContext(bun));
  yield* Effect.forEach(yield* store.pending, finishTaken, { discard: true });
  const finished = new Map<string, typeof RunStatus.Type>();
  const shared: KeptViews | undefined =
    options?.keep === undefined ? undefined : { revision: options.keep.revision, views: new Map() };
  const polled = Effect.fn("Engine.polled")(function* (generation: Generation, execution: string) {
    const workflow = generation.registration.workflow;
    const status = pollStatus(
      yield* engine.poll(workflow, execution),
      generation.entry,
      workflow.successSchema,
      workflow.errorSchema,
    );
    if (
      (status.status === "complete" || status.status === "failed") &&
      liveExecutions.has(execution)
    ) {
      finished.set(execution, status);
    }
    return status;
  });

  // WARNING: query by shard and processed; by entity alone it scans every message on each sweep.
  const wakeOf = Effect.fn("Engine.wakeOf")(function* (execution: string) {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sql)) {
      return null;
    }
    const rows = yield* sql.value<{ readonly deliver_at: number | null }>`
      SELECT deliver_at FROM cluster_messages
      WHERE shard_id = ${ONE_SHARD} AND processed = 0
        AND entity_type = 'Workflow/-/DurableClock' AND entity_id = ${execution}
      ORDER BY deliver_at LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const at = rows[0]?.deliver_at ?? null;
    return at === null ? null : DateTime.formatIso(DateTime.makeUnsafe(Number(at)));
  });

  const asleep = new Map<
    string,
    { readonly status: typeof RunStatus.Type; readonly wakes: string | null; readonly at: number }
  >();
  const stillAsleep = (execution: string) =>
    touches !== undefined && asleep.get(execution)?.at === touches.of(execution);
  const engineSays = Effect.fn("Engine.engineSays")(function* (
    generation: Generation,
    execution: string,
  ) {
    const done = finished.get(execution);
    if (done !== undefined) {
      return { status: done, wakes: null };
    }
    const kept = asleep.get(execution);
    if (kept !== undefined && stillAsleep(execution)) {
      return kept;
    }
    // WARNING: read the count before polling, so a write landing during the poll is not missed.
    const at = touches?.of(execution);
    const status = yield* polled(generation, execution);
    if (status.status !== "suspended") {
      asleep.delete(execution);
      return { status, wakes: null };
    }
    const read = { status, wakes: yield* wakeOf(execution), at: at ?? Number.NaN };
    if (at !== undefined && liveExecutions.has(execution)) {
      asleep.set(execution, read);
    }
    return read;
  });

  type ViewBatch = {
    readonly records: RunRecordsApi;
    readonly controls: ReadonlyMap<string, ReadonlyArray<ControlRow>>;
  };

  const batchFor = (rows: ReadonlyArray<RunRow>) => {
    if (rows.length <= 1) {
      return Effect.undefined satisfies Effect.Effect<ViewBatch | undefined>;
    }
    const ids = Arr.map(rows, (row) => row.run);
    return Effect.map(
      runRecords.controlsIn(ids),
      (controls) =>
        ({
          records: readAhead(runRecords, ids),
          controls,
        }) satisfies ViewBatch,
    );
  };

  const viewOf = Effect.fn("Engine.viewOf")(function* (
    row: RunRow,
    read?: FileSystem.FileSystem,
    load = false,
    batch?: ViewBatch,
  ) {
    const fs = read ?? hostFs;
    const viewRecords: RunRecordsApi =
      batch !== undefined
        ? batch.records
        : yield* Effect.map(runRecords.factsUnder(row.run, ""), (rows) => {
            const byName = new Map(Arr.map(rows, (one) => [one.name, one.data] as const));
            return {
              ...runRecords,
              fact: (run, name) =>
                run === row.run
                  ? Effect.succeed(byName.get(name) ?? null)
                  : runRecords.fact(run, name),
            } satisfies RunRecordsApi;
          });
    const viewBun = Context.add(bun, RunRecords, viewRecords);
    const fields = decodedRowFieldsOf(row);
    const input = fields.input;
    const placing = fields.placing;
    const report = fields.report;
    const linkNotices = yield* readLinkDeliveries(runDir(dir, row.run)).pipe(
      Effect.provideContext(viewBun),
    );
    const admitted = {
      requestedBy: placing?.requestedBy,
      ...(placing?.heals !== undefined && { heals: placing.heals }),
      closes: placing?.closes,
      report,
      linkNotices: linkNotices.length === 0 ? undefined : linkNotices,
      stepNotes: (yield* readStepSteering(runDir(dir, row.run)).pipe(
        Effect.provideContext(viewBun),
      )).notes,
      runId: row.run,
      workflow: row.workflow,
      project: row.project,
      task: row.task,
      parent: row.parent,
      registration: row.generation,
      entry: entryOf(row.generation),
      input,
      provenance: fields.provenance,
      options: yield* optionsNow(dir, row.run, fields.options).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideContext(viewBun),
      ),
    };
    const { cwd, branch, workspace, worktree } = placedOf(row, admitted.options);
    const outcome = admitted.options.outcome ?? UNSPECIFIED;
    // WARNING: only a Run asked for by itself registers its generation; a scan over History must not.
    const generation = load ? yield* onDemand(row.generation) : live.get(row.generation);
    const controls =
      batch !== undefined ? batch.controls : yield* viewRecords.controlsIn([row.run]);
    const control = (name: string) =>
      Option.getOrNull(
        Option.map(
          Arr.findFirst(controls.get(row.run) ?? [], (one) => one.control === name),
          (one) => one.data,
        ),
      );
    const parked = control(PARKED);
    const projectedRecovery =
      viewRecords.recoveryState === undefined
        ? Option.none()
        : Option.some(yield* viewRecords.recoveryState(row.run));
    const { recovery, lastPark } = Option.isSome(projectedRecovery)
      ? {
          recovery:
            projectedRecovery.value === null
              ? []
              : Option.getOrElse(
                  decodeRecoveryMetrics(projectedRecovery.value.recent_json),
                  () => [],
                ),
          lastPark:
            projectedRecovery.value?.last_halt_at == null
              ? undefined
              : {
                  at: projectedRecovery.value.last_halt_at,
                  park: projectedRecovery.value.last_halt_park ?? undefined,
                },
        }
      : yield* Effect.map(
          readMetrics(evidenceDir(dir, row.run)).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideContext(viewBun),
          ),
          (metrics) => ({
            recovery: recoveriesIn(metrics),
            lastPark: Option.getOrUndefined(Arr.findLast(metrics, (line) => line.kind === "halt")),
          }),
        );
    const info =
      parked === null
        ? null
        : ((yield* parkInfoOf(control(PARK_INFO))) ?? {
            ...parkOf(parkCauseOf(control(PARK_CAUSE))),
            id: lastPark?.park ?? lastPark?.at ?? row.admitted,
            since: lastPark?.at ?? row.admitted,
          });
    const catalogue = yield* Effect.serviceOption(Artefacts);
    const reading: Types.Mutable<Pick<RunView, "narratives">> = {};
    if (Option.isSome(catalogue)) {
      reading.narratives = yield* catalogue.value.reports(row.run);
    }
    const about = {
      ...reading,
      ...admitted,
      strategies: generation?.hints ?? keptHints(row.generation) ?? targetIn(input),
      cwd,
      branch,
      workspace,
      worktree,
      outcome,
      created: row.admitted,
      waiting: yield* steered(row.run),
      controls: Arr.filter([HOLD, STOP], (one) => control(one) !== null),
      parked,
      park: parked === null ? null : parkWithRecovery(info!, recovery),
      recovery: Arr.map(recovery.slice(-20), recoveryLine),
      awaiting: yield* decodeAwaiting(control(AWAITING)).pipe(Effect.orElseSucceed(() => null)),
      usage: yield* Schema.decodeUnknownEffect(UsageWaitJson)(control(USAGE)).pipe(
        Effect.orElseSucceed(() => null),
      ),
      mr: yield* recordedMergeRequest(row.run).pipe(Effect.provideContext(viewBun)),
      landing: yield* readLanding(runDir(dir, row.run)).pipe(Effect.provideContext(viewBun)),
      measurement:
        outcome === "performance"
          ? finalMeasurementLine(
              yield* readMeasurements(evidenceDir(dir, row.run)).pipe(
                Effect.provideContext(viewBun),
                Effect.orElseSucceed(() => [] satisfies ReadonlyArray<Measurement>),
              ),
            )
          : null,
    };
    if (generation === undefined) {
      const recorded = yield* RunRecords.use((records) => records.fact(row.run, TERMINAL)).pipe(
        Effect.provideContext(viewBun),
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RunStatus))),
        Effect.orElseSucceed(() => null),
      );
      const finished = yield* finishedOnRecord(runDir(dir, row.run)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideContext(viewBun),
      );
      return {
        ...about,
        status:
          recorded?.status === "failed"
            ? { ...recorded, entry: admitted.entry || recorded.entry }
            : recorded?.status === "complete"
              ? recorded
              : finished !== null
                ? { status: "ended" as const, at: finished }
                : { status: "pending" as const },
        diagnostic:
          unavailable.get(row.generation) ?? `${row.generation} is not registered in this host`,
      };
    }
    if (heldAtEntry.has(row.run)) {
      return {
        ...about,
        status: { status: "pending" as const },
        wakes: null,
        diagnostic: `${row.run} is held at entry after recovery; resume or stop it to proceed`,
      };
    }
    const { status, wakes } = yield* engineSays(generation, row.execution);
    // WARNING: a failed Run keeps its claim, which may guard half-done shared work.
    const kept = status.status === "failed" ? yield* claimOf(row.run) : null;
    return {
      ...about,
      status,
      wakes,
      diagnostic:
        kept === null
          ? null
          : `claim on ${kept} retained; recovery required: a new Run of ${row.workflow} takes it over and closes this Run's agents`,
    };
  });

  const setControl = Effect.fn("Engine.setControl")(function* (
    runId: string,
    control: string,
    set: boolean,
  ) {
    yield* runRecords.setControl(control, runId, set ? yield* nowIso : null);
  });

  const controlsOf = Effect.fn("Engine.controlsOf")(function* (runId: string) {
    const set: Array<string> = [];
    for (const control of [HOLD, STOP]) {
      // oxlint-disable-next-line collie/no-n-plus-one-query -- Checks the 2 fixed control flags on one held Run; served from HeldRecords.
      if ((yield* runRecords.control(control, runId)) !== null) {
        set.push(control);
      }
    }
    return set;
  });

  const parkNow = Effect.fn("Engine.parkNow")(function* (row: RunRow) {
    const parked = (yield* runRecords.control(PARKED, row.run)) !== null;
    const saved = yield* parkInfoOf(yield* runRecords.control(PARK_INFO, row.run));
    if (saved !== null || !parked) {
      return { parked, id: saved?.id };
    }
    const halt = Arr.findLast(
      yield* readMetrics(evidenceDir(dir, row.run)),
      (line) => line.kind === "halt",
    );
    return {
      parked,
      id: Option.getOrUndefined(halt)?.park ?? Option.getOrUndefined(halt)?.at ?? row.admitted,
    };
  });

  const stillAtPark = Effect.fn("Engine.stillAtPark")(function* (runId: string, healing: string) {
    const row = yield* store.run(runId);
    const park = row === null ? undefined : yield* parkNow(row);
    if (!park?.parked || park.id !== healing) {
      return yield* new HostRefused({
        reason: `${runId} has left park ${healing}, the one its Heal was started for`,
      });
    }
  });

  // WARNING: return only once the run has settled, or a completion landing mid-wake is lost.
  const wake = Effect.fn("Engine.wake")(function* (
    runId: string,
    found: {
      readonly generation: Generation;
      readonly execution: string;
    },
    recoveryPark?: string,
    since?: number,
    answerAtEntry = false,
    healing?: string,
  ) {
    if (healing !== undefined) {
      yield* stillAtPark(runId, healing);
    }
    const claim =
      recoveryPark === undefined
        ? undefined
        : Option.getOrUndefined(
            Arr.findLast(
              yield* readMetrics(evidenceDir(dir, runId)),
              (line) =>
                line.park === recoveryPark &&
                line.action === "resumed" &&
                line.outcome === "claimed",
            ),
          );
    const recoveryEntered = () =>
      readStepLines(runDir(dir, runId)).pipe(
        Effect.map(
          (lines) =>
            claim !== undefined &&
            (claim.entries === undefined
              ? Arr.some(
                  lines,
                  (line) => line.kind === "entry" && epochMs(line.at) >= epochMs(claim.at),
                )
              : Arr.filter(lines, (line) => line.kind === "entry").length > claim.entries),
        ),
      );
    if (recoveryPark !== undefined) {
      if (yield* recoveryEntered()) {
        return true;
      }
      const row = yield* store.run(runId);
      const waiting = row === null ? [] : yield* steered(runId);
      if (
        claim === undefined ||
        row === null ||
        (yield* parkNow(row)).id !== recoveryPark ||
        (yield* controlsOf(runId)).length > 0 ||
        Arr.some(
          waiting,
          (one) =>
            isUnanswered(one) ||
            isSetAside(waiting, one) ||
            (one.asker != null && one.answer === null),
        )
      ) {
        return yield* new HostRefused({
          reason: "The park is no longer eligible for automatic resume",
        });
      }
    }
    const workflow = found.generation.registration.workflow;
    const status = pollStatus(
      yield* engine.poll(workflow, found.execution),
      found.generation.entry,
    ).status;
    if (status === "suspended") {
      const entries = entriesOf.get(workflow);
      const before = entries?.get(runId) ?? 0;
      // WARNING: a later attempt already took the run up; waking again re-runs it.
      if (since !== undefined && before > since) {
        return false;
      }
      disarm(runId);
      const old = yield* parkedOf(runId);
      yield* clearParked(runId);
      if (recoveryPark !== undefined) {
        yield* crash("recovery-park-cleared");
      }
      yield* engine
        .resume(workflow, found.execution)
        .pipe(Effect.onError(() => restoreParked(runId, old)));
      const entered = yield* waitForEntry(workflow, runId, before);
      if (!entered) {
        yield* restoreParked(runId, old);
        return yield* new HostRefused({ reason: `${runId} did not take up its suspended work` });
      }
    }
    // WARNING: a settle left to run on still holds this Run's wake permit next, before any later wake.
    if (answerAtEntry && recoveryPark === undefined) {
      yield* Effect.forkIn(wakingOf(settle(found), runId), hostScope);
    } else {
      yield* settle(found);
    }
    if (recoveryPark !== undefined) {
      yield* crash("recovery-entered");
    }
    if (recoveryPark !== undefined && !(yield* recoveryEntered())) {
      return yield* new HostRefused({
        reason: `${runId} has not recorded entry after its recovery claim`,
      });
    }
    return recoveryPark !== undefined || status === "suspended";
  }, wakingOf);

  // WARNING: a control read at a boundary is read again after the suspend, or a release landing before it is lost.
  const armed = new Map<string, { since: number }>();
  const stopsHeard = new Map<string, number>();
  // WARNING: a Run woken by anyone has been woken for every boundary it was armed at.
  const disarm = (runId: string) => {
    for (const key of armed.keys()) {
      if (pipe(key, Str.endsWith(`\u0000${runId}`))) {
        armed.delete(key);
      }
    }
  };
  const boundary = (
    read: Effect.Effect<boolean>,
    control: string,
    runId: string,
    entered: HostWorkflow,
  ) =>
    Effect.tap(read, (on) => {
      if (on && control === STOP) {
        stopsHeard.set(runId, (stopsHeard.get(runId) ?? 0) + 1);
      }
      const key = `${control}\u0000${runId}`;
      if (!on) {
        armed.delete(key);
        return Effect.void;
      }
      // WARNING: the watch wakes only the newest attempt that read the control, not one a later wake already re-entered.
      const since = entriesOf.get(entered)?.get(runId) ?? 0;
      const watching = armed.get(key);
      if (watching !== undefined) {
        watching.since = since;
        return Effect.void;
      }
      const token = { since };
      armed.set(key, token);
      const current = () => armed.get(key) === token;
      return Effect.gen(function* () {
        const found = yield* routed(runId);
        const workflow = found.generation.registration.workflow;
        yield* untilExecution(
          engine
            .poll(workflow, found.execution)
            .pipe(Effect.map((result) => pollStatus(result, found.generation.entry).status)),
          (status) => status !== "pending" || !current(),
          WAKE_INTERVAL,
        );
        if (!current()) {
          return;
        }
        armed.delete(key);
        if (!(yield* controlsOf(runId)).includes(control)) {
          yield* wake(runId, found, undefined, token.since);
        }
      }).pipe(
        Effect.ignore,
        Effect.ensuring(Effect.sync(() => current() && armed.delete(key))),
        Effect.provideService(RunRecords, runRecords),
        Effect.forkIn(hostScope),
        Effect.asVoid,
      );
    });

  // WARNING: a Run still awake when stopped can sleep without reading the stop, as an ask does, so it is woken once asleep.
  const wakeOnSleep = (
    runId: string,
    found: { readonly generation: Generation; readonly execution: string },
    heard: number,
  ) =>
    untilExecution(
      engine
        .poll(found.generation.registration.workflow, found.execution)
        .pipe(Effect.map((result) => pollStatus(result, found.generation.entry).status)),
      (status) => status !== "pending",
      WAKE_INTERVAL,
    ).pipe(
      Effect.flatMap((status) =>
        Effect.gen(function* () {
          if (
            status === "suspended" &&
            (stopsHeard.get(runId) ?? 0) === heard &&
            (yield* controlsOf(runId)).includes(STOP)
          ) {
            yield* wake(runId, found);
          }
        }),
      ),
      Effect.ignore,
      Effect.provideService(RunRecords, runRecords),
      Effect.forkIn(hostScope),
      Effect.asVoid,
    );

  const settle = (found: { readonly generation: Generation; readonly execution: string }) =>
    untilExecution(
      engine
        .poll(found.generation.registration.workflow, found.execution)
        .pipe(Effect.map((result) => pollStatus(result, found.generation.entry).status)),
      (status) => status !== "pending",
      WAKE_INTERVAL,
      undefined,
      options?.settleTries ?? WAKE_TRIES,
    ).pipe(Effect.ignore);

  const asked = Effect.fn("Engine.asked")(function* (runId: string) {
    const rows = yield* store.asked(runId);
    const none: ReadonlyArray<Solution> = [];
    return yield* Effect.forEach(rows, (row) =>
      decodeOptions(row.options).pipe(
        Effect.orElseSucceed(() => none),
        Effect.map((options) => {
          const question = {
            name: row.decision,
            prompt: row.prompt,
            options: recommendedFirst(options),
            answer: row.answer,
            asked: row.asked,
            answered: row.answered,
            by: row.answerer === null ? null : whoActed(row.answerer),
            asker: row.asker,
            superseded: row.superseded,
            cause: row.cause,
            messaged: Arr.map(row.messaged ?? [], (one) => one.agent),
            revises: row.revises,
            shortfall: row.shortfall,
          };
          return row.shipping === null ? question : { ...question, shipping: row.shipping };
        }),
      ),
    );
  });

  const steered = Effect.fn("Engine.steered")(function* (runId: string) {
    const waiting = yield* asked(runId);
    if (!Arr.some(waiting, isUnanswered)) {
      return waiting;
    }
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* readLaunches(runId).pipe(Effect.orElseSucceed(() => []));
    const candidates = yield* Effect.forEach(launches, (one) =>
      fs.exists(one.output).pipe(
        Effect.orElseSucceed(() => false),
        Effect.map((done) => ({ ...one, done })),
      ),
    );
    const steer = steerTarget(candidates, {})?.agent ?? null;
    return Arr.map(waiting, (one) =>
      isUnanswered(one)
        ? {
            ...one,
            steer:
              one.asker === null
                ? steer
                : (Option.getOrUndefined(
                    Arr.findLast(launches, (launch) => launch.operation === one.asker),
                  )?.agent ?? null),
          }
        : one,
    );
  }, Effect.provideContext(bun));

  const keptHit = (row: RunRow, decided: (run: string) => number, kept: KeptViews) => {
    const was = kept.views.get(row.run);
    return was !== undefined &&
      was.decided === decided(row.run) &&
      was.revision === kept.revision(row.run) &&
      was.engine === touches?.of(row.execution) &&
      sameRow(was.row, row)
      ? was.view
      : undefined;
  };

  const keeping = new Set<KeptViews>();
  const keepView = (
    row: RunRow,
    decided: (run: string) => number,
    kept: KeptViews,
    isLive: boolean,
    read?: FileSystem.FileSystem,
    load?: boolean,
    batch?: ViewBatch,
  ) =>
    Effect.gen(function* () {
      const before = {
        decided: decided(row.run),
        revision: kept.revision(row.run),
        engine: touches?.of(row.execution),
      };
      yield* (yield* Foreground).boundary;
      const view = yield* viewOf(row, read, load, batch);
      // WARNING: a settled status is final, a suspended one stands until the engine writes, and a running one is polled.
      if (isLive && (finished.has(row.execution) || stillAsleep(row.execution))) {
        kept.views.set(row.run, { row, ...before, view });
      } else {
        kept.views.delete(row.run);
      }
      return view;
    });

  const keptViews = (
    rows: ReadonlyArray<RunRow>,
    concurrency: number,
    read?: FileSystem.FileSystem,
    kept?: KeptViews,
    load?: boolean,
  ) =>
    inHeldBatch(
      Effect.gen(function* () {
        if (kept === undefined) {
          const batch = yield* batchFor(rows);
          return yield* Effect.forEach(rows, (row) => viewOf(row, read, load, batch), {
            concurrency,
          });
        }
        keeping.add(kept);
        const decided = yield* store.decided;
        const live = new Set(
          Arr.map(yield* store.liveOf(Arr.map(rows, (row) => row.run)), (row) => row.run),
        );
        const views: Array<RunView | undefined> = Arr.map(rows, (row) =>
          keptHit(row, decided, kept),
        );
        const missing = Arr.filter(rows, (_, at) => views[at] === undefined);
        const batch = yield* batchFor(missing);
        yield* Effect.forEach(
          rows,
          (row, at) =>
            views[at] === undefined
              ? Effect.map(
                  keepView(row, decided, kept, live.has(row.run), read, load, batch),
                  (view) => {
                    views[at] = view;
                  },
                )
              : Effect.void,
          { concurrency, discard: true },
        );
        // WARNING: every slot a hit left empty was filled by its keepView above.
        return views as Array<RunView>;
      }),
    );

  const rowsAsked = (asked: RunsAsked) => {
    switch (asked._tag) {
      case "live":
        return store.live;
      case "task":
        return store.inTask(asked.task);
      case "tasks":
        return store.inTasks(asked.tasks);
      case "children":
        return store.children(asked.parent);
      case "descendants":
        return store.descendants(asked.run);
      case "related":
        return Effect.flatMap(store.descendants(asked.run), (below) =>
          store.related(
            asked.run,
            Arr.map(below, (row) => row.run),
          ),
        );
      case "runs":
        return store.ofRuns(asked.runs);
    }
  };

  const view = (runId: string) =>
    inHeldBatch(
      store
        .run(runId)
        .pipe(
          Effect.flatMap((row) =>
            row === null ? Effect.succeed(null) : viewOf(row, undefined, true),
          ),
        ),
    );

  const watched = new Map<string, { readonly row: RunRow; said: string }>();
  const runOf = new Map<string, string>();
  let watchers = 0;
  const unseen = new Set<string>();
  const seeing = yield* PubSub.sliding<void>(1);
  const reread = (runs: ReadonlyArray<string>) => {
    if (watchers > 0 && runs.length > 0) {
      for (const one of runs) {
        unseen.add(one);
      }
      PubSub.publishUnsafe(seeing, undefined);
    }
  };
  const remember = (row: RunRow) => {
    liveExecutions.add(row.execution);
    runOf.set(row.execution, row.run);
    watched.set(row.run, { row, said: "" });
  };
  for (const row of yield* store.runs) {
    remember(row);
  }
  yield* store.moved(({ left, joined }) => {
    for (const row of left) {
      liveExecutions.delete(row.execution);
      runOf.delete(row.execution);
      watched.delete(row.run);
      asleep.delete(row.execution);
      finished.delete(row.execution);
      for (const kept of keeping) {
        kept.views.delete(row.run);
      }
    }
    for (const row of joined) {
      liveExecutions.add(row.execution);
      runOf.set(row.execution, row.run);
      if (!watched.has(row.run)) {
        remember(row);
      }
    }
    // WARNING: the engine may write for a Run before it joins, so a joining Run is read again.
    reread(Arr.map(joined, (row) => row.run));
  });

  const storeWrites = Option.getOrUndefined(yield* Effect.serviceOption(StoreWrites));
  // WARNING: an engine write is upstream's, so nothing of Collie's hears it unless told here.
  touches?.heard((execution) => {
    const run = execution === null ? undefined : runOf.get(execution);
    const runs = execution === null ? [...runOf.values()] : run === undefined ? [] : [run];
    if (runs.length > 0) {
      storeWrites?.(runs);
      reread(runs);
    }
  });
  const see = Effect.gen(function* () {
    const { boundary } = yield* Foreground;
    const runs = [...unseen];
    unseen.clear();
    const entries = Arr.flatMap(runs, (runId) => {
      const entry = watched.get(runId);
      return entry === undefined ? [] : [[runId, entry] as const];
    });
    const batch = yield* batchFor(Arr.map(entries, ([, entry]) => entry.row));
    let changed = false;
    for (const [runId, entry] of entries) {
      yield* boundary;
      const view = yield* viewOf(entry.row, undefined, true, batch);
      const said = encodeView(view);
      if (said === entry.said) {
        continue;
      }
      entry.said = said;
      changed = true;
      if (terminalStatus(view.status)) {
        watched.delete(runId);
      }
    }
    if (changed) {
      yield* store.announce;
    }
  });
  yield* Effect.forkScoped(
    detachSpan(Stream.fromPubSub(seeing).pipe(Stream.runForEach(() => see))),
  );

  const held = Effect.sync(() => ({
    live: [...live.keys()].sort(),
    unavailable: Arr.map([...unavailable.entries()], ([name, why]) => `${name}: ${why}`).sort(),
  }));

  const registerOne = (route: (typeof known)[number]) =>
    register(route).pipe(
      Effect.catchTag("EntryError", (failure) =>
        Effect.sync(() => void unavailable.set(route.name, `${failure.file}: ${failure.message}`)),
      ),
    );

  // WARNING: a generation is registered when a Run needs it, never all of them at start.
  const onDemand: (name: string) => Effect.Effect<Generation | undefined> = Effect.fn(
    "Engine.onDemand",
  )(function* (name: string) {
    const route = Arr.findFirst(known, (one) => one.name === name);
    if (live.has(name) || Option.isNone(route) || unavailable.has(name)) {
      return live.get(name);
    }
    yield* registering
      .withPermits(1)(
        Effect.suspend(() =>
          live.has(name) ? Effect.void : Effect.asVoid(registerOne(route.value)),
        ),
      )
      .pipe(Effect.provideContext(bun), lending);
    return live.get(name);
  });

  const newest = Effect.fn("Engine.newest")(function* (id: string) {
    const route = Arr.findLast(known, (one) => one.workflow === id);
    if (Option.isSome(route) && newestOf.get(id) !== route.value.name) {
      yield* onDemand(route.value.name);
    }
    const generation = live.get(newestOf.get(id) ?? "");
    if (!generation) {
      return yield* new HostRefused({ reason: `no workflow "${id}" is loaded here` });
    }
    return generation;
  });

  const routed = Effect.fn("Engine.routed")(function* (runId: string) {
    yield* Deferred.await(generationsRegistered);
    const row = yield* store.run(runId);
    if (row === null) {
      return yield* new HostRefused({ reason: `no run "${runId}" was started here` });
    }
    const generation = yield* onDemand(row.generation);
    if (!generation) {
      return yield* new HostRefused({
        reason:
          unavailable.get(row.generation) ?? `${row.generation} is not registered in this host`,
      });
    }
    return { generation, execution: row.execution };
  });

  const hasEnded = Effect.fn("Engine.hasEnded")(function* (runId: string) {
    if ((yield* controlsOf(runId)).includes(STOP)) {
      return true;
    }
    return yield* workflowEnded(runId);
  });

  const workflowEnded = Effect.fn("Engine.workflowEnded")(function* (runId: string) {
    const found = yield* routed(runId).pipe(Effect.option);
    if (Option.isNone(found)) {
      const current = yield* view(runId);
      return current !== null && terminalStatus(current.status);
    }
    const { generation, execution } = found.value;
    const workflow = generation.registration.workflow;
    const status = pollStatus(
      yield* engine.poll(workflow, execution),
      generation.entry,
      workflow.successSchema,
      workflow.errorSchema,
    ).status;
    return status === "complete" || status === "failed";
  });

  const supersedeQuestion = Effect.fn("Engine.supersedeQuestion")(function* (
    options: Parameters<RegistryApi["supersede"]>[0],
  ) {
    const superseded = yield* store.supersede({
      run: options.runId,
      decision: options.decision,
      cause: options.cause,
      actor: actorOf(options.by, options.cause),
      agent: options.agent,
    });
    if (superseded._tag === "accepted") {
      yield* recordAudit(runDir(dir, options.runId), {
        ...options.by,
        operation: "supersede",
        request: options.cause,
        result: SupersedeRecord,
        value: { decision: options.decision, agent: options.agent },
      }).pipe(Effect.orDie);
    }
    return superseded;
  });

  const seenWorking = new Set<string>();

  const supersedeFor = Effect.fn("Engine.supersedeFor")(function* (
    runId: string,
    cause: string,
    actor: Asker,
    agent: string,
    submitted = Infinity,
    read?: {
      readonly rows: ReadonlyArray<DecisionRow>;
      readonly launches: ReadonlyArray<Launched>;
    },
  ) {
    const launches =
      read?.launches ?? (yield* readLaunches(runId).pipe(Effect.orElseSucceed(() => [])));
    const rows = read?.rows ?? (yield* store.asked(runId));
    const { aside, extended } = touchedBy(rows, launches, agent, submitted);
    const written = new Map(Arr.map(rows, (one) => [one.decision, one] as const));
    for (const one of aside) {
      const superseded = yield* supersedeQuestion({
        runId,
        decision: one.decision,
        cause,
        by: actor,
        agent,
      });
      if (superseded._tag === "accepted") {
        written.set(one.decision, superseded.row);
      }
    }
    for (const one of extended) {
      seenWorking.delete(`${runId}/${one.decision}/${agent}`);
      const messaged = yield* store.alsoMessaged({ run: runId, decision: one.decision, agent });
      if (messaged !== undefined) {
        written.set(one.decision, messaged);
      }
    }
    return [...written.values()];
  });

  const superseding = (runId: string, actor: Asker | undefined, sent: typeof Steered.Type) =>
    sent.delivered && sent.delivery !== undefined && actor !== undefined && speaksForHuman(actor)
      ? supersedeFor(runId, sent.delivery, actor, sent.agent)
      : Effect.void;

  // WARNING: a message typed into a Claude pane is recorded external by its hook, and may already be delivered.
  const missedMessages = Effect.fn("Engine.missedMessages")(function* (scope?: TendScope) {
    const runs = Arr.dedupe(
      Arr.map(yield* store.supersedable(scope && [...scope.runs]), (row) => row.run),
    );
    if (runs.length === 0) {
      return;
    }
    const delivered = yield* humanSubmits(runs);
    const askedOf = yield* store.askedOf(runs);
    const launchesOfRuns = yield* launchesOf(runs);
    for (const runId of runs) {
      let rows = askedOf.get(runId) ?? [];
      const launches = launchesOfRuns.get(runId) ?? [];
      const typed = yield* Effect.forEach(
        Arr.filter(
          Arr.dedupe(Arr.map(launches, (launch) => launch.agent)),
          (agent) => scope === undefined || scope.agents.has(agent),
        ),
        (agent) =>
          Effect.gen(function* () {
            const ats = yield* externalSubmits(yield* controlDir(placing.env.stateDir, agent)).pipe(
              Effect.orElseSucceed(() => []),
            );
            return Arr.map(ats, (at) => ({
              cause: `${agent}:submit:${at}`,
              actor: { origin: "cli-tty" } as const,
              agent,
              at,
            }));
          }),
      );
      const sent = Arr.flatMap(delivered, (one) =>
        one.run === runId
          ? [{ cause: one.id, actor: one.human, agent: one.agent, at: epochMs(one.at) }]
          : [],
      );
      for (const one of [...sent, ...Arr.flatten(typed)]) {
        const touched = touchedBy(rows, launches, one.agent, one.at);
        if (touched.aside.length + touched.extended.length === 0) {
          continue;
        }
        rows = yield* supersedeFor(runId, one.cause, one.actor, one.agent, one.at, {
          rows,
          launches,
        });
      }
    }
  });
  const graceMs = options?.supersedeGraceMs ?? SUPERSEDE_GRACE_MS;

  const scopeOf = Effect.fn("Engine.scopeOf")(function* (moved: Named) {
    const ofAgents = yield* launchesOfAgents(moved.agents);
    const ofRuns = yield* launchesOf(moved.runs);
    const live = yield* store.liveOf(
      Arr.dedupe([...moved.runs, ...Arr.map(ofAgents, (one) => one.runId)]),
    );
    const returned: TendScope = {
      runs: new Set(Arr.map(live, (row) => row.run)),
      agents: new Set([
        ...moved.agents,
        ...Arr.flatMap([...ofRuns.values()], (launches) => Arr.map(launches, (one) => one.agent)),
      ]),
    };
    return returned;
  });

  const awaitsRoot = Effect.fn("Engine.awaitsRoot")(function* (
    runId: string,
    rows: ReadonlyArray<DecisionRow>,
    decision: string,
  ) {
    const root = Arr.findFirst(rows, (one) => one.decision === rootOf(rows, decision));
    if (Option.isNone(root)) {
      return false;
    }
    const entry = Arr.findLast(
      yield* readStepLines(runDir(dir, runId)),
      (line) => line.kind === "entry",
    );
    return (
      Option.isNone(entry) ||
      epochMs(root.value.reached ?? root.value.asked) >= epochMs(entry.value.at)
    );
  });

  // WARNING: answers when the earliest grace it waits on ends, since nothing else wakes it then.
  const reviseQuestions = Effect.fn("Engine.reviseQuestions")(function* (scope?: TendScope) {
    let graceEnds = Infinity;
    const graced = new Set<string>();
    const agents = yield* Agents;
    const setAside = yield* store.setAside(scope && [...scope.runs]);
    const setAsideRuns = Arr.dedupe(Arr.map(setAside, (row) => row.run));
    const askedOf = yield* store.askedOf(setAsideRuns);
    const launchesOfRuns = yield* launchesOf(setAsideRuns);
    for (const row of setAside) {
      if ((yield* controlsOf(row.run)).includes(STOP)) {
        continue;
      }
      const found = yield* routed(row.run).pipe(Effect.option);
      if (Option.isNone(found)) {
        continue;
      }
      const { generation, execution } = found.value;
      const state = pollStatus(
        yield* engine.poll(generation.registration.workflow, execution),
        generation.entry,
      );
      if (state.status !== "suspended") {
        continue;
      }
      const rows = askedOf.get(row.run) ?? [];
      if (!(yield* awaitsRoot(row.run, rows, row.decision))) {
        continue;
      }
      const launches = launchesOfRuns.get(row.run) ?? [];
      const messaged = row.messaged ?? [];
      const keyOf = (agent: string) => `${row.run}/${row.decision}/${agent}`;
      const finished = Effect.fn("Engine.finished")(function* (agent: string, since: string) {
        const status = yield* agents.statusOf(agent);
        if (status === "working" || status === "blocked") {
          seenWorking.add(keyOf(agent));
          return false;
        }
        if (status === "gone") {
          return true;
        }
        if (status === "unknown") {
          return false;
        }
        const asksItself = Arr.some(
          rows,
          (one) => one.asker !== null && isUnanswered(one) && asksAs(launches, one.asker, agent),
        );
        if (asksItself) {
          return false;
        }
        const ends = epochMs(since) + graceMs;
        if (seenWorking.has(keyOf(agent)) || (yield* Clock.currentTimeMillis) >= ends) {
          return true;
        }
        graceEnds = Math.min(graceEnds, ends);
        graced.add(row.run);
        return false;
      });
      const ended = yield* Effect.forEach(messaged, (one) => finished(one.agent, one.at));
      if (!Arr.every(ended, (one) => one)) {
        continue;
      }
      const lineage = lineageOf(rows, row.decision);
      const name = `${lineage[0]}.r${lineage.length + 1}`;
      for (const one of messaged) {
        seenWorking.delete(keyOf(one.agent));
      }
      if (!(yield* store.revise({ run: row.run, decision: row.decision, name, messaged }))) {
        continue;
      }
      const notifier = yield* Effect.serviceOption(Notifier);
      if (Option.isSome(notifier)) {
        yield* notifier.value.notify(row.run, "needs-you", `${name}: ${row.prompt}`, {
          key: `ask:${name}`,
        });
      }
    }
    const returned: Graced = { at: graceEnds, runs: [...graced] };
    return returned;
  });

  const agentIn = Effect.fn("Engine.agentIn")(function* (dir: string) {
    const real = (at: string) => fs.realPath(at).pipe(Effect.orElseSucceed(() => at));
    const agents = yield* Effect.result(placing.herdr.agentList());
    if (agents._tag === "Failure") {
      return "core would not say which agents work in it";
    }
    for (const agent of agents.success) {
      for (const at of [agent.cwd, agent.foregroundCwd]) {
        if (at === null) {
          continue;
        }
        const there = yield* real(at);
        if (there === dir || pipe(there, Str.startsWith(`${dir}/`))) {
          return `agent ${agent.name} in terminal ${agent.paneId} works in it`;
        }
      }
    }
    const servers = yield* unlistedServers(placing.env.stateDir, [placing.herdr]);
    if (servers === null) {
      return "core would not say which agents it has";
    }
    for (const record of servers) {
      const there = yield* real(record.cwd);
      if (there === dir || pipe(there, Str.startsWith(`${dir}/`))) {
        return `${record.agent}'s server may still be writing in it`;
      }
    }
    return null;
  }, Effect.provideContext(bun));

  const unended = Effect.fn("Engine.unended")(function* (runs: ReadonlyArray<string>) {
    for (const runId of runs) {
      if (!(yield* workflowEnded(runId))) {
        return `${runId} has not ended and may still go on in it`;
      }
    }
    return null;
  }, Effect.provideContext(hostServices));

  const releaseRuns = Effect.fn("Engine.releaseRuns")(function* (runs: ReadonlyArray<string>) {
    const live = yield* unended(runs);
    if (live !== null) {
      return live;
    }
    const agents = yield* Agents;
    const left: Array<string> = [];
    for (const runId of runs) {
      left.push(...(yield* agents.halt(runId)).left);
    }
    return left.length === 0 ? null : `its agents did not all close (${Arr.join(left, "; ")})`;
  }, Effect.provideContext(hostServices));

  const applyControl = Effect.fn("Engine.applyControl")(function* (
    runId: string,
    control: string,
    set: boolean,
    recovered?: ReadonlySet<string>,
    alone = false,
    healing?: string,
  ) {
    const runs =
      control === STOP && !alone ? [runId, ...descendantsOf(yield* store.runs, runId)] : [runId];
    if (healing !== undefined && control === STOP && !set) {
      for (const one of runs) {
        if ((yield* controlsOf(one)).includes(STOP)) {
          return yield* new HostRefused({
            reason: `${one}: a person stopped it, and only a person resumes it`,
          });
        }
      }
      yield* stillAtPark(runId, healing);
    }
    // WARNING: the stop is written before anything wakes, so a woken run never finds the request that stopped it.
    const stopped = new Set<string>();
    const heard = new Map(Arr.map(runs, (one) => [one, stopsHeard.get(one) ?? 0] as const));
    for (const one of runs) {
      if (control === STOP && !set && (yield* controlsOf(one)).includes(STOP)) {
        stopped.add(one);
      }
      yield* setControl(one, control, set);
    }
    yield* store.announce;
    // WARNING: a held run reads a hold at its next boundary, and no control waits on a release's wake.
    if (control === HOLD) {
      if (!set) {
        yield* Effect.forEach(runs, (one) =>
          routed(one).pipe(
            Effect.flatMap((found) => wake(one, found)),
            Effect.ignore,
            Effect.provideService(RunRecords, runRecords),
            Effect.forkIn(hostScope),
          ),
        );
      }
      return { runs, woken: [] };
    }
    const woken: Array<string> = [];
    for (const one of runs) {
      if (control === STOP && set) {
        yield* releaseEntry(one);
      }
      if (recovered?.has(one) && !stopped.has(one)) {
        continue;
      }
      const found = yield* routed(one).pipe(Effect.option);
      if (
        Option.isSome(found) &&
        (yield* wake(
          one,
          found.value,
          undefined,
          undefined,
          !set,
          one === runId ? healing : undefined,
        ))
      ) {
        woken.push(one);
      } else if (Option.isSome(found) && control === STOP && set) {
        yield* wakeOnSleep(one, found.value, heard.get(one) ?? 0);
      }
    }
    return { runs, woken };
  }, controlling.withPermits(1));

  const stopTree = Effect.fn("Engine.stopTree")(function* (
    runId: string,
    alone = false,
    reason?: string,
  ) {
    const { runs } = yield* applyControl(runId, STOP, true, undefined, alone);
    const agents = yield* Agents;
    const left: Array<string> = [];
    for (const one of runs) {
      left.push(...(yield* agents.halt(one, reason)).left);
    }
    return { runs, left };
  });

  // WARNING: one registration at a time, or two starts minting one name would stage over each other.
  const registering = yield* Semaphore.make(1);
  // WARNING: a grant reads and writes one file; concurrent grants would drop each other's.
  const invoking = yield* Semaphore.make(1);

  const mint = Effect.fn("Engine.Registry.mint")(function* (file: string) {
    const described = yield* stageEntry(file);
    const route = {
      workflow: described.entry.id,
      name: nextRegistrationName(known, described.entry.id),
      entry: file,
    };
    const generation = yield* register(route, undefined, described);
    known = [...known, { ...route, hints: generation.hints }];
    return generation;
  });

  const useEntry = (options: { readonly entry: string; readonly revision: string }) =>
    registering.withPermits(1)(
      Effect.gen(function* () {
        const source = `${options.entry}@${options.revision}`;
        const same = () =>
          Arr.findFirst([...live.values()], (generation) => generation.source === source);
        const found = same();
        if (Option.isSome(found)) {
          return found.value;
        }
        const route = Arr.findLast(
          known,
          (one) => one.entry === options.entry && !live.has(one.name) && !unavailable.has(one.name),
        );
        if (Option.isSome(route)) {
          yield* registerOne(route.value);
          const registered = same();
          if (Option.isSome(registered)) {
            return registered.value;
          }
        }
        return yield* mint(options.entry);
      }),
    );

  const resolve = Effect.fn("Engine.Registry.resolve")(function* (options: {
    readonly project: string;
    readonly id: string;
  }) {
    if (locate === undefined) {
      return yield* newest(options.id);
    }
    const found = yield* locate(options);
    return yield* useEntry(found).pipe(
      Effect.mapError(
        (failure) => new HostRefused({ reason: `${failure.file}: ${failure.message}` }),
      ),
    );
  });

  const ontoChoices = (row: RunRow) =>
    Effect.gen(function* () {
      const base = yield* defaultBase(runShell, row.project);
      const task = row.task === null ? null : yield* readTask(row.task);
      const project = task?.project?.id;
      const shared =
        project === undefined
          ? []
          : (Arr.findFirst(yield* listProjects, (one) => one.id === project).pipe(
              Option.getOrUndefined,
            )?.shared_branches ?? []);
      const first =
        base === null
          ? { const: "", title: "the default branch" }
          : { const: base, title: `${base} · the default branch` };
      const choices = [
        first,
        ...Arr.map(shared, (one) => ({ const: one.branch, title: one.name })),
      ];
      const checkout = placedOf(row, {}).cwd;
      const cwd = (yield* fs.exists(checkout).pipe(Effect.orElseSucceed(() => false)))
        ? checkout
        : row.project;
      const carried = yield* chosenTarget(store, row.run, cwd, keptMergesInto).pipe(
        Effect.provideService(RunRecords, runRecords),
        Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
        Effect.orElseSucceed(() => null),
      );
      // WARNING: chosen as inheritedTarget would resolve a follow-up naming no target, so the form starts the Run a text follow-up would.
      const inherited = carried === base ? null : (carried ?? (task?.onto || null));
      if (inherited === null) {
        return { choices, chosen: first.const };
      }
      return {
        choices: Arr.some(choices, (one) => one.const === inherited)
          ? choices
          : [...choices, { const: inherited, title: inherited }],
        chosen: inherited,
      };
    }).pipe(Effect.provideContext(bun));

  const takesSet = (offer: Offer, target: Generation) =>
    target.releaseSet !== undefined &&
    HEAD in target.fields &&
    offer.kind === "follow-up" &&
    offer.ships === "release" &&
    offer.inputs[target.releaseSet] === "merge-request" &&
    Rec.keys(offer.inputs).length === 1 &&
    Rec.every(offer.given ?? {}, (value, name) => name === "ship" && value === "release");

  const unfilled = (offer: Offer, row: RunRow, filled: Readonly<Record<string, Schema.Json>>) =>
    resolve({ project: row.project, id: offer.workflow }).pipe(
      Effect.flatMap((target) =>
        Effect.gen(function* () {
          if (offer.ships !== undefined && HEAD in target.fields) {
            offer = { ...offer, pinsHead: true };
          }
          const field = fieldWith(target.hints, "work-source");
          if (field !== undefined) {
            offer = { ...offer, textField: field };
          }
          const rest = Arr.filter(
            Rec.toEntries(target.fields),
            ([name]) => !(name in filled) && target.hints[name] !== "internal",
          );
          if (rest.length === 0) {
            return takesSet(offer, target) ? { ...offer, releaseSet: true } : offer;
          }
          const drawn: unknown = jsonSchemaFor(Schema.Struct(Rec.fromEntries(rest))).document;
          const onto = Arr.findFirst(rest, ([name]) => target.hints[name] === "target-branch");
          if (!isJsonObject(drawn)) {
            return offer;
          }
          const properties: unknown = drawn["properties"];
          if (Option.isNone(onto) || !isJsonObject(properties)) {
            return { ...offer, arguments: drawn };
          }
          const [name] = onto.value;
          const drawnOnto: unknown = properties[name];
          const { type: _, ...said } = isJsonObject(drawnOnto) ? drawnOnto : {};
          const { choices, chosen } = yield* ontoChoices(row);
          const required: unknown = drawn["required"];
          return {
            ...offer,
            arguments: {
              ...drawn,
              required: [...Arr.filter(Arr.isArray(required) ? required : [], isText), name],
              properties: {
                ...properties,
                [name]: { ...said, title: "Merge into", default: chosen, anyOf: choices },
              },
            },
          };
        }),
      ),
      Effect.orElseSucceed(() => offer),
    );

  const unbound = (offer: Offer, project: string) =>
    resolve({ project, id: offer.workflow }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.map((target) => ({
        ...offer,
        ...(offer.ships !== undefined &&
          target !== undefined &&
          HEAD in target.fields && { pinsHead: true }),
        arguments: argumentsWithout(
          offer.arguments,
          new Set([
            ...Rec.keys(offer.given ?? {}),
            ...Arr.filter(
              Rec.keys(Rec.filter(target?.hints ?? {}, (hint) => hint === "internal")),
              (name) => !(offer.selects !== undefined && name === "findings"),
            ),
          ]),
        ),
      })),
    );

  const recoveryNow = (runId: string, workSource: string) =>
    recoveryFor(store, dir, runId, runId, workSource).pipe(
      Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
      Effect.tap((recovery) =>
        Effect.gen(function* () {
          const text = encodeRecovery(recovery);
          // WARNING: writing an unchanged fact would move the card.
          if ((yield* runRecords.fact(runId, SYNCED_RECOVERY)) !== text) {
            yield* runRecords.put(runId, SYNCED_RECOVERY, text);
          }
        }),
      ),
      Effect.provideContext(bun),
    );

  const syncRecovery = Effect.fn("Engine.Registry.syncRecovery")(function* (runId: string) {
    const row = yield* store.run(runId);
    if (row === null) {
      return;
    }
    const generation = yield* resolve({ project: row.project, id: row.workflow }).pipe(
      onSyncedRevisions,
    );
    const work = fieldWith(generation.hints, "work-source");
    const input = yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({})));
    const workSource =
      work === undefined ? undefined : Rec.get(input, work).pipe(Option.getOrUndefined);
    if (isText(workSource) && Arr.some(generation.offers, (offer) => offer.entry !== undefined)) {
      yield* recoveryNow(runId, workSource);
    }
  });

  // WARNING: a removed module leaves the Run readable but refuses its offers.
  const offeredBy = Effect.fn("Engine.Registry.offeredBy")(function* (
    runId: string,
    request?: string,
  ) {
    const row = yield* store.run(runId);
    if (row === null) {
      return yield* new HostRefused({ reason: `no run "${runId}" was started here` });
    }
    const generation = yield* resolve({ project: row.project, id: row.workflow });
    const options = yield* decodeStrings(row.options ?? "{}").pipe(
      Effect.orElseSucceed(() => {
        const none: Record<string, string> = {};
        return none;
      }),
      Effect.flatMap((admitted) => optionsNow(dir, runId, admitted)),
      Effect.provideContext(bun),
    );
    const found = yield* routed(runId);
    const state = pollStatus(
      yield* engine.poll(found.generation.registration.workflow, found.execution),
      found.generation.entry,
    );
    const asked = options.outcome ?? UNSPECIFIED;
    const where = runDir(dir, runId);
    const disposition = latest(
      yield* readDispositions(where).pipe(
        Effect.orElseSucceed(() => [] satisfies Array<Disposition>),
      ),
    );
    const input = yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({})));
    const facts: Types.Mutable<ActionFacts> = {
      outcome: isOutcome(asked) ? asked : "unspecified",
      succeeded: state.status === "complete",
      branch: placedOf(row, options).branch,
      mrUrl: yield* mergeRequestOf(runId),
      nothingToLand: (yield* runRecords.fact(runId, NOTHING_TO_LAND)) !== null,
      planIssues: yield* planIssuesIn(where),
      disposed: disposition !== null,
      openFindings: Number(yield* runRecords.fact(runId, OPEN_FINDINGS)),
      diffTarget: pointedAt(generation, input),
      claim: yield* claimOf(runId),
    };
    const placedCwd = placedOf(row, options).cwd;
    const offerCwd = (yield* fs.exists(placedCwd).pipe(Effect.orElseSucceed(() => false)))
      ? placedCwd
      : row.project;
    if (facts.mrUrl !== null) {
      const shared = yield* sharedTargetOf(
        store,
        facts.mrUrl,
        offerCwd,
        [runId],
        request === undefined ? keptMergesInto : liveMergesInto,
      ).pipe(
        Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
        Effect.provideContext(bun),
      );
      if (shared !== null) {
        facts.sharedTarget = shared.branch;
      }
    }
    const work = fieldWith(generation.hints, "work-source");
    let unread: string | null = null;
    if (
      facts.diffTarget !== null &&
      readMrRef(facts.diffTarget) !== null &&
      facts.openFindings > 0
    ) {
      // WARNING: taking an offer asks the forge now; a listing reads only what the syncer last read.
      if (request !== undefined) {
        facts.review = yield* Context.get(hostServices, Host).reviewFix(runId, facts.diffTarget);
      } else {
        const target = facts.diffTarget;
        const synced = yield* syncedReview(target, offerCwd).pipe(Effect.provideContext(bun));
        if (synced === null) {
          unread = target;
        } else {
          facts.review = yield* reviewFacts(store, dir, runId, target, () =>
            Effect.succeed(synced),
          ).pipe(Effect.provideContext(bun));
        }
      }
    }
    const workSource =
      work === undefined ? undefined : Rec.get(input, work).pipe(Option.getOrUndefined);
    if (isText(workSource) && Arr.some(generation.offers, (offer) => offer.entry !== undefined)) {
      // WARNING: taking an offer reads git now; a listing reads only what the git syncer kept.
      const recovery =
        request !== undefined
          ? yield* recoveryNow(runId, workSource)
          : yield* runRecords
              .fact(runId, SYNCED_RECOVERY)
              .pipe(Effect.map((kept) => (kept === null ? undefined : decodeRecovery(kept))));
      if (recovery !== undefined) {
        facts.recovery = recovery;
      }
    }
    const refused = new Map<string, string>();
    const pending = new Set<string>();
    if (unread !== null) {
      for (const offer of generation.offers) {
        pending.add(offer.id);
        refused.set(offer.id, `${unread} is still being read from its forge; offered once it is`);
      }
    }
    const readings = new Map<ConnectionId, ConnectionReading>();
    for (const offer of generation.offers) {
      const ids = yield* connectionIds(
        offer.connections ?? [],
        generation,
        offerCwd,
        input,
        request !== undefined,
      );
      for (const id of ids) {
        const cwd = offerCwd;
        // WARNING: taking an offer reads the Connection now; a listing reads only what the syncer kept.
        const reading =
          readings.get(id) ??
          (request !== undefined
            ? yield* connectionOnMachine({ ...placing.env, cwd }, id).pipe(
                Effect.tap((read) =>
                  Effect.flatMap(Clock.currentTimeMillis, (at) =>
                    Context.get(bun, ConnectionRows).put({ id, cwd }, read, at),
                  ),
                ),
                Effect.tap((read) => recordHostConnectionNews(placing.env, id, read)),
                Effect.provideContext(bun),
              )
            : yield* Context.get(bun, ConnectionRows).of({ id, cwd }));
        if (reading === null) {
          if (!refused.has(offer.id)) {
            pending.add(offer.id);
            refused.set(offer.id, `${id} is still being read; offered once it is`);
          }
          continue;
        }
        readings.set(id, reading);
        if (reading.state !== "ok" && !refused.has(offer.id)) {
          refused.set(offer.id, `needs ${id}: ${reading.detail}. Fix: ${reading.fix}`);
        }
      }
    }
    for (const offer of generation.offers) {
      const field = Option.getOrUndefined(
        Arr.findFirst(Rec.toEntries(offer.inputs), ([, source]) => source === "plan-dir"),
      )?.[0];
      if (field === undefined) {
        continue;
      }
      const read = yield* planReposOf(`${where}/plan`, offerCwd).pipe(
        Effect.provideContext(bun),
        Effect.result,
      );
      if (read._tag === "Failure") {
        refused.set(offer.id, `its plan could not be read: ${read.failure.message}`);
      } else if (!isSingleRepo(read.success)) {
        refused.set(
          offer.id,
          read.success.refusal?.message ??
            `its plan spans repositories (${Arr.join(
              Arr.map(read.success.repos, changeKey),
              ", ",
            )}), which a card does not fan out. \`collie run start ${offer.workflow === SELF ? row.workflow : offer.workflow} --input ${field}=${where}/plan\` does, one Run per repository.`,
        );
      }
    }
    // WARNING: a follow-up shares its parent's checkout, so it must not start while the parent is still going or resumable.
    const ended = state.status === "complete" || state.status === "failed";
    const stopped = (yield* controlsOf(runId)).includes(STOP);
    const notYet = ended
      ? null
      : !stopped
        ? "a follow-up is a child of a finished run, and this one is still going"
        : facts.branch !== null
          ? "this run is stopped, and could be resumed in the checkout a follow-up would share"
          : null;
    if (notYet !== null) {
      for (const offer of generation.offers) {
        if (offer.kind === "follow-up") {
          refused.set(offer.id, notYet);
        }
      }
    }
    const again = Arr.filter(
      generation.offers,
      (offer) => offer.kind === "follow-up" && offer.workflow === SELF && !refused.has(offer.id),
    );
    if (
      state.status === "failed" &&
      again.length > 0 &&
      facts.diffTarget !== null &&
      (yield* fs.exists(checkoutRefusedFile(where)).pipe(Effect.orElseSucceed(() => false)))
    ) {
      const still = yield* refusedCheckout({
        dir,
        store,
        placing,
        starter: row,
        target: facts.diffTarget,
        awaits: false,
      }).pipe(Effect.provideContext(bun));
      if (still !== null) {
        for (const offer of again) {
          refused.set(offer.id, still);
        }
      }
    }
    const runs = yield* store.runs;
    const mr = facts.mrUrl;
    const mrId = mr === null ? null : yield* mrIdIn(mr, offerCwd, runShell);
    const merged = mrId === null ? undefined : (yield* readMrStates(dir)).get(mrId);
    for (const offer of generation.offers) {
      const fields = Arr.filter(
        Rec.toEntries(offer.inputs),
        ([, source]) => source === "merge-request",
      );
      const targetFields = Arr.filter(
        Rec.toEntries(offer.inputs),
        ([, source]) => source === "diff-target",
      );
      const withMr = mr !== null && fields.length > 0;
      const withTarget = facts.diffTarget !== null && targetFields.length > 0;
      if (withMr && (merged === "merged" || merged === "on-stage" || merged === "in-prod")) {
        refused.set(offer.id, `${mr} is merged`);
      }
      const workflow = offer.workflow === SELF ? generation.id : offer.workflow;
      if (offer.selects !== undefined && !withMr && !withTarget) {
        continue;
      }
      for (const candidate of runs) {
        if (candidate.workflow !== workflow || candidate.request === request) {
          continue;
        }
        if (candidate.parent !== runId) {
          if (!withMr && !withTarget) {
            continue;
          }
          const given = yield* decodeInput(candidate.input).pipe(
            Effect.orElseSucceed(() => {
              const none: Record<string, Schema.Json> = {};
              return none;
            }),
          );
          const sameMr = withMr && Arr.some(fields, ([name]) => given[name] === mr);
          const sameTarget =
            withTarget &&
            Arr.some(targetFields, ([name]) => sameChange(given[name], facts.diffTarget));
          if (!sameMr && !sameTarget) {
            continue;
          }
        }
        if (yield* hasEnded(candidate.run)) {
          continue;
        }
        if (!refused.has(offer.id)) {
          pending.add(offer.id);
        }
        refused.set(
          offer.id,
          `a ${offer.title}${withMr ? ` of ${mr}` : withTarget ? ` of ${facts.diffTarget}` : ""} is still going: ${candidate.run}`,
        );
        break;
      }
    }
    return { row, generation, facts, where, refused, pending, input };
  });

  const connectionIds = Effect.fn("Engine.Registry.connectionIds")(function* (
    ids: ReadonlyArray<string>,
    generation: Generation,
    cwd: string,
    input: Readonly<Record<string, Schema.Json>>,
    fresh = true,
  ) {
    let defaultsGitlabHost: string | undefined;
    const hasForgeId = Arr.some(ids, (id) => id === "gitlab" || id === "github");
    if (hasForgeId) {
      const defaults = yield* loadDefaults(userDir).pipe(
        Effect.provideContext(bun),
        Effect.mapError(
          (cause) =>
            new HostRefused({
              reason: `Connection configuration could not be read: ${String(cause)}`,
            }),
        ),
      );
      defaultsGitlabHost = defaults.gitlabHost;
    }
    const forges = inputConnectionForges(generation.hints, input, defaultsGitlabHost);
    if (hasForgeId && forges.size === 0) {
      // WARNING: a listing reads the project the git syncer kept, none before its first read; a start or a taken offer asks git.
      const here = fresh
        ? yield* forgeHere(cwd, runShell, defaultsGitlabHost).pipe(Effect.provideContext(bun))
        : Option.match(
            Arr.findFirst([...(yield* Context.get(bun, Branches).all)], ([key]) =>
              Str.startsWith(`${cwd}\0`)(key),
            ),
            {
              onNone: () => null,
              onSome: ([, kept]) => forgeOfProject(kept.project, defaultsGitlabHost),
            },
          );
      if (here?.ok) {
        forges.add(here.forge.name);
      }
    }
    return resolveConnectionIds(ids, forges);
  });

  const unnamedTarget = (value: Schema.Json | undefined) =>
    value === undefined || (isText(value) && Str.trim(value) === "");

  // WARNING: a start naming no target takes the one of the Run it recovers, else its Task's; a default-branch one is not named, so admission never asks origin for the branch a Run lands on anyway.
  const inheritedTarget = Effect.fn("Engine.Registry.inheritedTarget")(function* (
    generation: Generation,
    options: Pick<StartOptions, "input" | "text" | "parent" | "task">,
  ) {
    const field = fieldWith(generation.hints, "target-branch");
    const none: Record<string, string> = {};
    const given = field === undefined ? undefined : (options.text?.[field] ?? options.input[field]);
    // WARNING: an agent's start gives every Input, so an empty one names no branch and still inherits.
    if (field === undefined || !unnamedTarget(given)) {
      return none;
    }
    const recovers = fieldWith(generation.hints, "recovers");
    const named =
      recovers === undefined ? undefined : (options.text?.[recovers] ?? options.input[recovers]);
    const recovered = isText(named) && Str.trim(named) !== "" ? runOfDir(Str.trim(named)) : null;
    const ids = Arr.dedupe(
      Arr.filter([recovered, options.parent ?? null], (id): id is string => id !== null),
    );
    const rows = yield* store.ofRuns(ids);
    for (const id of ids) {
      const predecessor = Arr.findFirst(rows, (row) => row.run === id);
      if (Option.isNone(predecessor)) {
        continue;
      }
      const checkout = placedOf(predecessor.value, {}).cwd;
      const cwd = (yield* fs.exists(checkout).pipe(Effect.orElseSucceed(() => false)))
        ? checkout
        : predecessor.value.project;
      const target = yield* chosenTarget(store, predecessor.value.run, cwd).pipe(
        Effect.provideService(RunRecords, runRecords),
        Effect.provideContext(hostServices),
        Effect.mapError((failure) => new HostRefused({ reason: failure.reason })),
      );
      if (target !== null) {
        const fallback = yield* defaultBase(runShell, cwd).pipe(Effect.provideContext(bun));
        return target === fallback ? none : { [field]: target };
      }
    }
    const onto =
      options.task == null
        ? ""
        : ((yield* readTask(options.task).pipe(Effect.orElseSucceed(() => null)))?.onto ?? "");
    return onto === "" ? none : { [field]: onto };
  });

  const settleStart = Effect.fn("Engine.Registry.settleStart")(function* (
    options: StartOptions,
    runId: string,
  ) {
    const generation = options.generation;
    const asked = options.options ?? {};
    yield* refuseOptions(generation, asked);
    yield* refuseAgent(generation, asked);
    const unattachable = yield* attachmentRefusal(options.attachments ?? []).pipe(
      Effect.provideContext(bun),
    );
    if (unattachable !== null) {
      return yield* new HostRefused({ reason: `${REFUSED_INPUT}: ${unattachable}` });
    }
    const request = yield* checkoutRequest(generation, asked, options.root ?? null);
    const launch = launchOptions(generation, asked);
    // WARNING: an empty set counts as none, so the project's verify.json still applies.
    const verify = options.verify?.length ? options.verify : undefined;
    const inherited = yield* inheritedTarget(generation, options);
    const text = { ...options.text, ...inherited };
    // WARNING: inputs are settled before any row, claim or execution exists, so a refusal leaves nothing behind.
    const settled = yield* settleInput(generation.fields, {
      json: Rec.filter(options.input, (_, name) => !(name in inherited)),
      text,
      inferred: options.inferred ?? [],
    }).pipe(
      Effect.flatMap((given) =>
        settleTargets(
          generation,
          given,
          request.kind === "existing" ? request.path : options.project,
        ),
      ),
    );
    const payload = yield* Schema.decodeEffect(generation.registration.workflow.payloadSchema)({
      runId,
      input: settled.input,
    }).pipe(
      Effect.mapError((cause) => new HostRefused({ reason: `${REFUSED_INPUT}: ${cause.message}` })),
    );
    if ((yield* store.requested(options.request)) === null) {
      const cwd = request.kind === "existing" ? request.path : options.project;
      const needed = yield* connectionIds(
        Struct.keys(generation.connections?.needs ?? {}),
        generation,
        cwd,
        settled.input,
      );
      for (const id of needed) {
        const reading = yield* connectionOnMachine({ ...placing.env, cwd }, id).pipe(
          Effect.tap((read) => recordHostConnectionNews(placing.env, id, read)),
          Effect.provideContext(bun),
        );
        if (reading.state !== "ok") {
          return yield* new HostRefused({
            reason: `${generation.id} needs ${id}: ${reading.detail}. Fix: ${reading.fix}`,
          });
        }
      }
    }
    const provenance = {
      ...settled.provenance,
      ...Rec.fromEntries(
        Arr.map(
          Arr.filter(options.inferred ?? [], (name) => name in asked),
          (name) => [name, INFERRED] as const,
        ),
      ),
    };
    const approved =
      (yield* store.requested(options.request)) === null
        ? yield* checksOfStart({
            generation,
            input: settled.input,
            launch,
            from: request.kind === "existing" ? request.path : options.project,
            project: options.project,
            verify,
            userDir,
            start: startRefOf({
              generation,
              runId,
              from: request.kind === "existing" ? request.path : options.project,
              project: options.project,
              branchBase: options.branchBase,
              input: settled.input,
              provenance,
              options: launch,
            }).pipe(
              Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
              Effect.provideContext(bun),
            ),
          }).pipe(Effect.provideContext(bun))
        : verify;
    return { request, launch, settled, provenance, payload, approved };
  });

  const inFlightReleaseStarts = new Map<string, number>();

  const conflict = (request: string, row: RunRow) =>
    new RequestConflict({
      request,
      reason: `request "${request}" is already ${row.run}, started with other arguments`,
    });
  const replay = Effect.fn("Engine.replay")(function* (row: RunRow) {
    if (row.accepted === null) {
      yield* recoverAdmission(row);
    } else {
      yield* finishTaken(row);
    }
    return { runId: row.run, registration: row.generation, execution: row.execution, fresh: false };
  });

  const startWork = Effect.fn("Engine.Registry.start")(function* (options: StartOptions) {
    const generation = options.generation;
    const runId = options.runId ?? `run-${pipe(yield* random.uuidV4(), Str.slice(0, 8))}`;
    const previousClaim = yield* store.requested(options.request);
    const previous = previousClaim === null ? undefined : decodedRowFieldsOf(previousClaim).placing;
    if (
      previousClaim !== null &&
      previous?.invoked !== undefined &&
      previous.invoked !== options.invoked
    ) {
      return yield* conflict(options.request, previousClaim);
    }
    let selection: Selection | undefined;
    let effective = options;
    if (options.taking?.mode === "one") {
      if (previousClaim !== null && previous?.selection !== undefined) {
        return yield* replay(previousClaim);
      }
      const source = options.parent;
      const goalField = options.taking.field;
      if (source === undefined || source === null || goalField === undefined) {
        return yield* new HostRefused({ reason: "Single-finding offer is missing its source" });
      }
      const sourcePath = runDir(dir, source);
      const [id] = yield* chooseFindings(sourcePath, options.taking.given, "one");
      const found = Arr.findFirst(
        yield* findingsWithStatus(sourcePath).pipe(Effect.provideContext(bun)),
        (one) => one.id === id,
      );
      if (Option.isNone(found)) {
        return yield* new HostRefused({
          reason: "Choose exactly one actionable finding ID on this Run",
        });
      }
      const goal = yield* findingGoal(source, sourcePath, found.value).pipe(
        Effect.provideContext(bun),
      );
      effective = { ...options, input: { ...options.input, [goalField]: goal } };
      selection = {
        source,
        ids: [id!],
        offer: options.taking.offer,
        by: options.by ?? options.request,
      };
    }
    const { request, launch, settled, provenance, payload, approved } = yield* settleStart(
      effective,
      runId,
    );
    const field = fieldWith(generation.hints, "work-source");
    const plan = field === undefined ? undefined : settled.input[field];
    const direct =
      "findings" in generation.fields && options.invoked === undefined
        ? canonical({
            workflow: generation.id,
            project: options.project,
            input: settled.input,
            options: launch,
            task: options.task,
            parent: options.parent,
            attachments: options.attachments ?? [],
            caller: options.caller,
          })
        : "";
    if (previousClaim !== null && previous?.selection !== undefined) {
      if (previous.direct !== direct) {
        return yield* conflict(options.request, previousClaim);
      }
      return yield* replay(previousClaim);
    }
    if (selection === undefined && "findings" in generation.fields) {
      const selecting = options.taking !== undefined;
      const path = isText(plan) ? Str.trim(plan) : "";
      const canonicalPath =
        path === "" ? "" : yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => ""));
      const previousId = isText(launch.previous) ? Str.trim(launch.previous) : "";
      const source = selecting
        ? options.parent
        : canonicalPath !== ""
          ? runOfDir(canonicalPath)
          : previousId !== ""
            ? previousId
            : undefined;
      const sourcePath = source ? runDir(dir, source) : "";
      const managed =
        Boolean(source) &&
        (canonicalPath === "" || canonicalPath === sourcePath) &&
        (yield* store.run(source!)) !== null &&
        (yield* fs.exists(`${sourcePath}/findings.json`).pipe(Effect.orElseSucceed(() => false)));
      const targetField = fieldWith(generation.hints, "diff-target");
      const targetValue = targetField === undefined ? undefined : settled.input[targetField];
      if (!selecting && targetField !== undefined && isText(targetValue)) {
        for (const candidate of yield* store.runs) {
          if (candidate.workflow !== generation.id || candidate.request === options.request) {
            continue;
          }
          const given = yield* decodeInput(candidate.input).pipe(
            Effect.orElseSucceed(() => {
              const none: Record<string, Schema.Json> = {};
              return none;
            }),
          );
          const sameSource = source !== undefined && candidate.parent === source;
          const sameTarget = sameChange(given[targetField], targetValue);
          if ((sameSource || sameTarget) && !(yield* hasEnded(candidate.run))) {
            return yield* new HostRefused({
              reason: `a ${generation.id} of ${targetValue} is still going: ${candidate.run}`,
            });
          }
        }
        if (source && managed && readMrRef(targetValue) !== null) {
          const review = yield* Context.get(hostServices, Host).reviewFix(source, targetValue);
          if (!review.owned) {
            return yield* new HostRefused({
              reason: "Collie never pushes to someone else's branch",
            });
          }
          if (review.head === "" || review.head !== review.reviewed) {
            return yield* new HostRefused({
              reason: "no finding is open at the current head",
            });
          }
        }
      }
      const reviewedHead =
        source &&
        targetField !== undefined &&
        isText(targetValue) &&
        readMrRef(targetValue) !== null
          ? Str.trim(
              yield* fs
                .readFileString(`${sourcePath}/review-head`)
                .pipe(Effect.orElseSucceed(() => "")),
            )
          : undefined;
      if (source && (selecting || managed)) {
        const ids = yield* chooseFindings(
          sourcePath,
          settled.input.findings,
          selecting ? "many" : "direct",
          reviewedHead,
        );
        settled.input.findings = ids;
        selection = {
          source,
          ids,
          offer: options.taking?.offer ?? generation.id,
          by: options.by ?? options.request,
        };
        if (field !== undefined) {
          settled.input[field] = sourcePath;
        }
      }
    }
    const following = yield* followRequest({
      workflow: generation.id,
      setting: generation.follows,
      target: pointedAt(generation, settled.input),
      userDir,
      cwd: options.project,
    }).pipe(
      Effect.provideService(ForgeHttp, Context.get(hostServices, ForgeHttp)),
      Effect.provideContext(bun),
      Effect.mapError((reason) => new HostRefused({ reason })),
    );
    const followed =
      following === null
        ? null
        : yield* claimingOf(following.request).withPermits(1)(
            Effect.gen(function* () {
              const previous = yield* store.requested(following.request);
              if (previous !== null && (yield* workflowEnded(previous.run))) {
                yield* store.releaseClaim(previous);
                return null;
              }
              return previous;
            }),
          );
    if (following !== null && followed !== null) {
      return {
        runId: followed.run,
        registration: followed.generation,
        execution: followed.execution,
        fresh: false,
        followed: following.mr,
      };
    }
    const requestKey = following?.request ?? options.request;
    const releaseMrs =
      generation.shipsOnStart === "release" &&
      options.parent === undefined &&
      Predicate.isString(settled.input.mr) &&
      settled.input.mr !== ""
        ? Arr.dedupe(
            Arr.flatMap(Arr.map(Str.split(settled.input.mr, /[\s,]+/), Str.trim), (one) => {
              const id = one === "" ? null : mrId(one);
              return id === null ? [] : [id];
            }),
          )
        : [];
    let claimedReleaseLocally = false;
    const enterReleaseStart = () => {
      if (releaseMrs.length > 0) {
        inFlightReleaseStarts.set(requestKey, (inFlightReleaseStarts.get(requestKey) ?? 0) + 1);
      }
    };
    const leaveReleaseStart = () => {
      if (releaseMrs.length > 0) {
        const count = (inFlightReleaseStarts.get(requestKey) ?? 1) - 1;
        if (count <= 0) {
          inFlightReleaseStarts.delete(requestKey);
        } else {
          inFlightReleaseStarts.set(requestKey, count);
        }
      }
    };
    const claimed = yield* Effect.gen(function* () {
      enterReleaseStart();
      if (releaseMrs.length > 0) {
        const existingClaims = yield* store.releaseClaims(releaseMrs);
        const existingByMr = new Map(Arr.map(existingClaims, (row) => [row.mr, row] as const));
        const replaceable: Array<ReleaseClaimRow> = [];
        for (const row of existingClaims) {
          if (row.request === requestKey) {
            continue;
          }
          if (row.run_id === null) {
            return yield* new HostRefused({
              reason: `${row.mr} already has a Release start in progress (${row.request})`,
            });
          }
          if (!(yield* hasEnded(row.run_id))) {
            return yield* new HostRefused({
              reason: `${row.mr} is already owned by Release Run ${row.run_id}`,
            });
          }
          replaceable.push(row);
        }
        const now = yield* nowIso;
        const taskRow =
          options.task == null
            ? null
            : yield* readTask(options.task).pipe(
                Effect.provideContext(bun),
                Effect.orElseSucceed(() => null),
              );
        const projectId = taskRow?.project?.id ?? "";
        const freshMrs = Arr.filter(releaseMrs, (mr) => !existingByMr.has(mr));
        if (freshMrs.length > 0) {
          const newlyClaimed = yield* store.claimRelease(
            Arr.map(freshMrs, (mr) => ({
              mr,
              project: projectId,
              task: options.task ?? runId,
              request: requestKey,
              run_id: null,
              policy: "manual",
              created_at: now,
            })),
          );
          if (newlyClaimed.length < freshMrs.length) {
            yield* store.deletePendingReleaseClaim(requestKey);
            const taken =
              Arr.findFirst(freshMrs, (mr) => !newlyClaimed.includes(mr)).pipe(
                Option.getOrUndefined,
              ) ?? freshMrs[0]!;
            return yield* new HostRefused({
              reason: `${taken} is already claimed by another Release`,
            });
          }
          claimedReleaseLocally = true;
        }
        for (const row of replaceable) {
          const replaced = yield* store.replaceReleaseClaim(row.request, {
            mr: row.mr,
            project: projectId || row.project,
            task: options.task ?? row.task,
            request: requestKey,
            run_id: null,
            policy: "manual",
            created_at: now,
          });
          if (!replaced) {
            if (claimedReleaseLocally) {
              yield* store.deletePendingReleaseClaim(requestKey);
            }
            return yield* new HostRefused({
              reason: `${row.mr} was claimed by another Release`,
            });
          }
          claimedReleaseLocally = true;
        }
      }
      const admission = claimAndPlace({
        request: requestKey,
        run: runId,
        workflow: generation.id,
        project: options.project,
        input: settled.input,
        provenance,
        options: launch,
        placing: encodePlacing({
          ...(options.invoked === undefined
            ? { direct: selection ? direct : "" }
            : { invoked: options.invoked }),
          ...(selection && { selection }),
          requestedBy: options.requestedBy,
          ...(options.heals !== undefined && { heals: options.heals }),
          started: options.started,
          branchBase: options.branchBase,
          closes: generation.closes,
          from: request.kind === "existing" ? request.path : options.project,
          taskLabel: options.taskLabel ?? null,
          root: options.root ?? null,
          ...(options.continues !== undefined && { continues: options.continues }),
        }),
        generation: generation.name,
        execution: yield* generation.registration.workflow.executionId(
          selection === undefined ? payload : { runId, input: settled.input },
        ),
        task: options.task ?? null,
        parent: options.parent ?? null,
        attachments: options.attachments,
      });
      const placed = yield* selection ? Effect.uninterruptible(admission) : admission;
      if (releaseMrs.length > 0) {
        yield* store.bindReleaseClaim(placed.row.request, placed.row.run);
      }
      return placed;
    }).pipe(
      Effect.onError(() =>
        claimedReleaseLocally ? store.deletePendingReleaseClaim(requestKey) : Effect.void,
      ),
      Effect.ensuring(Effect.sync(leaveReleaseStart)),
    );
    yield* freezeApproved({
      dir,
      runId: claimed.row.run,
      project: options.project,
      userDir,
      approved,
    }).pipe(Effect.provideContext(bun), Effect.ignore({ log: "Unhandled" }));
    yield* seedIntentOf({
      dir,
      row: claimed.row,
      generation,
      seed: options.intent,
      parent: options.parent ? yield* store.run(options.parent) : null,
    }).pipe(Effect.provideContext(bun), Effect.ignore({ log: "Unhandled" }));
    if (claimed.fresh) {
      yield* recordFeatures(claimed.row.run, generation.slices === true).pipe(
        Effect.provideContext(bun),
      );
    }
    // WARNING: a Run that crashed before the engine heard is handed over under the identity it was admitted with.
    if (claimed.row.accepted === null) {
      yield* options.handsOver === true ? store.accepted(claimed.row.run) : handOver(claimed.row);
    }
    return {
      runId: claimed.row.run,
      registration: claimed.row.generation,
      execution: claimed.row.execution,
      fresh: claimed.fresh,
    };
  });

  const recover = (reach?: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const recovered = new Set<string>();
      const released: Array<string> = [];
      const reached = (run: string) => reach === undefined || reach.has(run);
      const liveRows = yield* store.runs;
      const liveIds = new Set(Arr.map(liveRows, (row) => row.run));
      const rows = [
        ...liveRows,
        ...(yield* store.ofRuns(Arr.filter([...(reach ?? [])], (run) => !liveIds.has(run)))),
      ];
      const used = new Set(
        Arr.map(
          Arr.filter(rows, (row) => reached(row.run)),
          (row) => row.generation,
        ),
      );
      yield* registering.withPermits(1)(
        Effect.gen(function* () {
          yield* Effect.forEach(known, (route) =>
            live.has(route.name) || !used.has(route.name)
              ? Effect.void
              : register(route, recovered, undefined, reached).pipe(
                  Effect.catchTag("EntryError", (failure) =>
                    Effect.sync(() =>
                      unavailable.set(route.name, `${failure.file}: ${failure.message}`),
                    ),
                  ),
                ),
          );
          for (const { run } of rows) {
            if (!reached(run) || !(yield* releaseEntry(run))) {
              continue;
            }
            yield* clearParked(run);
            recovered.add(run);
            released.push(run);
          }
        }),
      );
      for (const run of released) {
        yield* routed(run).pipe(Effect.flatMap(settle), Effect.ignore);
      }
      for (const row of yield* store.pending) {
        if (reached(row.run) && (yield* recoverAdmission(row))) {
          recovered.add(row.run);
        }
      }
      for (const one of yield* reconcileAnswers(reached)) {
        recovered.add(one);
      }
      return { registrations: yield* held, takenUp: recovered };
    });

  // WARNING: a gone file leaves only its own generation unavailable; one broken module must not stop the rest.
  const usedLive = new Set(
    Arr.map([...(yield* store.runs), ...(yield* store.pending)], (row) => row.generation),
  );
  for (const route of known) {
    if (usedLive.has(route.name)) {
      yield* registerOne(route);
    }
  }

  const learnedHints = (name: string) =>
    Effect.gen(function* () {
      const route = Option.getOrUndefined(Arr.findFirst(known, (one) => one.name === name));
      if (route === undefined || route.hints !== null) {
        return route?.hints ?? undefined;
      }
      const entry = yield* readStagedEntry(route.entry, {
        file: route.entry,
        root: directoryOf(route.entry),
      });
      const hints = entry.metadata?.hints ?? {};
      yield* store.remember({ ...route, hints });
      known = Arr.map(known, (one) => (one.name === name ? { ...one, hints } : one));
      return hints;
    }).pipe(Effect.orElseSucceed(() => undefined));

  // WARNING: a generation registered before its hints were kept learns them once, after start-up, from its module's file.
  const backfillMrs = Effect.gen(function* () {
    for (;;) {
      const unread = yield* store.mrsUnread(MRS_READ_BATCH);
      if (unread.length === 0) {
        break;
      }
      for (const row of unread) {
        const given = yield* decodeInput(row.input).pipe(Effect.orElseSucceed(() => ({})));
        const recorded = live.get(row.generation) ?? {
          hints: (yield* learnedHints(row.generation)) ?? targetIn(given),
        };
        const cwd = placedOf(row, {}).cwd;
        const mrs = yield* Effect.forEach(
          [yield* mergeRequestOf(row.run), pointedAt(recorded, given)],
          (said) => mrIdOf(said, cwd),
        );
        const intent = yield* readIntent(runDir(dir, row.run)).pipe(
          Effect.orElseSucceed(() => null),
        );
        const goalMrs = mrsNamedIn(intent?.goal ?? null);
        if (goalMrs.length > 0) {
          yield* store.syncRunMrs(row.run, "goal", goalMrs);
        }
        yield* store.mrsRead(
          row.run,
          Arr.filter(mrs, (mr) => mr !== null),
        );
      }
    }
  });

  yield* Deferred.succeed(generationsRegistered, undefined);
  yield* Effect.forkScoped(detachSpan(backfillMrs));

  yield* Effect.forkScoped(
    detachSpan(
      Effect.gen(function* () {
        for (const row of yield* store.pending) {
          yield* recoverAdmission(row);
        }
        yield* reconcileAnswers();
      }),
    ),
  );

  const hosted = yield* Effect.context<HostServices>();
  yield* Effect.forkScoped(
    detachSpan(
      (yield* Agents).onLosses(
        Effect.gen(function* () {
          const host = yield* Host;
          const agents = yield* Agents;
          for (const { run } of yield* store.runs) {
            yield* agents.resumeLost(run, {
              running: hasEnded(run).pipe(
                Effect.map((ended) => !ended),
                Effect.orElseSucceed(() => false),
                Effect.provideContext(hosted),
              ),
              authority: host.place(run).pipe(Effect.map((place) => place.authority)),
              questions: {
                ask: (question, asker) => host.asking(run, question, asker),
                asked: host.asked(run),
                close: (decision, value) => host.close(run, decision, value),
              },
            });
          }
        }).pipe(Effect.provideContext(hosted)),
      ),
    ),
  );

  const returned: RegistryApi = {
    load: (file: string) => registering.withPermits(1)(mint(file)),

    use: useEntry,
    resolve,
    releaseStartInFlight: (request: string) => inFlightReleaseStarts.has(request),

    registrations: held,

    waiting: asked,
    view,
    retire: (runs, still) =>
      Effect.flatMap(Effect.context<MessageStorage.MessageStorage>(), (storage) =>
        store.retire(
          runs,
          (row) =>
            forgetExecution(row.generation, row.execution).pipe(Effect.provideContext(storage)),
          still,
        ),
      ),
    forgetClaim: (slug: string) =>
      Effect.gen(function* () {
        const dropped: Array<string> = [];
        for (const { run } of yield* store.runs) {
          const file = claimPath(dir, run);
          if (!Arr.some(yield* recordedClaims(file), (one) => one.slug === slug)) {
            continue;
          }
          yield* updateClaims(file, (now) => Arr.filter(now, (one) => one.slug !== slug));
          dropped.push(run);
        }
        return dropped;
      }).pipe(Effect.orDie, Effect.provideContext(bun)),
    targetBranch: (runId, cwd) =>
      targetBranchOf(store, runId, cwd).pipe(Effect.provideContext(hostServices)),
    related: (
      runId: string,
      also: ReadonlyArray<string>,
      read?: FileSystem.FileSystem,
      kept?: KeptViews,
    ) =>
      store
        .related(runId, also)
        .pipe(Effect.flatMap((rows) => keptViews(rows, VIEW_CONCURRENCY, read, kept, true))),
    scoped: (asked: RunsAsked, read?: FileSystem.FileSystem, kept?: KeptViews) => {
      const keeping = kept ?? shared;
      return rowsAsked(asked).pipe(
        Effect.flatMap((rows) =>
          keptViews(
            rows,
            kept === undefined ? VIEW_CONCURRENCY : 1,
            read ?? (keeping === undefined ? undefined : options?.keep?.reading),
            keeping,
          ),
        ),
      );
    },
    liveOf: (runs, read, kept) =>
      store.liveOf(runs).pipe(Effect.flatMap((rows) => keptViews(rows, 1, read, kept))),
    history: (
      after: { readonly admitted: string; readonly run: string } | null,
      limit: number,
      scope?: HistoryScope,
      read?: FileSystem.FileSystem,
      kept?: KeptViews,
    ) =>
      store
        .history(after, limit, scope)
        .pipe(
          Effect.flatMap((rows) =>
            keptViews(rows, kept === undefined ? VIEW_CONCURRENCY : 1, read, kept),
          ),
        ),
    mergeRequest: (runId: string, url: string) =>
      RunRecords.use((records) => records.put(runId, MERGE_REQUEST, `${url}\n`)).pipe(
        Effect.provideContext(bun),
        Effect.andThen(noteOpened(store, runId, url)),
        Effect.andThen(store.announce),
      ),
    watch: (runId: string) =>
      store
        .watching(view(runId))
        .pipe(
          Stream.onStart(Effect.sync(() => (watchers += 1))),
          Stream.ensuring(Effect.sync(() => (watchers -= 1))),
        ),

    recover: recover().pipe(Effect.map((result) => result.registrations)),

    resume: Effect.fn("Engine.Registry.resume")(function* (
      runId: string,
      recoveryPark?: string,
      healing?: string,
    ) {
      const descendants = recoveryPark === undefined ? descendantsOf(yield* store.runs, runId) : [];
      yield* store.revive([runId, ...descendants]);
      const recovered = yield* recover(new Set([runId, ...descendants]));
      entryCauses.set(runId, "resumed");
      const controlled = yield* (
        recoveryPark === undefined
          ? applyControl(runId, STOP, false, recovered.takenUp, false, healing)
          : Effect.gen(function* () {
              const found = yield* routed(runId);
              const woken = yield* wake(runId, found, recoveryPark);
              return { runs: [runId], woken: woken ? [runId] : [] };
            }).pipe(controlling.withPermits(1))
      ).pipe(Effect.result, Effect.ensuring(Effect.sync(() => entryCauses.delete(runId))));
      const recorded = { runId, control: STOP, set: false, left: [] };
      if (controlled._tag === "Failure") {
        return {
          ...recorded,
          applied: healing === undefined && recovered.takenUp.has(runId),
          detail: controlled.failure.reason,
        };
      }
      if (recovered.takenUp.has(runId) || controlled.success.woken.includes(runId)) {
        const stillHeld = (yield* controlsOf(runId)).includes(HOLD);
        return {
          ...recorded,
          applied: true,
          detail: stillHeld ? `${runId} is still held; release it to continue` : "",
        };
      }
      const found = yield* routed(runId).pipe(Effect.result);
      if (found._tag === "Failure") {
        return { ...recorded, applied: false, detail: found.failure.reason };
      }
      const status = pollStatus(
        yield* engine.poll(found.success.generation.registration.workflow, found.success.execution),
        found.success.generation.entry,
      ).status;
      return {
        ...recorded,
        applied: false,
        detail:
          status === "pending"
            ? `${runId} is already running; no work was taken up`
            : `${runId} has ${status === "complete" ? "finished" : status}; no work was taken up`,
      };
    }),

    newest,
    routed,

    syncRecovery: (runId: string) => syncRecovery(runId).pipe(Effect.ignore),

    // WARNING: a listing reads each module's kept revision; taking an offer computes it afresh.
    offers: (runId: string) =>
      offeredBy(runId).pipe(
        Effect.flatMap(({ row, generation, facts, where, refused, pending, input }) =>
          Effect.forEach(
            offersFrom(generation.offers, facts, {
              self: generation.id,
              keepUnavailable: true,
              unread: pending,
              refused,
            }),
            (offer) =>
              offer.kind === "follow-up"
                ? unfilled(
                    offer,
                    row,
                    inputsFor(offer, { runId: row.run, runDir: where, facts, input }),
                  )
                : unbound(offer, row.project),
          ),
        ),
        onSyncedRevisions,
      ),

    invoke: Effect.fn("Engine.Registry.invoke")(function* (options: {
      readonly runId: string;
      readonly offer: string;
      readonly input: Readonly<Record<string, Schema.Json>>;
      readonly request: string;
      readonly attachments?: ReadonlyArray<string> | undefined;
      readonly started?: Started | undefined;
      readonly head?: string | undefined;
      readonly by?: string;
      readonly caller?: string;
      readonly reviewed?: Readonly<Record<string, string>> | undefined;
    }) {
      const raw = options.input.findings;
      const parsed = isText(raw) ? asParsedJson(raw) : undefined;
      const inputGiven =
        parsed?._tag === "Success" ? { ...options.input, findings: parsed.success } : options.input;
      const invoked = canonical({
        caller: options.caller,
        parent: options.runId,
        offer: options.offer,
        input: inputGiven,
        head: options.head,
        reviewed: options.reviewed,
        attachments: options.attachments ?? [],
      });
      const claimed = yield* store.requested(options.request);
      if (claimed !== null) {
        const receipt = decodedRowFieldsOf(claimed).placing;
        if (receipt?.invoked === invoked) {
          return yield* changingFindings(replay(claimed));
        }
        if (
          receipt?.invoked !== undefined ||
          receipt?.direct !== undefined ||
          claimed.parent !== options.runId ||
          !Arr.some(
            yield* readAudit(runDir(dir, options.runId)).pipe(Effect.orElseSucceed(() => [])),
            (line) =>
              line.operation === "invoke" &&
              line.request === options.request &&
              canonical({ origin: line.actor.origin, from: line.actor.from }) === options.caller &&
              isRecord(line.result) &&
              line.result.runId === claimed.run,
          )
        ) {
          return yield* conflict(options.request, claimed);
        }
        const original = decodedRowFieldsOf(claimed).input;
        if (original.findings !== undefined) {
          const asked = Option.getOrUndefined(decodeInputOption(claimed.asked ?? ""));
          const source = runDir(dir, options.runId);
          const owned = Arr.filter(
            yield* findingsWithStatus(source).pipe(Effect.provideContext(bun)),
            (one) =>
              one.disposition?.run === claimed.run && one.disposition.offer === options.offer,
          );
          if (
            original.plan !== source ||
            canonical({ findings: original.findings }) !== canonical(inputGiven) ||
            original[HEAD] !== options.head ||
            canonical(asked?.attachments ?? []) !== canonical(options.attachments ?? []) ||
            !Arr.isArray(original.findings) ||
            !owned.length ||
            !Arr.every(original.findings, (id) => Arr.some(owned, (one) => one.id === id))
          ) {
            return yield* conflict(options.request, claimed);
          }
          return yield* replay(claimed);
        }
      }
      const { row, generation, facts, where, refused, input } = yield* offeredBy(
        options.runId,
        options.request,
      );
      // WARNING: a card is not authority; the offer is asked again of the module as it is now.
      const offer = Option.getOrUndefined(
        Arr.findFirst(
          offersFrom(generation.offers, facts, {
            self: generation.id,
            keepUnavailable: true,
            refused,
          }),
          (one) => one.id === options.offer,
        ),
      );
      if (offer === undefined || offer.unavailable !== null) {
        const why = offer?.unavailable ? `: ${offer.unavailable}` : " now";
        return yield* new HostRefused({
          reason: `run "${options.runId}" does not offer "${options.offer}"${why}`,
        });
      }
      const starting = yield* resolve({ project: row.project, id: offer.workflow });
      const findingField = Option.getOrUndefined(
        Arr.findFirst(Rec.toEntries(offer.inputs), ([, source]) => source === "finding"),
      )?.[0];
      if (
        offer.selects === "many" &&
        (!("findings" in starting.fields) ||
          Arr.some(Rec.keys(options.input), (name) => name !== "findings"))
      ) {
        return yield* refusedInput("Give only the selected finding IDs");
      }
      if (
        offer.selects === "one" &&
        (findingField === undefined ||
          !(findingField in starting.fields) ||
          Arr.some(Rec.keys(options.input), (name) => name !== "findings"))
      ) {
        return yield* refusedInput("Give only the selected finding IDs");
      }
      const bound = Arr.findFirst(
        Rec.keys(options.input),
        (name) =>
          name in (offer.given ?? {}) ||
          (starting.hints[name] === "internal" &&
            !(offer.selects !== undefined && name === "findings")),
      );
      if (Option.isSome(bound)) {
        return yield* new HostRefused({
          reason: `"${bound.value}" is Collie's to set when "${options.offer}" starts ${offer.workflow}, so it cannot be given`,
        });
      }
      if (options.head !== undefined && !(HEAD in starting.fields)) {
        return yield* new HostRefused({
          reason: `${offer.workflow} takes no head, so "${options.offer}" cannot start at ${options.head}`,
        });
      }
      const elsewhere = Arr.findFirst(
        Rec.keys(options.input),
        (name) =>
          offer.inputs[name] === "merge-request" && !sameChange(options.input[name], facts.mrUrl),
      );
      if (Option.isSome(elsewhere)) {
        return yield* new HostRefused({
          reason: `"${options.offer}" acts on ${facts.mrUrl === null ? "no merge request" : mrLabel(facts.mrUrl)} alone, so it cannot take ${asJsonText(options.input[elsewhere.value] ?? null)}`,
        });
      }
      // WARNING: the caller's own values win over an offer's fill-ins, but a change it names is written as the Run's own.
      const base = inputsFor(offer, { runId: row.run, runDir: where, facts, input });
      const merged =
        offer.selects === "one"
          ? base
          : { ...base, ...(offer.selects === "many" ? inputGiven : options.input) };
      const offered = {
        ...merged,
        ...Rec.map(
          Rec.filter(
            offer.inputs,
            (source, name) => source === "merge-request" && name in options.input,
          ),
          () => facts.mrUrl,
        ),
      };
      const filled = options.head === undefined ? offered : Rec.set(offered, HEAD, options.head);
      if (options.reviewed !== undefined) {
        if (
          starting.releaseSet === undefined ||
          !takesSet(offer, starting) ||
          options.head !== undefined ||
          !Rec.isEmptyRecord(options.input) ||
          facts.mrUrl === null ||
          !(facts.mrUrl in options.reviewed)
        ) {
          return yield* new HostRefused({ reason: "This offer cannot take the reviewed set" });
        }
        filled[starting.releaseSet] = Arr.join(Rec.keys(options.reviewed), " ");
      }
      const inherited = yield* approvedOf(dir, row.run);
      const launch = Rec.map(
        Rec.filter(filled, (_, name) => name in RESERVED_INPUTS),
        (value) => (Predicate.isString(value) ? value : asJsonText(value)),
      );
      if (offer.kind === "follow-up" && facts.branch !== null) {
        launch.branch = facts.branch;
        if (offer.workflow === generation.id && facts.outcome !== "unspecified") {
          launch.outcome ??= facts.outcome;
        }
        if (offer.workflow === generation.id) {
          const previous = yield* decodeStrings(row.options ?? "{}").pipe(
            Effect.orElseSucceed(() => {
              const none: Record<string, string> = {};
              return none;
            }),
          );
          if (previous.risks !== undefined) {
            launch.risks ??= previous.risks;
          }
          if (previous.domain !== undefined) {
            launch.domain ??= previous.domain;
          }
        }
      }
      const startedWith: Readonly<Record<string, Schema.Json>> = input;
      const carriedWork = Arr.filter(
        Rec.keys(offer.inputs),
        (name) => offer.inputs[name] === "started-with",
      );
      const sameWork =
        offer.kind === "follow-up" &&
        offer.workflow === generation.id &&
        carriedWork.length > 0 &&
        Arr.every(carriedWork, (name) =>
          filled[name] === undefined || startedWith[name] === undefined
            ? filled[name] === startedWith[name]
            : stringifyJson(filled[name]) === stringifyJson(startedWith[name]),
        );
      const startingWork = startWork({
        invoked,
        by: options.by,
        caller: options.caller,
        ...(offer.selects !== undefined && {
          taking: {
            offer: offer.id,
            mode: offer.selects,
            ...(offer.selects === "one" && {
              given: inputGiven.findings,
              field: findingField,
            }),
          },
        }),
        continues: sameWork ? yield* consumedCard(row.run, where) : undefined,
        generation: starting,
        request: options.request,
        project: row.project,
        input: Rec.filter(filled, (_, name) => !(name in RESERVED_INPUTS)),
        task: row.task,
        parent: row.run,
        verify: inherited,
        attachments: options.attachments,
        started: options.started,
        options: launch,
      });
      return yield* offer.selects !== undefined || "findings" in starting.fields
        ? changingFindings(startingWork)
        : startingWork;
    }, invoking.withPermits(1)),

    start: (options) =>
      options.taking !== undefined || "findings" in options.generation.fields
        ? changingFindings(startWork(options))
        : startWork(options),
    check: (options) => settleStart(options, "run-check").pipe(Effect.asVoid),
    result: (runId) =>
      lending(
        Effect.flatMap(store.run(runId), (row) =>
          runChild({ runId, workflow: row?.workflow ?? "", invocation: runId, fresh: false }),
        ),
      ),

    status: Effect.fn("Engine.Registry.status")(function* (runId: string) {
      const found = yield* routed(runId);
      const workflow = found.generation.registration.workflow;
      const result = yield* engine.poll(workflow, found.execution);
      return pollStatus(
        result,
        found.generation.entry,
        workflow.successSchema,
        workflow.errorSchema,
      );
    }),

    answer: Effect.fn("Engine.Registry.answer")(function* (
      options: Parameters<RegistryApi["answer"]>[0],
    ) {
      const found = yield* Effect.result(routed(options.runId));
      if (found._tag === "Failure" && (yield* store.run(options.runId)) === null) {
        return yield* found.failure;
      }
      const asks = yield* asked(options.runId);
      const open = Arr.filter(asks, isUnanswered);
      const setAside = Arr.filter(asks, (one) => isSetAside(asks, one));
      const candidates = open.length === 0 && setAside.length === 1 ? setAside : open;
      const sole = options.decision === null ? soleOpen(options.runId, candidates, asks) : null;
      if (sole !== null) {
        return yield* sole;
      }
      const name = options.decision ?? candidates[0]?.name ?? "";
      const question = Option.getOrUndefined(Arr.findFirst(asks, (one) => one.name === name));
      if (question === undefined) {
        return yield* new HostRefused({
          reason: `run "${options.runId}" is not waiting on a decision called "${name}"`,
        });
      }
      const named = Option.getOrUndefined(namedOption(question.options, options.value));
      if (question.options.length > 0 && named === undefined) {
        return yield* new HostRefused({
          reason: `"${options.value}" is not one of ${Arr.join(
            Arr.map(question.options, (option) => option.title),
            ", ",
          )}`,
        });
      }
      const value = named?.id ?? options.value;
      // WARNING: an agent's question needs no workflow to wake, since a finished Run's module may be gone.
      const byAgent = Arr.some(
        yield* store.asked(options.runId),
        (row) => row.decision === name && row.asker !== null,
      );
      if (!byAgent && found._tag === "Failure") {
        return yield* found.failure;
      }
      // WARNING: the database, not timing, orders racing answers; only the row's writer completes the deferred.
      const settled = yield* store.settle({
        run: options.runId,
        decision: name,
        value,
        request: options.request,
        answerer: options.by === undefined ? undefined : actorOf(options.by, options.request),
      });
      if (settled._tag === "refused") {
        return yield* new HostRefused({ reason: settled.reason });
      }
      if (settled._tag === "accepted") {
        yield* crash("answered");
      }
      // WARNING: an agent's question is answered to its agent, never woken, since waking the workflow would replay it.
      if (settled.row.asker === null && found._tag === "Success") {
        const { registration } = found.success.generation;
        const executionId = found.success.execution;
        const deferred = rootOf(yield* store.asked(options.runId), name);
        yield* handWhenStopped(options.runId, registration, {
          name: deferred,
          executionId,
          value,
        }).pipe(Effect.forkIn(hostScope));
      }

      return { runId: options.runId, decision: name, value, fresh: settled._tag === "accepted" };
    }),

    wake: Effect.fn("Engine.Registry.wake")(function* (run: string, name: string, woke: Woke) {
      // WARNING: a row kept by a Stop, or a round's own watch, is a wake nothing is waiting on.
      if (!(yield* store.waitingOn(run, name))) {
        return false;
      }
      if (Arr.some(yield* controlsOf(run), (control) => control === HOLD || control === STOP)) {
        return false;
      }
      yield* store.wake(run, name, woke);
      if (wakingWatches.has(run)) {
        return false;
      }
      if (Arr.some(yield* store.asked(run), (row) => row.decision === name)) {
        const closed = yield* store.settle({
          run,
          decision: name,
          value: wokeText(woke),
          request: `${run}-${name}-woke`,
        });
        if (closed._tag === "refused") {
          yield* forgetWatch(run, name);
          return false;
        }
      }
      const found = yield* routed(run).pipe(Effect.option);
      if (Option.isNone(found)) {
        return false;
      }
      wakingWatches.add(run);
      const { generation, execution } = found.value;
      yield* handWhenStopped(run, generation.registration, {
        name,
        executionId: execution,
        value: wokeText(woke),
      }).pipe(
        Effect.flatMap((handed) => (handed ? forgetWatch(run, name) : Effect.void)),
        Effect.ensuring(Effect.sync(() => wakingWatches.delete(run))),
        Effect.forkIn(hostScope),
      );
      return true;
    }),

    supersede: supersedeQuestion,

    control: Effect.fn("Engine.Registry.control")(function* (options: {
      readonly runId: string;
      readonly control: string;
      readonly set: boolean;
      readonly before?: string;
      readonly by?: string;
      readonly alone?: boolean;
      readonly reason?: string;
    }) {
      if (options.before !== undefined) {
        const target = yield* stepTarget(runDir(dir, options.runId), options.before);
        if (target.refused !== undefined) {
          return yield* new HostRefused({ reason: target.refused });
        }
        if (yield* hasEnded(options.runId)) {
          return yield* new HostRefused({
            reason: `Step ${options.before} has no work left in this finished Run`,
          });
        }
        const changed = yield* pauseBefore(
          runDir(dir, options.runId),
          options.before,
          options.by ?? "the CLI",
          options.set,
        );
        yield* store.announce;
        return {
          runId: options.runId,
          control: HOLD,
          set: options.set,
          left: [],
          applied: true,
          detail: "",
          changed,
        };
      }
      if (
        options.control === HOLD &&
        (options.set ? yield* hasEnded(options.runId) : yield* workflowEnded(options.runId))
      ) {
        return yield* new HostRefused({
          reason: "a finished Run has no step left to hold; stop closes its agents",
        });
      }
      if (options.control === HOLD && !options.set) {
        yield* clearReachedPause(runDir(dir, options.runId));
      }
      if (options.control === STOP && options.set && (yield* workflowEnded(options.runId))) {
        const halted = yield* (yield* Agents).halt(options.runId, options.reason);
        return {
          runId: options.runId,
          control: options.control,
          set: options.set,
          left: halted.left,
          closed: halted.stopped,
          applied: true,
          detail: "",
          changed: false,
        };
      }
      const changed = (yield* controlsOf(options.runId)).includes(options.control) !== options.set;
      const found = yield* routed(options.runId).pipe(Effect.result);
      const left =
        options.control === STOP && options.set
          ? (yield* stopTree(options.runId, options.alone, options.reason)).left
          : yield* applyControl(options.runId, options.control, options.set).pipe(Effect.as([]));
      const recorded = {
        runId: options.runId,
        control: options.control,
        set: options.set,
        left,
        changed,
      };
      if (found._tag === "Failure") {
        return { ...recorded, applied: false, detail: found.failure.reason };
      }
      return { ...recorded, applied: true, detail: "" };
    }),

    grant: Effect.fn("Engine.Registry.grant")(function* (options: {
      readonly runId: string;
      readonly name: string;
      readonly command: Omit<VerifySpec, "name"> | null;
    }) {
      const row = yield* store.run(options.runId);
      if (row === null) {
        return yield* new HostRefused({ reason: `no run "${options.runId}" was started here` });
      }
      // WARNING: a command resolves as the gate does, so a check that could never run is refused now.
      if (options.command !== null) {
        const refused = markRefused(options.command);
        if (refused !== undefined) {
          return yield* new HostRefused({
            reason: `${REFUSED_INPUT}: check "${options.name}": ${refused}`,
          });
        }
        const own = yield* treeOf(row, options.runId, dir);
        const at =
          options.command.cwd === "worktree"
            ? (own.worktree ?? own.cwd)
            : (yield* Path.Path).resolve(own.cwd, options.command.cwd);
        if (!(yield* insideRun(at, own))) {
          return yield* new HostRefused({
            reason: `${REFUSED_INPUT}: check "${options.name}" would run in "${at}", which is not inside run ${options.runId}`,
          });
        }
      }
      return yield* updateApproved(evidenceDir(dir, options.runId), (frozen) => {
        const kept = Arr.filter(frozen ?? [], (spec) => spec.name !== options.name);
        return options.command === null
          ? kept
          : [...kept, { name: options.name, ...options.command }];
      }).pipe(Effect.provideContext(bun));
    }),

    steer: Effect.fn("Engine.Registry.steer")(function* (options: {
      readonly runId: string;
      readonly text: string;
      readonly request: string;
      readonly step?: string;
      readonly to?: string;
      readonly operation?: string;
      readonly agent?: string;
      readonly mode?: AgentsSdk.DeliveryMode;
      readonly actor?: Asker;
    }) {
      // WARNING: a finished Run's agents need its row, not its module, to be closed.
      if ((yield* store.run(options.runId)) === null) {
        return yield* new HostRefused({ reason: `no run "${options.runId}" was started here` });
      }
      if (options.step !== undefined) {
        if (
          options.agent !== undefined ||
          options.to !== undefined ||
          options.operation !== undefined
        ) {
          return yield* new HostRefused({
            reason: "A Step note takes --step alone, without an agent, role or operation",
          });
        }
        const where = runDir(dir, options.runId);
        const target = yield* stepTarget(where, options.step);
        if (target.refused !== undefined) {
          return yield* new HostRefused({ reason: target.refused });
        }
        if (target.step.kind === "question") {
          return yield* new HostRefused({
            reason: `Step ${options.step} is a question; answer it rather than leave a note`,
          });
        }
        if (yield* workflowEnded(options.runId)) {
          return yield* new HostRefused({
            reason: `Step ${options.step} has no next prompt in this finished Run`,
          });
        }
        yield* leaveStepNote(where, {
          id: options.request,
          step: options.step,
          by:
            options.actor === undefined
              ? "the CLI"
              : whoActed(actorOf(options.actor, options.request)),
          text: options.text,
        });
        const launch = Option.getOrUndefined(
          Arr.findLast(
            yield* readLaunches(options.runId),
            (one) => one.step?.step === options.step,
          ),
        );
        let deliveredNow = false;
        let queuedDelivery = false;
        if (launch !== undefined && !(yield* fs.exists(launch.output).pipe(Effect.orDie))) {
          const sent = yield* (yield* Agents).steer({
            ...options,
            agent: launch.agent,
            stepNote: options.request,
            mode: "boundary",
          });
          deliveredNow = sent.delivered;
          queuedDelivery = sent.queued === true;
          if (sent.delivered) {
            yield* readStepNote(where, options.request);
            yield* superseding(options.runId, options.actor, sent);
          }
        }
        yield* store.announce;
        return {
          agent: launch?.agent ?? "",
          delivered: true,
          detail: deliveredNow
            ? `Note delivered to ${launch?.agent ?? "the active agent"}`
            : queuedDelivery
              ? "Note queued for the active agent and kept for the Step's next prompt"
              : "Note kept for the Step's next prompt",
          note: options.request,
        };
      }
      let workflowNotice: string | undefined;
      if (yield* workflowEnded(options.runId)) {
        const current = yield* view(options.runId);
        const status =
          current?.status.status === "complete"
            ? "succeeded"
            : current?.status.status === "failed"
              ? "failed"
              : "terminal status unavailable without its module";
        const available = yield* offeredBy(options.runId).pipe(
          Effect.map(({ generation, facts, refused }) =>
            offersFrom(generation.offers, facts, { self: generation.id, refused }),
          ),
          Effect.orElseSucceed(() => []),
        );
        const followUp = Option.getOrUndefined(
          Arr.findFirst(available, (one) => one.kind === "follow-up" && one.unavailable === null),
        );
        const route =
          followUp === undefined
            ? `Start a new Run on ${current?.branch == null ? "its branch" : `its branch ${current.branch}`}.`
            : `Use follow-up offer "${followUp.id}", giving the message as its input.`;
        workflowNotice = `${options.runId} has finished (${status}). No Step reads this turn's Output. ${route}`;
      }
      const sent = yield* (yield* Agents).steer({ ...options, workflowNotice });
      if (sent.delivered || sent.queued) {
        yield* store.revive([options.runId]);
      }
      yield* superseding(options.runId, options.actor, sent);
      const result: Types.Mutable<typeof Steered.Type> = { ...sent };
      if (workflowNotice !== undefined) {
        result.workflowNotice = workflowNotice;
      }
      if (sent.gone === true) {
        result.finished = yield* hasEnded(options.runId);
      }
      return result;
    }),

    tendQuestions: (moved: Tending) =>
      Effect.gen(function* () {
        const host = yield* Host;
        const services = yield* Effect.context<HostServices>();
        const scope = moved === "every" ? undefined : yield* scopeOf(moved);
        yield* (yield* Agents).tendQuestions(
          scope === undefined ? Arr.map(yield* store.runs, (row) => row.run) : [...scope.runs],
          (runId) => ({
            ask: (question, asker) => host.asking(runId, question, asker),
            asked: host.asked(runId),
            close: (decision, value) => host.close(runId, decision, value),
          }),
          (runs) =>
            Effect.gen(function* () {
              const rowsOf = yield* store.askedOf(runs);
              const asked = new Map<string, ReadonlyArray<Sdk.AskedQuestion>>();
              for (const [runId, rows] of rowsOf) {
                asked.set(
                  runId,
                  yield* askedQuestions(
                    rows,
                    yield* readAudit(runDir(dir, runId)).pipe(Effect.orElseSucceed(() => [])),
                  ),
                );
              }
              return asked;
            }).pipe(Effect.provideContext(bun)),
          (queued, sent) =>
            Effect.gen(function* () {
              if (sent.delivered && queued.stepNote !== undefined) {
                yield* readStepNote(runDir(dir, queued.runId), queued.stepNote);
              }
              yield* superseding(queued.runId, queued.actor, sent);
            }).pipe(Effect.provideContext(services)),
          scope?.agents,
        );
        yield* missedMessages(scope);
        return yield* reviseQuestions(scope);
      }),
  };
  return returned;
});

const touchedBy = (
  rows: ReadonlyArray<DecisionRow>,
  launches: ReadonlyArray<{ readonly operation: string; readonly agent: string }>,
  agent: string,
  submitted: number,
) => {
  const before = Arr.filter(rows, (one) => epochMs(one.asked) < submitted);
  return {
    aside: Arr.filter(
      before,
      (one) => isUnanswered(one) && (one.asker === null || asksAs(launches, one.asker, agent)),
    ),
    extended: Arr.filter(
      before,
      (one) =>
        one.asker === null &&
        isSuperseded(one) &&
        !Arr.some(rows, (r) => r.revises === one.decision) &&
        !Arr.some(one.messaged ?? [], (was) => was.agent === agent && epochMs(was.at) >= submitted),
    ),
  };
};

const asksAs: (
  launches: ReadonlyArray<{ readonly operation: string; readonly agent: string }>,
  asker: string,
  agent: string,
) => boolean = (launches, asker, agent) =>
  Arr.some(launches, (launch) => launch.operation === asker && launch.agent === agent);

const SUPERSEDE_GRACE_MS = 30_000;

const rootOf: (
  rows: ReadonlyArray<{ readonly decision: string; readonly revises: string | null }>,
  name: string,
) => string = (rows, name) => lineageOf(rows, name)[0] ?? name;

const soleOpen: (
  runId: string,
  open: ReadonlyArray<OpenDecision>,
  asks: ReadonlyArray<OpenDecision>,
) => HostRefused | null = (runId, open, asks) => {
  if (open.length === 1) {
    return null;
  }
  const setAside = Arr.filter(asks, isSuperseded);
  return new HostRefused({
    reason:
      open.length === 0
        ? setAside.length > 0
          ? Arr.join(Arr.map(setAside, supersededReason), "; ")
          : `run "${runId}" is not waiting on a decision`
        : `run "${runId}" is waiting on ${Arr.join(
            Arr.map(open, (one) => `"${one.name}"`),
            ", ",
          )}: say which`,
  });
};
