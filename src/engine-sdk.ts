import * as Struct from "effect/Struct";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import {
  Cause,
  Context,
  Data,
  Deferred,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Formatter,
  Layer,
  Option,
  Path,
  Predicate,
  Random,
  Schema,
  Stream,
  flow,
  Result,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PlatformError } from "effect/PlatformError";
import * as Activity from "effect/workflow/Activity";
import * as WorkflowModules from "effect/workflow";
import * as ProcessModules from "effect/process";
import * as CryptoModules from "effect/crypto";
import * as EffectRoot from "effect";
import manifest from "../package.json";
import * as AgentsSdk from "./agents";
import { Agents } from "./agents";
import { ConnectionId } from "./connection-model";
import { stringifyJson } from "./json";
import { ParkCause } from "./park-cause";
import { ConsumedCard } from "./recovery";
import * as Sdk from "./sdk";
import {
  Host,
  Run,
  WorkflowAgents,
  WorkflowError,
  checkEntry,
  definitionOf,
  jsonSchemaFor,
} from "./sdk";
import type {
  WrittenDefinition,
  ActionFacts,
  WorkflowMetadata,
  HostCodec,
  HostPayload,
  HostWorkflow,
  Registration,
  WorkflowDefinition,
  WorkflowEntry,
} from "./sdk";
import type { InputStrategy } from "./definitions";
import { strategyNamed } from "./strategies";
import { Notifier } from "./notify";
import { Oversight } from "./oversight";
import { RunRecords } from "./run-records";
import { Selection, findingsWithStatus, projectFindings } from "./finding-status";
import { SELF } from "./offers";
import type { Declared } from "./offers";
import { Store } from "./store";
import { RequestedBy } from "./board-model";
import { StartedSchema } from "./automode";
import { WorktreeRecordSchema } from "./run";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { retryOnExecution } from "./syncers/executions";

export class EntryError extends Schema.TaggedError<EntryError, { readonly brand: unique symbol }>()(
  "EntryError",
  {
    file: Schema.String,
    message: Schema.String,
  },
) {}

export class ToolchainError extends Data.TaggedError("ToolchainError")<{
  readonly code: "toolchain_unavailable";
  readonly message: string;
}> {}

const NAMESPACES = [
  ["effect", EffectRoot],
  ["effect/workflow", WorkflowModules],
  ["effect/process", ProcessModules],
  ["effect/crypto", CryptoModules],
] as const;

const REMOVED: ReadonlyArray<readonly [string, string]> = [
  [
    "effect/Crypto",
    "Effect 4.1 removed effect/Crypto: ids come from effect/crypto's SecureRandom and hashes from its Digest",
  ],
  [
    "effect/unstable/workflow",
    "Effect 4.0 moved effect/unstable/workflow to effect/workflow; Collie removed the legacy alias",
  ],
  ...Arr.map(
    Struct.keys(WorkflowModules),
    (name) =>
      [
        `effect/unstable/workflow/${name}`,
        `Effect 4.0 moved effect/unstable/workflow/${name} to effect/workflow/${name}; Collie removed the legacy alias`,
      ] as const,
  ),
];

export const sdkModules: () => ReadonlyArray<readonly [string, object]> = () => {
  // WARNING: sdk.ts must not import herdr; agents.ts does.
  const served: Array<readonly [string, object]> = [["collie", { ...Sdk, ...AgentsSdk }]];
  for (const [prefix, namespace] of NAMESPACES) {
    served.push([prefix, namespace]);
    for (const name of Struct.keys(namespace)) {
      served.push([Arr.join([prefix, name], "/"), namespace[name]]);
    }
  }
  return served;
};

export const TOOLCHAIN = {
  effect: manifest.dependencies.effect,
  typescript: "^7.0.2",
} as const;

// WARNING: kept in step with src/sdk.ts; engine.test.ts typechecks a module against it.
export const SDK_DECLARATIONS = `declare module "collie" {
  export type ConnectionId = ${Arr.join(
    Arr.map(ConnectionId.literals, (id) => stringifyJson(id)),
    " | ",
  )};
  export const ConnectionId: Schema.Codec<ConnectionId, unknown, never, never>;
  export type ConnectionReading =
    | { readonly state: "ok"; readonly account: string; readonly detail: string }
    | { readonly state: "absent" | "broken"; readonly detail: string; readonly fix: string; readonly reusable?: { readonly from: string } };
  export const ConnectionReading: Schema.Codec<ConnectionReading, unknown, never, never>;
  export type ParkCause = ${Arr.join(
    Arr.map(ParkCause.literals, (id) => stringifyJson(id)),
    " | ",
  )};
  export const ParkCause: Schema.Codec<ParkCause, unknown, never, never>;
  export interface ReviewScope { readonly source: string; readonly requirements: string; readonly target: string; readonly head: string; readonly fingerprint: string; readonly outcome: string; readonly risks: string }
  export const ReviewScope: Schema.Codec<ReviewScope, unknown, never, never>;
  export interface Recovery { readonly implementation: boolean; readonly reason: string; readonly previous: string; readonly commits: string; readonly review: SynthesisReport | null; readonly lineage?: ReadonlyArray<string> }
  export const Recovery: Schema.Codec<Recovery, unknown, never, never>;
  import type { Context, Effect, FileSystem, Layer, Path, Schedule, Schema } from "effect";
  import type { PlatformError } from "effect/PlatformError";
  import type { ChildProcessSpawner } from "effect/process";
  import type { Workflow } from "effect/workflow/Workflow";
  import type {
    WorkflowEngine,
    WorkflowInstance,
  } from "effect/workflow/WorkflowEngine";

  /** What this working tree was when a command ran on it. */
  export interface Snapshot {
    readonly head_sha: string;
    readonly fingerprint: string;
    readonly unmeasured?: string;
  }

  export interface MovedPath {
    readonly path: string;
    readonly change: "added" | "modified" | "deleted" | "type-changed";
    readonly class: "tracked" | "untracked" | "lockfile";
  }

  /** One test of a check, as its runner named it: the file, and the name with \` > \` between describes. */
  export interface FailedTest {
    readonly file: string;
    readonly name: string;
  }

  /** A command Collie watched, bound to the tree it ran on. Never an Output's claim. */
  export interface Verification {
    /** What a log line or a merge request names it by. */
    readonly id: string;
    readonly run: string;
    readonly name: string;
    /** As PATH resolved it when it ran, so the record says what ran. */
    readonly executable: string;
    readonly asked?: string;
    readonly argv: ReadonlyArray<string>;
    readonly cwd: string;
    readonly start: Snapshot;
    readonly end: Snapshot;
    readonly exit: number;
    readonly seconds: number;
    readonly tail: { readonly stdout: string; readonly stderr: string };
    readonly expect: "pass" | "fail";
    readonly result: "pass" | "fail" | "unstable";
    readonly moved?: ReadonlyArray<MovedPath>;
    readonly at: string;
    readonly by: "agent" | "collie";
    readonly step?: string | undefined;
    readonly place?: StepPlace | null | undefined;
    /** Why Collie ran it; absent on an agent's. A \`rerun\` is never its check's own run. */
    readonly pass?: "gate" | "rerun" | "recheck" | "fix" | "baseline" | "finish" | "ci" | "check";
    readonly round?: number;
    readonly answered?: ReadonlyArray<{
      readonly by: "agent" | "collie";
      readonly pass?: "gate" | "rerun" | "recheck" | "fix" | "baseline" | "finish" | "ci" | "check";
      readonly round?: number;
    }>;
    readonly log?: string;
    readonly isolated?: {
      readonly checkout: string;
      readonly prepare?: {
        readonly executable: string;
        readonly argv: ReadonlyArray<string>;
        readonly exit: number;
        readonly seconds: number;
      };
    };
    readonly stage?: "prepare" | "lost";
    /** What it ran with outside the tree; absent on a record from before environments were. */
    readonly environment?: string;
    /** The tests a failing check's output names, where it could be read whole. */
    readonly failed?: ReadonlyArray<FailedTest>;
    /** The one test a \`rerun\` ran. */
    readonly test?: FailedTest;
    /** Whether a \`rerun\`'s test is the branch's own since the default branch, so never a Flake. */
    readonly own?: boolean;
    /** The pipeline job a \`ci\` pass read, and the merge commit it ran on where not the head itself. */
    readonly job?: {
      readonly name: string;
      readonly url: string | null;
      readonly merge?: string;
      /** After a failed attempt: each test the job's failed attempts named, and how many named it. */
      readonly flaked?: ReadonlyArray<{ readonly name: string; readonly file: string | null; readonly attempts: number }>;
    };
  }

  export type CheckCommand = Pick<Verification, "name" | "argv" | "cwd"> & {
    readonly executable: string | null;
    readonly ci?: string;
  };

  /** What the journal holds and the tree in front of you, for checks to be read against. */
  export interface CheckEvidence {
    readonly verifications: ReadonlyArray<Verification>;
    readonly final: Snapshot;
    /** The Run's checks' commands as they resolve here, so a record is read as the check it ran. */
    readonly commands?: ReadonlyArray<CheckCommand>;
    /** The Run's Measurements, oldest first. */
    readonly measurements?: ReadonlyArray<Measurement>;
    /** Where this checkout leaves the default branch a merge request targets; null where it has none. */
    readonly mergeBase?: string | null;
    /** The Git tree HEAD names, to compare with a Measurement's base tree. */
    readonly content?: string;
  }

  /** A Run as the host admitted it: where it works, where its work belongs, what it was given. */
  export interface Place {
    readonly cwd: string;
    /** The branch its checkout is on, where it was given one. */
    readonly branch: string | null;
    readonly dir: string;
    /** The host's own launch options — the RESERVED_INPUTS names — as a caller gave them. */
    readonly options: Readonly<Record<string, string>>;
    /** The Task this Run belongs to, whose workspace its agents open in; null for none. */
    readonly task: string | null;
    /** A workspace of the Run's own, where it asked for one; null lives in its Task's. */
    readonly workspace: string | null;
    /** This Run, then the Runs it was started from or builds a plan of, and so on: whose agents it may ask. */
    readonly lineage: ReadonlyArray<string>;
    /** What its workflow does, fixed when it started; absent from an older host. */
    readonly features?: {
      readonly review_delta?: boolean;
      readonly before_review?: boolean;
      readonly slices?: boolean;
    };
    /** What a Claude agent's auto mode is told this Run authorises: the branch it made, and who started it. */
    readonly authority: {
      readonly created: ReadonlyArray<{
        readonly branch: string;
        readonly checkout: string;
        readonly repository: string;
        readonly origin: string;
      }>;
      readonly roaming: boolean;
      readonly started: {
        readonly door: "board" | "desktop" | "cli-tty" | "chat";
        readonly words: string;
        readonly reviewed?: Readonly<Record<string, string>>;
        readonly approvers?: Readonly<Record<string, ReadonlyArray<string>>>;
      } | null;
    };
  }

  /**
   * What merging the default branch did. \`ref\` and \`sha\` are what the branch is now
   * measured against; \`conflicted\` leaves the merge for the builder, naming \`files\`.
   */
  export interface Integration {
    readonly status: "unchanged" | "merged" | "conflicted" | "waiting" | "unavailable";
    readonly branch: string;
    readonly ref: string;
    readonly sha: string;
    readonly files: ReadonlyArray<string>;
    readonly reason: string;
    readonly cause?: "remote-unavailable";
  }
  export const IntegrationSchema: Schema.Codec<Integration, unknown, never, never>;

  /** What a Run measures with, frozen: a changed plan is a new comparison. */
  export const BenchmarkPlan: Schema.Struct<{
    /** Commits applied on the base commit, each touching only \`paths\`. */
    readonly harness: Schema.Struct<{ readonly commits: Schema.$Array<Schema.String>; readonly paths: Schema.$Array<Schema.String> }>;
    /** Run once per tree before its samples. */
    readonly prepare: Schema.withDecodingDefaultKey<Schema.NullOr<Schema.Struct<{ readonly executable: Schema.String; readonly argv: Schema.$Array<Schema.String> }>>>;
    /** Each sample runs every one, in order, in the tree's root, with no shell between. */
    readonly commands: Schema.NonEmptyArray<Schema.Struct<{ readonly name: Schema.String; readonly executable: Schema.String; readonly argv: Schema.$Array<Schema.String> }>>;
    /** \`<command>.wall_ms\`, \`<command>.cpu_ms\`, \`<command>.peak_kb\`, which the host reads, or \`<command>.<key>\` of its last stdout line's JSON. */
    readonly metrics: Schema.NonEmptyArray<Schema.Struct<{
      readonly name: Schema.String;
      readonly direction: Schema.Literals<readonly ["lower", "higher"]>;
      readonly role: Schema.Literals<readonly ["primary", "guardrail"]>;
      /** The plan's own, for this metric alone. */
      readonly threshold: Schema.optionalKey<Schema.Finite>;
      readonly tolerance: Schema.optionalKey<Schema.Finite>;
      /** In the metric's units: a difference this small is neither a gain nor a regression. */
      readonly absolute: Schema.optionalKey<Schema.Finite>;
      /** A deterministic count, such as a correctness check's mismatches: judged by value. */
      readonly exact: Schema.optionalKey<Schema.Boolean>;
      /** Why its limits are these, written before anything is measured by them. */
      readonly why: Schema.optionalKey<Schema.String>;
    }>>;
    readonly warmup: Schema.withDecodingDefaultKey<Schema.Int>;
    readonly samples: Schema.withDecodingDefaultKey<Schema.Int>;
    /** Seconds one sample, all its commands, or one tree's prepare may take. */
    readonly limit: Schema.withDecodingDefaultKey<Schema.Finite>;
    /** Percent. */
    readonly threshold: Schema.withDecodingDefaultKey<Schema.Finite>;
    readonly tolerance: Schema.withDecodingDefaultKey<Schema.Finite>;
  }>;
  /** A Run's frozen benchmark plan; a key left out takes its default. */
  export type BenchmarkPlan = typeof BenchmarkPlan.Type;
  export type BenchmarkCommand = BenchmarkPlan["commands"][number];
  export type BenchmarkMetric = BenchmarkPlan["metrics"][number];
  /** The plan input declares, or the reason it is not one, in \`collie measure\`'s words. */
  export const decodeBenchmarkPlan: (input: unknown) => Effect.Effect<typeof BenchmarkPlan.Type, string>;
  /** One tree a Measurement sampled. */
  export interface MeasuredTree {
    readonly cwd: string;
    readonly head_sha: string;
    readonly fingerprint: string;
    /** The Git tree HEAD names: equal on two checkouts of the same files at different commits. */
    readonly content: string;
    readonly lockfiles: Readonly<Record<string, string>>;
  }
  /** A Measurement as the host recorded it: every sample, and a verdict per metric where it was judged. */
  export interface Measurement {
    readonly id: string;
    readonly run: string;
    readonly pass: string;
    readonly machine: string;
    readonly plan: typeof BenchmarkPlan.Type;
    readonly plan_digest: string;
    readonly plan_reason: string | null;
    readonly base: {
      readonly commit: string;
      readonly cwd: string;
      readonly head_sha: string;
      readonly fingerprint: string;
      readonly content: string;
      readonly lockfiles: Readonly<Record<string, string>>;
    };
    /** \`harness_applied\`: the harness commits a scratch tree put on a candidate that had none; it was sampled there. */
    readonly candidate: {
      readonly cwd: string;
      readonly head_sha: string;
      readonly fingerprint: string;
      readonly content: string;
      readonly lockfiles: Readonly<Record<string, string>>;
      readonly harness_applied?: ReadonlyArray<string>;
    };
    readonly environment: Readonly<Record<string, string | null>>;
    readonly waited: { readonly memory: boolean; readonly machine: ReadonlyArray<string> };
    readonly prepare: ReadonlyArray<{ readonly tree: "base" | "candidate"; readonly exit: number; readonly seconds: number; readonly output: string }>;
    readonly samples: ReadonlyArray<{
      readonly tree: "base" | "candidate";
      readonly warmup: boolean;
      readonly readings: Readonly<Record<string, number>>;
      readonly load: ReadonlyArray<number>;
      readonly memory: { readonly available: number; readonly total: number; readonly pressure: number | null } | null;
      readonly at: string;
    }>;
    readonly result:
      | {
          readonly _tag: "Judged";
          readonly verdicts: ReadonlyArray<{
            readonly metric: string;
            readonly ratio: number;
            readonly interval: readonly [number, number];
            readonly verdict: "gain" | "no-change" | "regression" | "inconclusive";
            readonly held: boolean;
          }>;
        }
      | { readonly _tag: "TimedOut"; readonly tree: "base" | "candidate"; readonly stage: "prepare" | "sample"; readonly command: string }
      | { readonly _tag: "Failed"; readonly tree: "base" | "candidate"; readonly stage: "prepare" | "sample"; readonly command: string; readonly exit: number; readonly output: string }
      | { readonly _tag: "Unjudged"; readonly reason: string };
    readonly started: string;
    readonly at: string;
  }
  /** Keeps an infinite ratio, which plain JSON writes as null: journal a Measurement with it. */
  export const MeasurementSchema: Schema.Codec<Measurement, unknown, never, never>;
  /** A metric's own limits, and the plan's where it declares none. */
  export function limitsOf(
    plan: Pick<typeof BenchmarkPlan.Type, "threshold" | "tolerance">,
    metric: (typeof BenchmarkPlan.Type)["metrics"][number],
  ): { readonly threshold: number; readonly tolerance: number; readonly absolute: number; readonly exact: boolean };
  /**
   * What a Measurement of the base against itself says of its plan. A harness that ran nothing
   * to judge, or whose exact count differs on identical trees, is broken; a metric too noisy for
   * its limits leaves proof unavailable.
   */
  export type Calibration =
    | { readonly _tag: "Calibrated" }
    | { readonly _tag: "HarnessBroken"; readonly why: ReadonlyArray<string> }
    | { readonly _tag: "ProofUnavailable"; readonly lost: ReadonlyArray<{ readonly metric: string; readonly why: string }> };
  export function calibrationOf(measured: Pick<Measurement, "plan" | "result">): Calibration;
  /**
   * The harness \`commits\` that \`at\` lacks, in order: those after the longest prefix whose touched
   * files \`at\` holds exactly as that prefix left them, whatever their SHAs.
   */
  export function harnessLacking(cwd: string, at: string, commits: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, never, ChildProcessSpawner.ChildProcessSpawner>;

  /** What a merge at a head came to: \`MergedOutside\` is a merge this Run did not make. */
  export type MergeOutcome =
    | { readonly _tag: "Merged"; readonly sha: string }
    | { readonly _tag: "HeadMoved"; readonly head: string }
    | { readonly _tag: "TargetMoved"; readonly target: string }
    | { readonly _tag: "MergedOutside"; readonly sha: string; readonly by: string; readonly at: string }
    | { readonly _tag: "Refused"; readonly reason: string; readonly integration?: boolean }
    | { readonly _tag: "Transient"; readonly reason: string; readonly inFlight?: boolean };
  export const MergeOutcomeSchema: Schema.Codec<MergeOutcome, unknown, never, never>;

  export type MergeGoGrant =
    | {
        readonly _tag: "Granted";
        readonly grant: "merge_shared";
        readonly project: { readonly installation: string; readonly id: string };
        readonly projectName: string;
        readonly branch: string;
      }
    | { readonly _tag: "NotGranted"; readonly reason: string };
  export const MergeGoGrantSchema: Schema.Codec<MergeGoGrant, unknown, never, never>;

  /** What claim holds, with what a free-only claim left to whom, why there is nothing to claim, or why the claims a Run needs could not be settled. */
  export type Claimed =
    | {
        readonly slugs: ReadonlyArray<string>;
        readonly left?: ReadonlyArray<{ readonly slug: string; readonly holder: string }>;
      }
    | { readonly none: string }
    | { readonly unresolved: string };
  export const ClaimedSchema: Schema.Codec<Claimed, unknown, never, never>;
  /** Who else holds each project a claim needs (null: free), what each application needs, and the applications each deploy job names. */
  export type Holders =
    | {
        readonly _tag: "Read";
        readonly projects: ReadonlyArray<{ readonly slug: string; readonly holder: string | null }>;
        readonly applications: ReadonlyArray<{ readonly name: string; readonly needs: ReadonlyArray<string> }>;
        readonly jobs: ReadonlyArray<{ readonly name: string; readonly applications: ReadonlyArray<string> }>;
      }
    | { readonly _tag: "Unresolved"; readonly why: string };
  export const HoldersSchema: Schema.Codec<Holders, unknown, never, never>;

  /** An external comment nobody has answered yet. */
  export interface OpenComment {
    readonly id: string;
    readonly url: string;
    readonly author: string;
    readonly at: string;
    readonly body: string;
    readonly thread: string | null;
    readonly file: string | null;
    readonly line: number | null;
  }
  /** Where a merge request's review stands, judged against the head the Run's Checks were proved on. */
  export type ReviewStanding =
    | { readonly _tag: "Ready"; readonly head: string; readonly approvers: ReadonlyArray<string> }
    | { readonly _tag: "Unanswered"; readonly head: string; readonly comments: ReadonlyArray<OpenComment>; readonly approvers?: ReadonlyArray<string> }
    | { readonly _tag: "Moved"; readonly head: string; readonly target?: string }
    | { readonly _tag: "Conflicting"; readonly head: string }
    | { readonly _tag: "FailedCi"; readonly head: string; readonly name: string; readonly url?: string }
    | { readonly _tag: "Merged"; readonly sha: string; readonly by: string; readonly at: string }
    | { readonly _tag: "Closed" }
    | { readonly _tag: "Held" }
    | { readonly _tag: "Waiting"; readonly why: ReadonlyArray<string>; readonly approvers?: ReadonlyArray<string> }
    | { readonly _tag: "Unreadable"; readonly reason: string };
  export const ReviewStandingSchema: Schema.Codec<ReviewStanding, unknown, never, never>;
  export const CONFLICTS: string;
  /** Whether the forge says a merge request conflicts with its target branch. */
  export function conflictsWithTarget(
    mergeable: { readonly state: "mergeable" | "blocked" | "unknown"; readonly said: string } | null | undefined,
  ): boolean;
  /** Whether a standing is still waiting on a teammate's approval, among whatever else. */
  export function waitsOnApproval(standing: ReviewStanding): boolean;

  /** Whether the Changes a ticket needs merged have landed; a wait returns every one but Waiting. */
  export type PrerequisiteStanding =
    | { readonly _tag: "Landed" }
    | { readonly _tag: "Waiting"; readonly on: string; readonly who: string }
    | { readonly _tag: "Never"; readonly why: string }
    | { readonly _tag: "Held" };
  export const PrerequisiteStandingSchema: Schema.Codec<PrerequisiteStanding, unknown, never, never>;

  /** The merge request's head, which of a round's commits it carries, and its open external comments. */
  export interface ReviewHead {
    readonly head: string;
    readonly carries: ReadonlyArray<string>;
    readonly open: ReadonlyArray<string>;
  }
  export const ReviewHeadSchema: Schema.Codec<ReviewHead, unknown, never, never>;

  /** One comment a comment round answered: \`fixed\` in \`commit\`, or \`disputed\`. */
  export interface Answer {
    readonly id: string;
    readonly answer: "fixed" | "disputed";
    readonly commit?: string;
    readonly note: string;
  }
  export const AnswerSchema: Schema.Codec<Answer, unknown, never, never>;

  /** The replies a round's answers earn, and the comments handed to the next round. */
  export interface SettledAnswers {
    readonly replies: ReadonlyArray<{ readonly id: string; readonly kind?: "fixed" | "disputed"; readonly body: string }>;
    readonly carried: ReadonlyArray<OpenComment>;
  }
  export const SettledAnswersSchema: Schema.Codec<SettledAnswers, unknown, never, never>;
  /** A fixed answer counts only where the head carries its commit; a comment answered meanwhile is dropped. */
  export function settleAnswers(round: {
    readonly given: ReadonlyArray<OpenComment>;
    readonly answers: ReadonlyArray<Answer>;
    readonly onHead: ReadonlyArray<string>;
    readonly open: ReadonlyArray<string>;
  }): SettledAnswers;

  /** Where a fast-forward left the checkout, or why it left it alone and under which park cause. */
  export type FastForward =
    | { readonly _tag: "At"; readonly head: string; readonly from: string }
    | { readonly _tag: "Refused"; readonly why: string; readonly cause: ParkCause };
  export const FastForwardSchema: Schema.Codec<FastForward, unknown, never, never>;

  /** A checkout's alignment as a Release saved it, and the head it took. */
  export type SavedAlignment = FastForward | string;
  export const SavedAlignmentSchema: Schema.Codec<SavedAlignment, unknown, never, never>;
  export const savedHead: (saved: SavedAlignment) => string | null;
  export const savedRefusalWhy: (saved: SavedAlignment) => string | null;

  /** A job of a tag's pipeline, at the address the forge gives it. */
  export interface JobLink { readonly name: string; readonly url: string; }
  export const JobLinkSchema: Schema.Codec<JobLink, unknown, never, never>;
  /** A tag proved, with the production jobs waiting on it; in production; failed on stage; or what it lacks. */
  export type TagRead =
    | { readonly _tag: "Proved"; readonly production: ReadonlyArray<JobLink>; readonly at: string }
    | { readonly _tag: "InProduction" }
    | { readonly _tag: "StageFailed"; readonly why: string }
    | { readonly _tag: "Unproved"; readonly why: string };
  export const TagReadSchema: Schema.Codec<TagRead, unknown, never, never>;
  /** Production already carries the merge, the jobs still to play, or why none may be. */
  export type ProductionRead =
    | { readonly _tag: "Carried" }
    | { readonly _tag: "Play"; readonly jobs: ReadonlyArray<JobLink> }
    | { readonly _tag: "Unproved"; readonly why: string };
  export const ProductionReadSchema: Schema.Codec<ProductionRead, unknown, never, never>;
  /** Stage shown back on what production carries, or why not. */
  export type RollbackRead = { readonly _tag: "Shown" } | { readonly _tag: "Unshown"; readonly why: string };
  export const RollbackReadSchema: Schema.Codec<RollbackRead, unknown, never, never>;
  /** A merge request's head proved on stage, with its stage jobs and environments; its head moved; or why not, with the environments its pipeline reached where read. */
  export type StageRead =
    | { readonly _tag: "Staged"; readonly jobs: ReadonlyArray<JobLink>; readonly environments: ReadonlyArray<string>; readonly links?: ReadonlyArray<{ readonly name: string; readonly url?: string }> }
    | { readonly _tag: "Moved"; readonly head: string; readonly environments?: ReadonlyArray<string> }
    | { readonly _tag: "Failed"; readonly why: string; readonly environments?: ReadonlyArray<string> };
  export const StageReadSchema: Schema.Codec<StageRead, unknown, never, never>;
  /** A merge request as its forge reads it now: its state, title, address and the branches it merges, and its plan's wave where a fan-out's Change run opened it. */
  export type MergeRequestRead =
    | { readonly _tag: "Read"; readonly state: string; readonly title: string; readonly source: string; readonly target: string; readonly url: string; readonly fork?: boolean; readonly merged?: string; readonly checkout?: string; readonly wave?: { readonly plan: string; readonly at: number } }
    | { readonly _tag: "Unreadable"; readonly why: string };
  export const MergeRequestReadSchema: Schema.Codec<MergeRequestRead, unknown, never, never>;
  /** A set's merge requests, blockers first, each with those of the set it waits on, by branch and by its plan's earlier waves; or those waiting on each other. */
  export function stackOrder(
    mrs: ReadonlyArray<{ readonly id: string; readonly source: string; readonly target: string; readonly wave?: { readonly plan: string; readonly at: number } }>,
  ):
    | { readonly _tag: "Ordered"; readonly order: ReadonlyArray<{ readonly id: string; readonly waitsOn: ReadonlyArray<string> }> }
    | { readonly _tag: "Cycle"; readonly ids: ReadonlyArray<string> };

  /** A landing taken over from the Run that made it, or why there was none to take. */
  export type Takeover =
    | {
        readonly _tag: "TakenOver";
        readonly from: string;
        readonly sha: string;
        readonly head: string;
        readonly failure: string;
      }
    | { readonly _tag: "Refused"; readonly why: string };
  export const TakeoverSchema: Schema.Codec<Takeover, unknown, never, never>;

  /** What became of a note: whether it landed, and the sentence a human reads either way. */
  export interface Posted {
    readonly ok: boolean;
    readonly message: string;
    readonly signature?: string;
    readonly superseded?: string;
    readonly publicTextRefused?: boolean;
  }

  /** A pipeline job's state; \`missing\` is a pipeline without it. */
  export type JobState =
    | "passed"
    | "pending"
    | "running"
    | "failed"
    | "skipped"
    | "cancelled"
    | "missing";
  /** What became of a check left to CI: its recorded pass, or why it is unproved. */
  export type CiJob =
    | {
        readonly proved: Verification;
        /** It failed, and passed when retried: a Flake. */
        readonly retried?: true;
      }
    | {
        readonly unproved: string;
        readonly state: JobState | null;
        readonly url: string | null;
        /** The command that prints its log, where there is such a job. */
        readonly log: string | null;
        /** It failed where the branch leaves its target too, or with \`branch\` on that branch's newest commit: not this Run's to fix. */
        readonly before?: {
          readonly at: string;
          readonly url: string | null;
          readonly branch?: string;
          /** The failed jobs compared, each failing there too. */
          readonly jobs: ReadonlyArray<string>;
        };
        /** Missing because the merge request conflicts with its target branch. */
        readonly conflicts?: true;
      };
  /** A failed job's same job failed on the target branch's newest commit, with the failed tests it shares. */
  export interface TargetFailure {
    readonly job: string;
    readonly branch: string;
    readonly at: string;
    readonly url: string | null;
    readonly tests: ReadonlyArray<{ readonly name: string; readonly file: string | null }>;
    /** The failed jobs compared, each failing there too; null where the failure is the Run's own. */
    readonly jobs: ReadonlyArray<string> | null;
  }
  /** What a Release that saw a failure its target shared does once that target passes. */
  export type TakeTarget =
    | { readonly _tag: "Moved"; readonly head: string }
    | { readonly _tag: "Retried" }
    | { readonly _tag: "Take" };

  /** What asking for a pipeline on a merge request's head came to. */
  export type PipelineStart =
    | { readonly _tag: "Has"; readonly url: string }
    | { readonly _tag: "Started"; readonly url: string }
    | { readonly _tag: "Unneeded"; readonly why: string }
    | { readonly _tag: "NoneByRules"; readonly message: string }
    | { readonly _tag: "Failed"; readonly reason: string };

  /** One of this Run's checks, named by a human, chat or the Run's agent. */
  export interface VerifySpec {
    readonly name: string;
    readonly executable: string;
    readonly argv: ReadonlyArray<string>;
    readonly cwd: string;
    /** The merge request pipeline job that proves it: nobody runs it locally. */
    readonly ci?: string;
    /** Run in a detached checkout of its start tree, so edits in the Worktree cannot move it. */
    readonly isolated?: boolean;
    /** Run first in that checkout, recorded with the check. */
    readonly prepare?: { readonly executable: string; readonly argv: ReadonlyArray<string> };
    /** Run on the builder's tree before a review round opens; never with \`ci\`. */
    readonly before_review?: boolean;
  }

  /** The reviewed branch's checkout, or why there is none. */
  export type ReviewedCheckout =
    | { readonly cwd: string; readonly branch: string }
    | { readonly refused: string };

  /** The reviewed branch, or why there is none. */
  export type ReviewedBranch = { readonly branch: string } | { readonly refused: string };
  /** A merge request as a round reads it before it starts: where its watch takes up from. */
  export interface MrRead {
    readonly state: "open" | "merged" | "closed";
    readonly head: string;
    readonly author: string;
    readonly pipeline: string;
    readonly pipelineUrl?: string;
    readonly mergeable?: { readonly state: "mergeable" | "blocked" | "unknown"; readonly said: string };
    readonly comments: ReadonlyArray<string>;
    readonly replies?: ReadonlyArray<{
      readonly id: string;
      readonly author: string;
      readonly thread: string | null;
      readonly body: string;
      readonly run: string | null;
    }>;
  }
  export const MrRead: Schema.Codec<MrRead, unknown, never, never>;
  export type PinnedHead =
    | { readonly cwd: string }
    | { readonly moved: string }
    | { readonly refused: string };
  export const PinnedHead: Schema.Codec<PinnedHead, unknown, never, never>;

  /** What opening a merge request from here needs, and what it would be filled in with. */
  export interface MrReady {
    readonly ok: boolean;
    readonly cause?: ParkCause;
    readonly provider?: "gitlab" | "github";
    readonly repository?: string;
    /** Why it cannot be done here. Empty where it can. */
    readonly reason: string;
    /** The configured assignee, else whoever the forge's CLI is logged in as; empty for neither. */
    readonly assignee: string;
    /** The repository's merge request template, relative to the checkout; empty for none. */
    readonly template: string;
    readonly issues: ReadonlyArray<string>;
    /** "GitLab" or "GitHub". */
    readonly forge?: string;
    /** "merge request" or "pull request". */
    readonly noun?: string;
    /** The checkout's branch; empty on a detached checkout. */
    readonly branch?: string;
    /** The repository's web address, as its forge's adapter writes it. */
    readonly url?: string;
    /** The URL of this branch's open merge request, or empty for none. */
    readonly existing?: string;
    /** Whether \`existing\` merges itself once green, so a push to it is a merge. */
    readonly autoMerge?: boolean;
  }

  /** What the host lends a workflow. Hold and stop are read fresh on every replay. */
  export interface HostApi {
    readonly findings: (runId: string) => Effect.Effect<ReadonlyArray<{ readonly id?: string; readonly judgement?: string; readonly status?: string; readonly disposition?: { readonly status: "open" | "dismissed" | "taken"; readonly run?: string } }>>;
    readonly reviewFix: (runId: string, target: string) => Effect.Effect<{ readonly owned: boolean; readonly head: string; readonly reviewed: string; readonly lineage: ReadonlyArray<string>; readonly following: boolean }>;
    readonly reviewScope: (runId: string, source: string, outcome: string, risks: string) => Effect.Effect<ReviewScope | null>;
    readonly recordReview: (runId: string, scope: ReviewScope | null, base: string, review: SynthesisReport) => Effect.Effect<void>;
    readonly recovery: (runId: string, parent: string, source: string) => Effect.Effect<Recovery, WorkflowError>;
    readonly report: (since: string) => Effect.Effect<Report, WorkflowError>;
    readonly issues: (runId: string, which?: ReadonlyArray<number> | { readonly closedSince: string }, on?: "collie") => Effect.Effect<ReadonlyArray<Issue>, WorkflowError>;
    readonly requests: (runId: string) => Effect.Effect<ReadonlyArray<Issue>, WorkflowError>;
    readonly releases: (runId: string) => Effect.Effect<ReadonlyArray<{ readonly tag: string; readonly at: string }>, WorkflowError>;
    readonly fileIssue: (options: { readonly runId: string; readonly title: string; readonly body: string; readonly on?: "collie" }) => Effect.Effect<IssueRef, WorkflowError>;
    readonly commentIssue: (options: { readonly runId: string; readonly number: number; readonly body: string; readonly on?: "collie" }) => Effect.Effect<void, WorkflowError>;
    readonly dir: string;
    /** The Collie release this host runs, as its tag names it. */
    readonly build: string;
    /**
     * This Machine's Usage readings, one per Subscription. Read it inside an Activity of
     * the workflow's own where it branches on it, so a replay takes the same branch.
     */
    readonly usage: () => Effect.Effect<ReadonlyArray<UsageReading>>;
    /** The installed \`SKILL.md\` an agent's \`{{skill:name}}\` would name, or null. */
    readonly skill: (name: string) => Effect.Effect<string | null>;
    /** This Run as the host admitted it; its directory is made as this is answered. */
    readonly place: (runId: string) => Effect.Effect<Place>;
    /** Whether the branch this Run's diff target names can be established; cuts and records nothing. */
    readonly reviewedBranch: (runId: string) => Effect.Effect<ReviewedBranch>;
    /** The checkout of the branch this Run's diff target names, recorded as the Run's own; \`inStarter\` may take the waiting starter's. */
    readonly checkoutReviewed: (
      runId: string,
      opts?: { readonly inStarter?: boolean },
    ) => Effect.Effect<ReviewedCheckout>;
    /** Where \`failed\`'s reviewed checkout was refused, why another on \`target\` this Run waits on still would be, or null; cuts nothing. */
    readonly reviewedRefusal: (
      runId: string,
      failed: string,
      target: string,
    ) => Effect.Effect<string | null>;
    readonly held: (runId: string) => Effect.Effect<boolean>;
    readonly stopRequested: (runId: string) => Effect.Effect<boolean>;
    readonly record: (runId: string, event: string) => Effect.Effect<void>;
    /** Records that its work waits on a Subscription to reset; null says it no longer does. */
    readonly usageWait: (runId: string, wait: { readonly account: string; readonly resetsAt: string | null } | null) => Effect.Effect<void>;
    /** Records where the Run's work is among its Steps; \`step\` and \`forecast\` call it. */
    readonly step: (runId: string, note: StepNote) => Effect.Effect<void>;
    /** Records what an implementer says it has done with a ticket, carded while it works. */
    readonly checkpoint: (runId: string, checkpoint: { readonly ticket: string; readonly status: "started" | "done"; readonly claims: ReadonlyArray<string> }) => Effect.Effect<void>;
    /** Why this Run parked its own work, shown beside its status; null clears it. No cause is \`unknown\`. */
    readonly parked: (
      runId: string,
      why: string | null,
      cause?: ParkCause,
      eligible?: Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
    readonly asking: (
      runId: string,
      question: DecisionSpec,
      asker?: string,
    ) => Effect.Effect<string | null>;
    /** Every question this run has been asked, oldest first, with its answer once it has one. */
    readonly asked: (runId: string) => Effect.Effect<ReadonlyArray<AskedQuestion>>;
    /** Answers an open question with \`value\` as Collie, waking nothing that waits on it. */
    readonly close: (runId: string, decision: string, value: string) => Effect.Effect<void>;
    /** What has been verified for this run, and the tree in front of it now. */
    readonly evidence: (runId: string, cwd: string) => Effect.Effect<CheckEvidence>;
    /** Runs one of this Run's checks and records it. A name not among them is refused. */
    readonly verify: (options: {
      readonly runId: string;
      readonly name: string;
      readonly cwd: string;
      readonly expect?: "pass" | "fail";
      /** Run it where this checkout left the Run's target branch, then put the checkout back. */
      readonly at?: "default-base";
      /** Why it is run: the gate on the branch, a rerun of one failed \`test\`, a recheck for a flake, or a fix after gate fix \`round\`. */
      readonly pass?: "gate" | "rerun" | "recheck" | "fix";
      readonly round?: number;
      readonly test?: FailedTest;
    }) => Effect.Effect<Verification, WorkflowError>;
    /**
     * Puts a file on the merge request a Run was pointed at, as one note Collie sends.
     * The refusal is the message: not a merge request, no glab for it, or one assigned
     * to whoever is running this — whose findings are theirs to fix rather than to post.
     */
    readonly post: (options: {
      readonly runId: string;
      readonly target: string;
      readonly cwd: string;
      readonly file: string;
      readonly head: string;
      readonly round: number;
    }) => Effect.Effect<Posted>;
    readonly slackTarget: (link: string, target?: string) => Effect.Effect<string, WorkflowError>;
    readonly reviewSlack: (options: { readonly runId: string; readonly target: string; readonly cwd: string; readonly permalink?: string; readonly wanted: ReadonlyArray<string> }) => Effect.Effect<string>;
    /** Reads the target's head before review, else the checkout's HEAD. Take it inside an Activity. */
    readonly reviewedHead: (options: {
      readonly target: string;
      readonly cwd: string;
    }) => Effect.Effect<string>;
    /**
     * What changed from \`previous\` to \`head\`: a merge request's interdiff, else the checkout's
     * commits and files since \`previous\`, with the command that shows their diff. A
     * local \`base\`, the default branch merged in since, is left out of them.
     */
    readonly reviewChanges: (options: {
      readonly target: string;
      readonly cwd: string;
      readonly previous: string;
      readonly head: string;
      readonly base?: string;
    }) => Effect.Effect<string, WorkflowError>;
    /** Approves once per Run and attempt; an interrupted attempt returns an uncertain outcome. */
    readonly approveReview: (options: {
      readonly runId: string;
      readonly attempt: string;
      readonly target: string;
      readonly cwd: string;
      readonly head: string;
    }) => Effect.Effect<Posted>;
    /** This Run's checks as they stand now, which anyone may add to. */
    readonly approved: (runId: string) => Effect.Effect<ReadonlyArray<VerifySpec>>;
    /** One value from the operator's own configuration, by dotted name, as text; empty for none. */
    readonly config: (dotted: string) => Effect.Effect<string>;
    /** This Machine's reading; take it inside an Activity when branching on it. */
    readonly connection: (id: ConnectionId) => Effect.Effect<ConnectionReading>;
    readonly shareForApproval: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly channel: string;
    }) => Effect.Effect<{ readonly posted: boolean; readonly link?: string; readonly why?: string }>;
    /** Whether a merge request can be opened from here, and what it would carry. */
    readonly mr: (options: {
      readonly cwd: string;
      readonly target?: string;
      readonly source?: { readonly value: string; readonly kind: string };
      /** The branch a new merge request targets, where it is not the default branch. */
      readonly onto?: string | undefined;
      readonly branch?: string | undefined;
    }) => Effect.Effect<MrReady>;
    readonly publish: (options: { readonly runId: string; readonly title: string; readonly file: string; readonly onto?: string | undefined; readonly pushOnly?: boolean | undefined; readonly skipCi?: boolean | undefined; readonly replaceDescription?: boolean | undefined; readonly forceWithLease?: boolean | undefined; readonly head?: string | undefined; readonly branch?: string | undefined }) => Effect.Effect<{ readonly url: string }, WorkflowError>;
    /**
     * The checkout's branch's open merge request where it merges itself once green, else null.
     * Fails, saying why, where the forge cannot be read: not knowing is not a no.
     */
    readonly autoMerging: (cwd: string) => Effect.Effect<string | null, WorkflowError>;
    /**
     * The job proving a check left to CI, on the head of the merge request this Run recorded,
     * which must be cwd's HEAD. A pass is recorded once per tree as the check's \`ci\`
     * Verification. With wait, a pending or running job is read again every 30 s for up to 2
     * hours. Anything else is why it is unproved, naming the check, the job and the commit.
     * With settle, a failed job is read on the target branch's newest commit, then where the
     * branch leaves its target, and is retried once and waited on where its failed jobs and
     * tests did not fail there too.
     */
    readonly ciJob: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly name: string;
      readonly wait?: boolean;
      readonly settle?: boolean;
    }) => Effect.Effect<CiJob>;
    readonly claimRepair: (runId: string, mr: string) => Effect.Effect<void, WorkflowError>;
    readonly conflictTarget: (runId:string,cwd:string,mr:string,branch:string)=>Effect.Effect<string|null>;
    /** This Run's CI failure on its merge request's head where its target branch's newest commit shares it, else null. */
    readonly targetFailure: (options: {
      readonly runId: string;
      readonly cwd: string;
    }) => Effect.Effect<TargetFailure | null>;
    /** What a Release that saw a failure its target shared at \`head\` does now: Moved, Retried or Take. */
    readonly takeTarget: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly head: string;
    }) => Effect.Effect<TakeTarget>;
    /**
     * A pipeline on cwd's HEAD, through the forge of the merge request the Run recorded,
     * unless that head has one that was not skipped. GitLab starts the merge request's, and
     * the source branch's where it refuses that with 400; refused both ways with 400 is
     * NoneByRules, in GitLab's words. GitHub starts nothing.
     */
    readonly startPipeline: (options: {
      readonly runId: string;
      readonly cwd: string;
    }) => Effect.Effect<PipelineStart>;
    /** Puts a note on the merge request this Run recorded, sent by Collie. */
    readonly note: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly body: string;
    }) => Effect.Effect<Posted>;
    /**
     * Blocks until this Run holds every shared claim it needs, and answers which; unresolved
     * says why they could not be settled, with nothing claimed. deploys adds each project an
     * application or deploy job names. Waiting here costs wall clock and no model tokens.
     * adopting is asked only where a claim was already the operator's.
     */
    readonly claim: <E, R>(options: {
      readonly runId: string;
      readonly cwd: string;
      readonly adopting: Effect.Effect<boolean, E, R>;
      readonly say: (line: string) => Effect.Effect<void, E, R>;
      readonly deploys?: {
        readonly applications: ReadonlyArray<string>;
        readonly jobs: ReadonlyArray<string>;
      };
      /** Takes only what nobody else holds or queues for, waits for none, and names what it left. */
      readonly free?: boolean;
    }) => Effect.Effect<Claimed, WorkflowError | E, R>;
    /** Who holds each claim for the same deploys, joining no queue. */
    readonly holders: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly deploys?: {
        readonly applications: ReadonlyArray<string>;
        readonly jobs: ReadonlyArray<string>;
      };
    }) => Effect.Effect<Holders, WorkflowError>;
    /** Gives every claim back, answering those Helle kept. Only a finished Run releases. */
    readonly release: (runId: string) => Effect.Effect<ReadonlyArray<string>>;
    /** Records the merge request this Run opened, as a fact its card reads. */
    readonly mergeRequest: (runId: string, url: string) => Effect.Effect<void>;
    /** The Project's shared branch a merge request merges into, by its forge or a Run carrying it; null where none is shared. */
    readonly sharedTarget: (
      mr: string,
      cwd: string,
    ) => Effect.Effect<{ readonly branch: string; readonly name: string } | null>;
    /** The Project's Release policy for this Run's Task ("manual" when unset or in no Project). */
    readonly releasePolicy: (runId: string) => Effect.Effect<"manual" | "automatic">;
    /** The merge request this Run recorded, or null where it recorded none. */
    readonly recordedMergeRequest: (runId: string) => Effect.Effect<string | null>;
    /** The child Run this Run started as \`invocation\`, or null where it started none. */
    readonly startedChild: (runId: string, invocation: string) => Effect.Effect<string | null>;
    /**
     * Fetches the Run's target branch and, where it has moved, merges it into the checkout at cwd:
     * a merge commit, never a rebase or a push. Uncommitted changes are left alone (\`waiting\`);
     * a conflict is left in progress for the builder. Each merge is recorded in the Run log as
     * \`integrated <branch>@<sha>\`. Take it inside an Activity, so a replay does not merge again.
     */
    readonly integrate: (runId: string, cwd: string) => Effect.Effect<Integration>;
    /**
     * A Measurement of cwd, the Run's checkout, against a base tree Collie makes at base with the
     * plan's harness commits applied, sampled A B B A … while no other Measurement runs on this
     * Machine and it is not Short of memory. Where these trees were measured under this plan, that
     * record answers and ran is false. Take it inside an Activity, so a replay does not measure again.
     */
    readonly measure: (options: {
      readonly runId: string;
      readonly base: string;
      readonly cwd: string;
      readonly plan: typeof BenchmarkPlan.Encoded;
      /** \`calibration\`, \`cycle N\` or \`final\`. */
      readonly pass: string;
      /** Why the plan changed: refused without one where the Run was measured under another plan. */
      readonly reason?: string;
    }) => Effect.Effect<{ readonly measurement: Measurement; readonly ran: boolean }, WorkflowError>;
    /** The commit origin's default branch is at now. Take it inside an Activity. */
    readonly defaultHead: (cwd: string) => Effect.Effect<string, WorkflowError>;
    /**
     * Where the checkout at cwd has no commits over its merge-base with the Run's target branch and
     * nothing uncommitted, records that this Run had nothing to land and answers why; else null.
     * Take it inside an Activity.
     */
    readonly nothingToLand: (runId: string, cwd: string) => Effect.Effect<string | null>;
    /**
     * Merges the merge request this Run recorded at \`head\`, recording the landing first and
     * its outcome after; fails for a Run that recorded none. Take it inside an Activity.
     */
    readonly merge: (options: {
      readonly target?: string;
      readonly runId: string;
      readonly cwd: string;
      readonly head: string;
    }) => Effect.Effect<MergeOutcome, WorkflowError>;
    readonly mergeGoGrant: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly head: string;
      readonly mergeOnly: boolean;
      readonly mrs: ReadonlyArray<string>;
    }) => Effect.Effect<MergeGoGrant>;
    /** One read of the review of the merge request this Run recorded, judged against \`proved\`. Take it inside an Activity. */
    readonly review: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly proved: string;
      readonly seen: ReadonlyArray<string>;
    }) => Effect.Effect<ReviewStanding, WorkflowError>;
    /**
     * Reads the review every 5 minutes, with no agent turn, until it is ready at \`proved\`, has
     * unanswered comments not in \`seen\`, has moved, merged or closed, or is held. Take it
     * inside an Activity, and suspend on \`Held\` there.
     */
    readonly awaitReview: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly proved: string;
      readonly seen: ReadonlyArray<string>;
      /** Also return a \`Waiting\` review that needs a repair, rather than wait for it. */
      readonly untilBlocked?: boolean;
      /**
       * Wait only while the forge says the merge request conflicts with its target branch,
       * parked with the line that says its branch must take the target, and return the
       * standing at \`proved\` once it no longer does, or it is merged or closed, or a Hold or
       * Stop ends it.
       */
      readonly whileConflicting?: boolean;
      /** Return a confirmed target conflict at its current head for repair. */
      readonly returnConflicts?: boolean;
      /** Return terminal CI failure at the proved head, after fresh comments. */
      readonly returnFailedCi?: boolean;
    }) => Effect.Effect<ReviewStanding, WorkflowError>;
    /** Has the merge watch watch \`target\` for this Run's wake \`name\` from \`cursor\`; \`watch\` takes it. */
    readonly watching: (options: {
      readonly runId: string;
      readonly target: string;
      readonly name: string;
      readonly cursor: WatchCursor;
      readonly author?: string;
      readonly approved?: string;
      /** A question shares the wake, so the card waits on whoever answers that. */
      readonly asking?: boolean;
    }) => Effect.Effect<void, WorkflowError>;
    /**
     * Records that this Run's round \`name\` began its work at \`head\`, so the journal tells a round
     * that started from one a moved head or a control refused.
     */
    readonly startedRound: (options: {
      readonly runId: string;
      readonly target: string;
      readonly name: string;
      readonly head: string;
    }) => Effect.Effect<void, WorkflowError>;
    /** Records that the round \`startedRound\` named finished its work; a Run that never got here left its round unfinished. */
    readonly completedRound: (options: {
      readonly runId: string;
      readonly target: string;
    }) => Effect.Effect<void, WorkflowError>;
    /** Records that the round at \`head\` was abandoned before it reached the forge, \`moved\` being the head the forge shows now. */
    readonly discardedRound: (options: {
      readonly runId: string;
      readonly target: string;
      readonly cwd: string;
      readonly head: string;
    }) => Effect.Effect<void, WorkflowError>;
    /** The merge request \`target\`'s description as the forge holds it now, or null where it cannot be read. Take it inside an Activity. */
    readonly mrDescription: (options: {
      readonly target: string;
      readonly cwd: string;
    }) => Effect.Effect<string | null>;
    /** The merge request \`target\` as the forge reads it now: what a watch's cursor starts from. Take it inside an Activity. */
    readonly mrReading: (options: {
      readonly target: string;
      readonly cwd: string;
      readonly replies?: boolean;
    }) => Effect.Effect<MrRead, WorkflowError>;
    /** Whether this login's approval of \`target\` stands while its head is \`head\`. Take it inside an Activity. */
    readonly approvedAt: (options: {
      readonly target: string;
      readonly cwd: string;
      readonly head: string;
    }) => Effect.Effect<boolean, WorkflowError>;
    /** Makes this Run's checkout \`target\`'s head, detached and Collie's, from the forge's own ref; \`moved\` where that is no longer \`head\`. Take it inside an Activity. */
    readonly pinHead: (options: {
      readonly runId: string;
      readonly target: string;
      readonly head: string;
    }) => Effect.Effect<PinnedHead, WorkflowError>;
    /** Whether \`head\` descends from \`previous\` on \`target\`'s forge; a \`previous\` it no longer has does not. Take it inside an Activity. */
    readonly descends: (options: {
      readonly target: string;
      readonly cwd: string;
      readonly previous: string;
      readonly head: string;
    }) => Effect.Effect<boolean, WorkflowError>;
    /**
     * One read of whether the Changes the ticket at \`ticket\` names on its **Needs merged:** line
     * have landed on the Run's target branch at origin: Landed, Waiting or Never. Take it inside
     * an Activity.
     */
    readonly prerequisites: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly ticket: string;
    }) => Effect.Effect<PrerequisiteStanding, WorkflowError>;
    /**
     * Reads the ticket's Prerequisites every 5 minutes, with no agent turn, until they are
     * Landed, one is Never, or a Hold or Stop ends the wait (Held). Take it inside an Activity,
     * and suspend on \`Held\` there.
     */
    readonly awaitPrerequisites: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly ticket: string;
    }) => Effect.Effect<PrerequisiteStanding, WorkflowError>;
    /** Replies to comment \`comment\` of the recorded merge request, signed and recorded on the Run, unless it is answered already; a \`disputed\` one is News. Take it inside an Activity. */
    readonly reply: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly comment: string;
      readonly body: string;
      readonly kind?: "fixed" | "disputed";
    }) => Effect.Effect<"posted" | "already", WorkflowError>;
    /** The recorded merge request's head, which of \`commits\` it carries, and its open external comments. Take it inside an Activity. */
    readonly reviewHead: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly commits: ReadonlyArray<string>;
    }) => Effect.Effect<ReviewHead, WorkflowError>;
    /** Brings the checkout to \`head\` after the Run's agents there stop, resetting it only where the checkout's own head was published. Take it inside an Activity. */
    readonly fastForward: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly head: string;
      /** Where supplied, require this source branch before moving the checkout. */
      readonly branch?: string;    }) => Effect.Effect<FastForward, WorkflowError>;
    /** Reads \`tag\` back from origin and the forge against what it must prove. Take it inside an Activity. */
    readonly readTag: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly tag: string;
      readonly merged: string;
      readonly pipeline: string | null;
      readonly proves: "finished" | "staged";
      readonly stage?: ReadonlyArray<string>;
      readonly production?: ReadonlyArray<string>;
    }) => Effect.Effect<TagRead>;
    /** What is left to play for production of \`tag\`, read again. Take it inside an Activity. */
    readonly readProduction: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly tag: string;
      readonly at: string;
      readonly merged: string;
      readonly pipeline: string;
      readonly jobs: ReadonlyArray<string>;
    }) => Effect.Effect<ProductionRead>;
    /** The merge request's head on stage: its \`jobs\` passed there, and every stage environment its pipeline deployed to carries it; \`links\` keeps each such environment as a \`stage\` link Artefact on the Run. Take it inside an Activity. */
    readonly readStage: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly head: string;
      readonly jobs: ReadonlyArray<string>;
      readonly links?: boolean;
    }) => Effect.Effect<StageRead>;
    /** A merge request as its forge reads it now, from \`cwd\`. Take it inside an Activity. */
    readonly readMergeRequest: (options: {
      readonly cwd: string;
      readonly mr: string;
      readonly checkout?: boolean;
    }) => Effect.Effect<MergeRequestRead>;
    /** The default branch of the merge request's repository, as its forge reads it now. Take it inside an Activity. */
    readonly readDefaultBranch: (options: { readonly cwd: string; readonly mr: string }) => Effect.Effect<string, WorkflowError>;
    /** Retargets the merge request onto \`onto\` through its forge. Take it inside an Activity. */
    readonly retargetMergeRequest: (options: { readonly cwd: string; readonly mr: string; readonly from: string; readonly onto: string }) => Effect.Effect<Posted>;
    /** Whether stage is shown back on what production carries, and off \`off\`, in \`environments\` where named. Take it inside an Activity. */
    readonly readRollback: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly off: ReadonlyArray<string>;
      readonly environments?: ReadonlyArray<string>;
    }) => Effect.Effect<RollbackRead>;
    /** Takes over the landing of a merged merge request from the failed Run that made it. Take it inside an Activity. */
    readonly takeOverLanding: (options: {
      readonly runId: string;
      readonly cwd: string;
    }) => Effect.Effect<Takeover, WorkflowError>;
    /**
     * Blocks, with no agent turn, until the forge shows production carries \`sha\`, saying
     * on the card what it waits for: true then, false where the Run was stopped or held first.
     */
    readonly awaitProduction: (options: {
      readonly runId: string;
      readonly cwd: string;
      readonly sha: string;
      readonly jobs: ReadonlyArray<{ readonly name: string; readonly url?: string }>;
      readonly played?: boolean;
      readonly slug?: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
  }
  export const Host: Context.Service<HostApi, HostApi>;
  export interface IssueRef { readonly number: number; readonly url: string; }
  export interface Issue {
    readonly number: number;
    readonly title: string;
    readonly body: string;
    readonly url: string;
    readonly closedAt?: string;
  }
  export interface Counted {
    readonly count: number;
    readonly runs: ReadonlyArray<string>;
  }

  export interface Measures {
    readonly rounds: {
      readonly runs: ReadonlyArray<{ runId: string; reached: number; cap: number }>;
      readonly median: number | null;
      readonly atCap: Counted;
    };
    readonly dispositions: Record<
      "merged" | "superseded" | "abandoned",
      Counted & { readonly share: number | null }
    >;
    readonly steering: {
      readonly runs: ReadonlyArray<
        { runId: string } & Record<"steer" | "followup" | "deliver" | "correction", number> & {
          byOrigin: Record<"human" | "chat" | "agent" | "host", number>;
        }
      >;
      readonly byOrigin: Record<"human" | "chat" | "agent" | "host", Counted>;
    };
    readonly verifications: {
      readonly total: number;
      readonly runs: ReadonlyArray<{ runId: string; total: number; agent: number; collie: number }>;
      readonly byCollector: { readonly agent: number; readonly collie: number };
      readonly repeated: Counted;
      readonly executableOnly: Counted;
    };
    readonly parks: {
      readonly byCause: ReadonlyArray<
        Counted & {
          readonly cause: ParkCause;
          readonly toNextStep: { readonly median: number; readonly max: number } | null;
          readonly humanResumes: number;
        }
      >;
      readonly byReason: ReadonlyArray<Counted & { readonly reason: string }>;
      readonly collectExpiries: Counted;
    };
    readonly recoveries: {
      readonly byCause: ReadonlyArray<
        Counted & {
          readonly cause: ParkCause;
          readonly action: "reminded" | "rechecked" | "resumed" | "healed";
          readonly recovered: number;
          readonly toRecover: number | null;
          readonly falseRecoveries?: number;
          readonly escalations?: number;
          readonly healMs?: number;
        }
      >;
    };
    readonly peakContext: ReadonlyArray<{
      runId: string;
      tokens: number | null;
      agent: string | null;
    }>;
  }

  export interface WorkflowTally {
    readonly workflow: string;
    readonly total: number;
    readonly complete: number;
    readonly ended: number;
    readonly failed: number;
    readonly suspended: number;
    readonly pending: number;
    /** Carries a stop control: a human stopped it. */
    readonly stopped: number;
    /** Recorded a merge request (RunView.mr). */
    readonly withMr: number;
    readonly answered: number;
    readonly open: number;
    readonly rework: number;
    readonly verifications: {
      readonly pass: number;
      readonly fail: number;
      readonly unstable: number;
    };
  }

  export interface Report {
    readonly since: string | null;
    readonly total: number;
    readonly runs: ReadonlyArray<{
      readonly runId: string;
      readonly workflow: string;
      readonly parent: string | null;
      readonly project: string;
      readonly created: string;
      readonly status: "pending" | "suspended" | "ended" | "complete" | "failed";
      /** The issues its input says \`Closes #n\` for. */
      readonly closes: ReadonlyArray<number>;
      readonly mr: string | null;
      /** Its merge request's disposition was recorded as merged. */
      readonly merged: boolean;
      /** The questions it asked that were not set aside, with what answered each. */
      readonly questions: ReadonlyArray<{ readonly name: string; readonly answer: string | null }>;
    }>;
    readonly workflows: ReadonlyArray<WorkflowTally>;
    readonly failed: ReadonlyArray<{ runId: string; workflow: string; reason: string }>;
    readonly completed: ReadonlyArray<{
      runId: string;
      workflow: string;
      value: string;
      mr: string | null;
    }>;
    readonly stopped: ReadonlyArray<{ runId: string; workflow: string }>;
    readonly measures: Measures;
  }

  export type Host = HostApi;

  /** How every workflow reports a failure. */
  export class WorkflowError extends Schema.TaggedError<WorkflowError>()(
    "WorkflowError",
    { reason: Schema.String },
  ) {
    /** The reason, so a died refusal still names it. */
    override get message(): string;
  }

  /** The Run a workflow is executing as: supplied by the host, never passed by hand. */
  export interface RunApi {
    readonly id: string;
    /** The public id of the workflow it is a Run of. */
    readonly workflow: string;
  }
  export const Run: Context.Service<RunApi, RunApi>;
  export type Run = RunApi;

  export interface ClaudeSubagents {
    readonly enabled?: boolean;
    readonly model?: string;
    readonly forceModel?: boolean;
    readonly cacheTtl?: "5m" | "1h";
    readonly maxDepth?: number;
    readonly maxConcurrent?: number;
  }

  /** Which agent does the work: each is inherited from the configuration where it is left out. */
  export interface AgentPreferences {
    readonly harness?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly claudeSubagents?: ClaudeSubagents;
    /** Past this share of its busiest window, 1–100, this agent is not chosen for new work. */
    readonly upTo?: number;
    /** What to try past \`upTo\` or once Exhausted, before the human's \`fallbacks\`. */
    readonly otherwise?: ReadonlyArray<AgentPreferences>;
  }

  /** One window of a Subscription's usage, as its source reported it. */
  export interface UsageWindow {
    readonly kind: "session" | "weekly" | "weekly-model" | "other";
    readonly label: string;
    /** The model a \`weekly-model\` window applies to. */
    readonly model: string | null;
    /** 0–100. */
    readonly usedPercent: number;
    readonly resetsAt: string | null;
    readonly reached: boolean;
  }

  /** How much of one Subscription a Machine's login has used, and when that was true. */
  export interface UsageReading {
    readonly subscription: "claude" | "chatgpt" | "antigravity";
    /** The account's stable id, never its email. */
    readonly account: string | null;
    readonly accountLabel: string | null;
    readonly plan: string | null;
    readonly windows: ReadonlyArray<UsageWindow>;
    readonly at: string;
    readonly source: "claude-usage" | "claude-status-line" | "codex-app-server" | "agy-usage";
    /** Why there is no fresh reading, in a sentence. */
    readonly problem: string | null;
  }

  /** The Subscription a choice draws on, or null where Collie reads none for it. */
  export function subscriptionOf(choice: {
    readonly harness: string;
    readonly model: string;
  }): "claude" | "chatgpt" | "antigravity" | null;

  /**
   * How much of the busiest window that applies to this choice is used at \`now\`, and
   * whether its Subscription is Exhausted for it; null where nothing is read for it.
   */
  export function usedFor(
    readings: ReadonlyArray<UsageReading>,
    choice: { readonly harness: string; readonly model: string },
    now: number,
  ): {
    readonly window: UsageWindow;
    readonly usedPercent: number;
    readonly resetsAt: string | null;
    readonly exhausted: boolean;
  } | null;

  /**
   * One place at a panel: the agent that sits there, and what it is and is told where that
   * is not its role's persona and its work's own instructions.
   */
  export interface Seat extends AgentPreferences {
    /** Tells this seat's work apart from the others', in its operation's name. */
    readonly name?: string;
    /** The persona it is started as, in place of its role's. */
    readonly persona?: string;
    /** What it is told in place of its work's instructions, filled from the same input. */
    readonly instructions?: string | Template<unknown>;
  }

  /**
   * What a definition prefers: for all of its work, and over that for the work of a role —
   * one seat, or a panel of them — which is how a fork moves one role's agents and leaves
   * everything else the original's.
   */
  export interface WorkflowAgentPreferences extends AgentPreferences {
    readonly roles?: Readonly<Record<string, Seat | ReadonlyArray<Seat>>>;
  }

  /**
   * The panel this workflow's definition seats for a role: every seat it names, or one that
   * prefers nothing of its own where it names none. Work given a seat sits at it.
   */
  export function panelOf(role: string): Effect.Effect<readonly [Seat, ...Seat[]]>;

  /**
   * Every piece of agent work inside the effect prefers these — through any helper and into
   * any child — unless something nearer says otherwise. Parallel branches keep their own.
   */
  export function withAgents(
    preferences: AgentPreferences,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

  /** What a workflow's own code may use without providing it: the host lends all of it. */
  export type Lent =
    | Run
    | Host
    | Agents
    | Children
    | WorkflowEngine
    | WorkflowInstance
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner;

  export type InputStrategy = string;

  /** What a definition declares about itself beside what it does. */
  export interface Declarations {
    readonly connections?: WorkflowConnections;
    /** The Steps it expects to take, in order: a forecast, never a precondition. */
    readonly path?: ReadonlyArray<Step>;
    readonly hints?: Readonly<Record<string, InputStrategy>>;
    readonly outcome?: OutcomeContract;
    /** A worktree the host cuts before the Run exists; absent works where it was started. */
    readonly checkout?: "branch" | "roaming";
    readonly closes?: "reported";
    /** The healer: what the host starts for a park its own recovery could not clear. */
    readonly heals?: true;
    /** Its start can ship with no further Go: which of the human's grants it falls under, so no Manager starts it on its own. */
    readonly shipsOnStart?: "merge_default" | "release" | "stage";
    readonly shipsOnStartUnless?: Readonly<Record<string, string>>;
    /** Built in Slices, recorded on each Run when it starts: it never heals, and retries an agent's herdr or forge outage. */
    readonly slices?: true;
    readonly releaseSet?: string;
    readonly followUps?: ReadonlyArray<FollowUp>;
    readonly actions?: ReadonlyArray<ActionProvider>;
    /** The boolean setting that, on, makes a start on a merge request its login's one Run of it. */
    readonly follows?: string;
  }

  export interface WorkflowConnections {
    readonly needs?: Partial<Record<ConnectionId, { readonly with: string }>>;
    readonly uses?: Partial<Record<ConnectionId, { readonly with: string; readonly without: string }>>;
  }

  /** A workflow: its identity, what it takes and gives, what it declares, and what it does. */
  export interface Definition<
    Fields extends Schema.Struct.Fields,
    Output extends Schema.Top,
    Err extends Schema.Top,
    Provided,
  > extends Declarations {
    readonly id: string;
    readonly title?: string;
    readonly description?: string;
    readonly input?: Schema.Struct<Fields>;
    readonly output?: Output;
    /** A typed failure of the workflow's own, beside the WorkflowError every workflow has. */
    readonly error?: Err;
    /** The agent every piece of work defaults to, over the operator's configuration. */
    readonly agents?: WorkflowAgentPreferences;
    /** The services run needs that the host does not lend. */
    readonly layer?: Layer.Layer<Provided, never, Exclude<Lent, Run | WorkflowInstance>>;
    readonly run: (context: {
      readonly input: Schema.Struct<Fields>["Type"];
    }) => Effect.Effect<Output["Type"], WorkflowError | Err["Type"], Lent | Provided>;
  }

  /**
   * A workflow, as the one thing its module exports by default. Left out, the title is the
   * id, the description is empty, it takes nothing and it gives nothing back.
   */
  export function defineWorkflow<
    const Fields extends Schema.Struct.Fields = {},
    Output extends Schema.Top = typeof Schema.Void,
    Err extends Schema.Top = typeof Schema.Never,
    Provided = never,
  >(
    definition: Definition<Fields, Output, Err, Provided>,
  ): Definition<Fields, Output, Err, Provided>;

  /** One solution a question offers; an answer names its id or its title. */
  export interface Solution {
    readonly id: string;
    readonly title: string;
    readonly detail?: string;
    readonly recommended?: boolean;
    /** Picking it ships: no Manager picks it on its own. */
    readonly shipping?: "merge" | "stage" | "deploy";
    /** Picking it is the human's say, under this grant: no Manager picks it on its own. */
    readonly humansSay?: "merge_default" | "release" | "stage";
  }

  /** A question as the host records it: its identity, what it asks, what it takes. */
  export type ShippingGo =
    | {
        readonly action: "merge" | "stage" | "deploy";
        readonly head: string;
        readonly target?: string;
      }
    | { readonly action: "deploy"; readonly tag: string };

  /** The human's grants a declaration falls under: merging into the default branch, releasing, staging. */
  export type ShipGrant = "merge_default" | "release" | "stage";

  export interface DecisionSpec {
    readonly shipping?: ShippingGo;
    readonly humansSay?: "merge_default" | "release" | "stage";
    readonly name: string;
    readonly prompt: string;
    readonly options: ReadonlyArray<string | Solution>;
    /** What keeps it short of standard, flagged wherever it is shown. */
    readonly shortfall?: string;
  }

  /** One answer an \`ask\` takes: a bare string is its id and title. */
  export type AskOption =
    | string
    | {
        readonly id: string;
        readonly title?: string;
        /** One line on why it matters or what it leads to. */
        readonly detail?: string;
        readonly recommended?: boolean;
        /** Picking it ships: no Manager picks it on its own. */
        readonly shipping?: "merge" | "stage" | "deploy";
        /** Picking it is the human's say, under this grant: no Manager picks it on its own. */
        readonly humansSay?: "merge_default" | "release" | "stage";
      };

  /**
   * A question this Run waits on, asked when the work reaches it. The name is its identity,
   * and it returns the chosen option's id. Exactly one option is recommended; none or more
   * than one is posted unmarked with a shortfall, and the Run goes on.
   */
  export function ask(question: {
    readonly shipping?: ShippingGo;
    /** Every answer to it is the human's say, under this grant: no Manager answers it on its own. */
    readonly humansSay?: "merge_default" | "release" | "stage";
    readonly name: string;
    readonly prompt?: string;
    /** The answers it takes; none is a question answered in the operator's own words. */
    readonly options?: ReadonlyArray<AskOption>;
  }): Effect.Effect<string, never, Run | Host | WorkflowEngine | WorkflowInstance>;

  /** Where a Run watching a merge request left off: its head, the comments it saw, its head's checks. */
  export interface WatchCursor {
    readonly head: string;
    readonly seen: ReadonlyArray<string>;
    readonly pipeline: string;
    readonly headOnly?: boolean;
  }
  /** What changed on a watched merge request; \`forcePush\` says a new head does not descend from \`previous\`. */
  export interface WatchChange {
    readonly head: string;
    readonly previous: string;
    readonly newHead: boolean;
    readonly comments: ReadonlyArray<string>;
    readonly pipeline: string | null;
    readonly forcePush: boolean | null;
  }
  export type Woke =
    | { readonly _tag: "Changed"; readonly change: WatchChange }
    | { readonly _tag: "Ended"; readonly state: "merged" | "closed" };

  /**
   * Suspends this Run, with no agent and no forge read of its own, until the merge watch reads
   * \`target\` changed from \`cursor\` in a way that matters, or merged or closed. The name is
   * its identity, as an \`ask\`'s is.
   */
  export function watch(options: Watching): Effect.Effect<Woke, WorkflowError, Run | Host | WorkflowEngine | WorkflowInstance>;
  export interface Watching {
    readonly name: string;
    readonly target: string;
    readonly cwd: string;
    readonly cursor: WatchCursor;
    /** Who the card names as waited on, the author by default. */
    readonly author?: string;
    /** The head this login's approval stands at, which the card says beside the wait. */
    readonly approved?: string;
  }
  export interface Answered {
    readonly _tag: "Answered";
    readonly answer: string;
  }
  /**
   * Asks \`question\` while watching as \`watch\` does, under the watch's name: whichever comes
   * first, its answer or a change that matters, is what this returns. A change closes the
   * question unanswered.
   */
  export function askWhileWatching(
    question: {
      readonly prompt?: string;
      readonly options?: ReadonlyArray<AskOption>;
    },
    options: Watching,
  ): Effect.Effect<Woke | Answered, WorkflowError, Run | Host | WorkflowEngine | WorkflowInstance>;

  /** What a parent asks for when part of its own work is another workflow. */
  export interface ChildAsk {
    /** Stable within the parent: the same one twice is the same child. */
    readonly invocation: string;
    /** A public id, or "self" for the parent's own. */
    readonly workflow: string;
    readonly input: Readonly<Record<string, Schema.Json>>;
    /** The host's own options for the child; only the host's own names are taken. */
    readonly options?: Readonly<Record<string, string>>;
    /** A Task of its own, with its own workspace and card, rather than the parent's. */
    readonly ownTask?: boolean;
  }

  /** A child as the host admitted it; fresh is false for one already admitted. */
  export interface ChildRun {
    readonly runId: string;
    readonly workflow: string;
    readonly invocation: string;
    readonly fresh: boolean;
  }

  /** What a host lends a workflow that is made of other workflows. */
  export interface ChildrenApi {
    readonly start: (ask: ChildAsk) => Effect.Effect<ChildRun, WorkflowError>;
    readonly result: (child: ChildRun) => Effect.Effect<unknown, WorkflowError>;
  }
  export const Children: Context.Service<ChildrenApi, ChildrenApi>;
  export type Children = ChildrenApi;

  /** One child workflow, started and waited on. */
  export function child(
    ask: ChildAsk,
  ): Effect.Effect<unknown, WorkflowError, Children>;

  export type StepKind = "agent" | "question" | "workflow" | "check";
  export type Produces = "plan" | "review" | "evidence" | "merge-request";

  /** What a reader needs of a Step before it runs. */
  export interface StepMeta {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly kind: StepKind;
    readonly role: string | null;
    readonly produces: Produces | null;
  }

  /** What an author declares of a Step. */
  export interface StepDeclaration {
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly kind: StepKind;
    readonly role?: string;
    readonly produces?: Produces;
  }

  /** Which run of a Step a call is: a round under its bound, or an item of its list. */
  export type StepCall =
    | { readonly round: number; readonly of?: number }
    | { readonly item: string; readonly items: ReadonlyArray<string> };

  /** Called around the Effect that does its work: it runs it unchanged and records it. */
  export interface Step extends StepMeta {
    <A, E, R>(
      work: Effect.Effect<A, E, R>,
      place?: StepCall,
    ): Effect.Effect<A, E, R | Run | Host | WorkflowEngine | WorkflowInstance>;
    readonly meta: StepMeta;
  }

  /** A Step, made where its work is written. */
  export function step(declared: StepDeclaration): Step;

  /** The path from here, once the Run knows which branch it takes. Never a precondition. */
  export function forecast(
    path: ReadonlyArray<Step>,
  ): Effect.Effect<void, never, Run | Host | WorkflowEngine | WorkflowInstance>;

  /** Records that the Step the work is in failed, for a Run that parks to be resumed. */
  export function stepFailed(why: string): Effect.Effect<void, never, Run | Host>;

  /** A schema that decodes an agent's Output without services of its own. */
  export type OutputContract = Schema.Codec<unknown, unknown, never, never>;

  export type StepNote =
    | { readonly kind: "forecast"; readonly steps: ReadonlyArray<StepMeta> }
    | {
        readonly kind: "enter";
        readonly key: string;
        readonly step: StepMeta;
        readonly place: StepPlace | null;
        readonly log?: number | undefined;
      }
    | { readonly kind: "leave"; readonly key: string }
    | { readonly kind: "fail"; readonly key: string; readonly why: string }
    | { readonly kind: "entry"; readonly cause: "restarted" | "resumed" | null }
    | { readonly kind: "question"; readonly key: string; readonly name: string }
    | { readonly kind: "child"; readonly key: string; readonly run: string }
    | { readonly kind: "check"; readonly key: string; readonly name: string };

  export type StepPlace =
    | { readonly round: number; readonly of: number | null }
    | { readonly item: string; readonly items: ReadonlyArray<string> };

  export interface At {
    readonly step: string;
    readonly place: StepPlace | null;
    readonly key: string;
  }

  export interface AgentChoice {
    readonly harness: string;
    readonly model: string;
    readonly effort: string | null;
    readonly claudeSubagents?: ClaudeSubagents;
  }

  export interface RunAuthority {
    readonly created: ReadonlyArray<{
      readonly branch: string;
      readonly checkout: string;
      readonly repository: string;
      readonly origin: string;
    }>;
    readonly roaming: boolean;
    readonly started: {
      readonly door: "board" | "desktop" | "cli-tty" | "chat";
      readonly words: string;
      readonly reviewed?: Readonly<Record<string, string>>;
      readonly approvers?: Readonly<Record<string, ReadonlyArray<string>>>;
    } | null;
  }

  export type FrontDoor =
    | "cli"
    | "cli-tty"
    | "board"
    | "desktop"
    | "driver"
    | "evaluator"
    | "chat"
    | "schedule"
    | "agent"
    | "host"
    | "collie";

  export interface Where {
    readonly client?: string;
    readonly ssh?: string;
    readonly machine?: { readonly installation: string; readonly name: string };
    readonly run?: string;
    readonly agent?: string;
  }

  export interface Asker {
    readonly origin: FrontDoor;
    readonly from?: Where | undefined;
    readonly evidence?: ReadonlyArray<string> | undefined;
    readonly conversation?: string;
    readonly said?: string;
    readonly attachments?: ReadonlyArray<string>;
    readonly project?: { readonly installation: string; readonly id: string };
    readonly why?: string | undefined;
    readonly step?: string | undefined;
  }

  export interface AskedQuestion {
    readonly name: string;
    readonly answer: string | null;
    readonly superseded?: string | null;
    readonly options?: ReadonlyArray<Solution>;
    readonly by?: Asker;
  }

  export interface Questions {
    readonly ask: (question: DecisionSpec, asker: string) => Effect.Effect<void>;
    readonly asked: Effect.Effect<ReadonlyArray<AskedQuestion>>;
    readonly close: (decision: string, value: string) => Effect.Effect<void>;
  }

  export interface Halted {
    readonly stopped: ReadonlyArray<string>;
    readonly left: ReadonlyArray<string>;
  }

  /** One piece of agent work, named so that replaying it finds what it already did. */
  export interface AgentAsk {
    readonly runId: string;
    readonly operation: string;
    readonly role: string;
    readonly persona?: string | null;
    /** The agent this work goes to; null gives this operation one of its own. */
    readonly agent: string | null;
    readonly workflow: string;
    /** The Run's Task, whose workspace its agents open in; null opens where the host is. */
    readonly task: string | null;
    /** The Run's own workspace, where it asked for one; its agents open there instead. */
    readonly workspace?: string | null;
    readonly cwd: string;
    readonly prompt: string;
    readonly output: string;
    /** A skill this work is started with, as the human channel invokes one. */
    readonly skill: string | null;
    readonly clears?: ReadonlyArray<string>;
    readonly authority?: RunAuthority;
    readonly harness: string | null;
    readonly model: string | null;
    readonly effort: string | null;
    readonly claudeSubagents?: ClaudeSubagents;
    readonly permissions: string | null;
    readonly from?: AgentChoice;
    readonly why?: string;
    readonly next?: AgentChoice;
    readonly sequence?: number;
    readonly step?: At;
    readonly outputSubmit?: "file" | "tool";
  }

  /** The agent this work is on, as the launch recorded it. */
  export interface Launched {
    readonly agent: string;
    readonly output: string;
    readonly reused: boolean;
    readonly runId: string;
    readonly operation: string;
    readonly role: string;
    readonly workflow: string;
    readonly harness: string;
    readonly model?: string;
    readonly effort?: string | null;
    readonly claudeSubagents?: ClaudeSubagents;
    readonly at?: number;
    readonly sequence?: number;
    readonly from?: { readonly harness: string; readonly model: string; readonly effort: string | null };
    readonly why?: string;
    readonly next?: { readonly harness: string; readonly model: string; readonly effort: string | null };
    readonly terminalId?: string;
    readonly agentSession?: { readonly kind: string; readonly value: string };
    readonly root?: { readonly pid: number; readonly started: string };
    readonly step?: At;
    readonly outputSubmit?: "file" | "tool";
  }

  /** Nobody can say whether the agent is there, so nothing was started. */
  export class AgentUncertain extends Schema.TaggedError<AgentUncertain>()(
    "AgentUncertain",
    { operation: Schema.String, reason: Schema.String },
  ) {}

  /** The work cannot go on until something outside the Run changes; a resume picks it up. */
  export class AgentParked extends Schema.TaggedError<AgentParked>()(
    "AgentParked",
    { operation: Schema.String, reason: Schema.String },
  ) {}

  /** What a host lends a workflow that needs an agent. */
  export interface AgentsApi {
    readonly outputFor: (runId: string, operation: string) => string;
    /** Where each named skill is installed, for the mentions a prompt carries. */
    readonly skills: (
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, string>>;
    /**
     * What an agent is told about asking for a decision its work does not cover: its
     * Task's live Task chat, then the pane of whoever is live in that role in this lineage, and otherwise to decide and
     * record it under \`assumptions\` in its Output, which that Output's schema has to have.
     */
    readonly askRoute: (role: string, lineage: ReadonlyArray<string>) => Effect.Effect<string>;
    readonly lastLaunch: (runId: string, agent: string) => Effect.Effect<Launched | null>;
    readonly launch: (
      ask: AgentAsk,
      note?: (why: string | null) => Effect.Effect<void>,
    ) => Effect.Effect<Launched, AgentUncertain | AgentParked>;
    /** This work's agent started again with its prompt, where it is gone and wrote nothing. */
    readonly revive: (
      ask: AgentAsk,
      unless?: string | null,
      onlyDeadServer?: boolean,
      usable?: (text: string) => boolean,
    ) => Effect.Effect<boolean, AgentUncertain | AgentParked>;
    /** A message to the live agent in this role of a Run this one came from; null for none. */
    readonly handOff: (options: {
      readonly runId: string;
      readonly role: string;
      readonly lineage: ReadonlyArray<string>;
      readonly text: string;
    }) => Effect.Effect<Steered | null, AgentParked>;
    /** Closes the panes of this run's live agents; \`left\` may still be running. */
    readonly halt: (runId: string, why?: string) => Effect.Effect<Halted>;
    readonly collect: (
      launched: Launched,
      unless?: string | null,
      questions?: Questions,
      budgetMs?: number,
      usable?: (text: string) => boolean,
    ) => Effect.Effect<string | null, AgentUncertain | AgentParked>;
    readonly repair: (
      launched: Launched,
      problem: string,
      unusable: string,
      round?: number,
    ) => Effect.Effect<boolean, AgentUncertain | AgentParked>;
    readonly steer: (options: {
      readonly runId: string;
      readonly text: string;
      readonly request: string;
      /** A role (builder, reviewer, planner), an agent or an operation; else the agent at work. */
      readonly to?: string;
      readonly operation?: string;
      /** One of the run's agents by name, which wins over operation. */
      readonly agent?: string;
      readonly stepNote?: string;
      readonly mode?: DeliveryMode;
      readonly actor?: Asker;
      readonly workflowNotice?: string;
    }) => Effect.Effect<Steered>;
    readonly pollMs: number;
  }

  export type DeliveryMode = "boundary" | "now" | "interrupt";

  /** What became of one delivery; delivered is never "it was accepted for sending". */
  export interface Steered {
    readonly agent: string;
    readonly delivered: boolean;
    readonly delivery?: string;
    readonly detail: string;
    readonly queued?: boolean;
    readonly gone?: boolean;
    /** Whether the agent was seen to take it, and how. */
    readonly observed?: boolean;
    readonly how?: string;
    readonly pane?: string;
    readonly kept?: string;
  }
  export const Agents: Context.Service<AgentsApi, AgentsApi>;
  export type Agents = AgentsApi;

  /** What you ask for: the work, not the steps it takes. */
  export type AgentWork<
    Output extends OutputContract,
    Input extends Readonly<Record<string, Schema.Json>> = never,
  > = Doing<Output> & Told<Input>;

  /**
   * What the agent is told: a template and the input it declares, or text of your own
   * with input for any "{{name}}" in it. An expression nothing fills is refused before an
   * agent starts.
   */
  export type Told<Input extends Readonly<Record<string, Schema.Json>>> =
    | { readonly instructions: Template<Input>; readonly input: Input }
    | { readonly instructions: string; readonly input?: Readonly<Record<string, Schema.Json>> };

  export interface Doing<Output extends OutputContract> {
    readonly operation: string;
    /** Where the agent works; the checkout the host placed the Run on where it is left out. */
    readonly cwd?: string;
    /** What the Output has to be. Left out, the agent answers in plain text. */
    readonly output?: Output;
    readonly role?: string;
    readonly domain?: WorkDomain;
    readonly avoidProvider?: string;
    readonly peerChoice?: { readonly harness: string; readonly model: string };
    /** The agent this work goes to, where several operations are one agent's list. */
    readonly agent?: string;
    readonly workflow?: string;
    /** The skill this work is started with, where the work is one a skill describes. */
    readonly skill?: string;
    /** The agent pushes the branch: while its merge request auto-merges, the Run parks instead. */
    readonly pushes?: boolean;
    /**
     * The step's Clearance, typed on one line after its pointer: each entry one sentence
     * naming one action and its target, from facts Collie holds, never from an Output.
     */
    readonly clears?: ReadonlyArray<string>;
    readonly harness?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly permissions?: "auto" | "bypass" | "harness";
    readonly claudeSubagents?: ClaudeSubagents;
    /**
     * The panel seat this work sits at: its agent over the role's, and its persona and
     * instructions where it names them. Work for a role given none takes the agent of the
     * role's first seat, and keeps its own persona and instructions.
     */
    readonly seat?: Seat;
    /**
     * What only the workflow knows of this work, for a hand-over to an agent taking it over;
     * a Slice's hand-over is also read by a first agent that takes nothing over.
     */
    readonly handOver?: HandOverGiven;
    /**
     * The agent whose work this continues, where \`agent\` has not yet run in this Run: it is
     * ended and found Quiet first, and \`agent\` is first handed the host's hand-over.
     */
    readonly takesOver?: { readonly agent: string; readonly why: string };
    /** An Output that does not decode goes back to its agent until the problem stops changing. */
    readonly repairs?: "until-no-progress";
    /**
     * A named agent with no later work, such as a review round's fresh reviewer, is ended once
     * its Output is accepted and its Run starts another agent, as an unnamed one is.
     */
    readonly closesWhenAccepted?: boolean;
  }

  /** What an agent may say beside its Output for whoever takes its work over. */
  export const OutgoingFields: {
    readonly decisions: Schema.optionalKey<Schema.$Array<Schema.String>>;
    readonly rejected: Schema.optionalKey<Schema.$Array<Schema.String>>;
    readonly next_action: Schema.optionalKey<Schema.String>;
  };
  export interface Outgoing {
    readonly decisions?: ReadonlyArray<string>;
    readonly rejected?: ReadonlyArray<string>;
    readonly next_action?: string;
  }

  /** What only the workflow knows of the work a hand-over is about. */
  export interface HandOverGiven {
    readonly ticket?: string;
    /** The plan directory, whose digest is the plan revision. */
    readonly plan?: string;
    /** The ticket's acceptance criteria, from its checkboxes. */
    readonly criteria?: ReadonlyArray<string>;
    /** The work's last decoded Output's answers to them. */
    readonly answers?: ReadonlyArray<{ readonly criterion: string; readonly met: string }>;
    readonly checks?: ReadonlyArray<string>;
    readonly findings?: ReadonlyArray<Finding>;
    /** The head the findings were reviewed at. */
    readonly reviewed?: string;
    readonly selection?: string;
    /** The outgoing agent's last Output. */
    readonly said?: Outgoing;
    /** One line per accepted Slice. */
    readonly accepted?: ReadonlyArray<string>;
    /** Render the trimmed Slice hand-over instead. */
    readonly slice?: true;
  }

  /** A message handed to the live agent in this role of a Run this one came from, or null. */
  export function handOffWork(options: {
    readonly operation: string;
    readonly role: string;
    readonly text: string;
    readonly lineage?: ReadonlyArray<string>;
  }): Effect.Effect<
    string | null,
    WorkflowError,
    Run | Agents | Host | WorkflowEngine | WorkflowInstance
  >;

  /** One agent, once, and its Output as a value of your own type. */
  export function agentWork<
    Output extends OutputContract = typeof Schema.String,
    Input extends Readonly<Record<string, Schema.Json>> = never,
  >(
    work: AgentWork<Output, Input>,
  ): Effect.Effect<
    Output["Type"],
    WorkflowError,
    Run | Agents | Host | WorkflowEngine | WorkflowInstance
  >;

  export interface Attachment {
    readonly name: string;
    readonly mediaType: string;
    readonly size: number;
    readonly path: string;
  }

  /** Everything a prompt is built from, none of which is an Activity. */
  export interface PromptParts {
    readonly role: string;
    readonly instructions: string;
    readonly output: string;
    /** What the Output is drawn to; null asks for plain text. */
    readonly contract: Projection | null;
    readonly input?: Readonly<Record<string, Schema.Json>>;
    /** Where each mentioned skill is installed; a mention of one that is not says so. */
    readonly skills?: ReadonlyMap<string, string>;
    readonly cwd?: string;
    readonly attachments?: ReadonlyArray<Attachment>;
    readonly asking?: string;
    readonly handover?: string;
    readonly outputSubmit?: "file" | "tool";
  }

  /** The ask an agent is sent, built from decoded values and your Markdown. */
  export function promptFor(parts: PromptParts): string;

  /** An agent's file as your own type, or every reason it could not be used. */
  export function decodeOutput<Output extends OutputContract>(
    contract: Output,
    text: string,
  ): { readonly ok: true; readonly value: Output["Type"] }
    | { readonly ok: false; readonly problem: string };

  export type Outcome =
    | "unspecified" | "feature" | "bug" | "refactor" | "investigation"
    | "docs" | "migration" | "review" | "plan" | "performance";

  export interface OutcomeContract {
    readonly fixed?: Outcome;
    readonly selectable?: ReadonlyArray<Outcome>;
  }

  /**
   * Where an offer's input comes from, as the Run it is offered about knows it. A closed
   * list: Collie fills these in, and anything else is the caller's to give.
   */
  export type Source =
    | "run-id"
    | "run-dir"
    | "plan-dir"
    | "diff-target"
    | "branch"
    | "merge-request"
    | "finding"
    | "started-with";

  export interface FollowUp {
    readonly entry?: (facts: ActionFacts) => string;
    readonly connections?: ReadonlyArray<ConnectionId>;
    readonly id: string;
    readonly title: string;
    /** A public workflow id, or "self" for the one declaring it. */
    readonly workflow: string;
    readonly when: "succeeded" | "failed" | "always";
    /** What Collie fills in from the Run itself; the rest is the caller's to give. */
    readonly inputs?: Readonly<Record<string, Source>>;
    readonly selects?: "many" | "one";
    /** A further condition on the facts, where how it ended is not the whole of it. */
    readonly eligible?: (facts: ActionFacts) => boolean;
    readonly given?: OfferGiven;
    readonly ships?: Ships;
    readonly confirm?: string;
  }

  /** Inputs an offer always starts its workflow with; never asked for, and never the caller's. */
  export type OfferGiven = Readonly<Record<string, Schema.Json>>;
  /** What taking an offer ships: \`merge\` only merges, \`release\` also tags and deploys. */
  export type Ships = "merge" | "release";

  /** What an action decides eligibility from: facts, never a workflow's name. */
  export interface ActionFacts {
    readonly review?: { readonly head: string; readonly reviewed: string; readonly owned: boolean };
    readonly recovery?: Recovery;
    readonly outcome: Outcome;
    readonly succeeded: boolean;
    readonly branch: string | null;
    readonly mrUrl: string | null;
    /** It completed with no change to land, so there is nothing to carry on from. */
    readonly nothingToLand?: boolean;
    readonly planIssues: number;
    readonly disposed: boolean;
    /** Findings it left for somebody to fix, which is what a fix is offered over. */
    readonly openFindings: number;
    /** What it was pointed at, where it was pointed at anything. */
    readonly diffTarget: string | null;
    /** The shared claims it still holds, by the projects claimed; null where it holds none. */
    readonly claim: string | null;
    /** The shared branch its merge request merges into, where a Project here names one; Release and Stage wait for that branch's final merge request. */
    readonly sharedTarget?: string;
  }

  export interface ActionProvider {
    readonly connections?: ReadonlyArray<ConnectionId>;
    readonly id: string;
    readonly title: string;
    /** A public workflow id, or "self" for the one declaring it. */
    readonly workflow: string;
    readonly arguments: Schema.Struct.Fields;
    readonly eligible: (facts: ActionFacts) => boolean;
    /** What Collie fills in from the Run itself; the rest is the caller's to give. */
    readonly inputs?: Readonly<Record<string, Source>>;
    readonly selects?: "many" | "one";
    readonly given?: OfferGiven;
    readonly ships?: Ships;
    /** What taking it does, which a front door shows and asks about before taking it. */
    readonly confirm?: string;
  }

  /** Names the host supplies at launch; an input of one of these is refused. */
  export const RESERVED_INPUTS: Readonly<Record<string, string>>;
  export const EXCLUSIVE_STRATEGIES: ReadonlyArray<string>;

  export interface Finding {
    id?: string;
    status?: "open" | "fixed" | "disputed" | "obsolete";
    head?: string;
    note?: string;
    file?: string;
    line?: number;
    end?: number;
    side?: "old" | "new";
    quote?: string;
    severity: string;
    title: string;
    detail?: string;
    evidence?: string;
    basis?: string;
    suggested?: string;
    report?: string;
    internal?: boolean;
    forge?: boolean;
    /** A reviewer's answer to the implementer's reason for disputing this finding. */
    rebuttal?: string;
    /** Why a synthesis dropped this finding; only a dropped entry carries one. */
    reason?: string;
  }

  /**
   * The one judgement a reviewer gives that nothing else can, named by the kind of result
   * the change was for. One applies and the rest do not, so all are optional.
   */
  export interface Judgement {
    scope_met?: boolean;
    behavior_preserved?: boolean;
    supported?: boolean;
    accurate?: boolean;
    compatible?: boolean;
    /** Beside \`behavior_preserved\`, for a performance change: the benchmark measures what it claims. */
    measurement_valid?: boolean;
  }

  export interface ReviewOutput extends Judgement {
    verdict: "clean" | "findings";
    findings: Finding[];
    disputed: Finding[];
  }

  export interface Fixed {
    file?: string;
    title: string;
    note?: string;
  }

  /** How one of a ticket's acceptance criteria is met: a test, a file, or "not met: <reason>". */
  export interface Criterion {
    readonly criterion: string;
    readonly met: string;
  }

  /** The newest answer to this criterion's whole wording; a copy without its formatting counts. */
  export function answerFor(
    criterion: string,
    answers: ReadonlyArray<Criterion>,
  ): Criterion | undefined;

  /** Each criterion whose newest answer says only CI, a merge or a deploy can show it. */
  export function afterMergeAnswers(
    criteria: ReadonlyArray<string>,
    answers: ReadonlyArray<Criterion>,
  ): Criterion[];

  /**
   * Each criterion of the ticket the builder's answers leave unanswered or say is not met,
   * as a blocking finding against the ticket.
   */
  export function unmetCriteria(
    ticket: string,
    criteria: ReadonlyArray<string>,
    answers: ReadonlyArray<Criterion>,
  ): Finding[];

  export interface Synthesis extends ReviewOutput {
    summary: string;
    public_summary?: string;
    dropped: Finding[];
    fixed: Fixed[];
  }

  /** One check the implementer says it ran. Whether it passed is read from the journal. */
  export interface Check {
    name: string;
    note?: string;
  }

  export interface FixOutput {
    verdict: "clean" | "findings";
    findings: Finding[];
    fixed: Fixed[];
    disputed: Finding[];
    checks: Check[];
  }

  export type Halt =
    | "no_progress"
    | "dispute_unresolved"
    | "fix_unverified"
    | "definition_changed"
    | "evidence_missing";

  /** What a review left for the implementer, and what is the human's call instead. */
  export interface Split {
    live: Finding[];
    settled: Finding[];
    rebutted: Finding[];
  }

  /** Where a review/fix rally goes after one review. */
  export type Rally =
    | { readonly go: "clean"; readonly remaining: Finding[] }
    | {
        readonly go: "fix";
        readonly live: Finding[];
        readonly blocking: Finding[];
        readonly keys: ReadonlyArray<string>;
      }
    | {
        readonly go: "halt";
        readonly halt: Halt;
        readonly reason: string;
        readonly outstanding: Finding[];
      };

  export type FinalFix =
    | { ok: true; attestation: string; outstanding: Finding[] }
    | {
        ok: false;
        halt: "dispute_unresolved";
        attestation: string;
        reasons: string[];
        outstanding: Finding[];
      }
    | { ok: false; halt: "fix_unverified"; reasons: string[]; outstanding: Finding[] };

  /** Minor is the one severity not worth blocking on; anything else fails closed. */
  export function isBlocking(finding: Finding): boolean;
  export function findingKey(finding: Pick<Finding, "file" | "title">): string;
  export function sameFinding(left: Finding, right: Finding): boolean;
  export function blockingKeys(findings: ReadonlyArray<Finding>): string[];
  /** Whether a blocking finding says where and why, so it can be acted on. */
  export function substantiated(finding: Finding): boolean;
  export function unsubstantiated(findings: ReadonlyArray<Finding>): string | null;
  /** Disputes the review has neither confirmed fixed nor withdrawn with a reason. */
  export function remainingDisputes(
    disputed: ReadonlyArray<Finding>,
    review: {
      readonly findings: ReadonlyArray<Finding>;
      readonly disputed: ReadonlyArray<Finding>;
      readonly dropped: ReadonlyArray<Finding>;
      readonly fixed: ReadonlyArray<Fixed>;
    },
  ): Finding[];
  /** One line per finding a review both raises open and resolves. */
  export function conflictingDispositions(review: {
    readonly findings: ReadonlyArray<Finding>;
    readonly disputed: ReadonlyArray<Finding>;
    readonly dropped: ReadonlyArray<Finding>;
    readonly fixed: ReadonlyArray<Fixed>;
  }): string[];
  /** A finding the implementer already rejected stops driving the loop. */
  export function splitDisputed(
    findings: ReadonlyArray<Finding>,
    disputed: ReadonlyArray<Finding>,
  ): Split;
  /** Where one round goes next: another fix, clean, or the human's call. */
  export function settleRound(round: {
    readonly live: ReadonlyArray<Finding>;
    readonly disputed: ReadonlyArray<Finding>;
    readonly reopened?: ReadonlyArray<Finding>;
    readonly at: number;
    readonly seen?: { readonly at: number; readonly keys: ReadonlyArray<string> } | null;
  }): Rally;
  /** The last fix has no review after it, so its own account and the journal decide. */
  /** A fix report as a reader takes one; a decoded Output is one without being copied. */
  export interface FixReport {
    readonly verdict: "clean" | "findings";
    readonly findings: ReadonlyArray<Finding>;
    readonly fixed: ReadonlyArray<Fixed>;
    readonly disputed: ReadonlyArray<Finding>;
    readonly checks: ReadonlyArray<Check>;
  }
  export function settleFinalFix(
    live: ReadonlyArray<Finding>,
    fix: FixReport,
    evidence: CheckEvidence,
  ): FinalFix;
  export function renderReview(synthesis: SynthesisReport): string;
  export function renderPublicReview(synthesis: SynthesisReport): string;
  export function formatFindings(findings: ReadonlyArray<Finding>): string;

  /** The prose a human reads, and the findings a card counts, where both are looked for. */
  export const REVIEW_FILE: string;
  export const FINDINGS_FILE: string;
  export function leaveReview(
    dir: string,
    synthesis: SynthesisReport,
  ): Effect.Effect<void, never, FileSystem.FileSystem>;

  /** The findings still standing after a last fix settleFinalFix accepted; the prose stays. */
  export function leaveOutstanding(
    dir: string,
    outstanding: ReadonlyArray<Finding>,
  ): Effect.Effect<void, never, FileSystem.FileSystem>;

  export function identified(dir: string, findings: ReadonlyArray<Finding>): ReadonlyArray<Finding & { id: string }>;
  /** The findings this Run left, or none. */
  export function findingsIn(
    dir: string,
  ): Effect.Effect<ReadonlyArray<Finding>, never, FileSystem.FileSystem>;

  /** How many findings the Run that owns this directory left for somebody to fix. */
  export function openFindingsIn(
    dir: string,
  ): Effect.Effect<number, never, FileSystem.FileSystem>;

  /** The extra axes a human asked for, as a paragraph, or nothing where they asked for none. */
  export function riskLine(risks: string): string;

  /** A merge request a target names: its project, where it carries one, and its iid. */
  export interface MrRef {
    readonly project: string | null;
    readonly iid: string;
  }
  export function parseMrTarget(target: string): MrRef | null;
  /** Any way a merge request is named: an \`mr:\` target, its URL, or GitHub's \`owner/repo#30\`. */
  export function readMrRef(text: string): MrRef | null;
  /** The browser URL for a merge request. Text must identify the hosted project and request the URL opens. */
  export function mrUrlOf(ref: MrRef | string): string | null;
  /** \`group/app!345\` or \`owner/repo#30\` rather than the whole URL. */
  export function mrLabel(mr: string): string;
  /** The forge a merge request is on. */
  export function forgeOfRef(ref: MrRef): "gitlab" | "github";
  /** The merge requests a set names, each once by MR id, or the first reference naming none; null for one or none. */
  export function mrSet(text: string):
    | { readonly mrs: ReadonlyArray<{ readonly id: string; readonly target: string; readonly url: string }> }
    | { readonly unresolved: string }
    | null;

  /** Which of the three kinds of change a settled diff target names. */
  export function targetKind(target: string): "mr" | "branch" | "worktree" | "";

  /** The glab arguments that point a command at a project rather than at the cwd. */
  export function repoArgs(project: string | null): string[];

  /**
   * An \`mr:\` target's forge as a prompt says it — its name and noun, and the commands that
   * read the change and its description and check it out — or null for any other target.
   */
  /** The repository whose merge requests may name Collie. */
  export const COLLIE_REPOSITORY: string;
  export function mrForgeFacts(target: string): {
    readonly forge: string;
    readonly noun: string;
    readonly diff: string;
    readonly view: string;
    readonly checkout: string;
  } | null;

  /** One failure of a Slice's round: what failed, and the files it names (null when none). */
  export interface Failure {
    readonly key: string;
    readonly files: ReadonlyArray<string> | null;
  }

  /** One unaccepted round of a Slice: the head it ran on, what failed, and what changed since the last. */
  export interface Round {
    readonly head: string;
    readonly failures: ReadonlyArray<Failure>;
    readonly changedSinceLast: ReadonlyArray<string>;
  }

  /** How many rounds that bring back a failure from the round before a Slice gets before it stops on No progress. */
  export const ROUNDS: number;

  /** How many unaccepted rounds a Slice gets before it stops on No progress. */
  export const MAX_ROUNDS: number;

  /** Why a Slice's rounds, oldest first, stop on No progress, or null to hand the failures back again. */
  export function noProgress(rounds: ReadonlyArray<Round>): string | null;

  /** Backoff for a failure that clears on its own: from 5 s, doubling, at most 5 min apart, for an hour. */
  export const TRANSIENT: Schedule.Schedule<unknown>;

  export interface DecodedFinding {
    readonly id?: string;
    readonly status?: "open" | "fixed" | "disputed" | "obsolete";
    readonly head?: string;
    readonly note?: string;
    readonly file?: string;
    readonly line?: number;
    readonly end?: number;
    readonly side?: "old" | "new";
    readonly quote?: string;
    readonly severity: string;
    readonly title: string;
    readonly detail?: string;
    readonly internal?: boolean;
    readonly forge?: boolean;
    readonly rebuttal?: string;
    readonly reason?: string;
  }

  export interface DecodedFixed {
    readonly file?: string;
    readonly title: string;
    readonly note?: string;
  }

  /** A decoded review: the lists are the decoder's, not the reader's to change. */
  export interface ReviewReport {
    readonly verdict: "clean" | "findings";
    readonly findings: ReadonlyArray<DecodedFinding>;
    readonly disputed: ReadonlyArray<DecodedFinding>;
    readonly scope_met?: boolean;
    readonly behavior_preserved?: boolean;
    readonly supported?: boolean;
    readonly accurate?: boolean;
    readonly compatible?: boolean;
    readonly measurement_valid?: boolean;
  }

  export interface SynthesisReport extends ReviewReport {
    readonly summary: string;
    readonly public_summary?: string;
    readonly dropped: ReadonlyArray<DecodedFinding>;
    readonly fixed: ReadonlyArray<DecodedFixed>;
  }

  /**
   * The shapes the shipped steps write, shared so a step declares one contract. Each is
   * an ordinary schema: hand one to agentWork and what comes back is its own type.
   */
  export const FindingSchema: Schema.Codec<Finding, unknown, never, never>;
  export const FixedSchema: Schema.Codec<Fixed, unknown, never, never>;
  export const CriterionSchema: Schema.Codec<Criterion, unknown, never, never>;
  export const CheckSchema: Schema.Codec<Check, unknown, never, never>;
  export const ReviewOutputSchema: Schema.Codec<ReviewReport, unknown, never, never>;
  export function ReassessmentSchema(ids: ReadonlyArray<string>): Schema.Codec<{
    readonly findings: ReadonlyArray<{
      readonly id: string;
      readonly status: "open" | "fixed" | "disputed" | "obsolete";
      readonly reason: string;
    }>;
  }, unknown, never, never>;
  export const SynthesisSchema: Schema.Codec<SynthesisReport, unknown, never, never>;
  /** SynthesisSchema that refuses public text a merge request note would refuse, so the reviewer rewords it. */
  export const PublicSynthesisSchema: Schema.Codec<SynthesisReport, unknown, never, never>;
  export const FixOutputSchema: Schema.Codec<FixReport & Outgoing, unknown, never, never>;
  export const MrOutputSchema: Schema.Codec<
    { readonly pushed: boolean; readonly mr_url?: string | null; readonly note?: string },
    unknown,
    never,
    never
  >;
  export const PlanOutputSchema: Schema.Codec<
    { readonly issues_dir: string; readonly spec?: string },
    unknown,
    never,
    never
  >;

  /**
   * Instructions whose "{{name}}" expressions read only the input it declares: template
   * refuses any other when it is made, and agentWork refuses one left unfilled before any
   * agent starts.
   */
  export class Template<Input> {
    declare readonly input: Input;
    constructor(text: string);
    readonly text: string;
  }

  /**
   * Instructions, and the input they take. What the text names and fields does not
   * declare is refused here — role, cwd and output_path are always given — so a template
   * made where a module loads is checked by every load of it, collie doctor and collie
   * workflow check among them.
   */
  export function template<const Fields extends Schema.Struct.Fields>(
    text: string,
    fields: Fields,
  ): Template<Schema.Struct<Fields>["Type"]>;

  /** What agents are told, read from Markdown. */
  export interface Content {
    readonly preamble: string;
    readonly sections: ReadonlyMap<string, string>;
    /** A section under the preamble; one the file does not have is refused, never sent empty. */
    readonly prompt: (section: string) => string;
    /** A section under the preamble, as a template of what it takes. */
    readonly template: <const Fields extends Schema.Struct.Fields>(
      section: string,
      fields: Fields,
    ) => Template<Schema.Struct<Fields>["Type"]>;
  }

  /**
   * A Markdown file as the content it is: what stands above the first heading, and one
   * entry per "## name" section below it. Front matter is refused: a workflow's inputs,
   * steps and questions are its definition's.
   */
  export function contentOf(markdown: string): Content;

  /** One item of work that finished, and what it left for the ones after it. */
  export interface Handed {
    readonly item: string;
    readonly title: string;
    readonly commits: ReadonlyArray<string>;
    /** What was verified while it ran, as "name: result". */
    readonly verifications?: ReadonlyArray<string>;
  }

  /** What the items before this one left behind: their work, commits and evidence. */
  export function renderProgress(done: ReadonlyArray<Handed>): string;

  /**
   * Why these identities cannot key a list of work, or null where they can: an identity
   * is a name of its own, and no two items may share one.
   */
  export function identityProblem(keys: ReadonlyArray<string>): string | null;

  /** One ticket of a plan: where it is, what it is called, what it waits for. */
  export type WorkDomain = "frontend" | "design" | "backend" | "devops" | "performance" | "general";

  export const WORK_DOMAINS: readonly [
    "frontend",
    "design",
    "backend",
    "devops",
    "performance",
    "general",
  ];

  export function detectRepoDomain(
    cwd: string,
  ): Effect.Effect<WorkDomain, { readonly message: string }, FileSystem.FileSystem | Path.Path>;

  export interface Slice {
    readonly file: string;
    readonly number: string;
    readonly title: string;
    /** Optional work domain from the ticket's **Domain:** header, or null when omitted. */
    readonly domain: WorkDomain | null;
    readonly blockedBy: ReadonlyArray<string>;
    /** The verification names its **Checks:** line promised will prove it. */
    readonly checks: ReadonlyArray<string>;
    /** Its acceptance criteria, which the builder answers one by one. */
    readonly criteria: ReadonlyArray<string>;
    /** The benchmark plan its speed-up criterion is measured by, as benchmarkIn reads it. */
    readonly benchmark: string | null;
    readonly prerequisites: ReadonlyArray<Prerequisite>;
  }

  /** Another Run's Change a ticket needs merged first; change is null for that Run's default Change. */
  export interface Prerequisite {
    readonly run: string;
    readonly change: string | null;
  }

  /** The verification names a ticket's **Checks:** line promises. */
  export function checksIn(text: string): string[];

  /** The benchmark plan a ticket's **Benchmark:** line names, beside the ticket; null where it names none. */
  export function benchmarkIn(text: string): string | null;

  /** Where a ticket's benchmark plan is: in the plan's issues/, beside the ticket. */
  export function benchmarkFile(planDir: string, benchmark: string): string;

  /**
   * Why a ticket's benchmark plan is not one collie measure takes, naming the ticket and the
   * file; null where every ticket's is, or none names one.
   */
  export function benchmarkRefusalOf(
    planDir: string,
  ): Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path>;

  /**
   * A ticket's acceptance criteria: each checkbox item with its wrapped lines, under its
   * Acceptance criteria heading where it has one, and never under ## After merge. A nested
   * list and fenced code are not.
   */
  export function criteriaIn(text: string): string[];

  /** What only CI, a merge or a deploy can show: the items under a ticket's ## After merge. */
  export function afterMergeIn(text: string): string[];

  /** A plan's tickets in an order they can be built in, narrowed to one repository's Change. */
  export function orderedTickets(
    tickets: ReadonlyArray<{ readonly file: string; readonly text: string }>,
    repo?: string,
    change?: string,
  ): Slice[];

  /** The same reading, against a plan directory on disk. */
  export function orderedTicketsOf(
    planDir: string,
    repo?: string,
    change?: string,
  ): Effect.Effect<Slice[], never, FileSystem.FileSystem | Path.Path>;

  /** One Change of a plan: its repository, its name, and its tickets in plan order. */
  export interface PlanRepo {
    readonly path: string;
    /** Absent for the repository's default Change. */
    readonly change?: string;
    /** The key of the Change in the same repository this one is cut from. */
    readonly stacked?: string;
    readonly tickets: ReadonlyArray<string>;
  }

  /**
   * The branch a stacked Change run builds on and opens its merge request against, named
   * from its own branch; null where its own is not the one its Change is given.
   */
  export function stackedBranch(
    own: string,
    run: { readonly repo: string; readonly change?: string; readonly stacked: string },
  ): string | null;

  /** How a Change is named in waves, refusals and invocations: api, or api--schema. */
  export function changeKey(one: { readonly path: string; readonly change?: string | undefined }): string;

  /** Why this plan cannot be fanned out. The message is what the human is shown. */
  export interface PlanRefusal {
    readonly kind:
      | "cycle"
      | "missing-repo"
      | "missing-checkout"
      | "outside-root"
      | "unknown-blocker"
      | "duplicate-ticket"
      | "bad-change"
      | "bad-prerequisite"
      | "bad-domain"
      | "missing-domain";
    readonly message: string;
  }

  export interface PlanReposOptions {
    readonly requireDomain?: boolean;
  }

  export interface PlanRepos {
    readonly repos: ReadonlyArray<PlanRepo>;
    /** Change keys in the order their runs may start; each wave waits on the one before. */
    readonly waves: ReadonlyArray<ReadonlyArray<string>>;
    readonly refusal: PlanRefusal | null;
  }

  /** What a fan-out would do with a plan: its repositories, its waves, or its refusal. */
  export function readPlanRepos(
    tickets: ReadonlyArray<{ readonly file: string; readonly text: string }>,
    checkouts: ReadonlySet<string>,
    options?: PlanReposOptions,
  ): PlanRepos;

  /** The same reading, against a plan directory and the checkouts under a root. */
  export function planReposOf(
    planDir: string,
    root: string,
    options?: PlanReposOptions,
  ): Effect.Effect<PlanRepos, PlatformError, FileSystem.FileSystem | Path.Path>;

  /** Whether this plan is one repository and that repository is the run's own root. */
  export function isSingleRepo(plan: PlanRepos): boolean;

  /** This Run's checks as a human would type them, for a prompt to name them. */
  export function renderApproved(approved: ReadonlyArray<VerifySpec>): string;

  /** Text with every credential-shaped value replaced, before it is published. */
  export function redact(text: string): string;

  /** Recorded evidence for prompts, or repository commands and results for public text. */
  export function renderEvidence(got: {
    readonly verifications: ReadonlyArray<Verification>;
    readonly final: Snapshot;
    /** The latest \`final\` of these is named with its verdicts. */
    readonly measurements?: ReadonlyArray<Measurement>;
  }, audience?: "internal" | "public"): string;

  /** Where a reference a Run's Outputs give may point: its own directory, its checkout, and a planning Run's. */
  export function evidenceRoots(own: string, cwd: string, workSource: string): string[];

  /**
   * Every check this Run's journal holds, latest of each and its baseline, for a reviewer to
   * read; then each check left to CI, with its job's state where the Run has a merge request.
   */
  export function renderRecordedChecks(
    got: { readonly verifications: ReadonlyArray<Verification>; readonly final: Snapshot },
    leftToCi?: ReadonlyArray<{
      readonly name: string;
      readonly job: string;
      readonly state: string | null;
    }>,
  ): string;

  /**
   * Everything still missing before this Run may say it proved its kind of result, one
   * sentence each. Empty means the evidence is there. An Output is a claim whatever it
   * says; what decides a check is the journal, on the tree in front of it.
   */
  /** Whether this is one of the kinds of result a Run can be for. */
  export function isOutcome(value: string): value is Outcome;

  export function evidenceGapsOf(options: {
    readonly kind: Outcome;
    readonly evidence: CheckEvidence;
    readonly approved: ReadonlyArray<VerifySpec>;
    /** What each piece of work reported, by the name it was done under. */
    readonly outputs: Readonly<Record<string, unknown>>;
    /** Which of those are a reviewer's judgement rather than the implementer's claim. */
    readonly reviewed: ReadonlyArray<string>;
    /** The tree each of those reviewed. A \`performance\` verdict counts only from a review of the tree in front of it. */
    readonly reviewedOn?: Readonly<Record<string, Snapshot>>;
    /** The directories this Run owns, which a reference it gives has to point inside. */
    readonly roots: ReadonlyArray<string>;
    readonly tickets: ReadonlyArray<{
      readonly file: string;
      readonly checks: ReadonlyArray<string>;
    }>;
  }): ReadonlyArray<string>;
  /**
   * The gaps among those a verification on this tree could close: what a fix may be
   * handed. A reviewer's judgement and an Output's claim are not moved by running anything.
   */
  export function checkGapsOf(
    options: Parameters<typeof evidenceGapsOf>[0],
  ): ReadonlyArray<string>;
  /** The gaps among those a fresh review could close: what is worth paying a reviewer for. */
  export function reviewGapsOf(
    options: Parameters<typeof evidenceGapsOf>[0],
  ): ReadonlyArray<string>;
  /**
   * Whether the Run is done with no patch to deliver, which is an outcome and not a failure:
   * an investigation that says so, or a performance Run whose tree is its latest base tree again.
   */
  export function endsWithoutPatchOf(options: Parameters<typeof evidenceGapsOf>[0]): boolean;

  /**
   * A Check's proof on this tree: passed, failed, unstable, earlier (its latest record is on an
   * earlier tree and no failure there, so it owes a pass here), or never run; for a check left
   * to CI, waiting on its job or proved by it.
   */
  export interface CheckProof {
    readonly state: "passed" | "failed" | "unstable" | "earlier" | "never" | "waiting" | "proved";
    /** Every run of the Check's own command, oldest first. */
    readonly runs: ReadonlyArray<Verification>;
    /** The latest of them on this tree. */
    readonly last: Verification | undefined;
  }
  /** Whose records count, by name, for a Check whose command is not given. */
  export type Unmatched = "anyone" | "collie";
  export function checkProof(
    got: CheckEvidence & { readonly approved?: ReadonlyArray<VerifySpec> },
    name: string,
    unmatched?: Unmatched,
  ): CheckProof;
  /** The Checks a Run runs itself: all but those left to CI. */
  export function owedLocally<C extends { readonly name: string; readonly ci?: string }>(
    checks: ReadonlyArray<C>,
  ): ReadonlyArray<C>;

  /** The fingerprint of a tree too large to measure: two of them are not the same tree. */
  export const TOO_LARGE: "unstable:too-large";
  /** Whether two snapshots are the same bytes, whatever commit each was on. A tree too large to look at is never the same as another. */
  export function sameTree(
    one: { readonly fingerprint: string },
    other: { readonly fingerprint: string },
  ): boolean;

  /** A Run's checks read against its journal, for which tests failed and how each rerun went. */
  type FailedChecks = CheckEvidence & { readonly approved: ReadonlyArray<VerifySpec> };
  /** Each failed test of a check's latest run on this tree that has not been run again alone yet. */
  export function rerunsOwed(
    got: FailedChecks,
  ): Array<{ readonly check: string; readonly test: FailedTest }>;
  /** The checks whose latest run on this tree failed without naming its tests, or that have none of their command. */
  export function wholeRunsOwed(got: FailedChecks): string[];
  /** Of those, the ones with no recheck of their command on this tree yet. */
  export function recheckOwed(got: FailedChecks): string[];
  /** Each Flake on this tree, by the check it failed in: never a pass. */
  export function flakesOf(got: FailedChecks): Array<FailedTest & { readonly check: string }>;
  /** Each test still failing after its rerun that the base has not been asked about since. */
  export function baselinesOwed(
    got: FailedChecks,
  ): Array<{ readonly check: string; readonly test: FailedTest }>;
  /** Each still-failing test that also fails where the branch leaves the default branch, at that revision. */
  export function baseFailuresOf(
    got: FailedChecks,
  ): Array<FailedTest & { readonly check: string; readonly at: string }>;
  /** The checks settled without a pass: every test each failed on was a Flake or fails at the base too. */
  export function settledChecks(got: FailedChecks): string[];

  /** Where the work to be done was described. */
  export interface WorkSource {
    readonly kind: "plan-dir" | "linear" | "text" | "review" | "findings" | "followup" | "mr" | "branch" | "worktree";
    readonly value: string;
    readonly source: string;
    readonly label?: string;
  }

  /** What a work source turned out to be: a plan, a review, an issue, a follow-up, text. */
  export function classifyWorkSource(
    typed: string,
  ): Effect.Effect<WorkSource, unknown, FileSystem.FileSystem | Path.Path>;

  /** The JSON Schema for a prompt, and what the drawing does not say. */
  export interface Projection {
    readonly document: Schema.Json | null;
    readonly limits: ReadonlyArray<string>;
  }
  export function jsonSchemaFor(schema: Schema.Top): Projection;
}

declare module "*.md" {
  const text: string;
  export default text;
}
`;

let sdkInstalled = false;

// WARNING: `self` is the offering workflow even after a fork renames it.
export const itself = (workflow: string) => (workflow === "self" ? SELF : workflow);

export function declaredByModule(metadata: WorkflowMetadata | undefined) {
  const actions = Arr.map(metadata?.actions ?? [], (action) => ({
    id: action.id,
    title: action.title,
    workflow: itself(action.workflow),
    arguments: jsonSchemaFor(Schema.Struct(action.arguments)).document,
    kind: "action" as const,
    inputs: action.inputs ?? {},
    selects: action.selects,
    given: action.given,
    ships: action.ships,
    confirm: action.confirm,
    connections: action.connections,
    eligible: action.eligible,
  }));
  const followUps = Arr.map(metadata?.followUps ?? [], (offer) => ({
    id: offer.id,
    title: offer.title,
    workflow: itself(offer.workflow),
    arguments: null,
    kind: "follow-up" as const,
    entry: offer.entry,
    inputs: offer.inputs ?? {},
    selects: offer.selects,
    given: offer.given,
    ships: offer.ships,
    confirm: offer.confirm,
    connections: offer.connections,
    eligible: (facts: ActionFacts) =>
      (offer.when === "always" || (offer.when === "succeeded") === facts.succeeded) &&
      (offer.eligible?.(facts) ?? true),
  }));
  const returned: Array<Declared> = [...actions, ...followUps];
  return returned;
}

export function installSdk() {
  if (sdkInstalled) {
    return;
  }
  sdkInstalled = true;
  Bun.plugin({
    name: "collie-sdk",
    setup(build) {
      for (const [specifier, namespace] of sdkModules()) {
        // WARNING: spread so the values stay the binary's own; the loader takes a plain object.
        build.module(specifier, () => ({ exports: { ...namespace }, loader: "object" }));
      }
      for (const [specifier, reason] of REMOVED) {
        build.module(specifier, () => {
          throw new Error(reason);
        });
      }
    },
  });
}

// WARNING: importing runs the author's top-level code; nothing here is a sandbox.
export const loadEntry: (
  file: string,
  revision?: string,
) => Effect.Effect<WorkflowEntry, EntryError, FileSystem.FileSystem> = Effect.fn(
  "Engine.loadEntry",
)(function* (file: string, revision?: string) {
  // WARNING: Bun's module registry never invalidates; each read must be of a fresh staged copy.
  const staged = yield* stagedEntry(file, revision);
  return yield* readStagedEntry(file, staged);
});

export const readStagedEntry = Effect.fn("Engine.readStagedEntry")(function* (
  file: string,
  staged: { readonly file: string; readonly root: string },
) {
  installSdk();
  const loaded = yield* Effect.tryPromise({
    try: () => import(staged.file),
    catch: (cause) =>
      new EntryError({ file, message: pipe(String(cause), Str.replaceAll(staged.root, "")) }),
  });
  const read = readDefinition(loaded.default);
  if (read._tag === "Failure" || !isWritten(loaded.default)) {
    return yield* new EntryError({
      file,
      message:
        loaded.default === undefined
          ? "a workflow module exports its definition by default: export default defineWorkflow({ ... })"
          : `the default export is not a workflow definition: ${read._tag === "Failure" ? read.failure.message : ""}`,
    });
  }
  const entry = entryOf(definitionOf(loaded.default));
  const problems = checkEntry(entry);
  if (problems.length > 0) {
    return yield* new EntryError({ file, message: Arr.join(problems, "; ") });
  }
  return entry;
});

const IsSchema = Schema.declare(Schema.isSchema);

const DefinitionContract = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.declare((u) => Schema.isSchema(u) && "fields" in u)),
  output: Schema.optionalKey(IsSchema),
  error: Schema.optionalKey(IsSchema),
  layer: Schema.optionalKey(Schema.declare(Layer.isLayer)),
  run: Schema.declare(Predicate.isFunction),
});

const readDefinition = Schema.decodeUnknownResult(DefinitionContract, { errors: "all" });

const isWritten = (exported: unknown): exported is WrittenDefinition =>
  Schema.is(DefinitionContract)(exported);

export const entryOf: (definition: WorkflowDefinition) => WorkflowEntry = (definition) => {
  const {
    outcome,
    checkout,
    closes,
    heals,
    shipsOnStart,
    shipsOnStartUnless,
    slices,
    followUps,
    actions,
    connections,
    follows,
  } = definition;
  const path = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(definition.path), (present) =>
      Arr.map(present, (one) => one.meta),
    ),
  );
  const hints =
    definition.hints === undefined
      ? undefined
      : Rec.fromEntries(
          Arr.map(
            Rec.toEntries(definition.hints),
            ([name, hint]) => [name, strategyNamed(hint)] as const,
          ),
        );
  const declared = Rec.fromEntries(
    Arr.filter(
      Rec.toEntries({
        hints,
        outcome,
        checkout,
        closes,
        heals,
        shipsOnStart,
        shipsOnStartUnless,
        slices,
        releaseSet: definition.releaseSet,
        followUps,
        actions,
        path,
        connections,
        follows,
      }),
      ([, value]) => value !== undefined,
    ),
  );
  // WARNING: checkEntry refuses an input field that is not a schema before anything settles one.
  return {
    id: definition.id,
    title: definition.title,
    description: definition.description,
    input: definition.input.fields,
    metadata: declared,
    agents: definition.agents,
    make: (name) => registrationOf(definition, name),
  };
};

export const WorkflowHints = Context.Reference<Readonly<Record<string, InputStrategy>>>(
  "collie/WorkflowHints",
  { defaultValue: () => ({}) },
);

const readEnvelope = flow(
  Schema.decodeUnknownResult(Schema.Struct({ runId: Schema.String })),
  Result.getOrThrow,
);

export const entryCauses = new Map<string, "restarted" | "resumed">();

export const heldAtEntry = new Map<string, Deferred.Deferred<void>>();

export const releaseEntry = (runId: string) =>
  Effect.suspend(() => {
    const hold = heldAtEntry.get(runId);
    heldAtEntry.delete(runId);
    return hold === undefined ? Effect.succeed(false) : Deferred.succeed(hold, undefined);
  });

// WARNING: upstream resume gives no wake acknowledgment, so entries are observed here.
export const entriesOf = new WeakMap<HostWorkflow, Map<string, number>>();

export const waitForEntry = (workflow: HostWorkflow, runId: string, before: number) =>
  retryOnExecution(
    Effect.suspend(() =>
      (entriesOf.get(workflow)?.get(runId) ?? 0) > before
        ? Effect.succeed(true)
        : Effect.fail(false),
    ),
    WAKE_INTERVAL,
    { times: WAKE_TRIES },
  ).pipe(Effect.orElseSucceed(() => false));

const registrationOf: (definition: WorkflowDefinition, name: string) => Registration = (
  definition,
  name,
) => {
  // WARNING: every workflow is executed with this envelope, and its input is the definition's own struct, whose fields checkEntry has held to be schemas.
  const payload = Schema.Struct({ runId: Schema.String, input: definition.input }) as HostPayload;
  const error: HostCodec =
    definition.error === undefined
      ? WorkflowError
      : Schema.Union([WorkflowError, definition.error]);
  const workflow: HostWorkflow = Workflow.make(name, {
    payload,
    idempotencyKey: (envelope) => readEnvelope(envelope).runId,
    success: definition.output,
    error,
  });
  const entries = new Map<string, number>();
  entriesOf.set(workflow, entries);
  const path =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(definition.path), (present_) =>
        Arr.map(present_, (one) => one.meta),
      ),
    ) ?? [];
  const enter = (envelope: Schema.Schema.Type<HostPayload>) => {
    // WARNING: the envelope decoded against the definition's own input struct.
    const input = envelope.input as never;
    const run = Run.of({ id: readEnvelope(envelope).runId, workflow: definition.id });
    const before = entries.get(run.id) ?? 0;
    entries.set(run.id, before + 1);
    // WARNING: a first entry by this host into work an earlier host entered resumes it; it restarts only where none did.
    const cause = entryCauses.get(run.id) ?? (before === 0 ? "restarted" : null);
    entryCauses.delete(run.id);
    const entered = Effect.gen(function* () {
      const host = yield* Host;
      yield* host.step(run.id, { kind: "entry", cause });
      if (path.length > 0) {
        yield* Activity.make({
          name: "path",
          execute: host.step(run.id, { kind: "forecast", steps: path }),
        });
      }
    });
    return entered.pipe(
      Effect.andThen(
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded author error schemas are erased; the workflow's codec retains their actual values.
        definition.run({ input }),
      ),
      Effect.provideService(Run, run),
      Effect.provideService(WorkflowAgents, definition.agents),
      Effect.provideService(WorkflowHints, definition.hints ?? {}),
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          ? suspended(run.id)
          : ended(run.id, exitStatus(exit, definition.id, workflow.successSchema, error)),
      ),
    );
  };
  const body = workflow.toLayer((envelope) => {
    const hold = heldAtEntry.get(readEnvelope(envelope).runId);
    return hold === undefined
      ? // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded author error schemas are erased; the workflow's codec retains their actual values.
        enter(envelope)
      : // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The same erased author error, entered once the hold is released.
        Deferred.await(hold).pipe(Effect.andThen(Effect.suspend(() => enter(envelope))));
  });
  const layer = definition.layer === undefined ? body : body.pipe(Layer.provide(definition.layer));
  return { workflow, layer };
};

// WARNING: every wait, park and question suspends here; an interrupt that is no suspension is a host going down.
export const suspended = (runId: string) =>
  Effect.gen(function* () {
    const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance);
    const agents = yield* Effect.serviceOption(Agents);
    if (Option.isSome(instance) && instance.value.suspended && Option.isSome(agents)) {
      yield* agents.value.closeAccepted(runId, true);
    }
  });

export const TERMINAL = "terminal.json";

export const ended = (runId: string, status: typeof RunStatus.Type) =>
  Effect.gen(function* () {
    if (status.status === "complete" || status.status === "failed") {
      // WARNING: the host runs every Run with its records; a module's own Layer cannot ask for them.
      const records = yield* Effect.serviceOption(RunRecords);
      if (Option.isNone(records)) {
        return yield* Effect.die(`${runId} ended with no records to keep it`);
      }
      const host = yield* Effect.serviceOption(Host);
      if (Option.isSome(host)) {
        yield* findingsWithStatus(runDir(host.value.dir, runId)).pipe(
          Effect.flatMap((findings) => projectFindings(runId, findings)),
          Effect.provideService(RunRecords, records.value),
        );
      }
      yield* records.value.put(runId, TERMINAL, asJsonText(status));
      // WARNING: requests its agents made after their last delivery are read nowhere else.
      const agents = yield* Effect.serviceOption(Agents);
      if (Option.isSome(agents)) {
        const store = yield* Effect.serviceOption(Store);
        const row = Option.isSome(store)
          ? yield* store.value.run(runId).pipe(Effect.orElseSucceed(() => null))
          : null;
        const placing = Option.getOrUndefined(decodePlacing(row?.placing ?? ""));
        yield* agents.value.account(runId, placing?.heals !== undefined);
      }
    }
    const oversight = yield* Effect.serviceOption(Oversight);
    if (Option.isSome(oversight)) {
      yield* oversight.value.finish(runId);
    }
    yield* told(runId, status);
  });

export const told = (runId: string, status: typeof RunStatus.Type) =>
  Effect.serviceOption(Notifier).pipe(
    Effect.flatMap((found) => {
      if (Option.isNone(found)) {
        return Effect.void;
      }
      if (status.status === "complete") {
        return found.value.notify(
          runId,
          "run-done",
          isText(status.value) ? status.value : asJsonText(status.value),
        );
      }
      if (status.status !== "failed") {
        return Effect.void;
      }
      return found.value.notify(runId, "run-failed", status.reason);
    }),
  );

// WARNING: the cache is imported as code, so it is used only where nobody else can write.
const entriesRoot = Effect.fn("Engine.entriesRoot")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const cache = Bun.env.XDG_CACHE_HOME || `${Bun.env.HOME ?? Bun.env.TMPDIR ?? "/tmp"}/.cache`;
  const entries = `${cache}/collie/entries`;
  yield* fs.makeDirectory(entries, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
  const info = yield* fs.stat(entries).pipe(Effect.option);
  const mine =
    Option.isSome(info) &&
    Option.getOrNull(info.value.uid) === (process.getuid?.() ?? null) &&
    (info.value.mode & 0o022) === 0;
  if (!mine) {
    return yield* new EntryError({
      file,
      message: `${entries} is writable by others or is not yours, so nothing is read from it: remove it, or make it yours with \`chmod 700\``,
    });
  }
  return entries;
});

// WARNING: stage under a temp name, then rename, so no process imports a copy another is still writing.
const stagedEntry = Effect.fn("Engine.stagedEntry")(function* (file: string, revision?: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* entriesRoot(file);
  const dir = directoryOf(file);
  const name = `${Bun.hash(dir).toString(16)}-${revision ?? (yield* revisionOf(dir))}`;
  const root = `${entries}/generations/${name}`;
  const staged = { root, file: `${root}${file}` };
  if (yield* fs.exists(staged.file).pipe(Effect.orElseSucceed(() => false))) {
    // WARNING: an entry's age is its last use, which cleanup removes entries by.
    const now = DateTime.toDateUtc(yield* DateTime.now);
    yield* fs.utimes(root, now, now).pipe(Effect.ignore);
    return staged;
  }
  const draft = `${name}.${yield* Random.nextInt}`;
  yield* stageGeneration({ dir: entries, name: draft, entry: file }).pipe(
    Effect.provide(Path.layer),
  );
  const drafted = `${entries}/generations/${draft}`;
  yield* fs
    .rename(drafted, root)
    .pipe(Effect.catch(() => fs.remove(drafted, { recursive: true }).pipe(Effect.ignore)));
  return staged;
});

const unstaged = (name: string) =>
  name === "node_modules" || pipe(name, Str.startsWith(CHECK_PROJECT));

const CHECK_PROJECT = ".collie-check";

const sourcesIn = Effect.fn("Engine.sourcesIn")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const names: Array<string> = [];
  const top = yield* fs.readDirectory(dir).pipe(
    Effect.orElseSucceed(() => {
      const returned: Array<string> = [];
      return returned;
    }),
  );
  for (const name of top) {
    if (unstaged(name)) {
      continue;
    }
    names.push(name);
    const info = yield* fs.stat(`${dir}/${name}`).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") {
      continue;
    }
    const link = yield* fs.readLink(`${dir}/${name}`).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (link) {
      continue;
    }
    const below = yield* fs.readDirectory(`${dir}/${name}`, { recursive: true }).pipe(
      Effect.orElseSucceed(() => {
        const returned: Array<string> = [];
        return returned;
      }),
    );
    names.push(...Arr.map(below, (one) => `${name}/${one}`));
  }
  return names;
});

export const revisionOf: (dir: string) => Effect.Effect<string, never, FileSystem.FileSystem> =
  Effect.fn("Engine.revisionOf")(function* (dir: string) {
    return (yield* sourceTree(dir)).revision;
  });

export const sourceTree = Effect.fn("Engine.sourceTree")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = new Map<string, string>();
  const contentOf = (file: string) => {
    const cached = contents.get(file);
    return cached !== undefined
      ? Effect.succeed(cached)
      : fs.readFileString(file).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.map((content) => {
            contents.set(file, content);
            return content;
          }),
        );
  };
  // WARNING: an installed dependency counts by names alone; reading the whole toolchain costs more than a start.
  const installed = yield* fs.readDirectory(`${dir}/node_modules`, { recursive: true }).pipe(
    Effect.orElseSucceed(() => {
      const returned: Array<string> = [];
      return returned;
    }),
  );
  let read = Arr.join(
    Arr.map(installed.sort(), (name) => `node_modules/${name}\n`),
    "",
  );
  const names = (yield* sourcesIn(dir)).sort();
  for (const name of names) {
    // WARNING: a directory reads as nothing; its contents are listed under their own names.
    const content = yield* contentOf(`${dir}/${name}`);
    read += `${name}:${Bun.hash(content).toString(16)}\n`;
  }
  const outside = yield* outsideOf(dir, contentOf, names);
  for (const file of outside) {
    const content = yield* contentOf(file);
    read += `${file}:${Bun.hash(content).toString(16)}\n`;
  }
  return { names, outside, revision: Bun.hash(read).toString(16) };
});

const outsideOf = Effect.fn("Engine.outsideOf")(function* (
  dir: string,
  contentOf?: (file: string) => Effect.Effect<string>,
  names?: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const pending = Arr.map(names ?? (yield* sourcesIn(dir)), (name) => `${dir}/${name}`);
  const outside = new Set<string>();
  const looked = new Set<string>();
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    for (let at = parentOf(file); !looked.has(at); at = parentOf(at)) {
      looked.add(at);
      if (at === dir || pipe(at, Str.startsWith(`${dir}/`))) {
        continue;
      }
      const manifest = `${at}/package.json`;
      if (yield* fs.exists(manifest).pipe(Effect.orElseSucceed(() => false))) {
        outside.add(manifest);
      }
    }
    const loader = loaderOf(file);
    if (loader === null) {
      continue;
    }
    const text = yield* (
      contentOf?.(file) ?? fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
    );
    for (const target of importedBy(file, text, loader)) {
      if (pipe(target, Str.startsWith(`${dir}/`)) || outside.has(target)) {
        continue;
      }
      outside.add(target);
      pending.push(target);
    }
  }
  return [...outside].sort();
});

const scanners = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "js" }),
};

// WARNING: unparseable code imports nothing; an installed package is linked, never copied.
const importedBy = (file: string, text: string, loader: "ts" | "tsx" | "js") => {
  let imports: ReadonlyArray<{ readonly path: string }>;
  try {
    imports = scanners[loader].scanImports(text);
  } catch {
    return [];
  }
  return Arr.flatMap(imports, (one) => {
    if (!pipe(one.path, Str.startsWith(".")) && !pipe(one.path, Str.startsWith("#"))) {
      return [];
    }
    try {
      const target = Bun.resolveSync(one.path, directoryOf(file));
      return pipe(target, Str.includes("/node_modules/")) ? [] : [target];
    } catch {
      return [];
    }
  });
};

// WARNING: Bun's registry never invalidates, so each generation is a copy at fresh paths; a host wipes them on start.
export const stageGeneration: (options: {
  readonly dir: string;
  readonly name: string;
  readonly entry: string;
}) => Effect.Effect<string, EntryError, FileSystem.FileSystem | Path.Path> = Effect.fn(
  "Engine.stageGeneration",
)((options) => stageFiles(options));

export const stageFiles = Effect.fn("Engine.stageFiles")(function* (
  options: { readonly dir: string; readonly name: string; readonly entry: string },
  sources?: { readonly names: ReadonlyArray<string>; readonly outside: ReadonlyArray<string> },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const from = directoryOf(options.entry);
  const outside = sources?.outside ?? (yield* outsideOf(from));
  const staged = (file: string) => path.join(options.dir, "generations", options.name, file);
  const failed = (cause: unknown) =>
    new EntryError({ file: options.entry, message: String(cause) });
  yield* fs.makeDirectory(staged(from), { recursive: true }).pipe(Effect.mapError(failed));
  const names =
    (sources === undefined
      ? undefined
      : Arr.filter(sources.names, (name) => !pipe(name, Str.includes("/")))) ??
    (yield* fs.readDirectory(from).pipe(Effect.mapError(failed)));
  for (const name of names) {
    if (unstaged(name)) {
      continue;
    }
    yield* fs
      .copy(path.join(from, name), staged(path.join(from, name)), { overwrite: true })
      .pipe(Effect.mapError(failed));
  }
  for (const file of outside) {
    yield* fs
      .makeDirectory(path.dirname(staged(file)), { recursive: true })
      .pipe(Effect.andThen(fs.copyFile(file, staged(file))), Effect.mapError(failed));
  }
  const looked = new Set<string>();
  for (const start of [from, ...Arr.map(outside, (file) => path.dirname(file))]) {
    for (let at = start; !looked.has(at); at = path.dirname(at)) {
      looked.add(at);
    }
  }
  for (const at of looked) {
    const installed = path.join(at, "node_modules");
    const link = path.join(staged(at), "node_modules");
    if (!(yield* fs.exists(installed).pipe(Effect.orElseSucceed(() => false)))) {
      continue;
    }
    if (yield* fs.exists(link).pipe(Effect.orElseSucceed(() => false))) {
      continue;
    }
    yield* fs
      .makeDirectory(staged(at), { recursive: true })
      .pipe(Effect.andThen(fs.symlink(installed, link)), Effect.mapError(failed));
  }
  return staged(options.entry);
});

const loaderOf: (name: string) => "ts" | "tsx" | "js" | null = (name) => {
  if (/\.(ts|mts|cts)$/.test(name)) {
    return "ts";
  }
  if (pipe(name, Str.endsWith(".tsx"))) {
    return "tsx";
  }
  return /\.(js|mjs|cjs|jsx)$/.test(name) ? "js" : null;
};

export const directoryOf = (file: string) =>
  pipe(
    file,
    Str.slice(
      0,
      Option.getOrElse(pipe(file, Str.lastIndexOf("/")), () => -1),
    ),
  );

const parentOf = (at: string) =>
  pipe(
    at,
    Str.slice(
      0,
      Math.max(
        Option.getOrElse(pipe(at, Str.lastIndexOf("/")), () => -1),
        1,
      ),
    ),
  );

export const clearGenerations: (
  dir: string,
) => Effect.Effect<void, never, FileSystem.FileSystem> = (dir) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.remove(`${dir}/generations`, { recursive: true, force: true })),
    Effect.ignore({ log: "Warn" }),
  );

export const runDir: (dir: string, runId: string) => string = (dir, runId) =>
  `${dir}/runs/${runId}`;

// WARNING: a failure carries its module file, since a missing service shows only when the body asks for it.
export const RunStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["pending", "suspended"]) }),
  Schema.Struct({ status: Schema.Literal("ended"), at: Schema.String }),
  Schema.Struct({ status: Schema.Literal("complete"), value: Schema.Json }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    reason: Schema.String,
    entry: Schema.String,
    error: Schema.optionalKey(Schema.Json),
  }),
]);

export const terminalStatus: (status: typeof RunStatus.Type) => boolean = (status) =>
  status.status === "complete" || status.status === "failed" || status.status === "ended";

export const pollStatus: (
  result: Option.Option<Workflow.Result<unknown, unknown>>,
  entry: string,
  success?: Schema.Codec<unknown, unknown, never, never>,
  error?: Schema.Codec<unknown, unknown, never, never>,
) => typeof RunStatus.Type = (result, entry, success?, error?) => {
  if (Option.isNone(result)) {
    return { status: "pending" };
  }
  const value = result.value;
  if (value._tag === "Suspended") {
    return { status: "suspended" };
  }
  return exitStatus(value.exit, entry, success, error);
};

const exitStatus: (
  exit: Exit.Exit<unknown, unknown>,
  entry: string,
  success?: Schema.Codec<unknown, unknown, never, never>,
  error?: Schema.Codec<unknown, unknown, never, never>,
) => typeof RunStatus.Type = (exit, entry, success?, error?) => {
  if (Exit.isSuccess(exit)) {
    const result = exit.value;
    const encoded =
      success === undefined
        ? Option.none()
        : Schema.encodeUnknownOption(Schema.toCodecJson(success))(result);
    if (Option.isSome(encoded) && isJson(encoded.value)) {
      return { status: "complete", value: encoded.value };
    }
    return { status: "complete", value: isJson(result) ? result : Formatter.format(result) };
  }
  // WARNING: a workflow's own failure is in the words its schema writes.
  const failure = Cause.findErrorOption(exit.cause);
  const written =
    error === undefined || Option.isNone(failure) || isWorkflowError(failure.value)
      ? Option.none()
      : Schema.encodeUnknownOption(Schema.toCodecJson(error))(failure.value);
  if (Option.isSome(written) && isJson(written.value)) {
    return { status: "failed", reason: asJsonText(written.value), entry, error: written.value };
  }
  return { status: "failed", reason: reasonOf(exit.cause), entry };
};

export const isJson = Schema.is(Schema.Json);

export const isWorkflowError = Schema.is(WorkflowError);

const reasonOf: (cause: Cause.Cause<unknown>) => string = (cause) => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure) && isWorkflowError(failure.value)) {
    return failure.value.reason;
  }
  const [reason] = Str.split(Cause.pretty(cause), "\n");
  return reason;
};

export const isText = Schema.is(Schema.String);

export const asJsonText = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Json)),
  Result.getOrThrow,
);

export const Placed = Schema.Struct({
  cwd: Schema.String,
  branch: Schema.NullOr(Schema.String),
  workspace: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(WorktreeRecordSchema),
});

export type Placed = typeof Placed.Type;

const PlacedJson = Schema.fromJsonString(Placed);

export const decodePlaced = Schema.decodeUnknownOption(PlacedJson);

export const encodePlaced = flow(Schema.encodeResult(PlacedJson), Result.getOrThrow);

export const Cut = Schema.Struct({
  placed: Placed,
  opened: Schema.NullOr(Schema.Struct({ id: Schema.String, label: Schema.NullOr(Schema.String) })),
});

export type Cut = typeof Cut.Type;

export const Placing = Schema.Struct({
  invoked: Schema.optionalKey(Schema.String),
  direct: Schema.optionalKey(Schema.String),
  selection: Schema.optionalKey(Selection),
  requestedBy: Schema.optional(RequestedBy),
  heals: Schema.optionalKey(Schema.String),
  started: Schema.optional(StartedSchema),
  branchBase: Schema.optional(Schema.String),
  closes: Schema.optional(Schema.Literal("reported")),
  from: Schema.String,
  taskLabel: Schema.NullOr(Schema.String),
  root: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspace: Schema.optionalKey(Schema.NullOr(Schema.String)),
  checkout: Schema.optionalKey(Schema.NullOr(Cut)),
  continues: Schema.optionalKey(ConsumedCard),
});

export type Placing = typeof Placing.Type;

export const PlacingJson = Schema.fromJsonString(Placing);

export const decodePlacing = Schema.decodeUnknownOption(PlacingJson);

export const encodePlacing = flow(Schema.encodeResult(PlacingJson), Result.getOrThrow);

export const WAKE_INTERVAL = "250 millis";

export const WAKE_TRIES = 8;

const encodeCheckProject = flow(
  Schema.encodeResult(
    Schema.fromJsonString(
      Schema.Struct({ extends: Schema.String, files: Schema.Array(Schema.String) }),
    ),
  ),
  Result.getOrThrow,
);

const TOOLCHAIN_FILES = {
  "package.json": `{
  "name": "collie-workflows",
  "private": true,
  "type": "module",
  "dependencies": { "effect": "${TOOLCHAIN.effect}" },
  "devDependencies": { "typescript": "${TOOLCHAIN.typescript}" }
}
`,
  "tsconfig.json": `{
  "compilerOptions": {
    "lib": ["ESNext"],
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "allowImportingTsExtensions": true,
    "types": [],
    "paths": { "collie": ["./collie.d.ts"] }
  }
}
`,
} as const;

const SDK_FILE = "collie.d.ts";

// WARNING: a registry can hold the installer open indefinitely.
const INSTALL_DEADLINE = "15 seconds";

export const TOOLCHAIN_NAMES: ReadonlyArray<string> = [
  ...Struct.keys(TOOLCHAIN_FILES),
  SDK_FILE,
  "bun.lock",
  "node_modules",
];

const JsonObject = Schema.Record(Schema.String, Schema.Json);

export const isJsonObject = Schema.is(JsonObject);

const readJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObject));

const writeJsonObject = flow(
  Schema.encodeResult(Schema.fromJsonString(JsonObject, { space: 2 })),
  Result.getOrThrow,
);

const objectIn: (value: Schema.Json | undefined) => Readonly<Record<string, Schema.Json>> = (
  value,
) => (isJsonObject(value) ? value : {});

const mergedPackage = (pkg: Readonly<Record<string, Schema.Json>>) => {
  const dependencies = objectIn(pkg.dependencies);
  const devDependencies = objectIn(pkg.devDependencies);
  return {
    ...pkg,
    dependencies: { ...dependencies, effect: TOOLCHAIN.effect },
    devDependencies:
      "typescript" in dependencies
        ? devDependencies
        : { typescript: TOOLCHAIN.typescript, ...devDependencies },
  };
};

const mergedCompiler = (dir: string, tsconfig: Readonly<Record<string, Schema.Json>>) => {
  const options = objectIn(tsconfig.compilerOptions);
  const paths = objectIn(options.paths);
  const declarations = isText(options.baseUrl) ? `${dir}/collie.d.ts` : "./collie.d.ts";
  return {
    ...tsconfig,
    compilerOptions: { ...options, paths: { collie: [declarations], ...paths } },
  };
};

export const provisionToolchain: (
  dir: string,
) => Effect.Effect<
  void,
  ToolchainError,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fn("Engine.provisionToolchain")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const unavailable = (message: string) =>
    new ToolchainError({ code: "toolchain_unavailable", message });
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
  yield* fs.writeFileString(`${dir}/${SDK_FILE}`, SDK_DECLARATIONS).pipe(Effect.orDie);
  const unmerged: Array<string> = [];
  for (const [name, merge] of [
    ["package.json", mergedPackage],
    ["tsconfig.json", (read: Readonly<Record<string, Schema.Json>>) => mergedCompiler(dir, read)],
  ] as const) {
    const path = `${dir}/${name}`;
    const existing = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(existing)) {
      yield* fs.writeFileString(path, TOOLCHAIN_FILES[name]).pipe(Effect.orDie);
      continue;
    }
    const read = readJsonObject(existing.value);
    if (Option.isNone(read)) {
      unmerged.push(name);
      continue;
    }
    const merged = `${writeJsonObject(merge(read.value))}\n`;
    if (merged !== existing.value) {
      yield* fs.writeFileString(path, merged).pipe(Effect.orDie);
    }
  }
  const installed = yield* runBun(dir, ["install", "--prefer-offline"]).pipe(
    Effect.timeout(INSTALL_DEADLINE),
    Effect.mapError((cause) =>
      unavailable(`cannot install the workflow toolchain in ${dir}: ${String(cause)}`),
    ),
  );
  if (installed.code !== 0) {
    return yield* unavailable(
      `cannot install the workflow toolchain in ${dir}: ${installed.output}`,
    );
  }
  if (unmerged.length > 0) {
    return yield* unavailable(
      `${Arr.join(unmerged, " and ")} in ${dir} is not plain JSON, so nothing was merged into it: add "effect" and "typescript" to package.json and map "collie" to ./collie.d.ts under compilerOptions.paths`,
    );
  }
  const compiler = yield* fs
    .exists(`${dir}/node_modules/typescript/lib/tsc.js`)
    .pipe(Effect.mapError((cause) => unavailable(String(cause))));
  const effect = yield* fs
    .readFileString(`${dir}/node_modules/effect/package.json`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(InstalledPackage)), Effect.option);
  if (!compiler || Option.isNone(effect) || effect.value.version !== TOOLCHAIN.effect) {
    return yield* unavailable(
      `cannot provision the workflow toolchain in ${dir}: Bun's install settings did not install TypeScript and Effect ${TOOLCHAIN.effect}`,
    );
  }
});

const InstalledPackage = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

export const refreshToolchain = Effect.fn("Engine.refreshToolchain")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const installed = yield* fs
    .readFileString(`${dir}/node_modules/effect/package.json`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(InstalledPackage)), Effect.option);
  if (Option.isSome(installed) && installed.value.version !== TOOLCHAIN.effect) {
    yield* provisionToolchain(dir);
  }
});

const DIAGNOSTIC = /\(\d+,\d+\): error /;

const importersOf = (lines: ReadonlyArray<string>) => {
  const importers = new Map<string, Set<string>>();
  let file: string | null = null;
  for (const line of lines) {
    if (line === "" || DIAGNOSTIC.test(line)) {
      continue;
    }
    if (!Str.startsWith(" ")(line)) {
      file = line;
      continue;
    }
    const importer = /^\s+Imported via .* from file '([^']+)'/.exec(line)?.[1];
    if (file !== null && importer !== undefined) {
      importers.set(file, (importers.get(file) ?? new Set()).add(importer));
    }
  }
  return importers;
};

// WARNING: --explainFiles lists each file followed by indented reasons; what is left is what tsc said.
const tscSaid = (lines: ReadonlyArray<string>) =>
  Arr.filter(
    lines,
    (line, at) => !Str.startsWith(" ")(line) && !Str.startsWith(" ")(lines[at + 1] ?? ""),
  );

const reachingEntries = (
  file: string,
  entries: ReadonlySet<string>,
  importers: ReadonlyMap<string, ReadonlySet<string>>,
) => {
  const seen = new Set([file]);
  const queue = [file];
  const reached = new Set<string>();
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    if (entries.has(at)) {
      reached.add(at);
    }
    for (const next of importers.get(at) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return reached;
};

export const typecheckEntries: (options: {
  readonly dir: string;
  readonly files: ReadonlyArray<string>;
}) => Effect.Effect<
  ReadonlyMap<string, ReadonlyArray<string>>,
  ToolchainError,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fn("Engine.typecheckEntries")(function* (options: {
  readonly dir: string;
  readonly files: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const compiler = `${options.dir}/node_modules/typescript/lib/tsc.js`;
  if (!(yield* fs.exists(compiler).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new ToolchainError({
      code: "toolchain_unavailable",
      message: `no typechecker in ${options.dir}; provision it while you have a network`,
    });
  }
  const project = `${options.dir}/${CHECK_PROJECT}-${Bun.hash(Arr.join(options.files, "\n")).toString(16)}.json`;
  yield* fs
    .writeFileString(
      project,
      encodeCheckProject({ extends: "./tsconfig.json", files: [...options.files] }),
    )
    .pipe(Effect.orDie);
  const unavailable = (message: string) =>
    new ToolchainError({ code: "toolchain_unavailable", message });
  const ran = yield* runBun(options.dir, [
    "run",
    compiler,
    "--pretty",
    "false",
    "--explainFiles",
    "-p",
    project,
  ]).pipe(Effect.mapError(unavailable), Effect.ensuring(fs.remove(project).pipe(Effect.ignore)));
  const found = new Map(Arr.map(options.files, (file) => [file, Array<string>()] as const));
  if (ran.code === 0) {
    return found;
  }
  const lines = Str.split(ran.output, "\n");
  const diagnostics = Arr.filter(lines, (line) => DIAGNOSTIC.test(line));
  if (diagnostics.length === 0) {
    return yield* unavailable(
      `the typechecker exited ${ran.code} without checking: ${Str.trim(Arr.join(tscSaid(lines), "\n"))}`,
    );
  }
  // WARNING: tsc names files relative to the project's directory, so entries are matched by that name.
  const named = new Map(
    Arr.map(options.files, (file) => [
      pipe(file, Str.startsWith(`${options.dir}/`))
        ? pipe(file, Str.slice(options.dir.length + 1))
        : file,
      file,
    ]),
  );
  const importers = importersOf(lines);
  for (const line of diagnostics) {
    const reached = reachingEntries(
      pipe(line, Str.takeLeft(Option.getOrElse(Str.search(line, DIAGNOSTIC), () => 0))),
      new Set(named.keys()),
      importers,
    );
    // WARNING: a diagnostic no entry is seen to reach goes to every entry, so none is hidden.
    const owners =
      reached.size === 0 ? options.files : Arr.map([...reached], (one) => named.get(one)!);
    for (const owner of owners) {
      found.get(owner)?.push(line);
    }
  }
  return found;
});

export const typecheckEntry = (options: { readonly dir: string; readonly file: string }) =>
  Effect.map(
    typecheckEntries({ dir: options.dir, files: [options.file] }),
    (found) => found.get(options.file) ?? [],
  );

const runBun: (
  cwd: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<
  { readonly code: number; readonly output: string },
  string,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = (cwd, args) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bun-" });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, args, {
        cwd,
        env: { BUN_BE_BUN: "1", PATH: "/usr/bin:/bin", TMPDIR: tmp },
        extendEnv: true,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const output = yield* collect(child.stdout).pipe(
      Effect.zipWith(collect(child.stderr), (out, err) => out + err),
    );
    return { code: Number(yield* child.exitCode), output };
  }).pipe(Effect.scoped, Effect.mapError(String));

const collect = (stream: Stream.Stream<Uint8Array, PlatformError>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => {
        return "";
      },
      (all, chunk) => all + chunk,
    ),
  );
