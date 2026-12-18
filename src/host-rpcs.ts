import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import {
  Clock,
  Data,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  Stream,
  Struct,
  flow as Schemaflow,
} from "effect";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import manifest from "../package.json";
import { ActionSchema } from "./actions";
import type { Action } from "./actions";
import { attachmentRefusal, namesIn, sha256Hex } from "./attachments";
import type { Attached } from "./attachments";
import {
  ASKED_KINDS,
  Attachments,
  CarriedWork,
  Controlled,
  Declaration,
  Disposition,
  Flow,
  FrontDoorRpcs,
  HostRefused,
  IdentityRpc,
  ManagerLogEntry,
  RequestConflict,
  RunAgent,
  RunReply,
  SteerOutcome,
  VOICE_HEADER,
  conversationIn,
  leftSaid,
} from "./board-model";
import type { FrontDoor, StaleAct, Where } from "./board-model";
import { canonical } from "./canonical";
import { HostProfile } from "./cpu-profile";
import { Catalogue } from "./discovery";
import {
  EntryError,
  REFUSED_INPUT,
  Registrations,
  Registry,
  RunStatus,
  RunView,
  Steered,
  runDir,
} from "./engine";
import { currentEnv } from "./env";
import type { ExecutionResult } from "./executors";
import { SLOW_RPC_MS, firstValueTimed } from "./first-value";
import { Foreground, PATIENCE } from "./foreground";
import { recordRpc, recordStreamFirstValue, trackActiveStream } from "./host-metrics";
import { stringifyJson } from "./json";
import { Launched } from "./launches";
import { LinearAdmission, LinearClaim, LinearReceipt } from "./linear-index";
import { hostLockOf } from "./lock";
import type { DoorReply } from "./manager-log";
import { shell } from "./mr";
import { reason } from "./naming";
import { NewsItem } from "./news";
import type { OpResult } from "./operations";
import { OutcomeRecords } from "./outcomes";
import { Invited, Peer, PeerView } from "./peers-model";
import type { PlatformServices } from "./platform";
import { ProjectGrants, ProjectSchema } from "./project";
import { LineSchema as ProposalLineSchema, RecordSchema } from "./proposals";
import type { Voice } from "./proposals";
import { Wired } from "./publication";
import type { Records } from "./records";
import { removedNotice, scrub } from "./redact";
import { AgentEntrySchema } from "./registry";
import {
  activeStep,
  answerClaimed,
  claimActs,
  logManagerAct,
  managerAdmission,
} from "./run-actions";
import { RunFeatures } from "./run-features";
import { RunLinkNotice } from "./run-links";
import { RunPageAsked, RunSummary, RunsAsked } from "./run-list";
import {
  CheckEvent,
  RunCards,
  RunChecks,
  RunDispositions,
  RunDrift,
  RunIntent,
  RunMetrics,
  RunOutputs,
} from "./run-record";
import { isString } from "./schema";
import { DeliverySchema } from "./steering";
import { TaskSchema } from "./task";
import { TrialRecords } from "./trial-model";
import { UsageEntry } from "./usage-ledger-model";
import { VerifySpecSchema } from "./verify-spec";

export const BUILD: string = Bun.env.COLLIE_TEST_BUILD ?? manifest.version;

export const socketOf = (dir: string) => `${dir}/host.sock`;
export const lockOf = hostLockOf;
export const logOf = (dir: string) => `${dir}/host.log`;
export const outputOf = (dir: string) => `${dir}/host.out`;
export const recordOf = (dir: string) => `${dir}/host.build`;
export const HostRecord = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Int,
    build: Schema.String,
    root: Schema.String,
    herd: Schema.optionalKey(Schema.NullOr(Schema.String)),
    // WARNING: A pid is reused; the start token is what tells this owner's record from the last one's.
    started: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
export const encodeRecord = Schemaflow(Schema.encodeResult(HostRecord), Result.getOrThrow);

export const handOverAskedOf = (dir: string) => `${dir}/host.handover`;
export const HandOverAsked = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Int, build: Schema.String }),
);
// WARNING: Written before the lock is released, so the new host finds it.
export const handedOverOf = (dir: string) => `${dir}/host.handed-over`;
export const HandedOverJson = Schema.fromJsonString(
  Schema.Struct({
    build: Schema.String,
    host: Schema.Struct({ pid: Schema.Finite, started: Schema.String }),
    checks: Schema.Array(Schema.String),
  }),
);

export const askHandOver = (dir: string, pid: number, build: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      Schema.encodeEffect(HandOverAsked)({ pid, build }).pipe(
        Effect.flatMap((text) => fs.writeFileString(handOverAskedOf(dir), text)),
      ),
    ),
    Effect.ignore({ log: "Warn" }),
  );

export const newer = (build: string, than: string) =>
  build !== than && Bun.semver.order(build, than) === 1;
export const atLeast = (build: string, than: string) => build === than || newer(build, than);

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

export const newerHostSaid = (dir: string, host: string, client: string) =>
  `the host for ${dir} is collie ${host}, which is newer than this client's ${client}: update this collie`;

export const RunShown = Schema.Struct({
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

export const Loaded = Schema.Struct({
  id: Schema.String,
  registration: Schema.String,
  title: Schema.String,
});

export const saying =
  (removed: ReadonlyArray<string>) =>
  <A extends object>(result: A) => {
    const returned: A & { readonly redacted?: ReadonlyArray<string> } =
      removed.length === 0 ? result : { ...result, redacted: [...removed] };
    return returned;
  };

export const outcomeSaying: (
  removed: ReadonlyArray<string>,
  outcome: SteerOutcome,
) => SteerOutcome = (removed, outcome) => {
  const notice = removedNotice(removed);
  return notice === null
    ? outcome
    : {
        ...outcome,
        human: `${outcome.human}\n${notice}`,
        redacted: [...removed],
      };
};

export const checkedOut = (cwd: string) =>
  Effect.map(shell("git", ["symbolic-ref", "-q", "HEAD"], cwd), (named) =>
    named.code === 0 ? Str.trim(named.stdout) : "HEAD",
  );

export const pinOf = (cwd: string) =>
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

export const isCommitIn = (cwd: string, head: string) =>
  Effect.gen(function* () {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
      return false;
    }
    // WARNING: an abbreviated or other-format id resolves to a different full id, so equality proves it full.
    const read = yield* shell("git", ["rev-parse", "--verify", "-q", `${head}^{commit}`], cwd);
    return read.code === 0 && Str.trim(read.stdout) === head;
  });

export const ProfileRpc = Rpc.make("profile", {
  payload: { forMs: Schema.Finite, top: Schema.Int },
  success: HostProfile,
  error: HostRefused,
});

export const HostRpcs = RpcGroup.make(
  IdentityRpc,
  Rpc.make("linkNotice", {
    payload: { notice: RunLinkNotice, request: Schema.String },
    success: Schema.Boolean,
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
export const BOARD_OUTBOX_BYTES = 4 * 1024 * 1024;
export const ServedFrontDoorRpcs = FrontDoorRpcs.omit("board", "faces", "boardFresh").add(
  Rpc.make("board", { success: Wired, stream: true }),
  Rpc.make("faces", { success: Wired, stream: true }),
  Rpc.make("boardFresh", { success: Wired }),
);
export const ServedHostRpcs = HostRpcs.omit("runPage", "shown").add(
  Rpc.make("runPage", { payload: RunPageAsked, success: Wired }),
  Rpc.make("shown", { payload: { runId: Schema.String }, success: Wired }),
);
export const AllRpcs = HostRpcs.merge(FrontDoorRpcs);
export const ServedRpcs = ServedHostRpcs.merge(ServedFrontDoorRpcs);
export const REPLIES_KEPT = 64;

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

export const serveAnswer = <A, E, R>(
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

export const healerBound =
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
                            one.kind === "deliver" || one.kind === "resume" ? one.run : undefined,
                          ),
                        )
                      : name === "steer" || name === "resume"
                        ? Option.map(Schema.decodeOption(TargetsOne)(payload), (one) => [one.runId])
                        : Option.none();
                  if (Option.isSome(targets) && Arr.every(targets.value, (run) => run === heals)) {
                    return;
                  }
                  return yield* new HostRefused({
                    reason: `${who.from.run} is a Heal of ${heals}: its agents may only deliver to ${heals}'s agents, resume it, or register Markdown reports in their own Run's handoffs`,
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
export const managerBound =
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

export const serialization = RpcSerialization.layerNdjson;

// WARNING: One entry per connection, never removed: prune on disconnect if hosts live for months.
export type Declared = Map<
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

export class Voiced extends Rpc.ServerClient {
  constructor(
    id: number,
    readonly voice: Voice,
  ) {
    super(id);
  }
}

export const voiceIn = (declared: Declared, client: { readonly id: number }) =>
  client instanceof Voiced ? client.voice : declared.get(client.id)?.voice;

export type Served = Parameters<Rpc.ToHandlerFn<Rpc.Any>>[1];

// WARNING: a chat channel's voice is its last declaration; a request naming its own is credited to that.
export const servedAs = (declared: Declared, options: Served) => {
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
export const voicing =
  (declared: Declared) =>
  <H extends Record<string, (...args: ReadonlyArray<never>) => object>>(handlers: H) =>
    Rec.map(handlers, (handler) => (payload: never, given: never) => {
      const served = servedAs(declared, given);
      // WARNING: Served differs from each handler's options only in `rpc`, which it passes on unchanged.
      return handler(payload, served as never);
    }) as H;

export const stampIn = (declared: Declared, client: { readonly id: number }) => {
  const channel = declared.get(client.id);
  return {
    origin: channel?.frontDoor ?? ("cli" as const),
    from: channel?.from,
  };
};

export const stepIn = (declared: Declared, client: { readonly id: number }) =>
  declared.get(client.id)?.step;

export type Development = { readonly development?: string };

export type SteerAsked = {
  step?: string;
  readonly text: string;
  to?: string;
  readonly operation: string | null;
  readonly agent: string | null;
  readonly mode: string | null;
  attachments?: ReadonlyArray<Attached>;
};

export const attachedAs = (into: string | null, paths: ReadonlyArray<string> | undefined) =>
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
export class SteerUnanswered extends Schema.TaggedError<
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
export const ACT_REVISIONS_KEPT = 1024;

export const outcomeOf: (result: OpResult) => SteerOutcome = (result) =>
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
export const toText = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
export const fromText = Schemaflow(
  Schema.decodeResult(Schema.fromJsonString(Schema.Json)),
  Result.getOrThrow,
);
