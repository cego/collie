import { Herdr, HerdrError } from "../../src/herdr";
import { isString } from "../../src/schema";
import { hostRecords, hostRunRecords, launchesAt, overHost, sharedMoves } from "./records";

// WARNING: Every scenario runs as shipped and under unrelated ids; the same assertions must hold both times.
import * as Arr from "effect/Array";
import { RunRecords } from "../../src/run-records";
import { FEATURES_FILE, recordFeatures } from "../../src/run-features";
import { nowIso } from "../../src/time";
import { writeProject } from "../../src/project";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Rec from "effect/Record";
import * as Struct from "effect/Struct";
import type { ChildProcessSpawner } from "effect/process";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { hostname } from "node:os";
import type { Context, Duration } from "effect";
import {
  Clock,
  Config,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Order,
  Path,
  Result,
  Schedule,
  Schema,
  Scope,
  flow,
} from "effect";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import * as SqlClient from "effect/sql/SqlClient";
import { Rig } from "./recorder";
import { exec } from "./command";
import { fastForward, runEffect as runShared } from "./effect";
import { migrationSteps, problem as migrationProblem } from "./migration-order.fixture";
import * as Migrator from "effect/sql/Migrator";
import { FakeBin } from "./bin";
import {
  FORGE_HOST,
  PROJECT,
  forgeOnPath as modelOnPath,
  inProcessForgeSpawner,
  serveForges,
} from "./forge";
import type { FakeJob, FakeComment, FakeMr, ForgeModel } from "./forge";
import { platformLayer } from "../../src/platform";
import type { PlatformServices } from "../../src/platform";
import { readLanding, takeOver, writeLanding } from "../../src/landing";
import { shell } from "../../src/mr";
import { forgeHttpLayer } from "../../src/forge/http";
import type { ForgeHttp } from "../../src/forge/http";
import { buildBoard } from "../../src/board";
import { RecordedSolution, mrLabel, mrTarget } from "../../src/board-model";
import type { FlowLane, MrForge } from "../../src/board-model";
import { CONFLICTS } from "../../src/review-wait";
import { laneFor } from "../../src/flow-read";
import type { RunState } from "../../src/runs";
import { harnessOf, registeredAt, runFacts } from "./records";
import { readReplies } from "../../src/replies";
import { disputesIn } from "../../src/proactive";
import { AwaitingJson, awaitingLine } from "../../src/awaiting";
import { installFakeSkills } from "./defs";
import { Agents, agentsLayer } from "../../src/agents";
import type { AgentHost } from "../../src/agents";
import { agentName } from "../../src/naming";
import { Children, Host, Run, WorkflowError, evidenceGapsOf } from "../../src/sdk";
import type { ActionFacts, ChildAsk, Claimed, Issue } from "../../src/sdk";
import { appendStepLine, readStepLines } from "../../src/steps";
import { pauseBefore } from "../../src/step-steering";
import { stringifyJson } from "../../src/json";
import { measuresOf } from "../../src/outcomes";
import { redact } from "../../src/redact";
import { leaksIn } from "../../src/public-text";
import { slackApi } from "../../src/slack";
import { botLeftOver, fakeSlack, signedInToSlack } from "./slack";
import leakingReview from "../fixtures/public-text/mr-522-note-1839712.md" with { type: "text" };
import selfImprove from "../../workflows/self-improve.workflow";
import { invocationFor } from "../../workflows/staging";
import { keysIn, markerOf, sortOut } from "../../workflows/retrospective";
import type { Finding, Improvement } from "../../workflows/retrospective";
import type { RunStatus } from "../../src/engine";
import {
  AWAITING,
  HOLD,
  STOP,
  PARKED,
  PARK_CAUSE,
  Registry,
  answerDecision,
  checkoutRefusedFile,
  declaredByModule,
  evidenceDir,
  foundationLayer,
  keepTarget,
  loadEntry,
  pollStatus,
  registryLayer,
  runDir,
} from "../../src/engine";
import { declaredBy } from "../../src/discovery";
import { readMeasurements } from "../../src/measurement";
import type { BenchmarkPlan, Measurement } from "../../src/measurement-model";
import { MERGE_REQUEST } from "../../src/oversight";
import { NOTHING_TO_LAND } from "../../src/standing";
import { VerifySpecSchema } from "../../src/verify-spec";
import { findingsIn } from "../../src/output";
import { collect, fingerprint, readVerifications } from "../../src/verify";
import { inputsFor, offersFrom } from "../../src/offers";
import { migrations, Store } from "../../src/store";
import { readStageProof } from "../../src/shipping";
import type { ShippingGo } from "../../src/shipping";
import { hostDatabase, recordsAt } from "../../src/records";
import { Artefacts } from "../../src/artefacts";
import type { Records } from "../../src/records";
import { registerAgent, scopeFor } from "../../src/registry";
import type { Registered } from "../../src/registry";
import { deliveriesOf, SENT_STATES } from "../../src/steering";
import { fixtures, until } from "./host";
import { BUILD } from "../../src/host";
import { readMetrics } from "../../src/metrics";
import { PARK_CAUSES, ParkCause } from "../../src/park-cause";
import { recheckPark } from "../../src/park-recheck";
import { GOLDEN, matchGolden } from "../../tools/prompt-golden";

const ROOT = new URL("../../", import.meta.url).pathname;

const UNRELATED = {
  plan: "chart-the-work",
  implement: "lay-the-bricks",
  review: "second-look",
  architecture: "survey-the-ground",
  renovate: "keep-current",
  release: "ship-it",
  investigate: "find-the-cause",
  general: "odd-job",
  "self-improve": "look-back",
  stage: "try-it-out",
  "tune-up": "make-haste",
  heal: "mend-it",
  "shared-branch": "keep-in-step",
  "revert-merge": "undo-the-merge",
} as const;
type Shipped = keyof typeof UNRELATED;

let rig: Rig;
let dir: string;

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices | Records | Scope.Scope>) =>
  runShared(
    effect.pipe(
      overHost(() => dir),
      Effect.provide(
        ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_TEST_FAST_SQLITE: "true" })),
      ),
    ),
  );

let forgeApi = "";
const forgeFaces = new Map<
  MrForge,
  {
    readonly file: string;
    readonly face: (input: string, init?: RequestInit) => Promise<Response>;
  }
>();
const forgeOnPath = (bin: FakeBin, name: MrForge, model: ForgeModel) =>
  modelOnPath(bin, name, model).pipe(
    Effect.tap((forge) => Effect.sync(() => forgeFaces.set(name, forge))),
  );
const noGitlabMrs = (bin: FakeBin) =>
  forgeOnPath(bin, "gitlab", {
    installed: true,
    loggedIn: [FORGE_HOST.gitlab],
    login: "tester",
    mrs: [],
  });
let started: Array<ChildAsk> = [];
let failing = new Set<string>();
let childWaits = new Map<string, Deferred.Deferred<void>>();
let admittedChildren = new Set<string>();
let startsAfter = new Map<string, string>();
let startSignals = new Map<string, Deferred.Deferred<void>>();
const startSignal = (invocation: string) => {
  const signal = startSignals.get(invocation) ?? Deferred.makeUnsafe<void>();
  startSignals.set(invocation, signal);
  return signal;
};
let runningChildren: {
  readonly context: Context.Context<SessionServices>;
  readonly scope: Scope.Closeable;
  readonly tagsOnly: boolean;
} | null = null;
let childRuns = new Map<string, ChildRunning>();
let renamed = false;
let unrelatedDir = "";
let slack = fakeSlack();

const idOf = (name: Shipped) => (renamed ? UNRELATED[name] : name);
const shipped = (name: Shipped) =>
  renamed ? `${unrelatedDir}/${idOf(name)}.workflow.ts` : `${ROOT}workflows/${name}.workflow.ts`;

const scenarios: Array<{
  readonly name: string;
  readonly body: () => Promise<void>;
}> = [];
const scenario = (name: string, body: () => Promise<void>) => {
  scenarios.push({ name, body });
};

const shippedOnly: Array<() => void> = [];
const once = (name: string, body: () => Promise<void>) => {
  shippedOnly.push(() => test(name, () => withForges(body)));
};

let hostOver: Partial<AgentHost> = {};

const hostOf: () => AgentHost = () => ({
  dir,
  env: rig.pluginEnv({ COLLIE_ROOT: ROOT, GITLAB_HOST: FORGE_HOST.gitlab }),
  herdr: new Herdr(rig.pluginEnv({ COLLIE_ROOT: ROOT, GITLAB_HOST: FORGE_HOST.gitlab })),
  harness: "claude",
  model: "opus",
  permissions: "auto",
  compactAtTokens: 0,
  pollMs: 20,
  collectMs: 1000,
  ...hostOver,
});

const children = Layer.succeed(Children)(
  Children.of({
    start: (ask) =>
      Effect.gen(function* () {
        const after = startsAfter.get(ask.invocation);
        if (after !== undefined) {
          yield* Deferred.await(startSignal(after));
        }
        const parent = Option.getOrUndefined(yield* Effect.serviceOption(Run))?.id;
        const runId = `${parent}-${ask.invocation}`;
        const fresh = !admittedChildren.has(runId);
        if (fresh) {
          admittedChildren.add(runId);
          started.push(ask);
        }
        yield* Deferred.succeed(startSignal(ask.invocation), undefined);
        if (
          runningChildren !== null &&
          parent !== undefined &&
          !failing.has(ask.invocation) &&
          (!runningChildren.tagsOnly || Str.startsWith("tag-")(ask.invocation))
        ) {
          yield* runChild(runningChildren, ask, parent, runId);
        }
        return {
          runId,
          workflow: ask.workflow,
          invocation: ask.invocation,
          fresh,
        };
      }),
    result: (child) =>
      Effect.gen(function* () {
        const running = childRuns.get(child.invocation);
        if (runningChildren !== null && running !== undefined) {
          return yield* childEnd(runningChildren, running);
        }
        const wait = childWaits.get(child.invocation);
        if (wait !== undefined) {
          yield* Deferred.await(wait);
        }
        if (failing.has(child.invocation)) {
          return yield* new WorkflowError({
            reason: `${child.invocation} failed`,
          });
        }
        return "done";
      }),
  }),
);

type HostOverride = Layer.Layer<
  Host,
  never,
  Host | PlatformServices | ForgeHttp | RunRecords | Registered
>;

const foundation = () => ({
  dir,
  userDir: rig.userDir,
  placing: { herdr: hostOf().herdr, env: hostOf().env },
  messagePoll,
  productionPoll,
  reviewPoll,
  terminationTimeout,
  collectMs: hostOver.collectMs,
  slack: (token: string) => slackApi(token, slack.client),
});

const messagePoll: Duration.Input = "20 millis";

let productionPoll: Duration.Input = "20 millis";
const reviewPoll: Duration.Input = "20 millis";
const terminationTimeout: Duration.Input = "1 second";

type SessionServices =
  | WorkflowEngine.WorkflowEngine
  | Agents
  | Children
  | Host
  | Store
  | Records
  | SqlClient.SqlClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

const forgetJournal = (runs: ReadonlyArray<string>, journal: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM collie_run_lines WHERE journal = ${journal} AND run IN ${sql.in(runs)}`;
  }).pipe(Effect.orDie);

const session = <A, E>(
  run: Effect.Effect<A, E, SessionServices>,
  override?: HostOverride,
  agents?: Partial<AgentHost>,
) =>
  Clock.clockWith((clock) =>
    Effect.gen(function* () {
      // WARNING: the Reactivity the test's own record writes use, so a wait in the session wakes on them as on the host's.
      const writer = yield* Layer.build(
        hostDatabase(dir).pipe(Layer.orDie, Layer.provideMerge(sharedMoves(dir))),
      );
      const host = foundationLayer({ ...foundation(), writer });
      return yield* run.pipe(
        Effect.provide(
          agentsLayer({ ...hostOf(), ...agents }).pipe(
            Layer.provideMerge(children),
            Layer.provideMerge(
              override === undefined ? host : override.pipe(Layer.provideMerge(host)),
            ),
            Layer.provideMerge(inProcessForgeSpawner),
            Layer.provideMerge(
              ConfigProvider.layerAdd(
                ConfigProvider.fromUnknown({
                  COLLIE_FORGE_API: forgeApi,
                  COLLIE_ROOT: ROOT,
                  COLLIE_RELEASE_MERGE_SPACING: "1 millis",
                  COLLIE_TEST_FAST_SQLITE: "true",
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      // WARNING: The hang guard stays on real time; the Run keeps the scenario's clock.
      Effect.provideService(Clock.Clock, clock),
      Effect.timeout("60 seconds"),
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    ),
  ).pipe(Effect.orDie);

let modules = new Map<string, string>();

// WARNING: as the host's admission does, so a workflow built in Slices is not read as one started before them.
const featuresOnce = (runId: string, slices: boolean) =>
  Effect.flatMap(factOf(runId, FEATURES_FILE), (held) =>
    held === null ? recordFeatures(runId, slices) : Effect.void,
  );

const loaded = (entry: string, runId: string) =>
  loadEntry(entry).pipe(
    Effect.tap((described) =>
      described.metadata?.slices === true ? featuresOnce(runId, true) : Effect.void,
    ),
    Effect.map((described) => ({
      ...described.make(`${described.id}@${runId}`),
      hints: described.metadata?.hints,
    })),
    Effect.tap(() => Effect.sync(() => modules.set(runId, entry))),
    Effect.orDie,
  );

type Made = Effect.Success<ReturnType<typeof loaded>>;

interface ChildRunning {
  readonly made: Made;
  readonly registered: Context.Context<Layer.Success<Made["layer"]>>;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly id: string;
}

const runChild = (
  running: NonNullable<typeof runningChildren>,
  ask: ChildAsk,
  parent: string,
  runId: string,
) =>
  Effect.gen(function* () {
    if (childRuns.has(ask.invocation)) {
      return;
    }
    const made = yield* loaded(modules.get(parent)!, runId);
    yield* admit({
      runId,
      workflow: made.workflow.name,
      hints: made.hints,
      input: ask.input,
      options: ask.options ?? {},
      parent,
    });
    const id = yield* made.workflow.executionId({ runId, input: ask.input });
    const registered = yield* Layer.buildWithScope(made.layer, running.scope);
    childRuns.set(ask.invocation, { made, registered, runId, input: ask.input, id });
  }).pipe(Effect.orDie, Effect.provideContext(running.context));

// WARNING: Runs on its parent's fiber, as the host does, so the engine links the two.
const childEnd = (running: NonNullable<typeof runningChildren>, child: ChildRunning) =>
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A loaded module's erased error, translated to WorkflowError below, as the host translates it.
  child.made.workflow.execute({ runId: child.runId, input: child.input }).pipe(
    Effect.map(String),
    Effect.mapError((failure) =>
      Schema.is(WorkflowError)(failure) ? failure : new WorkflowError({ reason: String(failure) }),
    ),
    Effect.provideContext(child.registered),
    Effect.provideContext(running.context),
  );

const childDriven = (invocation: string, parent?: Effect.Effect<typeof RunStatus.Type>) =>
  Effect.gen(function* () {
    const { context } = runningChildren!;
    const child = yield* until(
      () =>
        Effect.gen(function* () {
          const child = childRuns.get(invocation);
          if (child === undefined && parent !== undefined) {
            const status = yield* parent;
            if (status.status === "failed") {
              throw new Error(status.reason);
            }
          }
          return child;
        }),
      (one) => one !== undefined,
    ).pipe(Effect.map((one) => one!));
    return {
      runId: child.runId,
      status: Effect.flatMap(WorkflowEngine.WorkflowEngine, (engine) =>
        engine.poll(child.made.workflow, child.id),
      ).pipe(
        Effect.map((got) => pollStatus(got, "")),
        Effect.provideContext(context),
      ),
      asked: Effect.flatMap(Store, (store) => store.asked(child.runId)).pipe(
        Effect.provideContext(context),
      ),
      answer: (decision: string, value: string) =>
        answerDecision(child.made, { name: decision, executionId: child.id, value }).pipe(
          Effect.orDie,
          Effect.provideContext(child.registered),
          Effect.provideContext(context),
        ),
    };
  });

const EXECUTION = {
  running: "running",
  waiting: "suspended",
  succeeded: "completed",
  ended: "completed",
  failed: "failed",
  stopped: "stopped",
} as const;

const laneIn = (runId: string, state: RunState = "running") =>
  Effect.gen(function* () {
    const asked = yield* (yield* Store).asked(runId);
    return yield* laneFor(
      { ...hostOf().env, stateDir: dir },
      runFacts({
        id: runId,
        state,
        dir: runDir(dir, runId),
        engine: {
          questions: Arr.map(asked, (row) => ({
            name: row.decision,
            asked: row.asked,
            answered: row.answered,
            by: null,
            open: row.answer === null,
          })),
          wakes: null,
          execution: EXECUTION[state],
        },
      }),
    );
  });

const laneNow = (runId: string, state?: RunState) => session(laneIn(runId, state));

const laneRead = (runId: string) =>
  laneIn(runId).pipe(Effect.provide(recordsAt(dir)), Effect.scoped);

const nodeIn = (lane: FlowLane, id: string) =>
  Option.getOrUndefined(Arr.findFirst(lane.nodes, (node) => node.id === id));

const statesOf = (lane: FlowLane) => Arr.map(lane.nodes, (node) => [node.id, node.state]);

const laneWhen = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly options?: Readonly<Record<string, string>>;
  readonly ready: (lane: FlowLane) => boolean;
  readonly host?: HostOverride;
  // WARNING: A working agent left running makes the engine wait out its termination timeout.
  readonly outputs: ReadonlyArray<Schema.Json>;
  readonly working: { readonly operation: string; readonly output: unknown };
  readonly rest: ReadonlyArray<Schema.Json>;
  readonly finish?: { readonly decision: string; readonly value: string };
  readonly continueWith?: (lane: FlowLane) => {
    readonly operation: string;
    readonly output: unknown;
    readonly rest: ReadonlyArray<Schema.Json>;
  };
}) =>
  session(
    Effect.gen(function* () {
      yield* rig.queueOutputs(options.outputs).pipe(Effect.orDie);
      const made = yield* loaded(options.entry, options.runId);
      yield* admit({
        runId: options.runId,
        workflow: made.workflow.name,
        hints: made.hints,
        input: options.input,
        options: options.options,
      });
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* made.workflow.execute(payload, { discard: true });
        const lane = yield* until(() => laneIn(options.runId), options.ready);
        const completing = options.continueWith?.(lane) ?? {
          ...options.working,
          rest: options.rest,
        };
        // WARNING: The fake reads its queue by position, so taken entries must stay where they were.
        yield* rig.queueOutputs([...options.outputs, null, ...completing.rest]).pipe(Effect.orDie);
        yield* (yield* FileSystem.FileSystem)
          .writeFileString(
            `${dir}/agents/${options.runId}/${completing.operation}.json`,
            asJson(completing.output),
          )
          .pipe(Effect.orDie);
        const execution = yield* made.workflow.executionId(payload);
        if (options.finish !== undefined) {
          const finish = options.finish;
          const store = yield* Store;
          yield* until(
            () => store.asked(options.runId),
            (rows) =>
              Arr.some(rows, (row) => row.decision === finish.decision && row.answer === null),
          );
          yield* answerDecision(made, {
            name: finish.decision,
            executionId: execution,
            value: finish.value,
          }).pipe(Effect.orDie);
          yield* made.workflow.execute(payload, { discard: true });
        }
        yield* until(() => made.workflow.poll(execution), Option.isSome);
        return lane;
      }).pipe(Effect.provide(made.layer));
    }),
    options.host,
  );

const undeclaredWork = () =>
  Effect.gen(function* () {
    const ours = new Set(
      Arr.map(
        [
          "plan",
          "implement",
          "release",
          "stage",
          "review",
          "architecture",
          "renovate",
          "general",
          "investigate",
          "self-improve",
          "tune-up",
          "heal",
          "shared-branch",
          "revert-merge",
        ] as const,
        shipped,
      ),
    );
    const loose: Array<readonly [string, string]> = [];
    for (const [runId, entry] of modules) {
      if (ours.has(entry)) {
        for (const node of (yield* laneRead(runId)).nodes) {
          if (!node.declared) {
            loose.push([runId, node.id]);
          }
        }
      }
    }
    return loose;
  });

// WARNING: Seeded here because place reads it: a Run works in the checkout it was started for, a fact about the Run.
const admit = (options: {
  readonly runId: string;
  readonly workflow: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly options?: Readonly<Record<string, string>>;
  readonly parent?: string;
  readonly task?: string;
  readonly hints?: Readonly<Record<string, string>>;
}) =>
  Store.pipe(
    Effect.flatMap((store) =>
      store.admit({
        request: options.runId,
        run: options.runId,
        workflow: options.workflow,
        project: rig.projectDir,
        input: options.input,
        provenance: {},
        options: options.options ?? {},
        generation: `${options.workflow}@${options.runId}`,
        execution: options.runId,
        task: options.task ?? null,
        parent: options.parent ?? null,
      }),
    ),
    Effect.andThen(keepTarget(options.runId, options.hints, options.input)),
    Effect.orDie,
  );

const parked = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly options?: Readonly<Record<string, string>>;
  readonly decision: string;
  readonly parent?: string;
  readonly task?: string;
}) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const store = yield* Store;
      yield* admit({
        runId: options.runId,
        workflow: made.workflow.name,
        hints: made.hints,
        input: options.input,
        options: options.options,
        parent: options.parent,
        task: options.task,
      });
      return yield* Effect.gen(function* () {
        yield* made.workflow.execute(
          { runId: options.runId, input: options.input },
          { discard: true },
        );
        return yield* until(
          () => store.asked(options.runId),
          (rows) => Arr.some(rows, (row) => row.decision === options.decision),
        );
      }).pipe(Effect.provide(made.layer));
    }),
  );

const answered = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly decision: string;
  readonly value: string;
}) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* answerDecision(made, {
          name: options.decision,
          executionId: yield* made.workflow.executionId(payload),
          value: options.value,
        }).pipe(Effect.orDie);
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Authored modules expose Schema.Unknown failures; this test records their actual result.
        return yield* made.workflow.execute(payload).pipe(Effect.result);
      }).pipe(Effect.provide(made.layer));
    }),
  );

const answeredThen = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly decision: string;
  readonly value: string;
  readonly until: string;
}) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const store = yield* Store;
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* answerDecision(made, {
          name: options.decision,
          executionId: yield* made.workflow.executionId(payload),
          value: options.value,
        }).pipe(Effect.orDie);
        yield* made.workflow.execute(payload, { discard: true });
        return yield* until(
          () => store.asked(options.runId),
          (rows) => Arr.some(rows, (row) => row.decision === options.until && row.answer === null),
        );
      }).pipe(Effect.provide(made.layer));
    }),
  );

const solutionsOf = (
  rows: ReadonlyArray<{ readonly decision: string; readonly options: string }>,
  decision: string,
) =>
  flow(
    Schema.decodeResult(Schema.fromJsonString(Schema.Array(RecordedSolution))),
    Result.getOrThrow,
  )(
    Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === decision))?.options ?? "[]",
  );

const optionsOf: (
  rows: ReadonlyArray<{ readonly decision: string; readonly options: string }>,
  decision: string,
) => ReadonlyArray<string> = (rows, decision) =>
  Arr.map(solutionsOf(rows, decision), (one) => one.id);

const recommendedOf = (
  rows: ReadonlyArray<{
    readonly decision: string;
    readonly options: string;
    readonly shortfall?: string | null;
  }>,
  decision: string,
) => ({
  recommended:
    Option.getOrUndefined(
      Arr.findFirst(solutionsOf(rows, decision), (one) => one.recommended === true),
    )?.id ?? null,
  shortfall:
    Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === decision))?.shortfall ??
    null,
});

const said = (result: { readonly _tag: string; readonly success?: unknown }) =>
  result._tag === "Success" ? String(result.success) : "";

const prompts = () =>
  Effect.map(
    agentPrompts(),
    Arr.map((call) =>
      Option.getOrThrow(Schema.decodeUnknownOption(Schema.String)(call.params?.text)),
    ),
  );

const clearance = (runId: string, operation: string) =>
  prompts().pipe(
    Effect.map(
      (typed) =>
        Option.getOrUndefined(
          Option.map(
            Option.fromNullishOr(
              Option.getOrUndefined(
                Arr.findFirst(typed, (one) =>
                  pipe(one, Str.includes(`${dir}/agents/${runId}/${operation}.prompt.md`)),
                ),
              ),
            ),
            (present) =>
              Option.getOrUndefined(
                Arr.findFirst(Str.split(present, "\n"), (line) =>
                  pipe(line, Str.startsWith("Cleared for this step: ")),
                ),
              ),
          ),
        ) ?? "",
    ),
  );

const checkoutBranch = (runId: string, operation = "mr") =>
  Effect.gen(function* () {
    const root = /^Project root: (.+)$/m.exec(yield* asked(runId, operation))?.[1];
    return Str.trim(
      (yield* exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: root })).stdout,
    );
  });

const asked = (runId: string, operation: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${dir}/agents/${runId}/${operation}.prompt.md`)),
    Effect.orDie,
  );

const wasAsked = (runId: string, operation: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.exists(`${dir}/agents/${runId}/${operation}.prompt.md`)),
    Effect.orDie,
  );

const persona = (runId: string, operation: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${dir}/agents/${runId}/${operation}.persona.md`)),
    Effect.orElseSucceed(() => ""),
  );

const REPORT = {
  verdict: "clean",
  findings: [],
  report: "plan/ARCHITECTURE.md",
  applied: ["merged the two registries"],
  deferred: [],
  slug: "one-registry",
  outcome: "refactor",
};

scenario("Flow: architecture's report is done while its menu needs you", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([REPORT]);
      const rows = yield* parked({
        entry: shipped("architecture"),
        runId: "r-architecture-flow",
        input: { goal: "Find the next improvement" },
        decision: "next",
      });
      expect(recommendedOf(rows, "next")).toEqual({
        recommended: "Implement now",
        shortfall: null,
      });
      const lane = yield* laneNow("r-architecture-flow", "waiting");
      expect(Arr.map(lane.nodes, (node) => [node.title, node.state, node.declared])).toEqual([
        ["Architecture", "done", true],
        ["What next", "needs-you", true],
      ]);
    }),
  ),
);

scenario(
  "architecture reads the project it was started for, as the architect, with the skill started",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([REPORT]);

        yield* parked({
          entry: shipped("architecture"),
          runId: "r-arch",
          input: { goal: "why are there two registries" },
          decision: "next",
        });

        expect(
          Option.getOrUndefined(
            Option.map(Option.fromNullishOr((yield* prompts())[0]), (present________________) =>
              pipe(present________________, Str.startsWith("/improve-codebase-architecture ")),
            ),
          ),
        ).toBe(true);
        const work = yield* asked("r-arch", "architecture");
        expect(work).toContain(`Report: ${runDir(dir, "r-arch")}/plan/ARCHITECTURE.md`);
        expect(work).toContain(`Project root: ${rig.projectDir}`);
        expect(work).toContain("why are there two registries");
        const body = yield* persona("r-arch", "architecture");
        expect(body).toContain("You are an architect");
        expect(body).toContain("improve-codebase-architecture/SKILL.md");
        expect((yield* launched())[0]?.args).toContain("--model opus --effort high");
      }),
    ),
);

const ROOTED = "it is not a repository: find the\nrepositories under it";

scenario(
  "architecture at the Projects root is told the root is not a repository, and elsewhere is not",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([REPORT, REPORT]);
        yield* parked({
          entry: shipped("architecture"),
          runId: "r-arch-root",
          input: { goal: "why are there two registries" },
          options: { workspace: "projects-root" },
          decision: "next",
        });
        yield* parked({
          entry: shipped("architecture"),
          runId: "r-arch-here",
          input: { goal: "why are there two registries" },
          decision: "next",
        });

        const rooted = yield* asked("r-arch-root", "architecture");
        expect(rooted).toContain(ROOTED);
        expect(rooted).toContain("Each ticket's `Repo:` is a path relative to\nit.");
        expect(yield* asked("r-arch-here", "architecture")).not.toContain(ROOTED);
      }),
    ),
);

scenario(
  "implement now builds the plan the architect wrote, named and classified by the report",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([REPORT]);
        yield* parked({
          entry: shipped("architecture"),
          runId: "r-arch-go",
          input: { goal: "why are there two registries" },
          decision: "next",
        });

        const result = yield* answered({
          entry: shipped("architecture"),
          runId: "r-arch-go",
          input: { goal: "why are there two registries" },
          decision: "next",
          value: "Implement now",
        });

        expect(said(result)).toContain("plan/ARCHITECTURE.md");
        expect(started).toHaveLength(1);
        expect(started[0]?.workflow).toBe("implement");
        expect(started[0]?.input).toEqual({ plan: `${runDir(dir, "r-arch-go")}/plan` });
        expect(started[0]?.options).toEqual({ task: "one-registry", outcome: "refactor" });
      }),
    ),
);

scenario("stop here is an answer: nothing is started, and the run says where the report is", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([REPORT]);
      yield* parked({
        entry: shipped("architecture"),
        runId: "r-arch-stop",
        input: { goal: "why are there two registries" },
        decision: "next",
      });

      const result = yield* answered({
        entry: shipped("architecture"),
        runId: "r-arch-stop",
        input: { goal: "why are there two registries" },
        decision: "next",
        value: "Stop here",
      });

      expect(said(result)).toBe("plan/ARCHITECTURE.md: stopped there");
      expect(started).toEqual([]);
    }),
  ),
);

const SPEC = {
  verdict: "clean",
  findings: [],
  spec: "plan/SPEC.md",
  slug: "one-registry",
  outcome: "feature",
  decided: ["we keep the old ids"],
};
const TICKETS = { verdict: "clean", findings: [], issues_dir: "plan/issues", tickets: 3 };
const GOAL = { goal: "make the registries one" };
// oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
const FINISH = { then: "finish" } as const;

scenario("a plan at the Projects root is told the root is not a repository", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SPEC, TICKETS]);
      yield* parked({
        entry: shipped("plan"),
        runId: "r-plan-root",
        input: GOAL,
        options: { workspace: "projects-root" },
        decision: "next-1",
      });

      const interview = yield* asked("r-plan-root", "spec");
      expect(interview).toContain(ROOTED);
      expect(interview).toContain("Each ticket's `Repo:` is a path relative to\nit.");
    }),
  ),
);

scenario("an implementer asks its live planner through a recorded Delivery", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SPEC, TICKETS]);
      const rows = yield* parked({
        entry: shipped("plan"),
        runId: "r-plan",
        input: GOAL,
        decision: "next-1",
      });
      expect(recommendedOf(rows, "next-1")).toEqual({
        recommended: "Implement now",
        shortfall: null,
      });
      const planner = Option.getOrUndefined(
        Arr.findFirst(yield* registeredAt(dir), (one) => one.runId === "r-plan"),
      )!;
      const route = yield* session(
        Agents.pipe(Effect.flatMap((agents) => agents.askRoute("planner", ["r-impl", "r-plan"]))),
      );
      expect(route).toContain(`collie_do deliver to r-plan, agent ${planner.agent}`);
      const sent = yield* session(
        Agents.pipe(
          Effect.flatMap((agents) =>
            agents.steer({
              runId: "r-plan",
              agent: planner.agent,
              text: "Which ticket first?",
              request: "planner-question",
              mode: "boundary",
              actor: {
                origin: "agent",
                from: {
                  run: "r-impl",
                  agent: "implementer",
                  machine: { name: "laptop", installation: "laptop-installation" },
                },
              },
            }),
          ),
        ),
      );
      expect(sent.delivered).toBe(true);
      expect((yield* prompts()).at(-1)).toContain("From implementer of r-impl on laptop.");
      expect(
        Arr.some(
          yield* deliveriesOf("r-plan").pipe(Effect.provide(recordsAt(dir))),
          (one) => one.cause.ref === "planner-question" && SENT_STATES.has(one.state),
        ),
      ).toBe(true);
    }),
  ),
);

scenario("plan writes the spec and cuts the tickets — one planner, its two skills started", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SPEC, TICKETS]);

      yield* parked({
        entry: shipped("plan"),
        runId: "r-plan",
        input: GOAL,
        decision: "next-1",
      });

      const starts = yield* rig
        .cmds()
        .pipe(Effect.map((cmds) => Arr.filter(cmds, (cmd) => cmd === "terminal.run")));
      expect(starts).toHaveLength(1);

      const sent = yield* prompts();
      expect(sent).toHaveLength(2);
      const interview = yield* asked("r-plan", "spec");
      expect(interview).toContain("make the registries one");
      expect(interview).not.toContain(ROOTED);
      expect(interview).toContain(`collie run answer r-plan "Implement now"`);
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(sent[0]), (present_________________) =>
            pipe(present_________________, Str.startsWith("/to-spec ")),
          ),
        ),
      ).toBe(true);
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(sent[1]), (present__________________) =>
            pipe(present__________________, Str.startsWith("/to-tickets ")),
          ),
        ),
      ).toBe(true);
      expect(yield* asked("r-plan", "spec")).toContain(
        `Write the spec to \`${runDir(dir, "r-plan")}/plan/SPEC.md\``,
      );
      for (const operation of ["spec", "tickets"]) {
        expect(yield* asked("r-plan", operation)).not.toContain(UNATTENDED);
      }
      expect(yield* persona("r-plan", "spec")).toContain("You are a planner");
      for (const step of ["spec", "tickets"]) {
        expect([step, pipe(yield* asked("r-plan", step), Str.includes("changelog"))]).toEqual([
          step,
          false,
        ]);
      }
      expect(pipe(yield* persona("r-plan", "spec"), Str.replaceAll(/\s+/g, " "))).toContain(
        "Write a `changelog` only when a step asks for one",
      );
      expect(pipe(yield* asked("r-plan", "spec"), Str.replaceAll(/\s+/g, " "))).toContain(
        "the spec does not restate them",
      );
      expect((yield* launched())[0]?.args).toContain("--model opus --effort high");
    }),
  ),
);

scenario(
  "a planner is told its Run's Checks are the gate, never a ticket's criterion, and which they are",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* approve("r-plan-checks", ["check"]);
        yield* parked({
          entry: shipped("plan"),
          runId: "r-plan-checks",
          input: GOAL,
          decision: "next-1",
        });

        const told = pipe(yield* asked("r-plan-checks", "tickets"), Str.replaceAll(/\s+/g, " "));
        expect(told).toContain("The Run's own Checks are already the gate");
        expect(told).toContain("never a ticket's criterion");
        expect(told).toContain(`This Run's Checks: - check: true (in ${rig.projectDir})`);
      }),
    ),
);

scenario("a planner whose Run has no Checks is told the gate's rule without a list", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SPEC, TICKETS]);
      yield* parked({
        entry: shipped("plan"),
        runId: "r-plan-no-checks",
        input: GOAL,
        decision: "next-1",
      });

      const told = pipe(yield* asked("r-plan-no-checks", "tickets"), Str.replaceAll(/\s+/g, " "));
      expect(told).toContain("The Run's own Checks are already the gate");
      expect(told).toContain("never a ticket's criterion");
      expect(told).not.toContain("This Run's Checks:");
    }),
  ),
);

scenario(
  "implement now builds the tickets, under the name and the kind the interview settled",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* parked({
          entry: shipped("plan"),
          runId: "r-plan-go",
          input: GOAL,
          decision: "next-1",
        });

        const result = yield* answered({
          entry: shipped("plan"),
          runId: "r-plan-go",
          input: GOAL,
          decision: "next-1",
          value: "Implement now",
        });

        expect(said(result)).toContain("Implement now");
        expect(started).toHaveLength(1);
        expect(started[0]?.workflow).toBe("implement");
        expect(started[0]?.input).toEqual({ plan: `${runDir(dir, "r-plan-go")}/plan` });
        expect(started[0]?.options).toEqual({ task: "one-registry", outcome: "feature" });
      }),
    ),
);

scenario(
  "plan is built in Slices, asks for decisions on the Task, and implements under the spec's slug",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-plan-slices";
        const named = { ...SPEC, slug: "one-store", outcome: "refactor", decided: ["keep ids"] };
        yield* rig.queueOutputs([named, TICKETS]);
        const plan = { entry: shipped("plan"), runId, input: GOAL };
        yield* parked({ ...plan, task: "t-slices", decision: "next-1" });

        expect(yield* prompts()).toHaveLength(2);
        // WARNING: slices is what keeps plan from healing and retries its herdr or forge outage.
        expect(yield* factOf(runId, FEATURES_FILE)).toContain('"slices":true');
        const told = pipe(yield* asked(runId, "spec"), Str.replaceAll(/\s+/g, " "));
        expect(told).toContain("decide rather than ask");
        expect(told).toContain("Name the work with a short kebab-case `slug`");
        expect(told).toContain(`{"kind":"task_decision","task":"t-slices",`);

        yield* answered({ ...plan, decision: "next-1", value: "Implement now" });
        expect(Arr.map(started, (one) => [one.workflow, one.options])).toEqual([
          ["implement", { task: "one-store", outcome: "refactor" }],
        ]);
      }),
    ),
);

scenario(
  "a plan started before Second opinion was removed and answered with it starts nothing and asks again, and implements under its grill's name",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-plan-opinion";
        const fs = yield* FileSystem.FileSystem;
        yield* putFact(runId, FEATURES_FILE, `{"review_delta":true}`);
        yield* fs.makeDirectory(`${dir}/agents/${runId}`, { recursive: true });
        yield* fs.writeFileString(
          `${dir}/agents/${runId}/grill.json`,
          asJson({ verdict: "clean", findings: [], slug: "from-grill", outcome: "bug" }),
        );
        yield* rig.queueOutputs([SPEC, TICKETS]);
        const plan = { entry: shipped("plan"), runId, input: GOAL };
        yield* parked({ ...plan, decision: "next-1" });
        yield* answeredThen({
          ...plan,
          decision: "next-1",
          value: "Second opinion",
          until: "next-2",
        });

        expect(yield* prompts()).toHaveLength(2);
        yield* answered({ ...plan, decision: "next-2", value: "Implement now" });
        expect(Arr.map(started, (one) => [one.workflow, one.options])).toEqual([
          ["implement", { task: "from-grill", outcome: "bug" }],
        ]);
      }),
    ),
);

scenario("architecture first starts the architect on the plan's own goal", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SPEC, TICKETS]);
      yield* parked({
        entry: shipped("plan"),
        runId: "r-plan-arch",
        input: GOAL,
        decision: "next-1",
      });

      yield* answered({
        entry: shipped("plan"),
        runId: "r-plan-arch",
        input: GOAL,
        decision: "next-1",
        value: "Architecture first",
      });

      expect(started).toHaveLength(1);
      expect(started[0]?.workflow).toBe("architecture");
      expect(started[0]?.input).toEqual(GOAL);
    }),
  ),
);

const repositories = (
  runId: string,
  tickets: ReadonlyArray<{
    readonly file: string;
    readonly repo: string;
    readonly domain?: string;
    readonly blockedBy?: string;
  }>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const issues = `${runDir(dir, runId)}/plan/issues`;
    yield* fs.makeDirectory(issues, { recursive: true });
    yield* fs.writeFileString(`${runDir(dir, runId)}/plan/SPEC.md`, "# The spec\n");
    for (const ticket of tickets) {
      yield* fs.makeDirectory(`${rig.projectDir}/${ticket.repo}/.git`, { recursive: true });
      yield* fs.writeFileString(
        `${issues}/${ticket.file}`,
        `# ${ticket.file}\n\n**Repo:** ${ticket.repo}\n\n**Domain:** ${ticket.domain ?? "general"}\n\n**Blocked by:** ${ticket.blockedBy ?? "None"}\n`,
      );
    }
  });

const THREE_REPOS = [
  { file: "01-api.md", repo: "api" },
  { file: "02-web.md", repo: "web", blockedBy: "01" },
  { file: "03-docs.md", repo: "docs" },
];

scenario(
  "implement now on a plan that spans repositories hands the whole plan to one implement",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* repositories("r-plan-fan", THREE_REPOS);
        yield* parked({
          entry: shipped("plan"),
          runId: "r-plan-fan",
          input: GOAL,
          decision: "next-1",
        });

        yield* answered({
          entry: shipped("plan"),
          runId: "r-plan-fan",
          input: GOAL,
          decision: "next-1",
          value: "Implement now",
        });

        expect(Arr.map(started, (one) => [one.invocation, one.input, one.options])).toEqual([
          [
            "implement",
            { plan: `${runDir(dir, "r-plan-fan")}/plan` },
            { task: "one-registry", outcome: "feature" },
          ],
        ]);
      }),
    ),
);

const isReasoned = Schema.is(Schema.Struct({ reason: Schema.String }));
const reasonOf = (result: { readonly _tag: string; readonly failure?: unknown }) =>
  result._tag === "Failure" && isReasoned(result.failure) ? result.failure.reason : "";

scenario(
  "a hold before Repo runs suspends the parent and continues every repository after release",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-fan-held";
        yield* repositories(runId, THREE_REPOS);
        const options = {
          entry: shipped("implement"),
          runId,
          input: { plan: `${runDir(dir, runId)}/plan`, ...FINISH },
        };
        yield* setControl(HOLD, runId);
        const status = yield* stalled(options).pipe(Effect.timeout("5 seconds"));
        expect(status).toBe("suspended");
        expect(started).toEqual([]);
        yield* clearControl(HOLD, runId);
        expect(said(yield* resumed(options))).toContain("3 repositories built in 2 wave(s)");
        expect(Arr.map(started, (one) => one.invocation)).toEqual([
          "implement-api",
          "implement-docs",
          "implement-web",
        ]);
      }),
    ),
);

scenario(
  "implement on a plan that spans repositories is one Run of itself per repository, in waves",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repositories("r-impl-fan", THREE_REPOS);
        const plan = `${runDir(dir, "r-impl-fan")}/plan`;

        const result = yield* ran({
          entry: shipped("implement"),
          runId: "r-impl-fan",
          input: { plan, ...FINISH },
          options: { task: "one-registry", outcome: "feature" },
        });

        expect(said(result)).toContain("3 repositories built in 2 wave(s)");
        expect(Arr.map(started, (one) => [one.invocation, one.workflow, one.options])).toEqual(
          Arr.map(["api", "docs", "web"], (repo) => [
            `implement-${repo}`,
            "self",
            {
              repo,
              workspace: `${rig.projectDir}/${repo}`,
              task: "one-registry",
              outcome: "feature",
            },
          ]),
        );
        expect(Arr.map(started, (one) => one.input)).toEqual(
          Arr.map(["api", "docs", "web"], () => ({ plan, ...FINISH })),
        );
        expect(yield* questions("r-impl-fan")).toEqual([]);
        expect(yield* prompts()).toEqual([]);
      }),
    ),
);

scenario(
  "a plan of two Changes in one repository is two Change runs, the stacked one started once the first has ended",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-changes";
        const fs = yield* FileSystem.FileSystem;
        const plan = `${runDir(dir, runId)}/plan`;
        yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
        yield* fs.makeDirectory(`${rig.projectDir}/.git`, { recursive: true });
        yield* fs.writeFileString(`${plan}/SPEC.md`, "# The spec\n");
        yield* fs.writeFileString(
          `${plan}/issues/01-api.md`,
          "# 01-api.md\n\n**Repo:** .\n\n**Blocked by:** None\n",
        );
        yield* fs.writeFileString(
          `${plan}/issues/02-schema.md`,
          "# 02-schema.md\n\n**Repo:** .\n\n**Change:** schema\n\n**Blocked by:** 01\n",
        );
        const first = yield* Deferred.make<void>();
        childWaits.set("implement-.", first);

        const running = yield* Effect.forkChild(
          ran({
            entry: shipped("implement"),
            runId,
            input: { plan, ...FINISH },
            options: { task: "one-registry" },
          }),
        );
        yield* until(
          () => Effect.sync(() => started.length),
          (count) => count > 0,
        );
        expect(Arr.map(started, (one) => one.invocation)).toEqual(["implement-."]);
        yield* Deferred.succeed(first, undefined);
        const result = yield* Fiber.join(running);

        expect(said(result)).toContain("2 Changes built in 2 wave(s)");
        expect(Arr.map(started, (one) => [one.invocation, one.options])).toEqual([
          ["implement-.", { task: "one-registry", repo: ".", workspace: rig.projectDir }],
          [
            "implement-.--schema",
            {
              task: "one-registry",
              repo: ".",
              change: "schema",
              stacked: ".",
              workspace: rig.projectDir,
            },
          ],
        ]);
      }),
    ),
);

scenario("a repository that does not build starts no further wave", () =>
  runEffect(
    Effect.gen(function* () {
      failing = new Set(["implement-api"]);
      yield* repositories("r-impl-stop", THREE_REPOS);

      const result = yield* ran({
        entry: shipped("implement"),
        runId: "r-impl-stop",
        input: { plan: `${runDir(dir, "r-impl-stop")}/plan` },
      });

      expect(Arr.map(started, (one) => one.invocation)).toEqual([
        "implement-api",
        "implement-docs",
      ]);
      expect(reasonOf(result)).toContain("api did not build. Not run: web, waiting on api.");
      expect(new Set(Arr.map(started, (one) => one.options?.task))).toEqual(
        new Set(["r-impl-stop"]),
      );
    }),
  ),
);

scenario(
  "each repository builds the branch, under the review axes, its fan-out was started with",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repositories("r-impl-carry", THREE_REPOS);

        yield* ran({
          entry: shipped("implement"),
          runId: "r-impl-carry",
          input: { plan: `${runDir(dir, "r-impl-carry")}/plan` },
          options: { branch: "topic", risks: "security" },
        });

        expect(Arr.map(started, (one) => one.options)).toEqual(
          Arr.map(["api", "docs", "web"], (repo) => ({
            branch: "topic",
            risks: "security",
            repo,
            workspace: `${rig.projectDir}/${repo}`,
          })),
        );
      }),
    ),
);

scenario("a plan the fan-out cannot run starts nothing, and the menu comes back", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* rig.queueOutputs([SPEC, TICKETS]);
      yield* repositories("r-plan-gone", THREE_REPOS);
      yield* parked({
        entry: shipped("plan"),
        runId: "r-plan-gone",
        input: GOAL,
        decision: "next-1",
      });
      yield* fs.remove(`${rig.projectDir}/web/.git`, { recursive: true });

      yield* answeredThen({
        entry: shipped("plan"),
        runId: "r-plan-gone",
        input: GOAL,
        decision: "next-1",
        value: "Implement now",
        until: "next-2",
      });

      expect(started).toEqual([]);
      expect(yield* fs.readFileString(`${runDir(dir, "r-plan-gone")}/log.txt`)).toContain(
        "Implement now cannot run here: These repositories are named by a ticket but not checked out",
      );
    }),
  ),
);

scenario(
  "plan prompt: Implement now refusal includes concrete explanation on follow-up Choice",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runId = "run-0036fe41";
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* repositories(runId, THREE_REPOS);
        yield* parked({
          entry: shipped("plan"),
          runId,
          input: GOAL,
          decision: "next-1",
        });
        yield* fs.remove(`${rig.projectDir}/web/.git`, { recursive: true });

        const rows = yield* answeredThen({
          entry: shipped("plan"),
          runId,
          input: GOAL,
          decision: "next-1",
          value: "Implement now",
          until: "next-2",
        });

        const first = Option.getOrUndefined(
          Arr.findFirst(rows, (row) => row.decision === "next-1"),
        );
        const second = Option.getOrUndefined(
          Arr.findFirst(rows, (row) => row.decision === "next-2"),
        );
        expect(first?.prompt).toBe("What next?");
        expect(second?.prompt).not.toBe("What next?");
        expect(second?.prompt).toContain(
          "Implement now cannot run here: These repositories are named by a ticket but not checked out",
        );
        expect(second?.prompt).toContain("What next?");
        expect(started).toEqual([]);
      }),
    ),
);

scenario(
  "tickets nobody can build go back to the planner once, and a plan still unbuildable fails",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* rig.queueOutputs([SPEC, TICKETS, TICKETS]);
        yield* repositories("r-plan-bad", THREE_REPOS);
        yield* fs.writeFileString(
          `${runDir(dir, "r-plan-bad")}/plan/issues/04-loose.md`,
          "# 04-loose.md\n",
        );

        const result = yield* ran({ entry: shipped("plan"), runId: "r-plan-bad", input: GOAL });

        expect(yield* asked("r-plan-bad", "unbuildable")).toContain("04-loose.md");
        expect(result._tag).toBe("Failure");
        expect(started).toEqual([]);
      }),
    ),
);

const UNATTENDED = "Nobody is watching this Run";

const questions = (runId: string) =>
  session(Store.pipe(Effect.flatMap((store) => store.asked(runId))));

scenario(
  "a plan started to build specs and tickets unattended, then implements without asking",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SPEC, TICKETS]);

        const result = yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-alone",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement" },
        });

        expect(said(result)).toContain("Implement now");
        expect(yield* questions("r-plan-alone")).toEqual([]);
        for (const operation of ["spec", "tickets"]) {
          const prompt = yield* asked("r-plan-alone", operation);
          expect(prompt).toContain(UNATTENDED);
          expect(prompt).not.toContain("collie run answer");
        }
        expect(Arr.map(started, (one) => [one.workflow, one.input, one.options])).toEqual([
          [
            "implement",
            { plan: `${runDir(dir, "r-plan-alone")}/plan`, ...FINISH },
            { task: "one-registry", outcome: "feature" },
          ],
        ]);
      }),
    ),
);

scenario(
  "Flow: while plan's spec agent works, Spec runs on its agent and the rest is expected",
  () =>
    runEffect(
      Effect.gen(function* () {
        const lane = yield* laneWhen({
          entry: shipped("plan"),
          runId: "r-plan-flow",
          input: GOAL,
          ready: (one) =>
            nodeIn(one, "spec")?.state === "running" && nodeIn(one, "spec")?.ranOn != null,
          outputs: [],
          working: { operation: "spec", output: SPEC },
          rest: [TICKETS],
        });
        expect(Arr.map(lane.nodes, (node) => [node.title, node.state, node.declared])).toEqual([
          ["Spec", "running", true],
          ["Tickets", "expected", true],
          ["End menu", "expected", true],
        ]);
        expect(nodeIn(lane, "spec")!.ranOn).toBe("claude/opus high");
      }),
    ),
);

scenario(
  "Flow: a plan answered Refine and then Finish planning has one End menu of two runs, and Refine off the path",
  () =>
    runEffect(
      Effect.gen(function* () {
        const revised = { verdict: "clean", findings: [], changelog: "split ticket 3 in two" };
        yield* rig.queueOutputs([SPEC, TICKETS, revised]);
        const plan = { entry: shipped("plan"), runId: "r-plan-refined", input: GOAL };
        yield* parked({ ...plan, decision: "next-1" });
        yield* answeredThen({ ...plan, decision: "next-1", value: "Refine", until: "next-2" });
        const result = yield* answered({ ...plan, decision: "next-2", value: "Finish planning" });
        expect(said(result)).toContain("finished planning");

        const lane = yield* laneNow("r-plan-refined", "succeeded");
        expect(
          Arr.map(
            Arr.filter(lane.nodes, (node) => node.id === "menu"),
            (node) => node.runs.length,
          ),
        ).toEqual([2]);
        expect(
          Arr.map(
            Arr.filter(lane.nodes, (node) => node.id === "refine"),
            (node) => node.offPath,
          ),
        ).toEqual([true]);
      }),
    ),
);

scenario(
  "Flow: a plan started to build forecasts no End menu, and its Steps before it are done",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-flow-alone",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement" },
        });
        expect(statesOf(yield* laneNow("r-plan-flow-alone", "succeeded"))).toEqual([
          ["spec", "done"],
          ["tickets", "done"],
        ]);
      }),
    ),
);

scenario(
  "a plan started to build whose tickets cannot be built fails with why, and asks nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* rig.queueOutputs([SPEC, TICKETS, TICKETS]);
        yield* repositories("r-plan-alone-bad", THREE_REPOS);
        yield* fs.remove(`${rig.projectDir}/web/.git`, { recursive: true });

        const result = yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-alone-bad",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement" },
        });

        expect(reasonOf(result)).toContain(
          "These repositories are named by a ticket but not checked out",
        );
        expect(yield* questions("r-plan-alone-bad")).toEqual([]);
        expect(started).toEqual([]);
      }),
    ),
);

const ticketed = (
  runId: string,
  file: string,
  title: string,
  benchmark?: typeof BenchmarkPlan.Encoded,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const issues = `${runDir(dir, runId)}/plan/issues`;
    yield* fs.makeDirectory(issues, { recursive: true });
    yield* fs.writeFileString(`${runDir(dir, runId)}/plan/SPEC.md`, "# The spec\n");
    const named = pipe(file, Str.replace(/\.md$/, ".benchmark.json"));
    if (benchmark !== undefined) {
      yield* fs.writeFileString(`${issues}/${named}`, asJson(benchmark));
    }
    yield* fs.writeFileString(
      `${issues}/${file}`,
      Arr.join(
        [
          `# ${title}`,
          "",
          "**Blocked by:** None",
          `**Domain:** ${benchmark === undefined ? "general" : "performance"}`,
          ...(benchmark === undefined ? [] : ["", `**Benchmark:** ${named}`]),
          "",
          "**Checks:** unit",
          "",
          `- [ ] ${title}`,
          "",
        ],
        "\n",
      ),
    );
    return `${issues}/${named}`;
  }).pipe(Effect.orDie);

const speedUp: (metrics: typeof BenchmarkPlan.Encoded.metrics) => typeof BenchmarkPlan.Encoded = (
  metrics,
) => ({
  harness: { commits: [], paths: ["bench"] },
  commands: [
    { name: "bench", executable: "sh", argv: ["bench/bench.sh", `${rig.root}/bench-runs`] },
  ],
  metrics,
  samples: 4,
});

const unrooted = (prompt: string) =>
  pipe(
    prompt,
    Str.slice(Option.getOrElse(pipe(prompt, Str.indexOf("Work source")), () => 0)),
    Str.replaceAll(dir, "<state>"),
    Str.replaceAll(rig.root, "<root>"),
    Str.replaceAll(/\bhead [0-9a-f]{12}\b/g, "head <head>"),
  );

scenario(
  "a plan chained into implement writes a speed-up ticket's criterion as a Measurement, which its Slice builder takes with collie measure, and a plain ticket as before",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const build = "r-plan-speed-implement";
        const { bin, forge } = yield* onSlices(build);
        const harness = yield* harnessCommit({ "bench/bench.sh": CYCLE_BENCH });
        yield* exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir });
        const benchmark = yield* ticketed(
          "r-plan-speed",
          "01-faster.md",
          "search answers in less time",
          speedUp([STEADY_PRIMARY, SIZE_GUARDRAIL]),
        );
        yield* ticketed("r-plan-speed", "02-plain.md", "search reads its own index");
        yield* rig.queueOutputs([
          SPEC,
          TICKETS,
          { writes: [], output: null, status: "working" },
          CLEAN_SYNTHESIS,
          slicedAs("made search read its own index"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-speed",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement" },
        });
        const input = { plan: `${runDir(dir, "r-plan-speed")}/plan`, ...FINISH };
        expect(Arr.map(started, (one) => [one.workflow, one.input])).toEqual([
          ["implement", input],
        ]);

        const ready = yield* Deferred.make<Effect.Success<typeof Host>>();
        const running = yield* Effect.forkChild(
          ran({
            entry: shipped("implement"),
            runId: build,
            input,
            options: started[0]!.options,
            host: Layer.effect(Host)(
              Host.pipe(Effect.tap((host) => Deferred.succeed(ready, host))),
            ),
          }),
        );
        const agents = `${dir}/agents/${build}`;
        yield* until(
          () =>
            fs.exists(`${agents}/01-faster.md.prompt.md`).pipe(Effect.orElseSucceed(() => false)),
          (there) => there,
        );
        const faster = pipe(yield* asked(build, "01-faster.md"), Str.replaceAll(/\s+/g, " "));
        for (const pass of ["calibration", "final"]) {
          expect(faster).toMatch(
            new RegExp(`collie measure --base \\S+ --plan ${benchmark} --pass ${pass}`),
          );
        }

        const plan = { ...speedUp([STEADY_PRIMARY, SIZE_GUARDRAIL]) };
        yield* fs.writeFileString(
          benchmark,
          asJson({ ...plan, harness: { ...plan.harness, commits: [harness] } }),
        );
        const base = yield* originHead();
        const host = yield* Deferred.await(ready);
        const measured = (pass: string) =>
          host.measure({
            runId: build,
            base,
            cwd: rig.projectDir,
            plan: { ...plan, harness: { ...plan.harness, commits: [harness] } },
            pass,
          });
        yield* measured("calibration");
        yield* exec(["sh", "-c", "echo 3 > count && git add count && git commit -qm faster"], {
          cwd: rig.projectDir,
        });
        const { measurement: final } = yield* measured("final");
        yield* exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir });
        yield* fs.writeFileString(
          `${agents}/01-faster.md.json`,
          asJson({ ...SLICE_BUILT, changed: "made search faster" }),
        );
        yield* (yield* rig.startCore()).report(`${build}-build-r1`, "idle");
        expect(said(yield* Fiber.join(running))).toBe(SLICES_MR);
        yield* bin.restore();

        const plain = yield* asked(build, "02-plain.md");
        expect(plain).not.toContain("collie measure");
        yield* matchGolden(unrooted(plain));
        expect(unrooted(plain)).toBe(yield* readText(GOLDEN));

        const mr = pipe(yield* asked(build, "mr"), Str.replaceAll(/\s+/g, " "));
        expect(verdictsOf(final)).toEqual(["bench.count gain", "bench.size no-change"]);
        expect(mr).toContain(`final Measurement ${final.id}: bench.count gain`);
        expect(mr).toContain("bench.size no-change");
        expect(mr).toContain(
          "For measurements, report the measured results and metric verdicts in ordinary terms.",
        );
      }),
    ),
);

scenario(
  "a ticket's benchmark plan the decoder refuses fails the plan's tickets step with its reason, before any implement Run starts",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* ticketed(
          "r-plan-two-primaries",
          "01-faster.md",
          "search answers in less time",
          speedUp([STEADY_PRIMARY, { ...SIZE_GUARDRAIL, role: "primary" }]),
        );
        yield* rig.queueOutputs([SPEC, TICKETS]);

        const result = yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-two-primaries",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement" },
        });

        expect(reasonOf(result)).toContain(
          "01-faster.benchmark.json: a plan declares exactly one primary metric, not 2",
        );
        expect(started).toEqual([]);
        expect(statesOf(yield* laneNow("r-plan-two-primaries", "failed"))).toContainEqual([
          "tickets",
          "failed",
        ]);
      }),
    ),
);

const fork = (name: Shipped, id: string, agents: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(
        `${rig.root}/user/workflows/${id}.workflow.ts`,
        Arr.join(
          [
            `import shipped from "${ROOT}workflows/${name}.workflow.ts";`,
            `import { defineWorkflow } from "collie";`,
            `export default defineWorkflow({ ...shipped, id: "${id}", agents: ${agents} });`,
            "",
          ],
          "\n",
        ),
      ),
    ),
    Effect.as(`${rig.root}/user/workflows/${id}.workflow.ts`),
    Effect.orDie,
  );

const launched = () =>
  rig.calls().pipe(
    Effect.flatMap((calls) =>
      Effect.forEach(
        Arr.filter(calls, (call) => call.cmd === "terminal.run"),
        (call) =>
          Schema.decodeUnknownEffect(Schema.Array(Schema.String))(call.params?.argv).pipe(
            Effect.map((argv) => ({
              kind: Option.getOrElse(Arr.last(Str.split(harnessOf(argv) ?? "", "/")), () => ""),
              args: Arr.join(argv, " "),
            })),
          ),
      ),
    ),
    Effect.orDie,
  );

const REVIEW = {
  verdict: "findings",
  findings: [{ severity: "major", title: "the guard is on the wrong side", file: "src/a.ts" }],
};
const SYNTHESIS = {
  verdict: "findings",
  summary: "It moves the guard. It moves it to the wrong side of the branch.",
  findings: [{ severity: "major", title: "the guard is on the wrong side", file: "src/a.ts" }],
  dropped: [],
  fixed: [],
};

once(
  "a fork that moves the reviewer role has every reviewer of review there, and the rest is the original's",
  () =>
    runEffect(
      Effect.gen(function* () {
        const entry = yield* fork(
          "review",
          "review-on-pi",
          `{ ...shipped.agents, roles: { ...shipped.agents?.roles, reviewer: { harness: "pi", model: "openai-codex/gpt-6-astra", effort: "max" } } }`,
        );
        yield* rig.queueOutputs([SYNTHESIS]);
        yield* parked({
          entry,
          runId: "r-review-pi",
          input: { target: "branch:main...HEAD" },
          decision: "post-1",
        });

        for (const one of yield* launched()) {
          expect(one.kind).toBe("pi");
          expect(one.args).toContain("--model openai-codex/gpt-6-astra --thinking max");
        }
        expect(yield* launched()).toHaveLength(1);
        expect(yield* asked("r-review-pi", "review-1")).toContain(
          "Review target: branch:main...HEAD",
        );
      }),
    ),
);

once(
  "a fork that seats a panel of reviewers has one review from each, reconciled on the first seat",
  () =>
    runEffect(
      Effect.gen(function* () {
        const entry = yield* fork(
          "review",
          "review-panel",
          `{ ...shipped.agents, roles: { ...shipped.agents?.roles, reviewer: [{ harness: "claude", model: "opus", effort: "medium" }, { harness: "pi", model: "openai-codex/gpt-6-astra", effort: "max" }] } }`,
        );
        yield* rig.queueOutputs([REVIEW, REVIEW, SYNTHESIS]);
        yield* parked({
          entry,
          runId: "r-review-panel",
          input: { target: "branch:main...HEAD" },
          decision: "post-1",
        });

        const byPersona = Rec.fromEntries(
          Arr.map(
            yield* launched(),
            (one) =>
              [
                String(/agents\/r-review-panel\/([^ ]+)\.persona\.md/.exec(one.args)?.[1]),
                one.kind,
              ] as const,
          ),
        );
        expect(byPersona).toEqual({ "review-1": "claude", "review-2": "pi", synthesize: "claude" });
        const fanIn = yield* asked("r-review-panel", "synthesize");
        expect(fanIn).toContain(`${dir}/agents/r-review-panel/review-1.json`);
        expect(fanIn).toContain(`${dir}/agents/r-review-panel/review-2.json`);
      }),
    ),
);

scenario(
  "review reviews the target, reconciles it, and leaves the prose and the findings behind",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SYNTHESIS]);

        yield* parked({
          entry: shipped("review"),
          runId: "r-review",
          input: { target: "branch:main...HEAD" },
          options: { risks: "security" },
          decision: "post-1",
        });

        expect(yield* prompts()).toHaveLength(1);
        const first = yield* asked("r-review", "review-1");
        expect(first).toContain("Review target: branch:main...HEAD");
        expect(first).toContain("Additional axes requested for this change: security");
        expect(first).toContain("Iteration 1 of at most 1");
        expect(first).toContain("You may be the only reviewer of this change");

        const fs = yield* FileSystem.FileSystem;
        const where = runDir(dir, "r-review");
        expect(yield* fs.readFileString(`${where}/review.md`)).toContain("It moves the guard.");
        expect(yield* fs.readFileString(`${where}/findings.json`)).toContain(
          "the guard is on the wrong side",
        );
      }),
    ),
);

scenario("review without its forge reviews the worktree and offers no Post", () =>
  runEffect(
    Effect.gen(function* () {
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      const forge = yield* forgeOnPath(bin, "github", {
        installed: true,
        loggedIn: [],
        login: null,
        mrs: [],
      });
      yield* repository();
      yield* rig.queueOutputs([SYNTHESIS]);
      const rows = yield* parked({
        entry: shipped("review"),
        runId: "r-review-without-forge",
        input: { target: "mr:github.com/owner/repo#30" },
        decision: "post-1",
      });
      expect(yield* asked("r-review-without-forge", "review-1")).toContain(
        "Review target: worktree",
      );
      expect(optionsOf(rows, "post-1")).toEqual(["Don't post"]);
      expect(recommendedOf(rows, "post-1")).toEqual({
        recommended: "Don't post",
        shortfall: null,
      });
      expect(forge.requests()).toEqual([]);
      expect(Arr.filter(yield* forge.calls(), (line) => pipe(line, Str.startsWith("pr ")))).toEqual(
        [],
      );
      yield* bin.restore();
    }),
  ),
);

scenario("an Input the review was not given is said to be not given", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([SYNTHESIS]);
      yield* parked({
        entry: shipped("review"),
        runId: "r-review-bare",
        input: { target: "branch:main...HEAD", plan: "", proves: "" },
        decision: "post-1",
      });

      const first = yield* asked("r-review-bare", "review-1");
      expect(first).toContain("Spec: not given");
      expect(first).toContain(
        "Outcome the change has to prove (not given means unclassified): not given",
      );
    }),
  ),
);

scenario(
  "posting is offered for a merge request and nothing else, and a note that did not land asks again",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repository();
        yield* exec(["git", "branch", "feature"], { cwd: rig.projectDir });
        const worktrees = () =>
          exec(["git", "worktree", "list"], { cwd: rig.projectDir }).pipe(
            Effect.map((listed) => listed.stdout),
          );
        const before = yield* worktrees();
        yield* rig.queueOutputs([SYNTHESIS]);
        const target = "branch:main...feature";
        const rows = yield* parked({
          entry: shipped("review"),
          runId: "r-review-branch",
          input: { target },
          decision: "post-1",
        });

        expect(optionsOf(rows, "post-1")).toEqual([
          "Fix findings",
          "Fix findings in a full implement run",
          "Don't post",
        ]);
        expect(recommendedOf(rows, "post-1")).toEqual({
          recommended: "Fix findings",
          shortfall: null,
        });

        const result = yield* answered({
          entry: shipped("review"),
          runId: "r-review-branch",
          input: { target },
          decision: "post-1",
          value: "Don't post",
        });
        expect(said(result)).toBe("1 finding(s), not posted");
        expect(yield* worktrees()).toBe(before);
      }),
    ),
);

scenario(
  "a merge request target is offered the post, and the fix is an implementer on this run",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fixed = {
          verdict: "clean",
          findings: [],
          fixed: [{ title: "moved the guard" }],
          disputed: [],
          checks: [{ name: "test" }],
        };
        const settled = {
          verdict: "clean",
          summary: "It moves the guard. Nothing is wrong with it now.",
          findings: [],
          dropped: [],
          fixed: [{ title: "the guard is on the wrong side", file: "src/a.ts" }],
        };
        yield* rig.queueOutputs([SYNTHESIS, fixed, settled]);
        yield* repository();
        yield* exec(["git", "branch", "fix-the-guard"], { cwd: rig.projectDir });
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            {
              project: "gitlab.example.com/group/project",
              iid: "42",
              state: "open",
              author: "tester",
              sourceBranch: "fix-the-guard",
            },
          ],
        });
        const target = "mr:gitlab.example.com/group/project!42";
        const rows = yield* parked({
          entry: shipped("review"),
          runId: "r-review-mr",
          input: { target },
          decision: "post-1",
        });
        expect(optionsOf(rows, "post-1")).toContain("Post");

        yield* answeredThen({
          entry: shipped("review"),
          runId: "r-review-mr",
          input: { target },
          decision: "post-1",
          value: "Fix findings",
          until: "post-2",
        });

        expect(yield* prompts()).toHaveLength(3);
        expect(yield* asked("r-review-mr", "review-2-1")).toContain("Iteration 2");
        const fix = yield* asked("r-review-mr", "fix");
        expect(fix).toContain(`Project root: ${rig.root}/.collie/worktrees/project/fix-the-guard`);
        expect(fix).toContain("the checkout of `fix-the-guard`");
        expect(yield* clearance("r-review-mr", "fix")).toBe(
          "Cleared for this step: pushing new commits to fix-the-guard on origin (https://gitlab.example.com/group/project) with a plain push.",
        );
        expect(fix).not.toContain("glab mr checkout");
        expect(fix).toContain("never the whole suite");
        expect(fix).not.toContain("Run the project's checks");
        expect(yield* persona("r-review-mr", "fix")).toContain("You are an implementer");
        const rows2 = yield* parked({
          entry: shipped("review"),
          runId: "r-review-mr",
          input: { target },
          decision: "post-2",
        });
        expect(optionsOf(rows2, "post-2")).not.toContain("Fix findings");
      }),
    ),
);

const REVIEWED = {
  gitlab: {
    diff: "glab mr diff 30 --repo gitlab.example.com/group/app",
    view: "glab mr view 30 --repo gitlab.example.com/group/app",
    other: "gh",
  },
  github: {
    diff: "gh pr diff 30 --repo owner/repo",
    view: "gh pr view 30 --repo owner/repo",
    other: "glab",
  },
} as const;

const REVIEW_HEAD = "1234567890abcdef1234567890abcdef12345678";

for (const name of ["gitlab", "github"] as const) {
  const noun = name === "gitlab" ? "merge request" : "pull request";
  const target = mrTarget(PROJECT[name], "30");
  const reviewing = () =>
    Effect.gen(function* () {
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      const forge = yield* forgeOnPath(bin, name, {
        installed: true,
        loggedIn: [FORGE_HOST[name]],
        login: "tester",
        mrs: [
          { project: PROJECT[name], iid: "30", state: "open", author: "ann", head: REVIEW_HEAD },
        ],
      });
      return { bin, forge };
    });
  const posted = (runId: string, synthesis: typeof SYNTHESIS) =>
    Effect.gen(function* () {
      const { bin, forge } = yield* reviewing();
      yield* rig.queueOutputs([synthesis]);
      const rows = yield* parked({
        entry: shipped("review"),
        runId,
        input: { target },
        decision: "post-1",
      });
      const choice = synthesis.findings.length === 0 ? "Post and approve 1234567" : "Post";
      expect(optionsOf(rows, "post-1")).toContain(choice);
      expect(optionsOf(rows, "post-1")).not.toContain(
        synthesis.findings.length === 0 ? "Post" : "Post and approve 1234567",
      );
      const review = yield* asked(runId, "review-1");
      expect(review).toContain(REVIEWED[name].diff);
      expect(review).toContain(REVIEWED[name].view);
      expect(review).not.toMatch(new RegExp(`\\b${REVIEWED[name].other}\\b`));
      const result = yield* answered({
        entry: shipped("review"),
        runId,
        input: { target },
        decision: "post-1",
        value: choice,
      });
      yield* bin.restore();
      return {
        said: said(result) || refusedWith(result),
        model: yield* forge.model(),
        requests: forge.requests(),
      };
    });

  scenario(
    `review input on ${name}: a push while the initial reviewer reads invalidates its attribution`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewing();
          const runId = `r-review-input-${name}`;
          yield* rig.queueOutputs(byHand([null]));
          const status = yield* driven(
            { entry: shipped("review"), runId, input: { target } },
            (run) =>
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const output = `${dir}/agents/${runId}/review-1.json`;
                yield* until(
                  () => fs.exists(`${dir}/agents/${runId}/review-1.prompt.md`).pipe(Effect.orDie),
                  (ready) => ready,
                );
                const before = yield* forge.model();
                yield* forge.set({
                  ...before,
                  mrs: Arr.map(before.mrs, (one) => ({
                    ...one,
                    head: "abcdef1234567890abcdef1234567890abcdef12",
                  })),
                });
                yield* fs.writeFileString(output, asJson(SYNTHESIS)).pipe(Effect.orDie);
                yield* until(
                  () => Effect.all([run.status, run.asked]),
                  ([status, rows]) =>
                    status.status === "failed" ||
                    Arr.some(rows, (row) => row.decision === "post-1"),
                );
                return yield* run.status;
              }),
          );
          expect(status.status).toBe("failed");
          expect(outcomeText(status)).toContain("reviewed head changed");
          expect(Rec.values((yield* forge.model()).notes ?? {})).toEqual([]);
          yield* bin.restore();
        }),
      ),
  );

  scenario(`review on ${name} offers neither fix path on another author's branch`, () =>
    runEffect(
      Effect.gen(function* () {
        yield* reviewedBranch();
        yield* exec(["git", "remote", "set-url", "upstream", `https://${PROJECT[name]}.git`], {
          cwd: rig.projectDir,
        });
        const { bin, forge } = yield* reviewing();
        const model = yield* forge.model();
        yield* forge.set({
          ...model,
          mrs: Arr.map(model.mrs, (one) => ({ ...one, sourceBranch: "feature" })),
        });
        yield* rig.queueOutputs([SYNTHESIS]);
        const rows = yield* parked({
          entry: shipped("review"),
          runId: `r-unowned-review-${name}`,
          input: { target },
          decision: "post-1",
        });
        expect(optionsOf(rows, "post-1")).toEqual(["Post", "Don't post"]);
        expect(
          Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-1"))?.prompt,
        ).toContain("Collie never pushes to someone else's branch");
        expect(yield* prompts()).toHaveLength(1);
        yield* bin.restore();
      }),
    ),
  );

  scenario(
    `review ledger on ${name}: resolving a renamed dispute by id permits an approval request`,
    () =>
      runEffect(
        Effect.gen(function* () {
          yield* reviewedBranch();
          yield* exec(["git", "remote", "set-url", "upstream", `https://${PROJECT[name]}.git`], {
            cwd: rig.projectDir,
          });
          const { bin, forge } = yield* reviewing();
          const model = yield* forge.model();
          yield* forge.set({
            ...model,
            mrs: Arr.map(model.mrs, (one) => ({
              ...one,
              author: "tester",
              sourceBranch: "feature",
            })),
          });
          const finding = { id: "F1", severity: "major", file: "src/old.ts", title: "guard input" };
          yield* rig.queueOutputs([
            { ...SYNTHESIS, findings: [finding] },
            {
              verdict: "clean",
              fixed: [],
              disputed: [{ ...finding, reason: "the caller guards it" }],
              checks: [],
            },
            { ...SYNTHESIS, findings: [{ ...finding, file: "src/new.ts", status: "fixed" }] },
          ]);
          const run = {
            entry: shipped("review"),
            runId: `r-dispute-id-${name}`,
            input: { target },
          };
          const first = yield* parked({ ...run, decision: "post-1" });
          expect(optionsOf(first, "post-1")).toContain("Fix findings");
          expect(optionsOf(first, "post-1")).toContain("Fix findings in a full implement run");
          const next = yield* answeredThen({
            ...run,
            decision: "post-1",
            value: "Fix findings",
            until: "post-2",
          });
          expect(optionsOf(next, "post-2")).toContain("Post and approve 1234567");
          const result = yield* answered({
            ...run,
            decision: "post-2",
            value: "Post and approve 1234567",
          });
          expect(said(result)).toContain("approved");
          expect((yield* forge.model()).approved ?? []).toHaveLength(1);
          yield* bin.restore();
        }),
      ),
  );

  for (const resolution of ["fixed list", "retained finding"] as const) {
    scenario(
      `review ledger on ${name}: new identities preserve earlier resolutions via ${resolution}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            yield* reviewedBranch();
            yield* exec(["git", "remote", "set-url", "upstream", `https://${PROJECT[name]}.git`], {
              cwd: rig.projectDir,
            });
            const { bin, forge } = yield* reviewing();
            const model = yield* forge.model();
            yield* forge.set({
              ...model,
              mrs: Arr.map(model.mrs, (one) => ({ ...one, sourceBranch: "feature" })),
            });
            const runId = `r-ledger-ids-${name}`;
            const earlier = { severity: "major", file: "src/old.ts", title: "guard input" };
            yield* rig.queueOutputs([
              { ...SYNTHESIS, findings: [earlier] },
              { verdict: "clean", fixed: [earlier], disputed: [], checks: [] },
              {
                ...SYNTHESIS,
                findings: [
                  { severity: "minor", file: "src/new.ts", title: "close handle" },
                  { id: `${runId}-F2`, severity: "minor", title: "check response" },
                  ...(resolution === "retained finding"
                    ? [{ ...earlier, id: `${runId}-F1`, status: "fixed" }]
                    : []),
                ],
                fixed: resolution === "fixed list" ? [earlier] : [],
              },
            ]);
            yield* driven({ entry: shipped("review"), runId, input: { target } }, (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (rows) => Arr.some(rows, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Fix findings");
                const [status, rows] = yield* until(
                  () => Effect.all([run.status, run.asked]),
                  ([status, rows]) =>
                    status.status === "failed" ||
                    Arr.some(rows, (row) => row.decision === "post-2"),
                );
                expect(status.status).not.toBe("failed");
                expect(optionsOf(rows, "post-2")).toContain("Post");
                expect(yield* findingsIn(runDir(dir, runId))).toMatchObject([
                  { id: `${runId}-F3`, title: "close handle", status: "open" },
                  { id: `${runId}-F2`, title: "check response", status: "open" },
                  { id: `${runId}-F1`, title: "guard input", status: "fixed" },
                ]);
              }),
            );
            yield* bin.restore();
          }),
        ),
    );
  }

  for (const mode of [
    "partial",
    "force push",
    "unchanged",
    "resolved",
    "clean start",
    "unposted",
  ] as const) {
    scenario(
      `review ledger on ${name}: ${mode === "partial" ? "Review again carries earlier findings and posts the interdiff's status changes" : mode}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge } = yield* reviewing();
            const first = `r-ledger-${name}-first`;
            const next = `r-ledger-${name}-next`;
            const findings = [
              {
                id: "F1",
                status: "open",
                severity: "major",
                file: "src/a.ts",
                title: "guard the input",
                detail: "An empty input crashes the request.",
              },
              {
                id: "F2",
                status: "open",
                severity: "major",
                file: "src/b.ts",
                title: "close the handle",
                detail: "The unchanged handle leaks after every request.",
              },
            ];
            yield* rig.queueOutputs([
              {
                ...SYNTHESIS,
                verdict: mode === "clean start" ? "clean" : "findings",
                findings: mode === "clean start" ? [] : findings,
              },
              {
                ...SYNTHESIS,
                findings: Arr.map(findings, (one) => ({
                  ...one,
                  status:
                    one.id === "F1"
                      ? mode === "force push"
                        ? "obsolete"
                        : mode === "unchanged" || mode === "clean start" || mode === "unposted"
                          ? "open"
                          : "fixed"
                      : mode === "resolved"
                        ? "obsolete"
                        : "open",
                })),
              },
            ]);
            const entry = shipped("review");
            yield* parked({ entry, runId: first, input: { target }, decision: "post-1" });
            yield* answered({
              entry,
              runId: first,
              input: { target },
              decision: "post-1",
              value:
                mode === "unposted"
                  ? "Don't post"
                  : mode === "clean start"
                    ? "Post and approve 1234567"
                    : "Post",
            });
            const ledger = yield* findingsIn(runDir(dir, first));
            expect(ledger).toMatchObject(
              mode === "clean start"
                ? []
                : [
                    {
                      id: "F1",
                      status: "open",
                      head: REVIEW_HEAD,
                      note:
                        mode === "unposted"
                          ? ""
                          : `<!-- collie:${first} round 1 at ${REVIEW_HEAD} by tester -->`,
                    },
                    {
                      id: "F2",
                      status: "open",
                      head: REVIEW_HEAD,
                      note:
                        mode === "unposted"
                          ? ""
                          : `<!-- collie:${first} round 1 at ${REVIEW_HEAD} by tester -->`,
                    },
                  ],
            );
            const head = "abcdef1234567890abcdef1234567890abcdef12";
            const model = yield* forge.model();
            yield* forge.set({
              ...model,
              ancestry: { [head]: mode === "force push" ? [] : [REVIEW_HEAD] },
              mrs: Arr.map(model.mrs, (one) => ({
                ...one,
                head,
                interdiff: "@@ -1 +1 @@\n-crash()\n+guard()",
                diff: "@@ -1 +1 @@\n-full_old()\n+full_new()",
              })),
            });
            const declared = declaredByModule((yield* loadEntry(entry)).metadata);
            const facts: ActionFacts = {
              outcome: "review",
              succeeded: true,
              branch: null,
              mrUrl: null,
              planIssues: 0,
              disposed: false,
              openFindings: 2,
              diffTarget: target,
              claim: null,
            };
            const offer = Option.getOrThrow(
              Arr.findFirst(
                offersFrom(declared, facts, { self: idOf("review") }),
                (one) => one.title === "Review again",
              ),
            );
            const filled = inputsFor(offer, {
              runId: first,
              runDir: runDir(dir, first),
              facts,
              input: { target },
            });
            expect(filled.previous).toBe(first);
            const previous = yield* Schema.decodeUnknownEffect(Schema.String)(filled.previous).pipe(
              Effect.orDie,
            );
            const rows = yield* parked({
              entry,
              runId: next,
              input: { target },
              options: { previous },
              decision: "post-1",
            });
            const prompt = yield* asked(next, "review-1");
            if (mode === "clean start") {
              expect(prompt).toContain("Earlier findings ledger:\n[]");
            } else {
              expect(prompt).toContain('"id": "F1"');
              expect(prompt).toContain('"id": "F2"');
              expect(prompt).toContain('"status": "open"');
            }
            if (mode === "force push") {
              expect(prompt).toContain("+full_new()");
              expect(prompt).not.toContain("+guard()");
            } else {
              expect(prompt).toContain("+guard()");
              expect(prompt).not.toContain("+full_new()");
            }
            expect(prompt).not.toContain(REVIEWED[name].diff);
            const choice = mode === "resolved" ? "Post and approve abcdef1" : "Post";
            expect(optionsOf(rows, "post-1")).toContain(choice);
            expect(optionsOf(rows, "post-1")).not.toContain(
              mode === "resolved" ? "Post" : "Post and approve abcdef1",
            );
            yield* answered({
              entry,
              runId: next,
              input: { target },
              decision: "post-1",
              value: choice,
            });
            const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
            expect(notes).toHaveLength(mode === "unchanged" || mode === "unposted" ? 1 : 2);
            if (mode === "unposted") {
              expect(notes[0]).toContain("An empty input crashes the request.");
              expect(notes[0]).toContain("The unchanged handle leaks after every request.");
              expect(notes[0]).toContain(`<!-- collie:${next} round 1 at ${head} by tester -->`);
            } else if (mode === "clean start") {
              expect(notes[1]).toContain("F1: open");
              expect(notes[1]).toContain("An empty input crashes the request.");
            } else if (mode !== "unchanged") {
              expect(notes[1]).toContain(mode === "force push" ? "F1: obsolete" : "F1: fixed");
              expect(notes[1]).toContain(mode === "resolved" ? "F2: obsolete" : "F2: still open");
              expect(notes[1]).not.toContain("The unchanged handle leaks");
              expect(notes[1]).not.toContain("close the handle");
              if (mode === "force push") {
                expect(notes[1]).not.toContain("F1: fixed");
              }
              if (mode === "resolved") {
                expect(notes[1]).toContain(`all findings fixed at \`${head}\``);
              }
            }
            expect((yield* forge.model()).approved ?? []).toHaveLength(
              mode === "resolved" || mode === "clean start" ? 1 : 0,
            );
            yield* bin.restore();
          }),
        ),
    );
  }

  scenario(
    `a review of a ${name} ${noun} reads it with that forge's commands, and posting a clean one approves it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const clean = { ...SYNTHESIS, verdict: "clean", findings: [] };
          const runId = `r-review-${name}-clean`;
          const { said: message, model, requests } = yield* posted(runId, clean);
          expect(message).toContain("approved");
          const notes = Rec.values(model.notes ?? {}).flat();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toStartWith(`Review at ${REVIEW_HEAD}\n`);
          expect(Str.split(notes[0] ?? "", "\n").at(-1)).toBe(
            `<!-- collie:${runId} round 1 at ${REVIEW_HEAD} by tester -->`,
          );
          expect(model.approved ?? []).toHaveLength(1);
          expect(
            Arr.map(
              Arr.filter(
                requests,
                (one) => one.method === "POST" && !Str.endsWith("/graphql")(one.url),
              ),
              (one) => one.body,
            ),
          ).toEqual([
            { body: notes[0] ?? "" },
            name === "gitlab" ? { sha: REVIEW_HEAD } : { event: "APPROVE", commit_id: REVIEW_HEAD },
          ]);
        }),
      ),
  );

  scenario(
    `posting a review of a ${name} ${noun} with findings left notes it and approves nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { said: message, model } = yield* posted(`r-review-${name}-findings`, SYNTHESIS);
          expect(message).toContain("posted the review to");
          expect(message).not.toContain("approve");
          expect(Rec.values(model.notes ?? {})).toHaveLength(1);
          expect(model.approved ?? []).toEqual([]);
        }),
      ),
  );

  scenario(`review posting on ${name}: replay after the note landed posts it once`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* reviewing();
        const runId = `r-post-restart-${name}`;
        const options = { entry: shipped("review"), runId, input: { target } };
        yield* rig.queueOutputs([SYNTHESIS]);
        yield* parked({ ...options, decision: "post-1" });
        const accepted = yield* Deferred.make<void>();
        const stopping: HostOverride = Layer.effect(Host)(
          Effect.gen(function* () {
            const host = yield* Host;
            return Host.of({
              ...host,
              post: (asked) =>
                host.post(asked).pipe(
                  Effect.tap(() => Deferred.succeed(accepted, undefined)),
                  Effect.andThen(Effect.never),
                ),
            });
          }),
        );
        yield* driven({ ...options, restarted: true, host: stopping }, (run) =>
          Effect.gen(function* () {
            yield* run.answer("post-1", "Post");
            yield* Deferred.await(accepted);
          }),
        );
        const status = yield* driven({ ...options, restarted: true }, (run) => ended(run.status));
        expect(outcomeText(status)).toContain("posted the review");
        const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
        expect(notes).toHaveLength(1);
        expect(Str.split(notes[0] ?? "", "\n").at(-1)).toBe(
          `<!-- collie:${runId} round 1 at ${REVIEW_HEAD} by tester -->`,
        );
        expect(
          Arr.filter(
            forge.requests(),
            (one) => one.method === "POST" && !Str.endsWith("/graphql")(one.url),
          ),
        ).toHaveLength(1);
        yield* bin.restore();
      }),
    ),
  );

  scenario(
    `review posting on ${name}: a moved head returns to the menu without posting or approving`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewing();
          const runId = `r-stale-review-${name}`;
          const options = { entry: shipped("review"), runId, input: { target } };
          yield* rig.queueOutputs([{ ...SYNTHESIS, verdict: "clean", findings: [] }]);
          yield* parked({ ...options, decision: "post-1" });
          const before = yield* forge.model();
          yield* forge.set({
            ...before,
            mrs: Arr.map(before.mrs, (one) => ({
              ...one,
              head: "abcdef1234567890abcdef1234567890abcdef12",
            })),
          });
          const rows = yield* answeredThen({
            ...options,
            decision: "post-1",
            value: "Post and approve 1234567",
            until: "post-2",
          });
          expect(optionsOf(rows, "post-2")).toContain("Don't post");
          const fs = yield* FileSystem.FileSystem;
          expect(yield* fs.readFileString(`${runDir(dir, runId)}/log.txt`)).toContain(
            `${target} is no longer open at ${REVIEW_HEAD}; no review posted`,
          );
          const restarted = yield* parked({ ...options, decision: "post-2" });
          expect(optionsOf(restarted, "post-2")).toContain("Don't post");
          const after = yield* forge.model();
          expect(Rec.values(after.notes ?? {}).flat()).toEqual([]);
          expect(after.approved ?? []).toEqual([]);
          expect(
            Arr.filter(
              forge.requests(),
              (one) => one.method === "POST" && !Str.endsWith("/graphql")(one.url),
            ),
          ).toEqual([]);
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `a ${name} review publishes its public note while keeping an internal blocker unapproved`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-review-${name}-internal`;
          const internal = {
            ...SYNTHESIS,
            summary: "New test evidence is incomplete.",
            public_summary: "Updates profile verification. No runtime regression was found.",
            findings: [
              {
                severity: "blocker",
                title: "Record test reproduction evidence",
                file: "src/a.ts",
                detail: "No failing execution was recorded for the new test.",
                internal: true,
              },
            ],
          };
          const { model } = yield* posted(runId, internal);
          expect(Rec.values(model.notes ?? {}).flat()).toEqual([
            `Review at ${REVIEW_HEAD}\n\nUpdates profile verification. No runtime regression was found.\n\nNothing to fix.\n\n<!-- collie:${runId} round 1 at ${REVIEW_HEAD} by tester -->`,
          ]);
          expect(model.approved ?? []).toEqual([]);
          expect(yield* readText(`${runDir(dir, runId)}/review.md`)).toContain(
            "Record test reproduction evidence",
          );
          expect(yield* findingsIn(runDir(dir, runId))).toMatchObject(internal.findings);
          const prompt = yield* asked(runId, "review-1");
          expect(prompt).toContain("For an MR no Run built");
          expect(prompt).toContain("public_summary");
          expect(prompt).toContain('"internal": true');
        }),
      ),
  );

  scenario(`review posting on ${name}: self approval is shown on the card and never retried`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* reviewing();
        const runId = `r-refused-${name}-self`;
        const options = { entry: shipped("review"), runId, input: { target } };
        yield* rig.queueOutputs([{ ...SYNTHESIS, verdict: "clean", findings: [] }]);
        yield* parked({ ...options, decision: "post-1" });
        const reason = "You cannot approve your own merge request";
        const before = yield* forge.model();
        yield* forge.set({
          ...before,
          mrs: Arr.map(before.mrs, (one) => ({ ...one, author: "tester" })),
          refusesApproval: reason,
        });
        const status = yield* driven({ ...options, restarted: true }, (run) =>
          Effect.gen(function* () {
            yield* run.answer("post-1", "Post and approve 1234567");
            return yield* ended(run.status);
          }),
        );
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(reason);
        const [card] = yield* buildBoard({
          env: { ...hostOf().env, stateDir: dir },
          runs: [
            runFacts({
              id: runId,
              workflow: idOf("review"),
              dir: runDir(dir, runId),
              project: rig.projectDir,
              cwd: rig.projectDir,
              mr: target,
              state: status.status === "failed" ? "failed" : "succeeded",
              note: status.status === "failed" ? status.reason : null,
              summary: status.status === "complete" ? outcomeText(status) : null,
            }),
          ],
          tasks: [],
          registered: [],
          proposals: [],
          only: runId,
          offers: () => Effect.succeed([]),
        });
        expect(card?.sentence).toContain(reason);
        const after = yield* forge.model();
        expect(after.approved ?? []).toEqual([]);
        expect(Rec.values(after.notes ?? {}).flat()).toHaveLength(1);
        const approvals = () =>
          Arr.filter(
            forge.requests(),
            (one) =>
              Str.endsWith(name === "gitlab" ? "/approve" : "/reviews")(one.url) &&
              one.method === "POST",
          );
        const expected: Array<Schema.Json> = [
          name === "gitlab" ? { sha: REVIEW_HEAD } : { event: "APPROVE", commit_id: REVIEW_HEAD },
        ];
        expect(Arr.map(approvals(), (one) => one.body)).toEqual(expected);
        const restarted = yield* driven({ ...options, restarted: true }, (run) =>
          ended(run.status),
        );
        expect(outcomeText(restarted)).toContain(reason);
        expect(approvals()).toHaveLength(expected.length);
        yield* bin.restore();
      }),
    ),
  );

  scenario(`a ${name} review rewords a leaking public summary before it asks what next`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* reviewing();
        const review = {
          entry: shipped("review"),
          runId: `r-review-${name}-leaking-summary`,
          input: { target },
        };
        const leaking = {
          ...SYNTHESIS,
          verdict: "clean",
          summary: "This Run found no product issue.",
          public_summary: "Check with collie verify before merging.",
          findings: [],
        };
        yield* rig.queueOutputs([
          leaking,
          { ...leaking, public_summary: "No product issue was found." },
        ]);
        yield* parked({ ...review, decision: "post-1" });
        expect(Arr.some(yield* prompts(), Str.includes('"collie verify"'))).toBe(true);
        const model = yield* forge.model();
        expect(model.notes ?? {}).toEqual({});
        yield* answered({ ...review, decision: "post-1", value: "Don't post" });
        yield* bin.restore();
      }),
    ),
  );
}

{
  const target = mrTarget(PROJECT.gitlab, "30");
  const reviewForge = (over?: {
    readonly author?: string;
    readonly assignees?: ReadonlyArray<string>;
    readonly sourceBranch?: string;
  }) =>
    Effect.gen(function* () {
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      const forge = yield* forgeOnPath(bin, "gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "tester",
        mrs: [
          {
            project: PROJECT.gitlab,
            iid: "30",
            state: "open",
            author: "ann",
            head: REVIEW_HEAD,
            ...over,
          },
        ],
      });
      return { bin, forge };
    });
  const reachHostPost: HostOverride = Layer.effect(Host)(
    Effect.map(Host, (host) =>
      Host.of({
        ...host,
        isOwnRepository: () => Effect.succeed(true),
      }),
    ),
  );

  scenario(
    "review public text: manual Post automatically rewords a public-text refusal within 2 attempts without prompting again",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewForge();
          const runId = "run-0036fe32";
          const leakingInitial = {
            ...SYNTHESIS,
            public_summary: "This Run found a missing check; run collie verify.",
            findings: [
              {
                severity: "major",
                title: "Missing null check in run-0036fe32",
                file: "src/a.ts",
                detail: "Run collie verify before merging.",
              },
            ],
          };
          const stillLeaking = {
            ...leakingInitial,
            public_summary: "Still mentions collie verify in the note.",
            findings: [
              {
                ...leakingInitial.findings[0],
                id: `${runId}-F1`,
              },
            ],
          };
          const cleanRewrite = {
            ...SYNTHESIS,
            public_summary: "One null-check issue needs attention before merging.",
            findings: [
              {
                id: `${runId}-F1`,
                severity: "major",
                title: "Guard against null input in the error handler",
                file: "src/a.ts",
                detail: "Add a null check before dereferencing the response body.",
              },
            ],
          };
          yield* rig.queueOutputs([leakingInitial, stillLeaking, cleanRewrite]);
          const status = yield* driven(
            { entry: shipped("review"), runId, input: { target }, host: reachHostPost },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (rows) => Arr.some(rows, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Post");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();

          expect(status.status).toBe("complete");
          expect(outcomeText(status)).toContain("posted the review to");
          const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("Guard against null input in the error handler");
          expect(notes[0]).not.toContain("collie verify");
          expect(notes[0]).not.toContain("This Run");
          expect(yield* wasAsked(runId, "post-reword-1-1-1")).toBe(true);
          expect(yield* wasAsked(runId, "post-reword-1-1-2")).toBe(true);
          const rewordPrompt = yield* asked(runId, "post-reword-1-1-1");
          expect(rewordPrompt).toContain('"collie verify"');
          expect(rewordPrompt).toContain("Missing null check in run-0036fe32");
        }),
      ),
  );

  scenario(
    "review public text: Follow-through automatically rewords a public-text refusal within 2 attempts without prompting the human",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewForge();
          const runId = "run-0036fe37";
          const followHost: HostOverride = Layer.effect(Host)(
            Effect.map(Host, (host) =>
              Host.of({
                ...host,
                isOwnRepository: () => Effect.succeed(true),
                config: (key) =>
                  key === "review.follow_through" ? Effect.succeed("true") : host.config(key),
                pinHead: () => Effect.succeed({ cwd: rig.projectDir }),
              }),
            ),
          );
          const leakingInitial = {
            ...SYNTHESIS,
            public_summary: "This Run found an issue; run collie verify.",
            findings: [
              {
                severity: "major",
                title: "Missing guard in run-0036fe37",
                file: "src/a.ts",
                detail: "Run collie verify to reproduce.",
              },
            ],
          };
          const cleanRewrite = {
            ...SYNTHESIS,
            public_summary: "One missing guard needs attention.",
            findings: [
              {
                id: `${runId}-F1`,
                severity: "major",
                title: "Guard empty payloads before parsing",
                file: "src/a.ts",
                detail: "Return early when the payload is empty.",
              },
            ],
          };
          yield* rig.queueOutputs([leakingInitial, cleanRewrite]);
          const { askedRows, status } = yield* driven(
            { entry: shipped("review"), runId, input: { target }, host: followHost },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () =>
                    Effect.all([
                      Effect.map(forge.model(), (m) => Rec.values(m.notes ?? {}).flat().length > 0),
                      Effect.map(run.asked, (rows) => rows.length > 0),
                      Effect.map(
                        run.status,
                        (s) => s.status === "failed" || s.status === "complete",
                      ),
                    ]),
                  ([hasNote, hasAsked, done]) => hasNote || hasAsked || done,
                );
                return { askedRows: yield* run.asked, status: yield* run.status };
              }),
          );
          yield* bin.restore();

          expect(status.status).not.toBe("failed");
          expect(askedRows).toEqual([]);
          const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("Guard empty payloads before parsing");
          expect(notes[0]).not.toContain("collie verify");
          expect(notes[0]).not.toContain("This Run");
          expect(yield* wasAsked(runId, "follow-reword-1-1")).toBe(true);
          const rewordPrompt = yield* asked(runId, "follow-reword-1-1");
          expect(rewordPrompt).toContain('"collie verify"');
          expect(rewordPrompt).toContain("Missing guard in run-0036fe37");
        }),
      ),
  );

  scenario(
    "review public text: exhausted 2-attempt auto-reword reports refusal and removes Post from Choices",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewForge();
          const runId = "run-0036fe33";
          const leaking = {
            ...SYNTHESIS,
            public_summary: "This Run found an issue; run collie verify.",
            findings: [
              {
                severity: "major",
                title: "Check collie verify output",
                file: "src/a.ts",
              },
            ],
          };
          const leakingRewrite = {
            ...leaking,
            findings: [
              {
                ...leaking.findings[0],
                id: `${runId}-F1`,
              },
            ],
          };
          yield* rig.queueOutputs([leaking, leakingRewrite, leakingRewrite]);
          const rows = yield* driven(
            { entry: shipped("review"), runId, input: { target }, host: reachHostPost },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (asked) => Arr.some(asked, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Post");
                return yield* until(
                  () => run.asked,
                  (asked) => Arr.some(asked, (row) => row.decision === "post-2"),
                );
              }),
          );
          yield* bin.restore();

          expect(yield* wasAsked(runId, "post-reword-1-1-1")).toBe(true);
          expect(yield* wasAsked(runId, "post-reword-1-1-2")).toBe(true);
          expect(yield* wasAsked(runId, "post-reword-1-1-3")).toBe(false);
          expect(optionsOf(rows, "post-2")).not.toContain("Post");
          expect(optionsOf(rows, "post-2")).toContain("Don't post");
          const prompt =
            Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-2"))
              ?.prompt ?? "";
          expect(prompt).toContain("collie verify");
          expect(Rec.values((yield* forge.model()).notes ?? {}).flat()).toEqual([]);
          expect(yield* findingsIn(runDir(dir, runId))).toMatchObject([
            {
              id: `${runId}-F1`,
              status: "open",
              severity: "major",
              head: REVIEW_HEAD,
              title: "Check collie verify output",
            },
          ]);
        }),
      ),
  );

  scenario(
    "review public text: reword rejects ledger changes and preserves original finding metadata",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewForge();
          const runId = "run-0036fe38";
          const leakingInitial = {
            ...SYNTHESIS,
            public_summary: "This Run found an issue; run collie verify.",
            findings: [
              {
                severity: "major",
                title: "Missing null check in run-0036fe38",
                file: "src/a.ts",
                detail: "Run collie verify before merging.",
              },
            ],
          };
          const loweredSeverity = {
            ...SYNTHESIS,
            public_summary: "One minor issue to check.",
            findings: [
              {
                id: `${runId}-F1`,
                status: "open",
                severity: "minor",
                title: "Guard against null input",
                file: "src/a.ts",
                detail: "Add a null check before dereferencing.",
              },
            ],
          };
          const validRewrite = {
            ...SYNTHESIS,
            public_summary: "One null-check issue needs attention before merging.",
            findings: [
              {
                id: `${runId}-F1`,
                status: "open",
                severity: "major",
                title: "Guard against null input in the error handler",
                file: "src/a.ts",
                detail: "Add a null check before dereferencing the response body.",
              },
            ],
          };
          yield* rig.queueOutputs([leakingInitial, loweredSeverity, validRewrite]);
          const status = yield* driven(
            { entry: shipped("review"), runId, input: { target }, host: reachHostPost },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (rows) => Arr.some(rows, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Post");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();

          expect(status.status).toBe("complete");
          expect(yield* wasAsked(runId, "post-reword-1-1-1")).toBe(true);
          expect(yield* wasAsked(runId, "post-reword-1-1-2")).toBe(true);
          const secondPrompt = yield* asked(runId, "post-reword-1-1-2");
          expect(secondPrompt).toContain("Previous rewrite rejected");
          expect(secondPrompt).toContain("severity");
          const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("Guard against null input in the error handler");
          expect(yield* findingsIn(runDir(dir, runId))).toMatchObject([
            {
              id: `${runId}-F1`,
              status: "open",
              severity: "major",
              head: REVIEW_HEAD,
              title: "Guard against null input in the error handler",
            },
          ]);
        }),
      ),
  );

  scenario(
    "review public text: reword step enforces PublicSynthesisSchema on non-Collie merge requests",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* reviewForge();
          const runId = "run-0036fe39";
          let checks = 0;
          const nonCollieOnReword: HostOverride = Layer.effect(Host)(
            Effect.map(Host, (host) =>
              Host.of({
                ...host,
                isOwnRepository: () =>
                  Effect.sync(() => {
                    checks += 1;
                    return checks === 1;
                  }),
              }),
            ),
          );
          const leakingInitial = {
            ...SYNTHESIS,
            public_summary: "This Run found an issue; run collie verify.",
            findings: [
              {
                severity: "major",
                title: "Missing null check in run-0036fe39",
                file: "src/a.ts",
                detail: "Run collie verify before merging.",
              },
            ],
          };
          const stillLeaking = {
            ...SYNTHESIS,
            public_summary: "Still mentions collie verify in the note.",
            findings: [
              {
                id: `${runId}-F1`,
                status: "open",
                severity: "major",
                title: "Missing null check in run-0036fe39",
                file: "src/a.ts",
                detail: "Run collie verify before merging.",
              },
            ],
          };
          const cleanRewrite = {
            ...SYNTHESIS,
            public_summary: "One null-check issue needs attention before merging.",
            findings: [
              {
                id: `${runId}-F1`,
                status: "open",
                severity: "major",
                title: "Guard against null input in the error handler",
                file: "src/a.ts",
                detail: "Add a null check before dereferencing the response body.",
              },
            ],
          };
          yield* rig.queueOutputs([leakingInitial, stillLeaking, cleanRewrite]);
          const status = yield* driven(
            { entry: shipped("review"), runId, input: { target }, host: nonCollieOnReword },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (rows) => Arr.some(rows, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Post");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();

          expect(status.status).toBe("complete");
          expect(yield* wasAsked(runId, "post-reword-1-1-1")).toBe(true);
          expect(yield* wasAsked(runId, "post-reword-1-1-2")).toBe(false);
          const notes = Rec.values((yield* forge.model()).notes ?? {}).flat();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("Guard against null input in the error handler");
        }),
      ),
  );

  scenario("review post refusals: superseded head removes Post and recommends Review again", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* reviewForge();
        const runId = "run-0036fe34";
        yield* rig.queueOutputs([SYNTHESIS]);
        const rows = yield* driven({ entry: shipped("review"), runId, input: { target } }, (run) =>
          Effect.gen(function* () {
            yield* until(
              () => run.asked,
              (asked) => Arr.some(asked, (row) => row.decision === "post-1"),
            );
            const before = yield* forge.model();
            yield* forge.set({
              ...before,
              mrs: Arr.map(before.mrs, (one) => ({
                ...one,
                head: "abcdef1234567890abcdef1234567890abcdef12",
              })),
            });
            yield* run.answer("post-1", "Post");
            return yield* until(
              () => run.asked,
              (asked) => Arr.some(asked, (row) => row.decision === "post-2"),
            );
          }),
        );
        yield* bin.restore();

        expect(optionsOf(rows, "post-2")).not.toContain("Post");
        expect(optionsOf(rows, "post-2")).toContain("Review again");
        expect(optionsOf(rows, "post-2")).toContain("Don't post");
        expect(recommendedOf(rows, "post-2").recommended).toBe("Review again");
        const prompt =
          Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-2"))?.prompt ??
          "";
        expect(prompt).toContain(`is no longer open at ${REVIEW_HEAD}`);
      }),
    ),
  );

  scenario(
    "review post refusals: permanent refusal removes Post while keeping valid alternatives",
    () =>
      runEffect(
        Effect.gen(function* () {
          yield* reviewedBranch();
          yield* exec(["git", "remote", "set-url", "upstream", `https://${PROJECT.gitlab}.git`], {
            cwd: rig.projectDir,
          });
          const { bin } = yield* reviewForge({
            author: "tester",
            assignees: ["tester"],
            sourceBranch: "feature",
          });
          const runId = "run-0036fe35";
          yield* rig.queueOutputs([SYNTHESIS]);
          const rows = yield* driven(
            { entry: shipped("review"), runId, input: { target } },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.asked,
                  (asked) => Arr.some(asked, (row) => row.decision === "post-1"),
                );
                yield* run.answer("post-1", "Post");
                return yield* until(
                  () => run.asked,
                  (asked) => Arr.some(asked, (row) => row.decision === "post-2"),
                );
              }),
          );
          yield* bin.restore();

          expect(optionsOf(rows, "post-2")).not.toContain("Post");
          expect(optionsOf(rows, "post-2")).toContain("Don't post");
          expect(optionsOf(rows, "post-2")).toContain("Fix findings");
          expect(optionsOf(rows, "post-2")).toContain("Fix findings in a full implement run");
          const prompt =
            Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-2"))
              ?.prompt ?? "";
          expect(prompt).toContain("assigned to you");
        }),
      ),
  );

  scenario("review post refusals: transient Forge error keeps Post retryable", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* reviewForge();
        const runId = "run-0036fe36";
        yield* rig.queueOutputs([SYNTHESIS]);
        const { rows, status } = yield* driven(
          { entry: shipped("review"), runId, input: { target } },
          (run) =>
            Effect.gen(function* () {
              yield* until(
                () => run.asked,
                (asked) => Arr.some(asked, (row) => row.decision === "post-1"),
              );
              const before = yield* forge.model();
              yield* forge.set({ ...before, loggedIn: [] });
              yield* run.answer("post-1", "Post");
              const nextRows = yield* until(
                () => run.asked,
                (asked) => Arr.some(asked, (row) => row.decision === "post-2"),
              );
              yield* forge.set(before);
              yield* run.answer("post-2", "Post");
              return { rows: nextRows, status: yield* ended(run.status) };
            }),
        );
        yield* bin.restore();

        expect(optionsOf(rows, "post-2")).toContain("Post");
        expect(optionsOf(rows, "post-2")).toContain("Don't post");
        const prompt =
          Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-2"))?.prompt ??
          "";
        expect(prompt).not.toBe("What next?");
        expect(status.status).toBe("complete");
        expect(outcomeText(status)).toContain("posted the review to");
      }),
    ),
  );
}

scenario("fix findings goes on by itself until a review is clean", () =>
  runEffect(
    Effect.gen(function* () {
      yield* noMergeRequests;
      const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
      const other = {
        ...SYNTHESIS,
        findings: [{ severity: "major", title: "the empty list is not guarded", file: "src/b.ts" }],
      };
      const clean = { ...SYNTHESIS, verdict: "clean", findings: [] };
      yield* rig.queueOutputs([SYNTHESIS, fixed, other, fixed, clean]);
      const reviewed = yield* reviewedBranch();
      const target = "branch:main...feature";
      yield* parked({
        entry: shipped("review"),
        runId: "r-rally",
        input: { target },
        decision: "post-1",
      });
      const rows = yield* answeredThen({
        entry: shipped("review"),
        runId: "r-rally",
        input: { target },
        decision: "post-1",
        value: "Fix findings",
        until: "post-2",
      });
      expect(yield* prompts()).toHaveLength(5);
      expect(yield* asked("r-rally", "fix-2")).toContain(`${runDir(dir, "r-rally")}/review.md`);
      expect(yield* asked("r-rally", "fix")).toContain(`Project root: ${reviewed}`);
      expect(yield* asked("r-rally", "fix-2")).toContain(`Project root: ${reviewed}`);
      const listed = yield* exec(["git", "worktree", "list", "--porcelain"], {
        cwd: rig.projectDir,
      });
      expect(
        Option.getOrNull(pipe(listed.stdout, Str.match(/^branch refs\/heads\/feature$/gm))),
      ).toHaveLength(1);
      expect(optionsOf(rows, "post-2")).not.toContain("Fix findings");
    }),
  ),
);

scenario(
  "fix findings reaches clean without another fixer when review explicitly accepts a blocking dispute",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* noMergeRequests;
        yield* reviewedBranch();
        const runId = "r-review-accepted-dispute";
        const input = { target: "branch:main...feature" };
        const finding = {
          severity: "blocker",
          title: "the guard is on the wrong side",
          file: "src/a.ts",
        };
        yield* rig.queueOutputs([
          { ...SYNTHESIS, findings: [finding] },
          {
            verdict: "clean",
            findings: [],
            fixed: [],
            disputed: [{ ...finding, reason: "the caller rejects empty lists before this branch" }],
            checks: [],
          },
          {
            ...SYNTHESIS,
            verdict: "clean",
            findings: [],
            dropped: [
              {
                ...finding,
                reason: "The caller already guards empty lists, so the builder's dispute is valid.",
              },
            ],
          },
        ]);
        yield* parked({ entry: shipped("review"), runId, input, decision: "post-1" });
        const rows = yield* answeredThen({
          entry: shipped("review"),
          runId,
          input,
          decision: "post-1",
          value: "Fix findings",
          until: "post-2",
        });

        expect(
          Option.getOrNull(Arr.findFirst(rows, (row) => row.decision === "post-2"))?.prompt,
        ).toContain("nothing blocking is left");
        expect(optionsOf(rows, "post-2")).not.toContain("Fix findings");
        expect(yield* prompts()).toHaveLength(3);
        expect(yield* wasAsked(runId, "fix-2")).toBe(false);
        expect(yield* findingsIn(runDir(dir, runId))).toEqual([]);
      }),
    ),
);

scenario(
  "a review Run whose next review withdraws a dispute and raises it again unchanged logs the conflict once",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* noMergeRequests;
        yield* reviewedBranch();
        const runId = "r-review-conflict";
        const input = { target: "branch:main...feature" };
        const finding = {
          severity: "blocker",
          title: "the guard is on the wrong side",
          file: "src/a.ts",
        };
        yield* rig.queueOutputs([
          { ...SYNTHESIS, findings: [finding] },
          {
            verdict: "clean",
            findings: [],
            fixed: [],
            disputed: [{ ...finding, reason: "the caller rejects empty lists before this branch" }],
            checks: [],
          },
          {
            ...SYNTHESIS,
            findings: [finding],
            dropped: [{ ...finding, reason: "The caller never passes an empty list." }],
          },
        ]);
        yield* parked({ entry: shipped("review"), runId, input, decision: "post-1" });
        yield* answeredThen({
          entry: shipped("review"),
          runId,
          input,
          decision: "post-1",
          value: "Fix findings",
          until: "post-2",
        });

        const log = yield* (yield* FileSystem.FileSystem).readFileString(
          `${runDir(dir, runId)}/log.txt`,
        );
        expect(
          Arr.filter(
            Str.split(log, "\n"),
            Str.endsWith(
              "review 2: conflicting dispositions of [blocker] the guard is on the wrong side (src/a.ts): open and withdrawn",
            ),
          ),
        ).toHaveLength(1);
      }),
    ),
);

scenario("a review's fix works in the reviewed branch's own checkout, and is verified there", () =>
  runEffect(
    Effect.gen(function* () {
      yield* noMergeRequests;
      const reviewed = yield* reviewedBranch();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(evidenceDir(dir, "r-fix-tree"), { recursive: true });
      yield* freeze("r-fix-tree", [
        { name: "unit", executable: "true", argv: [], cwd: "worktree" },
      ]);
      const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
      yield* rig.queueOutputs([SYNTHESIS, fixed, { ...SYNTHESIS, verdict: "clean", findings: [] }]);
      const target = "branch:main...feature";
      yield* parked({
        entry: shipped("review"),
        runId: "r-fix-tree",
        input: { target },
        decision: "post-1",
      });
      yield* answeredThen({
        entry: shipped("review"),
        runId: "r-fix-tree",
        input: { target },
        decision: "post-1",
        value: "Fix findings",
        until: "post-2",
      });

      const verified = (cwd: string) =>
        session(
          Host.pipe(
            Effect.flatMap((host) => host.verify({ runId: "r-fix-tree", name: "unit", cwd })),
            Effect.result,
          ),
        );
      const there = yield* verified(reviewed);
      expect(there._tag === "Failure" ? there.failure.reason : "").toBe("");
      expect(
        Arr.map(yield* readVerifications(evidenceDir(dir, "r-fix-tree")), (one) => one.cwd),
      ).toEqual([reviewed]);
      const started = yield* verified(rig.projectDir);
      expect(started._tag === "Failure" ? started.failure.reason : "").toContain(
        "is not inside run r-fix-tree",
      );

      const fix = yield* asked("r-fix-tree", "fix");
      expect(fix).toContain(`Project root: ${reviewed}`);
      expect(fix).toContain("`collie verify -- <command>`");
      expect(fix).not.toContain("Do not push");
      expect(fix).toContain("has an open merge request");
      expect(fix).toContain("never force");
      expect(pipe(fix, Str.replaceAll(/\s+/g, " "))).toContain(
        "Collie checked before this round started that it does not merge itself once green",
      );
      expect(fix).toContain("has no open merge request, do not push");
      expect(fix).toContain("Never open or edit a merge request, and never comment");
      const section = pipe(
        fix,
        Str.slice(
          Option.getOrElse(pipe(fix, Str.indexOf("The review is written")), () => -1),
          Option.getOrElse(pipe(fix, Str.indexOf("OUTPUT_PATH")), () => -1),
        ),
      );
      expect(section).not.toMatch(/\b(glab|gh) /);
      expect(yield* asked("r-fix-tree", "review-2-1")).toContain(`Project root: ${reviewed}`);

      const row = yield* session(Store.pipe(Effect.flatMap((store) => store.run("r-fix-tree"))));
      const placed = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Any))(
        row?.checkout ?? "null",
      ).pipe(Effect.orDie);
      expect(placed).toMatchObject({
        cwd: reviewed,
        branch: "feature",
        workspace: null,
        worktree: { path: reviewed, managed_by: "git", created_by_collie: false },
      });
      expect(row?.task).toBeNull();
    }),
  ),
);

scenario("a review with no branch to fix offers no fix, says why, and starts no fixer", () =>
  runEffect(
    Effect.gen(function* () {
      yield* repository();
      yield* rig.queueOutputs([SYNTHESIS]);
      const rows = yield* parked({
        entry: shipped("review"),
        runId: "r-fix-none",
        input: { target: "branch:main...HEAD" },
        decision: "post-1",
      });

      expect(optionsOf(rows, "post-1")).toEqual(["Don't post"]);
      expect(
        Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-1"))?.prompt,
      ).toContain("HEAD is not a branch, so there is nothing to fix on it");
      expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.run")).toHaveLength(1);
    }),
  ),
);

scenario(
  "a merge request reviewed from a checkout with no remote is offered no fix, and says why",
  () =>
    runEffect(
      Effect.gen(function* () {
        for (const args of [
          ["init", "-q"],
          ["config", "user.email", "t@example.com"],
          ["config", "user.name", "t"],
          ["commit", "-qm", "first", "--allow-empty"],
          ["branch", "fix-the-guard"],
        ]) {
          yield* exec(["git", ...args], { cwd: rig.projectDir });
        }
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            {
              project: "gitlab.example.com/group/project",
              iid: "42",
              state: "open",
              author: "tester",
              sourceBranch: "fix-the-guard",
            },
          ],
        });
        yield* rig.queueOutputs([SYNTHESIS]);
        const rows = yield* parked({
          entry: shipped("review"),
          runId: "r-review-no-remote",
          input: { target: "mr:gitlab.example.com/group/project!42" },
          decision: "post-1",
        });

        expect(optionsOf(rows, "post-1")).toEqual(["Post", "Don't post"]);
        expect(recommendedOf(rows, "post-1")).toEqual({
          recommended: "Post",
          shortfall: null,
        });
        expect(
          Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-1"))?.prompt,
        ).toContain(`${rig.projectDir} has no remote, so group/project!42 may not be its own`);
        expect(flat(yield* asked("r-review-no-remote", "review-1"))).not.toContain(
          "the Merge request step starts and proves it",
        );
      }),
    ),
);

scenario("a fix refused when it starts is not offered again, and its refusal is logged once", () =>
  runEffect(
    Effect.gen(function* () {
      yield* repository();
      yield* rig.queueOutputs([SYNTHESIS]);
      const target = "branch:main...HEAD";
      const review = { entry: shipped("review"), runId: "r-fix-refused", input: { target } };
      const first = yield* parked({ ...review, decision: "post-1", parent: "r-gone" });
      expect(optionsOf(first, "post-1")).toContain("Fix findings");
      expect(optionsOf(first, "post-1")).not.toContain("Fix findings in a full implement run");

      const rows = yield* answeredThen({
        ...review,
        decision: "post-1",
        value: "Fix findings",
        until: "post-2",
      });
      expect(optionsOf(rows, "post-2")).toEqual(["Don't post"]);
      expect(
        Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "post-2"))?.prompt,
      ).toContain("HEAD is not a branch, so there is nothing to fix on it");
      expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.run")).toHaveLength(1);

      yield* answered({ ...review, decision: "post-2", value: "Don't post" });
      const fs = yield* FileSystem.FileSystem;
      const log = yield* fs.readFileString(`${runDir(dir, "r-fix-refused")}/log.txt`);
      expect(Str.split(log, "fix: nothing fixed, HEAD is not a branch").length - 1).toBe(1);
    }),
  ),
);

scenario("a rally that runs out of rounds asks, with every option still on the menu", () =>
  runEffect(
    Effect.gen(function* () {
      yield* noMergeRequests;
      const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
      const raising = (title: string) => ({
        ...SYNTHESIS,
        findings: [{ severity: "major", title, file: "src/a.ts" }],
      });
      yield* reviewedBranch();
      const target = "branch:main...feature";
      yield* rig.queueOutputs([
        SYNTHESIS,
        ...Arr.flatMap(["a", "b", "c", "d"], (title) => [fixed, raising(title)]),
      ]);
      yield* parked({
        entry: shipped("review"),
        runId: "r-out",
        input: { target },
        decision: "post-1",
      });
      const rows = yield* answeredThen({
        entry: shipped("review"),
        runId: "r-out",
        input: { target },
        decision: "post-1",
        value: "Fix findings",
        until: "post-2",
      });
      expect(yield* prompts()).toHaveLength(9);
      expect(optionsOf(rows, "post-2")).toContain("Fix findings");
      expect(optionsOf(rows, "post-2")).toContain("Don't post");
    }),
  ),
);

scenario(
  "fix findings on a branch tells the follow-up review the head it follows and what is still open",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* noMergeRequests;
        const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
        const clean = { ...SYNTHESIS, verdict: "clean", findings: [] };
        yield* rig.queueOutputs([SYNTHESIS, fixed, clean]);
        yield* reviewedBranch();
        const head = Str.trim(
          (yield* exec(["git", "rev-parse", "feature"], { cwd: rig.projectDir })).stdout,
        );
        const options = {
          entry: shipped("review"),
          runId: "r-delta",
          input: { target: "branch:main...feature" },
        };
        yield* putFact("r-delta", "features.json", `{"review_delta":true}`);
        yield* parked({ ...options, decision: "post-1" });
        yield* answeredThen({
          ...options,
          decision: "post-1",
          value: "Fix findings",
          until: "post-2",
        });
        expect(yield* asked("r-delta", "review-1")).not.toContain("Previous round's head:");
        const followUp =
          Str.split(yield* asked("r-delta", "review-2-1"), "Previous round's head:")[1] ?? "";
        expect(followUp).toContain(`${head}. Review head: ${head}.`);
        expect(followUp).toContain("The head has not moved since that round");
        expect(followUp).toContain("[major] the guard is on the wrong side (src/a.ts)");
      }),
    ),
);

scenario("a fix round that leaves the same findings asks rather than going round again", () =>
  runEffect(
    Effect.gen(function* () {
      yield* noMergeRequests;
      const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
      yield* reviewedBranch();
      const target = "branch:main...feature";
      yield* rig.queueOutputs([SYNTHESIS, fixed, SYNTHESIS]);
      yield* parked({
        entry: shipped("review"),
        runId: "r-stuck",
        input: { target },
        decision: "post-1",
      });
      const stuck = yield* answeredThen({
        entry: shipped("review"),
        runId: "r-stuck",
        input: { target },
        decision: "post-1",
        value: "Fix findings",
        until: "post-2",
      });
      expect(optionsOf(stuck, "post-2")).toContain("Fix findings");
      expect(yield* prompts()).toHaveLength(3);
    }),
  ),
);

scenario(
  "an implementer already live here takes the findings, and no second agent starts on them",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([SYNTHESIS, SYNTHESIS]);
        const paneId = yield* rig.addAgent("impl-live").pipe(Effect.orDie);
        yield* registerAgent(scopeFor(rig.projectDir), {
          role: "implementer",
          agent: "impl-live",
          paneId,
          workspaceId: null,
          runId: "r-building",
          workflow: "implement",
          at: "2026-09-23T10:00:00Z",
          incarnation: { terminalId: paneId, agentSession: null, backend: "core" },
        }).pipe(Effect.provide(recordsAt(dir)), Effect.orDie);
        const target = "branch:main...HEAD";
        yield* parked({
          entry: shipped("review"),
          runId: "r-review-live",
          input: { target },
          decision: "post-1",
          parent: "r-building",
        });
        yield* answeredThen({
          entry: shipped("review"),
          runId: "r-review-live",
          input: { target },
          decision: "post-1",
          value: "Fix findings",
          until: "post-2",
        });

        const handed = Arr.filter(yield* prompts(), (text) =>
          pipe(text, Str.includes("review.md")),
        );
        expect(handed).toHaveLength(1);
        expect(handed[0]).toContain(`${runDir(dir, "r-review-live")}/review.md`);
        expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.run")).toHaveLength(1);

        const rows = yield* parked({
          entry: shipped("review"),
          runId: "r-review-live",
          input: { target },
          decision: "post-2",
          parent: "r-building",
        });
        expect(optionsOf(rows, "post-2")).toContain("Review again");
        expect(optionsOf(rows, "post-2")).not.toContain("Fix findings");
        expect(recommendedOf(rows, "post-2")).toEqual({
          recommended: "Review again",
          shortfall: null,
        });
        yield* answeredThen({
          entry: shipped("review"),
          runId: "r-review-live",
          input: { target },
          decision: "post-2",
          value: "Review again",
          until: "post-3",
        });
        expect(yield* asked("r-review-live", "review-2-1")).toContain("Iteration 2");
      }),
    ),
);

scenario(
  "an onto Run's Keep going and its plan's Implement now carry its onto, and a plan chained into implement passes it on",
  () =>
    runEffect(
      Effect.gen(function* () {
        const facts: ActionFacts = {
          outcome: "feature",
          succeeded: true,
          branch: "feature",
          mrUrl: null,
          planIssues: 2,
          disposed: false,
          openFindings: 0,
          diffTarget: null,
          claim: null,
        };
        const carried = (entry: string, id: string, input: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const declared = yield* loadEntry(entry).pipe(
              Effect.map((described) => declaredByModule(described.metadata)),
              Effect.orDie,
            );
            const offer = Option.getOrUndefined(
              Arr.findFirst(offersFrom(declared, facts), (one) => one.id === id),
            )!;
            return inputsFor(offer, { runId: "r", runDir: "/r", facts, input }).onto;
          });
        expect(
          yield* carried(shipped("implement"), "follow-up", { plan: "/p", onto: "shared/x" }),
        ).toBe("shared/x");
        expect(
          yield* carried(shipped("plan"), "implement-now", { goal: "g", onto: "shared/x" }),
        ).toBe("shared/x");
        expect(yield* carried(shipped("implement"), "follow-up", { plan: "/p" })).toBeUndefined();

        yield* sharedBranch();
        yield* rig.queueOutputs([SPEC, TICKETS]);
        yield* ran({
          entry: shipped("plan"),
          runId: "r-plan-onto",
          // oxlint-disable-next-line unicorn/no-thenable -- Workflow input selects the next workflow; its value is a string.
          input: { ...GOAL, then: "implement", onto: "shared/x" },
        });
        expect(Arr.map(started, (one) => one.input)).toEqual([
          { plan: `${runDir(dir, "r-plan-onto")}/plan`, ...FINISH, onto: "shared/x" },
        ]);
      }),
    ),
);

scenario("implement offers Stage as a follow-up on a succeeded Run with its merge request", () =>
  runEffect(
    Effect.gen(function* () {
      const declared = yield* loadEntry(shipped("implement")).pipe(
        Effect.map((described) => declaredByModule(described.metadata)),
        Effect.orDie,
      );
      const facts: ActionFacts = {
        outcome: "feature",
        succeeded: true,
        branch: "feature",
        mrUrl: OPENED.mr_url,
        planIssues: 0,
        disposed: false,
        openFindings: 0,
        diffTarget: null,
        claim: null,
      };
      const offered = offersFrom(declared, facts, { self: idOf("implement") });
      expect(Arr.map(offered, (offer) => [offer.id, offer.title, offer.workflow])).toContainEqual([
        "stage",
        "Stage",
        "stage",
      ]);
      const stage = Option.getOrUndefined(Arr.findFirst(offered, (offer) => offer.id === "stage"))!;
      expect(inputsFor(stage, { runId: "r", runDir: "/r", facts, input: {} })).toEqual({
        mr: OPENED.mr_url,
      });
      for (const over of [{ succeeded: false }, { mrUrl: null }, { disposed: true }]) {
        expect(
          Arr.map(offersFrom(declared, { ...facts, ...over }), (offer) => offer.id),
        ).not.toContain("stage");
      }
    }),
  ),
);

scenario(
  "implement offers Release and Merge apart: each says what it ships and starts release bound to it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const declared = yield* loadEntry(shipped("implement")).pipe(
          Effect.map((described) => declaredByModule(described.metadata)),
        );
        const facts: ActionFacts = {
          outcome: "feature",
          succeeded: true,
          branch: "feature",
          mrUrl: OPENED.mr_url,
          planIssues: 0,
          disposed: false,
          openFindings: 0,
          diffTarget: null,
          claim: null,
        };
        const offered = offersFrom(declared, facts, { self: idOf("implement") });
        const of = (id: string) =>
          Option.getOrUndefined(Arr.findFirst(offered, (offer) => offer.id === id))!;
        expect(of("release").ships).toBe("release");
        expect(of("merge").ships).toBe("merge");
        expect(of("release").confirm).toContain("tags");
        expect(of("merge").confirm).toContain("nothing is tagged or deployed");
        expect(
          inputsFor(of("release"), { runId: "run-1", runDir: "/r", facts, input: {} }),
        ).toEqual({
          mr: OPENED.mr_url,
          ship: "release",
        });
        expect(inputsFor(of("merge"), { runId: "run-1", runDir: "/r", facts, input: {} })).toEqual({
          mr: OPENED.mr_url,
          ship: "merge",
        });
        const release = yield* loadEntry(shipped("release"));
        expect(release.metadata?.hints).toMatchObject({
          merge_only: "internal",
          together: "internal",
          head: "internal",
        });
      }).pipe(Effect.orDie),
    ),
);

scenario("what a finished Run of each shipped module offers is the module's own declaration", () =>
  runEffect(
    Effect.gen(function* () {
      const facts: (over: Partial<ActionFacts>) => ActionFacts = (over) => ({
        outcome: "review",
        succeeded: true,
        branch: null,
        mrUrl: null,
        planIssues: 0,
        disposed: false,
        openFindings: 0,
        diffTarget: null,
        claim: null,
        ...over,
      });
      const declaredIn = (entry: string) =>
        loadEntry(entry).pipe(
          Effect.map((described) => declaredByModule(described.metadata)),
          Effect.orDie,
        );

      expect(
        yield* loadEntry(shipped("review")).pipe(
          Effect.map((described) => described.id),
          Effect.orDie,
        ),
      ).toBe(idOf("review"));

      const review = yield* declaredIn(shipped("review"));
      expect(
        Arr.map(
          offersFrom(review, facts({ openFindings: 2, diffTarget: "branch:main...HEAD" }), {
            self: idOf("review"),
          }),
          (offer) => [offer.id, offer.workflow, offer.primary],
        ),
      ).toEqual([
        ["run-again", idOf("review"), true],
        ["investigate-further", "investigate", false],
        ["plan-this", "plan", false],
      ]);
      expect(
        Arr.map(
          offersFrom(review, facts({ diffTarget: "branch:main...HEAD" })),
          (offer) => offer.id,
        ),
      ).toEqual(["run-again"]);

      const implement = yield* declaredIn(shipped("implement"));
      expect(
        Arr.map(offersFrom(implement, facts({ succeeded: false, branch: "feature" })), (o) => o.id),
      ).toEqual(["follow-up"]);
      const mrUrl = "https://gitlab.example.com/group/project/-/merge_requests/7";
      const delivered = facts({ outcome: "feature", branch: "feature", mrUrl });
      const offered = offersFrom(implement, delivered, { self: idOf("implement") });
      expect(Arr.map(offered, (o) => [o.id, o.title, o.workflow])).toEqual([
        ["release", "Release", "release"],
        ["merge", "Merge", "release"],
        ["stage", "Stage", "stage"],
        ["follow-up", "Keep going on this", idOf("implement")],
      ]);
      expect(
        inputsFor(offered[0]!, { runId: "r", runDir: "/r", facts: delivered, input: {} }),
      ).toEqual({
        mr: mrUrl,
        ship: "release",
      });
      expect(offersFrom(implement, { ...delivered, disposed: true })).toEqual([]);
      expect(
        Arr.map(
          offersFrom(implement, facts({ outcome: "feature", branch: "feature" })),
          (o) => o.id,
        ),
      ).toEqual(["follow-up"]);
      expect(
        Arr.map(offersFrom(implement, { ...delivered, succeeded: false }), (o) => o.id),
      ).toEqual(["follow-up"]);

      const plan = yield* declaredIn(shipped("plan"));
      expect(
        Arr.map(offersFrom(plan, facts({ outcome: "plan", planIssues: 3 })), (o) => o.id),
      ).toEqual(["implement-now"]);
      expect(offersFrom(plan, facts({ outcome: "plan", planIssues: 3, disposed: true }))).toEqual(
        [],
      );

      const architecture = yield* declaredIn(shipped("architecture"));
      expect(Arr.map(offersFrom(architecture, facts({ openFindings: 2 })), (o) => o.id)).toEqual([
        "implement-selected",
        "investigate-further",
        "plan-this",
      ]);
      expect(offersFrom(architecture, facts({ openFindings: 0 }))).toEqual([]);

      const renovate = yield* declaredIn(shipped("renovate"));
      const failed = facts({ succeeded: false, claim: "project" });
      const recovery = offersFrom(renovate, failed, { self: idOf("renovate") });
      expect(Arr.map(recovery, (offer) => [offer.id, offer.workflow])).toEqual([
        ["recover", idOf("renovate")],
      ]);
      const unclaimed = facts({ succeeded: false });
      const again = offersFrom(renovate, unclaimed, { self: idOf("renovate") });
      expect(Arr.map(again, (offer) => [offer.id, offer.workflow])).toEqual([
        ["renovate-again", idOf("renovate")],
      ]);
      expect(offersFrom(renovate, facts({ succeeded: true }))).toEqual([]);
      const repository = "https://gitlab.example.com/team/project";
      expect(
        inputsFor(recovery[0]!, { runId: "r", runDir: "/r", facts: failed, input: { repository } }),
      ).toEqual({ repository });
      expect(
        inputsFor(again[0]!, { runId: "r", runDir: "/r", facts: unclaimed, input: { repository } }),
      ).toEqual({ repository });
    }),
  ),
);

once("moved to a directory of its own, a shipped module is the same workflow", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const mine = `${rig.root}/user/workflows`;
      yield* fs.makeDirectory(mine, { recursive: true });
      for (const name of ["architecture.workflow.ts", "architecture.md", "selected.ts"]) {
        yield* fs.copyFile(`${ROOT}workflows/${name}`, `${mine}/${name}`);
      }
      yield* rig.queueOutputs([REPORT]);

      yield* parked({
        entry: `${mine}/architecture.workflow.ts`,
        runId: "r-mine",
        input: { goal: "why are there two registries" },
        decision: "next",
      });

      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr((yield* prompts())[0]), (present___________________) =>
            pipe(present___________________, Str.startsWith("/improve-codebase-architecture ")),
          ),
        ),
      ).toBe(true);
      expect(yield* asked("r-mine", "architecture")).toContain(
        `Report: ${runDir(dir, "r-mine")}/plan/ARCHITECTURE.md`,
      );
      expect(yield* persona("r-mine", "architecture")).toContain("You are an architect");

      const result = yield* answered({
        entry: `${mine}/architecture.workflow.ts`,
        runId: "r-mine",
        input: { goal: "why are there two registries" },
        decision: "next",
        value: "Stop here",
      });
      expect(said(result)).toBe("plan/ARCHITECTURE.md: stopped there");
    }),
  ),
);

const execute = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly options?: Readonly<Record<string, string>>;
  readonly task?: string;
}) =>
  Effect.gen(function* () {
    const made = yield* loaded(options.entry, options.runId);
    yield* admit({
      runId: options.runId,
      workflow: made.workflow.name,
      hints: made.hints,
      input: options.input,
      options: options.options,
      task: options.task,
    });
    const payload = { runId: options.runId, input: options.input };
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Authored modules expose Schema.Unknown failures; this test records their actual result.
    return yield* made.workflow.execute(payload).pipe(Effect.result, Effect.provide(made.layer));
  });

const ran = (
  options: Parameters<typeof execute>[0] & {
    readonly host?: HostOverride;
    readonly agents?: Partial<AgentHost>;
  },
) => session(execute(options), options.host, options.agents);

scenario("Flow: investigate's reported work is one completed Investigate Step", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([{ summary: "The peer build is stale", findings: [] }]);
      yield* ran({
        entry: shipped("investigate"),
        runId: "r-investigate-flow",
        input: { goal: "Why is the peer behind?" },
      });
      const lane = yield* laneNow("r-investigate-flow", "succeeded");
      expect(Arr.map(lane.nodes, (node) => [node.title, node.state, node.produces])).toEqual([
        ["Investigate", "done", "evidence"],
      ]);
    }),
  ),
);

scenario("investigate keeps its Output and offers its observations with evidence", () =>
  runEffect(
    Effect.gen(function* () {
      const output = {
        summary: "The peer build is stale",
        findings: [{ what: "A cached build", evidence: "MachinesPage.vue:12" }],
      };
      yield* rig.queueOutputs([output]);
      const result = yield* ran({
        entry: shipped("investigate"),
        runId: "r-investigate",
        input: { goal: "Why is the peer behind?" },
      });
      expect(result).toMatchObject({ _tag: "Success", success: output });
      const messages = yield* prompts();
      expect(messages).toHaveLength(1);
      expect(yield* asked("r-investigate", "investigate")).toContain("Why is the peer behind?");
      expect(yield* persona("r-investigate", "investigate")).toContain("investigator");
      const entry = yield* loadEntry(shipped("investigate"));
      expect(entry.metadata?.closes).toBe("reported");
      expect(entry.metadata?.outcome).toBeUndefined();
      expect(entry.metadata?.actions).toMatchObject([
        { id: "implement-selected", selects: "many" },
        { id: "investigate-further", selects: "one" },
        { id: "plan-this", selects: "one" },
      ]);
      expect(yield* findingsIn(runDir(dir, "r-investigate"))).toMatchObject([
        { id: "r-investigate-F1", title: "A cached build", evidence: "MachinesPage.vue:12" },
      ]);
    }),
  ),
);

const HEALED = {
  diagnosis: "The reviewer finished its turn without writing its Output.",
  actions: ["told the reviewer where its Output goes", "resumed the Run"],
  result: "resumed",
  finding: {
    collie_defect: true,
    key: "output-path-lost",
    root_cause: "A reminder does not repeat the Output path once the agent's context is compacted.",
    fix: "Repeat the Output path in every Output reminder.",
    regression: "A reminder after compaction names the Output path.",
    title: "A reminder after compaction loses the Output path",
    observed: "The agent finished its turn without its Output after its context was compacted.",
    expected: "The reminder names where its Output goes.",
    issue: null,
  },
};

scenario(
  "heal asks one healer about the parked Run and sends an Output without a finding back for repair",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        yield* forgeOnPath(bin, "github", {
          installed: true,
          loggedIn: [FORGE_HOST.github],
          login: "tester",
          mrs: [],
          issues: [
            {
              project: "github.com/cego/collie",
              number: 444,
              title: "A retired agent's park is never rechecked",
              body: "",
              state: "open",
            },
          ],
        });
        const { finding: _, ...unfound } = HEALED;
        yield* rig.queueOutputs([unfound, HEALED]);
        const result = yield* ran({
          entry: shipped("heal"),
          runId: "r-heal",
          input: { run: "run-parked", park: "park-1" },
        });
        expect(result).toMatchObject({ _tag: "Success", success: HEALED });
        const messages = yield* prompts();
        expect(messages).toHaveLength(2);
        expect(messages[1]).toContain("finding");
        expect(yield* asked("r-heal", "heal")).toContain("Run run-parked is parked (park park-1)");
        expect(yield* asked("r-heal", "heal")).toContain(
          "- #444 A retired agent's park is never rechecked",
        );
        expect(yield* persona("r-heal", "heal")).toContain("healer");
        expect((yield* loadEntry(shipped("heal"))).metadata?.heals).toBe(true);
        yield* bin.restore();
      }),
    ),
);

scenario("heal sends an escalation that does not say why a person is needed back for repair", () =>
  runEffect(
    Effect.gen(function* () {
      const escalated = { ...HEALED, result: "escalate" };
      const reasoned = { ...escalated, needs_person: "Only you can pick the release date." };
      yield* rig.queueOutputs([escalated, reasoned]);
      const result = yield* ran({
        entry: shipped("heal"),
        runId: "r-heal-escalates",
        input: { run: "run-parked", park: "park-1" },
      });
      expect(result).toMatchObject({ _tag: "Success", success: reasoned });
      const messages = yield* prompts();
      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain("needs_person");
    }),
  ),
);

const asApproved = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Array(VerifySpecSchema))),
  Result.getOrThrow,
);
const asJson = flow(
  Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Any)),
  Result.getOrThrow,
);

const factOf = (runId: string, name: string) =>
  RunRecords.use((records) => records.fact(runId, name));
const putFact = (runId: string, name: string, value: string) =>
  RunRecords.use((records) => records.put(runId, name, value));

const APPROVED = "evidence/approved.json";
const freeze = (runId: string, specs: Parameters<typeof asApproved>[0]) =>
  putFact(runId, APPROVED, asApproved(specs));

const approve = (runId: string, names: ReadonlyArray<string>) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.makeDirectory(evidenceDir(dir, runId), { recursive: true }).pipe(
        Effect.andThen(
          freeze(
            runId,
            Arr.map(names, (name) => ({
              name,
              executable: "true",
              argv: [],
              cwd: rig.projectDir,
            })),
          ),
        ),
      ),
    ),
    Effect.orDie,
  );

// WARNING: A push is known not to be a merge only once the forge has said there is no merge request.
const noMergeRequests = Effect.acquireRelease(
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    yield* noGitlabMrs(bin);
    return bin;
  }),
  (bin) => bin.restore(),
);

// WARNING: A verification binds to the tree it ran on; a directory git knows nothing about has no tree to move.
const levelRepository = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const made = yield* preparedRepository;
    const origin = `${rig.root}/project-origin.git`;
    yield* fs.copy(`${made}/origin.git`, origin);
    yield* fs.copy(`${made}/project`, rig.projectDir);
    const config = `${rig.projectDir}/.git/config`;
    const text = yield* fs.readFileString(config);
    yield* fs.writeFileString(config, pipe(text, Str.replace(`${made}/origin.git`, origin)));
  }).pipe(Effect.orDie);

// WARNING: Per home: a --rerun-each run removes the last run's.
let prepared: { readonly home: string; readonly made: string } | undefined;

const preparedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  // WARNING: The default provider holds the environment the file started with; HOME is read from it.
  const home = yield* Config.String("HOME").pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
  );
  if (prepared?.home === home) {
    return prepared.made;
  }
  const made = yield* fs.makeTempDirectory({ directory: home, prefix: "baseline-repository-" });
  const origin = `${made}/origin.git`;
  const project = `${made}/project`;
  yield* fs.makeDirectory(project);
  yield* exec(["git", "init", "-q", "--bare", origin], { cwd: made });
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "t@example.com"],
    ["config", "user.name", "t"],
    ["remote", "add", "origin", origin],
    ["remote", "add", "upstream", "https://gitlab.example.com/group/project.git"],
    ["commit", "-qm", "first", "--allow-empty"],
    ["push", "-q", "origin", "HEAD"],
  ]) {
    yield* exec(["git", ...args], { cwd: project });
  }
  prepared = { home, made };
  return made;
}).pipe(Effect.orDie);

const repository = () =>
  levelRepository().pipe(
    Effect.andThen(
      exec(["git", "commit", "-qm", "the change", "--allow-empty"], { cwd: rig.projectDir }),
    ),
  );

// WARNING: Slices push their branch; pushed to the default branch, the Run has nothing to land.
const workBranch = () => exec(["git", "checkout", "-q", "-b", "work"], { cwd: rig.projectDir });

const reviewedBranch = () =>
  Effect.gen(function* () {
    yield* repository();
    const checkout = `${rig.root}/reviewed`;
    yield* exec(["git", "worktree", "add", "-q", "-b", "feature", checkout], {
      cwd: rig.projectDir,
    });
    return checkout;
  });

const planOf = (
  tickets: ReadonlyArray<{ file: string; title: string; checks: string; body?: string }>,
  where = `${rig.root}/plan`,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${where}/issues`, { recursive: true });
    yield* fs.writeFileString(`${where}/SPEC.md`, "# The spec\n");
    for (const ticket of tickets) {
      yield* fs.writeFileString(
        `${where}/issues/${ticket.file}`,
        `# ${ticket.title}\n\n**Checks:** ${ticket.checks}\n${ticket.body ?? ""}`,
      );
    }
    return where;
  });

const byHand = (outputs: ReadonlyArray<Schema.Json | null>) =>
  Arr.map(outputs, (one) => one ?? { writes: [], output: null, owed: true });

const CLEAN_SYNTHESIS = {
  verdict: "clean",
  summary: "It merges the two registries. Nothing is wrong with it.",
  findings: [],
  dropped: [],
  fixed: [],
  scope_met: true,
};
const OPENED = {
  verdict: "clean",
  findings: [],
  mr_url: "https://gitlab.example.com/group/project/-/merge_requests/7",
  linear_issues: [],
  branch: "mk/one-registry",
  pushed: true,
};

scenario("repeated recovery retains the original bug reproduction without changing its proof", () =>
  runEffect(
    Effect.gen(function* () {
      yield* repository();
      const fs = yield* FileSystem.FileSystem;
      const original = "r-evidence-original";
      const parent = "r-evidence-parent";
      const current = "r-evidence-current";
      const spec = {
        name: "regression",
        executable: "test",
        argv: ["-f", "fixed"],
        cwd: rig.projectDir,
      };
      const red = yield* collect(evidenceDir(dir, original), {
        ...spec,
        run: original,
        by: "agent",
        expect: "fail",
      });
      yield* collect(evidenceDir(dir, "r-unrelated"), {
        ...spec,
        run: "r-unrelated",
        by: "agent",
        expect: "fail",
      });
      yield* fs.writeFileString(`${rig.projectDir}/fixed`, "fixed\n");
      const middle = yield* collect(evidenceDir(dir, parent), {
        ...spec,
        run: parent,
        by: "agent",
      });
      const green = yield* collect(evidenceDir(dir, current), {
        ...spec,
        run: current,
        by: "agent",
      });
      for (const [child, from] of [
        [current, parent],
        [parent, original],
      ] as const) {
        yield* putFact(child, "recovery-parent", from);
      }
      yield* fs.makeDirectory(evidenceDir(dir, current), { recursive: true });
      yield* freeze(current, [spec]);
      const evidence = session(
        Effect.flatMap(Host, (host) => host.evidence(current, rig.projectDir)),
      );
      const collected = yield* evidence;
      expect(collected.verifications).toEqual([red, middle, green]);
      expect(
        evidenceGapsOf({
          kind: "bug",
          evidence: collected,
          approved: [spec],
          outputs: { build: { reproduced: "regression" } },
          reviewed: [],
          roots: [],
          tickets: [],
        }),
      ).toEqual([]);
      yield* putFact(original, "recovery-parent", current);
      expect((yield* evidence).verifications).toEqual([red, middle, green]);
    }),
  ),
);

scenario("an empty recovery is new work, built as an ordinary start", () =>
  runEffect(
    Effect.gen(function* () {
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      const forge = yield* noGitlabMrs(bin);
      yield* repository();
      yield* workBranch();
      const plan = yield* planOf([{ file: "01-work.md", title: "work", checks: "unit" }]);
      yield* approve("r-empty-recovery", ["unit"]);
      yield* rig.queueOutputs([
        slicedAs("did the work"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);

      const result = yield* ran({
        entry: shipped("implement"),
        runId: "r-empty-recovery",
        input: { plan, recovery: "", ...FINISH },
      });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      const launches = yield* launchesAt(dir, "r-empty-recovery");
      expect(Arr.map(launches, (launch) => launch.operation)).toEqual([
        "01-work.md",
        "01-work.review-1",
        "mr",
      ]);
    }),
  ),
);

const THREE_TICKETS = [
  { file: "01-first.md", title: "the first one", checks: "unit" },
  { file: "02-second.md", title: "the second one", checks: "unit" },
  { file: "03-third.md", title: "the third one", checks: "unit" },
];

const implementedOn = (runId: string) =>
  Effect.map(launchesAt(dir, runId), (launches) =>
    Arr.map(
      Arr.filter(launches, (one) => one.role === "implementer"),
      (one) => [one.operation, one.agent],
    ),
  );

const quietBefore = (runId: string, before: string, after: string) =>
  Effect.gen(function* () {
    const ended = Option.getOrUndefined(
      Arr.findFirst(yield* launchesAt(dir, runId), (one) => one.agent === before),
    )?.terminalId;
    const calls = yield* rig.calls();
    const killed = Arr.findFirstIndex(
      calls,
      (call) =>
        call.cmd === "terminal.kill" && ended !== undefined && call.params?.terminal === ended,
    );
    const started = Arr.findFirstIndex(
      calls,
      (call) => call.cmd === "terminal.run" && call.params?.name === after,
    );
    return Option.isSome(killed) && Option.isSome(started) && killed.value < started.value;
  });

const SLICE_BUILT = { changed: "", fixed_on_the_way: [], assumed: [], head: "" };
const slicedAs = (changed: string, before = "") => ({
  writes: [],
  sh: `cd '${rig.projectDir}' && ${before}git push -q origin HEAD`,
  output: { ...SLICE_BUILT, changed },
});
const committing = (file: string) =>
  `touch ${file} && git add ${file} && git commit -qm 'add ${file}' && `;
const onSlices = (
  runId: string,
  checks: ReadonlyArray<string> = ["unit"],
  made: () => Effect.Effect<
    unknown,
    never,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  > = repository,
) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* noGitlabMrs(bin);
    yield* made();
    // WARNING: a Slice pushes its branch; pushed to the default branch, it would leave nothing to land.
    yield* exec(["git", "checkout", "-q", "-b", "feature"], { cwd: rig.projectDir });
    yield* approve(runId, checks);
    yield* putFact(runId, "features.json", `{"slices":true}`);
    return { bin, forge };
  });
const SLICES_MR = `https://${PROJECT.gitlab}/-/merge_requests/31`;
const SLICES_PIPELINE = `https://${PROJECT.gitlab}/-/pipelines/3100`;
const SLICES_OPENED = { ...OPENED, mr_url: SLICES_MR };
// WARNING: DELIVERED_AT becomes the head the agent pushed, so the pipeline is read on it.
const deliveredAs = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  state: "passed" | "failed",
  output: Schema.Json = SLICES_OPENED,
  before = "",
  mergeable: "yes" | "conflict" = "yes",
  on: {
    readonly name: MrForge;
    readonly mr?: Partial<ForgeModel["mrs"][number]>;
    readonly model?: Partial<ForgeModel>;
  } = {
    name: "gitlab",
  },
) => {
  const write = forge.holding({
    ...on.model,
    installed: true,
    loggedIn: [FORGE_HOST[on.name]],
    login: "tester",
    mrs: [
      {
        project: PROJECT[on.name],
        iid: "31",
        state: "open",
        head: "DELIVERED_AT",
        checks: [{ name: "test", state }],
        checksUrl: SLICES_PIPELINE,
        mergeable,
        ...on.mr,
      },
    ],
  });
  return {
    writes: [write],
    sh: `cd '${rig.projectDir}' && ${before}git push -q origin HEAD && sed -i "s/DELIVERED_AT/$(git rev-parse HEAD)/" '${write.path}'`,
    output,
  };
};
const fixedOnlyBy = (runId: string, file: string) =>
  freeze(runId, [{ name: "unit", executable: "test", argv: ["-f", file], cwd: rig.projectDir }]);
const ONE_SLICE = [{ file: "01-first.md", title: "the first one", checks: "unit" }];

scenario(
  "slice path: a later Slice is built by an agent of its own, which takes over from a Quiet predecessor and reads the trimmed Hand-over",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-two";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(THREE_TICKETS.slice(0, 2));
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          slicedAs("made the second"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* asked(runId, "mr")).toContain(
          "- 01-first.md — made the first\n- 02-second.md — made the second",
        );
        const build = agentName(runId, "build", null, 1);
        const second = agentName(runId, "build-02-second", null, 1);
        expect(yield* implementedOn(runId)).toEqual([
          ["01-first.md", build],
          ["02-second.md", second],
          ["mr", agentName(runId, "deliver", null, 1)],
        ]);
        expect(yield* quietBefore(runId, build, second)).toBe(true);
        expect(yield* asked(runId, "01-first.md")).toContain(
          `You start 01-first.md (ticket 01-first.md) of ${runId}; no agent of this Run came before you.`,
        );
        const handed = yield* asked(runId, "02-second.md");
        expect(handed).toContain("## Hand-over (revision 2)");
        expect(handed).toContain("Accepted Slices:\n- 01-first.md — made the first");
        expect(handed).toContain("Checks: unit.");
        expect(handed).toContain(`head ${pipe(yield* revParse("HEAD"), Str.slice(0, 12))}`);
        expect(handed).not.toContain("Its conversation is at");
      }),
    ),
);

scenario(
  "slice path: a Check failing at the base too is handed back, fixed by the Slice's own agent and accepted, with no baseline run",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-base";
        const { bin, forge } = yield* onSlices(runId);
        yield* fixedOnlyBy(runId, "fixed");
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          slicedAs("fixed the old failure", committing("fixed")),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* asked(runId, "mr")).toContain("- 01-first.md — fixed the old failure");
        const build = agentName(runId, "build", null, 1);
        expect(yield* implementedOn(runId)).toEqual([
          ["01-first.md", build],
          ["01-first.round-2", build],
          ["mr", agentName(runId, "deliver", null, 1)],
        ]);
        const fix = pipe(yield* asked(runId, "01-first.round-2"), Str.replaceAll(/\s+/g, " "));
        expect(fix).toContain("Check unit was fail (exit 1)");
        expect(fix).toContain(`collie run read ${runId} verification:`);
        expect(fix).toContain("including a check that already failed before this branch");
        const passes = Arr.map(
          yield* readVerifications(evidenceDir(dir, runId)),
          (one) => one.pass,
        );
        expect(passes).not.toContain("baseline");
      }),
    ),
);

scenario("slice path: a head left unpushed is handed back to be pushed", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-slices-unpushed";
      const { bin, forge } = yield* onSlices(runId);
      const plan = yield* planOf(ONE_SLICE);
      yield* rig.queueOutputs([
        { ...SLICE_BUILT, changed: "made the first" },
        slicedAs("pushed it"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const result = yield* ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      expect(yield* asked(runId, "mr")).toContain("- 01-first.md — pushed it");
      expect(yield* asked(runId, "01-first.round-2")).toContain("is not what origin has");
    }),
  ),
);

const OFF_BY_ONE = {
  severity: "major",
  title: "the count is off by one",
  file: "src/count.ts",
  detail: "It counts the header row.",
};
const FOUND = {
  ...CLEAN_SYNTHESIS,
  verdict: "findings",
  summary: "It counts rows. It counts one too many.",
  findings: [OFF_BY_ONE],
};
const reviewersOf = (runId: string) =>
  Effect.map(launchesAt(dir, runId), (launches) =>
    Arr.map(
      Arr.filter(launches, (one) => one.role === "reviewer"),
      (one) => [one.operation, one.agent],
    ),
  );

scenario(
  "slice path: a blocking review finding goes back to the Slice's agent, is fixed in round 2 and accepted, with a fresh reviewer each round",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-review";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          FOUND,
          slicedAs("fixed the count", committing("count")),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* asked(runId, "01-first.round-2")).toContain(
          "[R1-1] [major] the count is off by one (src/count.ts)",
        );
        expect(yield* reviewersOf(runId)).toEqual([
          ["01-first.review-1", agentName(runId, "01-first.r1.review-1", null, 1)],
          ["01-first.review-2-1", agentName(runId, "01-first.r2.review-1", null, 1)],
        ]);
        const launches = yield* launchesAt(dir, runId);
        const terminalOf = (agent: string) =>
          Option.getOrUndefined(Arr.findLast(launches, (one) => one.agent === agent))?.terminalId;
        const reviewer = terminalOf(agentName(runId, "01-first.r1.review-1", null, 1));
        const deliverer = terminalOf(agentName(runId, "deliver", null, 1));
        expect(reviewer).toBeDefined();
        expect(deliverer).toBeDefined();
        const calls = yield* rig.calls();
        const killedAt = (terminal: string | undefined) =>
          Arr.findFirstIndex(
            calls,
            (call) => call.cmd === "terminal.kill" && call.params?.terminal === terminal,
          );
        const roundTwo = Arr.findFirstIndex(
          calls,
          (call) =>
            call.cmd === "terminal.send" &&
            isString(call.params?.text) &&
            pipe(call.params.text, Str.includes("01-first.round-2.")),
        );
        // WARNING: round 2's builder is the live Slice agent, so its step reaching it is when it goes on.
        expect(Option.getOrElse(killedAt(reviewer), () => Infinity)).toBeLessThan(
          Option.getOrElse(roundTwo, () => -1),
        );
        expect(Option.isNone(killedAt(deliverer))).toBe(true);
      }),
    ),
);

scenario(
  "slice path: a finding the builder disputes asks the user, and Reviewer stands hands it back",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-dispute";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const disputing = slicedAs("kept the count");
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          FOUND,
          {
            ...disputing,
            output: { ...disputing.output, disputed: ["R1-1: the header is data here"] },
          },
          slicedAs("fixed the count", committing("count")),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const status = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.gen(function* () {
              const rows = yield* stallAsked(run, "01-first.dispute-2");
              expect(rows[0]?.prompt).toContain("- R1-1: the header is data here");
              expect(optionsOf(rows, "01-first.dispute-2")).toEqual([
                "Reviewer stands",
                "Builder stands",
                "Hold",
              ]);
              yield* run.answer("01-first.dispute-2", "Reviewer stands");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();

        expect(outcomeText(status)).toBe(SLICES_MR);
        expect(yield* asked(runId, "01-first.round-3")).toContain(
          "the user ruled the reviewer stands: [R1-1] [major] the count is off by one",
        );
      }),
    ),
);

scenario(
  "slice path: a finding disputed again after Reviewer stands, with nothing changed, parks no-progress",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-dispute-again";
        const { bin } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const disputing = slicedAs("kept the count");
        const disputes = {
          ...disputing,
          output: { ...disputing.output, disputed: ["R1-1: the header is data here"] },
        };
        yield* rig.queueOutputs([slicedAs("made the first"), FOUND, disputes, disputes]);
        const why = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.gen(function* () {
              for (const question of ["01-first.dispute-2", "01-first.dispute-3"]) {
                yield* stallAsked(run, question);
                yield* run.answer(question, "Reviewer stands");
              }
              return yield* until(
                () => parkedWhy(runId),
                (got) => got !== "",
              );
            }),
        );
        yield* bin.restore();

        expect(why).toContain("01-first.md: ruled:");
        expect(why).toContain("failed again at");
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

scenario("slice path: no reviewer runs while a Check fails", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-slices-unreviewed";
      const { bin, forge } = yield* onSlices(runId);
      yield* fixedOnlyBy(runId, "fixed");
      const plan = yield* planOf(ONE_SLICE);
      yield* rig.queueOutputs([
        slicedAs("made the first"),
        slicedAs("fixed it", committing("fixed")),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const result = yield* ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      expect(Arr.map(yield* launchesAt(dir, runId), (one) => one.operation)).toEqual([
        "01-first.md",
        "01-first.round-2",
        "01-first.review-1",
        "mr",
      ]);
    }),
  ),
);

scenario(
  "slice path: the same Check failing again with nothing changed parks no-progress after round 2",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-stuck";
        const { bin } = yield* onSlices(runId);
        yield* fixedOnlyBy(runId, "fixed");
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([slicedAs("made the first"), slicedAs("changed nothing")]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain("01-first.md: check:unit failed again at");
        expect(yield* parkedCause(runId)).toBe("no-progress");
        expect(yield* prompts()).toHaveLength(2);
      }),
    ),
);

scenario(
  "slice path: three rounds that bring back the same failure park, and a resume gives a fresh budget",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-budget";
        const { bin, forge } = yield* onSlices(runId);
        yield* fixedOnlyBy(runId, "fixed");
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made a", committing("a")),
          slicedAs("made b", committing("b")),
          slicedAs("made c", committing("c")),
          slicedAs("made d", committing("d")),
          slicedAs("fixed it", committing("fixed")),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const options = { entry: shipped("implement"), runId, input: { plan, ...FINISH } };
        const why = yield* parkedOn(options);

        expect(why).toContain("3 rounds brought back a failure from the round before");
        expect(yield* parkedCause(runId)).toBe("no-progress");
        expect(yield* prompts()).toHaveLength(4);
        expect(said(yield* resumed(options))).toBe(SLICES_MR);
        expect(yield* asked(runId, "mr")).toContain("- 01-first.md — fixed it");
        yield* bin.restore();
        expect(yield* parkedWhy(runId)).toBe("");
        expect(yield* asked(runId, "01-first.round-5")).toContain("Round 5 of 01-first.md");
      }),
    ),
);

scenario("slice path: an Output that does not decode goes back to its agent with the problem", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-slices-malformed";
      const { bin, forge } = yield* onSlices(runId);
      const plan = yield* planOf(ONE_SLICE);
      const { head: _, ...headless } = SLICE_BUILT;
      yield* rig.queueOutputs([
        { writes: [], output: { ...headless, changed: "made the first" } },
        slicedAs("made the first"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const result = yield* ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      const messages = yield* prompts();
      expect(messages).toHaveLength(4);
      expect(messages[1]).toContain("head");
    }),
  ),
);

class UnlistedOnce extends Herdr {
  private left = 2;
  override agentList() {
    if (this.left === 0) {
      return super.agentList();
    }
    this.left -= 1;
    return Effect.fail(
      new HerdrError({
        message: "core terminal.list failed",
        detail: "core is not answering",
        answered: true,
      }),
    );
  }
}

scenario(
  "slice path: a launch core cannot answer for is retried, and the Slice is accepted in round 1",
  () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const runId = "r-slices-herdr";
          const { bin, forge } = yield* onSlices(runId);
          const plan = yield* planOf(ONE_SLICE);
          yield* rig.queueOutputs([
            slicedAs("made the first"),
            CLEAN_SYNTHESIS,
            deliveredAs(forge, "passed"),
          ]);
          const result = yield* ran({
            entry: shipped("implement"),
            runId,
            input: { plan, ...FINISH },
            agents: {
              herdr: new UnlistedOnce(
                rig.pluginEnv({ COLLIE_ROOT: ROOT, GITLAB_HOST: FORGE_HOST.gitlab }),
              ),
            },
          });
          yield* bin.restore();

          expect(said(result)).toBe(SLICES_MR);
          const log = yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.readFileString(`${runDir(dir, runId)}/log.txt`)),
          );
          expect(Str.split(log, "herdr-unavailable: retrying in")).toHaveLength(3);
          expect(yield* parkedWhy(runId)).toBe("");
          const build = agentName(runId, "build", null, 1);
          expect(
            Arr.filter(
              yield* rig.calls(),
              (call) => call.cmd === "terminal.run" && call.params?.name === build,
            ),
          ).toHaveLength(1);
        }),
      ),
    ),
);

const runLogOf = (runId: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${runDir(dir, runId)}/log.txt`)),
  );

scenario(
  "slice path: a red pipeline goes back to the deliverer, and the Run ends at the merge request once it is green",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-red";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "failed"),
          deliveredAs(forge, "passed", SLICES_OPENED, committing("ci-fixed")),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const build = agentName(runId, "build", null, 1);
        const deliverer = agentName(runId, "deliver", null, 1);
        expect(yield* implementedOn(runId)).toEqual([
          ["01-first.md", build],
          ["mr", deliverer],
          ["mr.round-2", deliverer],
        ]);
        expect(yield* quietBefore(runId, build, deliverer)).toBe(true);
        const opening = yield* asked(runId, "mr");
        expect(opening).toContain("Accepted Slices:\n- 01-first.md — made the first");
        expect(opening).not.toContain("Its conversation is at");
        expect(yield* asked(runId, "mr.round-2")).toContain(
          `failed: ${SLICES_PIPELINE}. Read its failed jobs`,
        );
        expect(yield* runLogOf(runId)).toContain(
          `pipeline: green on ${pipe(yield* revParse("HEAD"), Str.slice(0, 12))}`,
        );
      }),
    ),
);

scenario(
  "slice path: a merge request that conflicts with its target goes back to the deliverer though its checks passed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-conflict";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed", SLICES_OPENED, "", "conflict"),
          deliveredAs(forge, "passed", SLICES_OPENED, committing("took-target")),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* asked(runId, "mr.round-2")).toContain("conflicts with its target branch");
        const log = yield* runLogOf(runId);
        expect(log).toContain("conflicts with its target at");
        expect(log).toContain(
          `pipeline: green on ${pipe(yield* revParse("HEAD"), Str.slice(0, 12))}`,
        );
      }),
    ),
);

scenario(
  "slice path: a merge request the host refused to word goes back, and is never parked",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-refused";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          {
            writes: [],
            output: {
              verdict: "findings",
              findings: [
                {
                  severity: "blocker",
                  title: "the host refused the description",
                  detail: "it names an internal path",
                },
              ],
              mr_url: null,
              pushed: false,
            },
          },
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const back = yield* asked(runId, "mr.round-2");
        expect(back).toContain("- the host refused the description: it names an internal path");
        expect(back).toContain("No merge request URL was reported");
        expect(yield* parkedWhy(runId)).toBe("");
      }),
    ),
);

scenario("slice path: a pipeline red twice with nothing changed parks no-progress", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-slices-red-stuck";
      const { bin, forge } = yield* onSlices(runId);
      const plan = yield* planOf(ONE_SLICE);
      yield* rig.queueOutputs([
        slicedAs("made the first"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "failed"),
        deliveredAs(forge, "failed"),
      ]);
      const why = yield* parkedOn({
        entry: shipped("implement"),
        runId,
        input: { plan, ...FINISH },
      });
      yield* bin.restore();

      expect(why).toContain("delivery: pipeline failed again at");
      expect(yield* parkedCause(runId)).toBe("no-progress");
      expect(yield* prompts()).toHaveLength(4);
    }),
  ),
);

scenario(
  "slice path: then finish ends at the merge request once its pipeline is green, asking nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-finish";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* questions(runId)).toEqual([]);
        expect(yield* runLogOf(runId)).toContain(`pipeline: waiting on ${SLICES_MR}`);
      }),
    ),
);

scenario(
  "tickets added and removed while one is being built are the plan the next one comes from",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* noGitlabMrs(bin);
        yield* repository();
        yield* exec(["git", "checkout", "-q", "-b", "feature"], { cwd: rig.projectDir });
        const plan = yield* planOf([
          { file: "01-first.md", title: "the first one", checks: "unit" },
          { file: "02-second.md", title: "the second one", checks: "unit" },
        ]);
        yield* approve("r-live", ["unit"]);
        yield* rig.queueOutputs(
          byHand([
            null,
            CLEAN_SYNTHESIS,
            slicedAs("made the third"),
            CLEAN_SYNTHESIS,
            deliveredAs(forge, "passed"),
          ]),
        );
        const running = yield* Effect.forkChild(
          ran({ entry: shipped("implement"), runId: "r-live", input: { plan, ...FINISH } }),
        );
        const agents = `${dir}/agents/r-live`;
        yield* until(
          () =>
            fs.exists(`${agents}/01-first.md.prompt.md`).pipe(Effect.orElseSucceed(() => false)),
          (there) => there,
        );
        yield* fs.remove(`${plan}/issues/02-second.md`);
        yield* fs.writeFileString(
          `${plan}/issues/03-third.md`,
          "# the third one\n\n**Checks:** unit\n",
        );
        yield* exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir });
        yield* fs.writeFileString(`${agents}/01-first.md.json`, asJson(SLICE_BUILT));
        const result = yield* Fiber.join(running);
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* fs.exists(`${agents}/03-third.md.prompt.md`)).toBe(true);
        expect(yield* fs.exists(`${agents}/02-second.md.prompt.md`)).toBe(false);
      }),
    ),
);

scenario("a ticket added to a one-ticket plan while it is being built is built next", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      const forge = yield* noGitlabMrs(bin);
      yield* repository();
      yield* exec(["git", "checkout", "-q", "-b", "feature"], { cwd: rig.projectDir });
      const plan = yield* planOf([{ file: "01-first.md", title: "the first one", checks: "unit" }]);
      yield* approve("r-grow", ["unit"]);
      yield* rig.queueOutputs(
        byHand([
          null,
          CLEAN_SYNTHESIS,
          slicedAs("made the second"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]),
      );
      const running = yield* Effect.forkChild(
        ran({ entry: shipped("implement"), runId: "r-grow", input: { plan, ...FINISH } }),
      );
      const agents = `${dir}/agents/r-grow`;
      yield* until(
        () => fs.exists(`${agents}/01-first.md.prompt.md`).pipe(Effect.orElseSucceed(() => false)),
        (there) => there,
      );
      yield* fs.writeFileString(
        `${plan}/issues/02-second.md`,
        "# the second one\n\n**Checks:** unit\n",
      );
      yield* exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir });
      yield* fs.writeFileString(`${agents}/01-first.md.json`, asJson(SLICE_BUILT));
      const result = yield* Fiber.join(running);
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      expect(yield* asked("r-grow", "02-second.md")).toContain(
        "You build one Slice of this work: 02-second.md",
      );
    }),
  ),
);

const stallAsked = (
  run: {
    readonly status: Effect.Effect<typeof RunStatus.Type>;
    readonly asked: Effect.Effect<
      ReadonlyArray<{
        decision: string;
        prompt: string;
        options: string;
        answer: string | null;
        shipping?: ShippingGo | null;
      }>
    >;
  },
  name: string,
) =>
  until(
    () => Effect.all([run.asked, run.status]),
    ([rows, got]) =>
      Arr.some(rows, (row) => row.decision === name && row.answer === null) ||
      got.status === "complete" ||
      got.status === "failed",
  ).pipe(Effect.map(([rows]) => Arr.filter(rows, (row) => row.decision === name)));

for (const workflow of ["general", "investigate"] as const) {
  scenario(
    `a ${workflow} agent writes a speed-up criterion's benchmark plan in its handoffs and takes it with collie measure`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-measure-${workflow}`;
          yield* rig.queueOutputs([{ summary: "Search measured", findings: [] }]);
          yield* ran({
            entry: shipped(workflow),
            runId,
            input: { goal: "Compare search speed against the default branch" },
          });

          const work = pipe(
            yield* asked(runId, workflow === "general" ? "task" : "investigate"),
            Str.replaceAll(/\s+/g, " "),
          );
          const benchmark = `${runDir(dir, runId)}/handoffs/<slug>.benchmark.json`;
          expect(work).toContain(`\`${benchmark}\``);
          expect(work).toContain("exactly one `primary`");
          for (const pass of ["calibration", "final"]) {
            expect(work).toContain(
              `collie measure --base <merge-base> --plan ${benchmark} --pass ${pass}`,
            );
          }
          expect(work).toContain("Time no A/B comparison yourself");
          expect(work).toContain("answer it with the `final` Measurement's id and those verdicts");
          expect(work).not.toContain("beside its ticket");
          expect(work).not.toContain("{{benchmark}}");
        }),
      ),
  );
}

const withOrigin = () =>
  Effect.gen(function* () {
    const git = (cwd: string, ...args: Array<string>) =>
      exec(["git", ...args], { cwd }).pipe(
        Effect.map((done) => {
          expect(done.exitCode, done.stderr).toBe(0);
          return Str.trim(done.stdout);
        }),
      );
    const remote = `${rig.root}/origin.git`;
    const upstream = `${rig.root}/upstream`;
    yield* git(rig.root, "init", "-q", "--bare", "-b", "master", remote);
    for (const args of [
      ["init", "-q", "-b", "master"],
      ["config", "user.email", "t@example.com"],
      ["config", "user.name", "t"],
      ["remote", "add", "origin", remote],
    ]) {
      yield* git(rig.projectDir, ...args);
    }
    const fs = yield* FileSystem.FileSystem;
    const commit = (cwd: string, file: string, body: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(`${cwd}/${file}`, body);
        yield* git(cwd, "add", file);
        yield* git(cwd, "commit", "-qm", `change ${file}`);
        return yield* git(cwd, "rev-parse", "HEAD");
      }).pipe(Effect.orDie);
    yield* commit(rig.projectDir, "shared.txt", "one\n");
    yield* git(rig.projectDir, "push", "-q", "origin", "master");
    yield* git(rig.root, "clone", "-q", remote, upstream);
    yield* git(upstream, "config", "user.email", "u@example.com");
    yield* git(upstream, "config", "user.name", "u");
    return {
      git,
      commitHere: (file: string, body: string) => commit(rig.projectDir, file, body),
      moveMaster: (file: string, body: string) =>
        commit(upstream, file, body).pipe(
          Effect.tap(() => git(upstream, "push", "-q", "origin", "master")),
        ),
    };
  });

const PREREQUISITE_MR = `https://${PROJECT.gitlab}/-/merge_requests/41`;

const prerequisiteOpen = (runId: string) =>
  Effect.gen(function* () {
    const origin = yield* withOrigin();
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const open: ForgeModel = {
      installed: true,
      loggedIn: [FORGE_HOST.gitlab],
      login: "tester",
      mrs: [{ project: PROJECT.gitlab, iid: "41", state: "open", head: "feed41" }],
    };
    const forge = yield* forgeOnPath(bin, "gitlab", open);
    const other = `${runId}-other`;
    yield* session(
      Effect.gen(function* () {
        yield* admit({ runId: other, workflow: "implement", input: {} });
        yield* (yield* Host).mergeRequest(other, PREREQUISITE_MR);
      }),
    );
    return {
      ...origin,
      bin,
      forge,
      open,
      other,
      land: Effect.gen(function* () {
        const merged = yield* origin.moveMaster("prerequisite.txt", "landed\n");
        yield* forge.set({
          ...open,
          mrs: [{ ...open.mrs[0]!, state: "merged", mergedSha: merged }],
        });
        return merged;
      }),
    };
  });

scenario(
  "a Review wait blocked on a failed pipeline parks as ci-failed without a Heal, and its poll clears the park once the head moves",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head, reviewed, changed } = yield* releasable("gitlab", {
          checks: [{ name: "build", state: "failed" }],
        });
        const runId = "r-review-red";
        const waiting = yield* Effect.forkChild(
          ran({
            entry: `${fixtures}/awaits-review.workflow.ts`,
            runId,
            input: { mr: RELEASING.gitlab.mr, cwd: reviewed, proved: head },
          }),
        );
        yield* until(
          () => parkedWhy(runId),
          (why) => why !== "",
        );
        expect(yield* parkedCause(runId)).toBe("ci-failed");
        expect(
          Arr.filter(
            yield* readMetrics(evidenceDir(dir, runId)),
            (line) => line.action === "healed",
          ),
        ).toEqual([]);
        const moved = yield* pushedBySomebody(head);
        yield* changed({ head: moved, checks: [{ name: "build", state: "passed" }] });
        expect(said(yield* Fiber.join(waiting))).toBe("Moved");
        yield* bin.restore();
        expect(yield* parkedWhy(runId)).toBe("");
      }),
    ),
);

const awaitingPrerequisite = (runId: string) =>
  Effect.gen(function* () {
    const prerequisite = yield* prerequisiteOpen(runId);
    const ticket = `${rig.root}/${runId}-ticket.md`;
    yield* (yield* FileSystem.FileSystem)
      .writeFileString(ticket, `# 02: needs the other\n\n**Needs merged:** ${prerequisite.other}\n`)
      .pipe(Effect.orDie);
    return {
      ...prerequisite,
      run: {
        entry: `${fixtures}/awaits-prerequisites.workflow.ts`,
        runId,
        input: { ticket, cwd: rig.projectDir },
      },
    };
  });

scenario(
  "a ticket's wait on another Run's Change goes on through a merge elsewhere, and lands once master has it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-prerequisite-lands";
        const { git, bin, forge, open, other, run } = yield* awaitingPrerequisite(runId);
        const waiting = yield* Effect.forkChild(ran(run));
        const line = `${other}'s Change to merge`;
        expect(
          yield* until(
            () => awaitingOn(runId),
            (on) => on !== "",
          ),
        ).toBe(line);

        const upstream = `${rig.root}/upstream`;
        yield* git(upstream, "switch", "-qc", "side");
        yield* (yield* FileSystem.FileSystem)
          .writeFileString(`${upstream}/side.txt`, "side\n")
          .pipe(Effect.orDie);
        yield* git(upstream, "add", "side.txt");
        yield* git(upstream, "commit", "-qm", "the other Run's Change");
        yield* git(upstream, "push", "-q", "origin", "side");
        const merged = yield* git(upstream, "rev-parse", "HEAD");
        yield* forge.set({
          ...open,
          mrs: [{ ...open.mrs[0]!, state: "merged", mergedSha: merged }],
        });
        const asked = forge.requests().length;
        yield* until(
          () => Effect.sync(() => forge.requests().length),
          (now) => now >= asked + 2,
        );
        expect(yield* awaitingOn(runId)).toBe(line);

        yield* git(upstream, "switch", "-q", "master");
        yield* git(upstream, "merge", "-q", "--no-edit", "side");
        yield* git(upstream, "push", "-q", "origin", "master");
        const result = yield* Fiber.join(waiting);
        yield* bin.restore();
        expect(said(result)).toBe("Landed");
        expect(yield* awaitingOn(runId)).toBe("");
      }),
    ),
);

const mergedOnlyInto = (runId: string, onto: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const { git, bin, forge, open, other, run } = yield* awaitingPrerequisite(runId);
    const upstream = `${rig.root}/upstream`;
    yield* git(rig.projectDir, "update-ref", "refs/remotes/origin/shared", "master");
    yield* git(upstream, "branch", "shared/x");
    yield* git(upstream, "push", "-q", "origin", "shared/x");
    yield* git(
      rig.projectDir,
      "config",
      "remote.origin.fetch",
      "+refs/heads/master:refs/remotes/origin/master",
    );
    const waiting = yield* Effect.forkChild(ran({ ...run, input: { ...run.input, ...onto } }));
    const line = `${other}'s Change to merge`;
    yield* until(
      () => awaitingOn(runId),
      (on) => on === line,
    );
    yield* git(upstream, "switch", "-qc", "side");
    yield* (yield* FileSystem.FileSystem)
      .writeFileString(`${upstream}/side.txt`, "side\n")
      .pipe(Effect.orDie);
    yield* git(upstream, "add", "side.txt");
    yield* git(upstream, "commit", "-qm", "the other Run's Change");
    const merged = yield* git(upstream, "rev-parse", "HEAD");
    const into = (branch: string) =>
      Effect.gen(function* () {
        yield* git(upstream, "switch", "-q", branch);
        yield* git(upstream, "merge", "-q", "--no-edit", "side");
        yield* git(upstream, "push", "-q", "origin", branch);
      });
    yield* into(onto.onto === undefined ? "shared/x" : "master");
    yield* forge.set({ ...open, mrs: [{ ...open.mrs[0]!, state: "merged", mergedSha: merged }] });
    const asked = forge.requests().length;
    yield* until(
      () => Effect.sync(() => forge.requests().length),
      (now) => now >= asked + 2,
    );
    return { bin, line, waiting, into };
  });

scenario(
  "a ticket onto a shared branch waits through its prerequisite's merge into master, and lands once the shared branch has it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-prerequisite-onto";
        const { bin, line, waiting, into } = yield* mergedOnlyInto(runId, { onto: "shared/x" });
        expect(yield* Fiber.join(waiting).pipe(Effect.timeoutOption("5 seconds"))).toEqual(
          Option.none(),
        );
        expect(yield* awaitingOn(runId)).toBe(line);

        yield* into("shared/x");
        const result = yield* Fiber.join(waiting).pipe(Effect.timeoutOption("5 seconds"));
        yield* bin.restore();
        expect(Option.map(result, said)).toEqual(Option.some("Landed"));
      }),
    ),
);

scenario(
  "a default-branch ticket waits on while its prerequisite is merged only into a shared branch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-prerequisite-shared-only";
        const { bin, line, waiting } = yield* mergedOnlyInto(runId, {});
        expect(yield* Fiber.join(waiting).pipe(Effect.timeoutOption("5 seconds"))).toEqual(
          Option.none(),
        );
        expect(yield* awaitingOn(runId)).toBe(line);
        yield* Fiber.interrupt(waiting);
        yield* bin.restore();
      }),
    ),
);

scenario("a hold ends a ticket's wait on another Run's Change, and clears what it awaited", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-prerequisite-held";
      const { bin, other, run } = yield* awaitingPrerequisite(runId);
      const status = yield* running(run, (status) =>
        Effect.gen(function* () {
          yield* until(
            () => awaitingOn(runId),
            (on) => on === `${other}'s Change to merge`,
          );
          yield* setControl(HOLD, runId);
          return yield* until(
            () => status,
            (got) => got === "suspended",
          );
        }),
      );
      yield* bin.restore();
      expect(status).toBe("suspended");
      expect(yield* awaitingOn(runId)).toBe("");
    }),
  ),
);

const implementing = (
  runId: string,
  tickets: ReadonlyArray<{ readonly file: string; readonly body: string }>,
  outputs: ReadonlyArray<Schema.Json | null>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const plan = yield* planOf(
      Arr.map(tickets, (one) => ({
        ...one,
        title: pipe(one.file, Str.replace(/\.md$/, "")),
        checks: "unit",
      })),
    );
    yield* approve(runId, ["unit"]);
    yield* rig.queueOutputs(byHand(outputs));
    // WARNING: a Slice pushes its branch, which must not be the default branch that moves under it.
    yield* exec(["git", "checkout", "-q", "-b", "feature"], { cwd: rig.projectDir });
    const running = yield* Effect.forkChild(
      ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } }),
    );
    const agents = `${dir}/agents/${runId}`;
    const logged = () =>
      fs.readFileString(`${runDir(dir, runId)}/log.txt`).pipe(Effect.orElseSucceed(() => ""));
    return {
      logged,
      launched: (operation: string) =>
        until(
          () => fs.readFileString(`${agents}/agents.log`).pipe(Effect.orElseSucceed(() => "")),
          (said) =>
            pipe(said, Str.includes(`: launched for ${operation}\n`)) ||
            pipe(said, Str.includes(`: reattached to ${operation}\n`)),
        ),
      answer: (operation: string) =>
        exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir }).pipe(
          Effect.andThen(fs.writeFileString(`${agents}/${operation}.json`, asJson(SLICE_BUILT))),
        ),
      untilDelivering: Effect.gen(function* () {
        yield* until(logged, (said) => pipe(said, Str.includes("── Merge request ──")));
        yield* Fiber.interrupt(running);
        return yield* logged();
      }),
      interrupt: Fiber.interrupt(running),
    };
  });

scenario(
  "implement builds the ticket it can, waits for another Run's Change to merge, then builds on it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-prerequisite-build";
        const { git, bin, other, land } = yield* prerequisiteOpen(runId);
        const { launched, answer, untilDelivering } = yield* implementing(
          runId,
          [
            { file: "01-first.md", body: "" },
            { file: "02-second.md", body: `\n**Needs merged:** ${other}\n` },
          ],
          [slicedAs("made the first"), CLEAN_SYNTHESIS, null, CLEAN_SYNTHESIS],
        );
        expect(
          yield* until(
            () => awaitedLine(runId),
            (line) => line !== "",
          ),
        ).toBe(`Waiting for ${other}'s Change to merge.`);
        expect(yield* wasAsked(runId, "01-first.md")).toBe(true);
        expect(yield* wasAsked(runId, "02-second.md")).toBe(false);

        const merged = yield* land;
        yield* launched("02-second.md");
        yield* git(rig.projectDir, "merge-base", "--is-ancestor", merged, "HEAD");
        yield* answer("02-second.md");
        const log = yield* untilDelivering;
        yield* bin.restore();
        expect(log).toContain(`integrated master@${merged}`);
      }),
    ),
);

scenario(
  "a ticket needing a Run this host does not have parks once the rest is built, naming both",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-prerequisite-nowhere";
        yield* repository();
        const { interrupt } = yield* implementing(
          runId,
          [
            { file: "01-first.md", body: "" },
            { file: "02-second.md", body: "\n**Needs merged:** run-nowhere\n" },
          ],
          [slicedAs("made the first"), CLEAN_SYNTHESIS],
        );
        const why = yield* until(
          () => parkedWhy(runId),
          (why) => why !== "",
        );
        yield* interrupt;
        expect(yield* wasAsked(runId, "01-first.md")).toBe(true);
        expect(yield* parkedCause(runId)).toBe("step-failed");
        expect(why).toContain("run-nowhere");
        expect(why).toContain("02-second.md");
        expect(yield* wasAsked(runId, "02-second.md")).toBe(false);
      }),
    ),
);

scenario("a ticket blocked by one that waits for another Run's Change waits with it", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-prerequisite-blocked";
      const { bin, other } = yield* prerequisiteOpen(runId);
      const { interrupt } = yield* implementing(
        runId,
        [
          { file: "01-first.md", body: `\n**Needs merged:** ${other}\n` },
          { file: "02-second.md", body: "\n**Blocked by:** 01\n" },
        ],
        [],
      );
      yield* until(
        () => awaitingOn(runId),
        (on) => on !== "",
      );
      yield* interrupt;
      yield* bin.restore();
      expect(yield* wasAsked(runId, "02-second.md")).toBe(false);
    }),
  ),
);

scenario("a one-ticket plan waits for the Change its ticket needs, and is built on top of it", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-prerequisite-whole";
      const { git, bin, other, land } = yield* prerequisiteOpen(runId);
      const { launched, answer, untilDelivering } = yield* implementing(
        runId,
        [{ file: "01-first.md", body: `\n**Needs merged:** ${other}\n` }],
        [null, CLEAN_SYNTHESIS],
      );
      yield* until(
        () => awaitingOn(runId),
        (on) => on !== "",
      );
      expect(yield* wasAsked(runId, "01-first.md")).toBe(false);

      const merged = yield* land;
      yield* launched("01-first.md");
      yield* git(rig.projectDir, "merge-base", "--is-ancestor", merged, "HEAD");
      yield* git(rig.projectDir, "commit", "-q", "--allow-empty", "-m", "the first");
      yield* answer("01-first.md");
      yield* untilDelivering;
      yield* bin.restore();
    }),
  ),
);

type Step = Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner>;

const builtUntilDelivering = (
  runId: string,
  tickets: ReadonlyArray<string>,
  outputs: ReadonlyArray<Schema.Json | null>,
  hands: ReadonlyArray<{ readonly operation: string; readonly step: Step }>,
  given: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const plan = yield* planOf(
      Arr.map(tickets, (file) => ({
        file,
        title: pipe(file, Str.replace(/\.md$/, "")),
        checks: "unit",
      })),
    );
    yield* approve(runId, ["unit"]);
    yield* rig.queueOutputs(byHand(outputs));
    // WARNING: a Slice pushes its branch, which must not be the default branch that moves under it.
    yield* exec(["git", "checkout", "-q", "-b", "feature"], { cwd: rig.projectDir });
    const running = yield* Effect.forkChild(
      ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH, ...given } }),
    );
    const agents = `${dir}/agents/${runId}`;
    for (const { operation, step } of hands) {
      yield* until(
        () => fs.readFileString(`${agents}/agents.log`).pipe(Effect.orElseSucceed(() => "")),
        (said) =>
          pipe(said, Str.includes(`: launched for ${operation}\n`)) ||
          pipe(said, Str.includes(`: reattached to ${operation}\n`)),
      );
      expect(yield* prompts()).toContainEqual(expect.stringContaining(`${operation}.prompt.md`));
      yield* step;
      yield* exec(["git", "push", "-q", "origin", "HEAD"], { cwd: rig.projectDir });
      yield* fs.writeFileString(`${agents}/${operation}.json`, asJson(SLICE_BUILT));
    }
    const logged = () =>
      fs.readFileString(`${runDir(dir, runId)}/log.txt`).pipe(Effect.orElseSucceed(() => ""));
    yield* until(logged, (said) => pipe(said, Str.includes("── Merge request ──")));
    yield* Fiber.interrupt(running);
    return { log: yield* logged() };
  });

const TWO_TICKETS = ["01-first.md", "02-second.md"];

scenario("implement merges a moved default branch before the next Slice", () =>
  runEffect(
    Effect.gen(function* () {
      const { git, moveMaster } = yield* withOrigin();
      let moved = "";
      const { log } = yield* builtUntilDelivering(
        "r-drift",
        TWO_TICKETS,
        [null, CLEAN_SYNTHESIS, slicedAs("made the second"), CLEAN_SYNTHESIS],
        [
          {
            operation: "01-first.md",
            step: Effect.map(moveMaster("upstream.txt", "theirs\n"), (sha) => {
              moved = sha;
            }),
          },
        ],
      );

      expect(log).toContain(`integrated master@${moved}`);
      // WARNING: A merge commit on the branch, never a rebase: what was built must remain its parent.
      const parents = Str.split(
        yield* git(rig.projectDir, "rev-list", "--parents", "-n", "1", "HEAD"),
        " ",
      ).slice(1);
      expect(parents).toHaveLength(2);
      expect(parents[1]).toBe(moved);
      expect(yield* asked("r-drift", "02-second.md")).not.toContain("conflicts in");
    }),
  ),
);

const sharedBranch = () =>
  Effect.gen(function* () {
    const origin = yield* withOrigin();
    const upstream = `${rig.root}/upstream`;
    const fs = yield* FileSystem.FileSystem;
    const moveShared = (file: string, body: string) =>
      Effect.gen(function* () {
        yield* origin.git(upstream, "checkout", "-q", "shared/x");
        yield* fs.writeFileString(`${upstream}/${file}`, body);
        yield* origin.git(upstream, "add", file);
        yield* origin.git(upstream, "commit", "-qm", `change ${file}`);
        yield* origin.git(upstream, "push", "-q", "origin", "shared/x");
        const sha = yield* origin.git(upstream, "rev-parse", "HEAD");
        yield* origin.git(upstream, "checkout", "-q", "master");
        return sha;
      }).pipe(Effect.orDie);
    yield* origin.git(upstream, "branch", "shared/x");
    const shared = yield* moveShared("shared.txt", "shared\n");
    yield* origin.git(rig.projectDir, "fetch", "-q", "origin");
    yield* origin.git(rig.projectDir, "checkout", "-q", "-B", "start", "origin/shared/x");
    return { ...origin, shared, moveShared };
  });

scenario(
  "implement onto a shared branch integrates that branch and never the moved default branch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { git, moveMaster, moveShared } = yield* sharedBranch();
        let master = "";
        let shared = "";
        const { log } = yield* builtUntilDelivering(
          "r-onto-drift",
          TWO_TICKETS,
          [null, CLEAN_SYNTHESIS, slicedAs("made the second"), CLEAN_SYNTHESIS],
          [
            {
              operation: "01-first.md",
              step: Effect.gen(function* () {
                master = yield* moveMaster("upstream.txt", "theirs\n");
                shared = yield* moveShared("feature.txt", "shared\n");
              }),
            },
          ],
          { onto: "shared/x" },
        );

        expect(log).toContain(`integrated shared/x@${shared}`);
        expect(log).not.toContain("integrated master@");
        yield* git(rig.projectDir, "merge-base", "--is-ancestor", shared, "HEAD");
        yield* git(rig.projectDir, "fetch", "-q", "origin");
        const carried = yield* exec(["git", "merge-base", "--is-ancestor", master, "HEAD"], {
          cwd: rig.projectDir,
        });
        expect(carried.exitCode).toBe(1);
      }),
    ),
);

scenario(
  "implement onto a shared branch with no commits over it has nothing to land, though the default branch differs",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-onto-nothing";
        const { bin } = yield* onSlices(runId, ["unit"], () =>
          Effect.gen(function* () {
            const { moveMaster } = yield* sharedBranch();
            yield* moveMaster("upstream.txt", "theirs\n");
          }),
        );
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([slicedAs("found it already met"), CLEAN_SYNTHESIS]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, onto: "shared/x", ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toStartWith("nothing to land: no commits over ");
        expect(said(result)).toContain("where this branch leaves shared/x");
      }),
    ),
);

scenario("a conflict with the moved default branch is the next Slice's first work", () =>
  runEffect(
    Effect.gen(function* () {
      const { git, commitHere, moveMaster } = yield* withOrigin();
      let moved = "";
      const { log } = yield* builtUntilDelivering(
        "r-conflict",
        TWO_TICKETS,
        [null, CLEAN_SYNTHESIS, null, CLEAN_SYNTHESIS],
        [
          {
            operation: "01-first.md",
            step: Effect.gen(function* () {
              yield* commitHere("shared.txt", "ours\n");
              moved = yield* moveMaster("shared.txt", "theirs\n");
            }),
          },
          { operation: "02-second.md", step: Effect.asVoid(commitHere("shared.txt", "both\n")) },
        ],
      );

      expect(log).toContain(
        `integrated master@${moved}, conflicts left to the builder: shared.txt`,
      );
      const second = yield* asked("r-conflict", "02-second.md");
      expect(second).toContain(
        `Collie merged origin/master (${moved}) into this branch, and the merge stopped on conflicts in: shared.txt.`,
      );
      expect(second).toContain("Finish that merge first");
      const parents = Str.split(
        yield* git(rig.projectDir, "rev-list", "--parents", "-n", "1", "HEAD"),
        " ",
      ).slice(1);
      expect(parents[1]).toBe(moved);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(`${dir}/agents/r-conflict/merge-1.prompt.md`)).toBe(false);
    }),
  ),
);

scenario(
  "slice path: a default branch that cannot be fetched parks the Run as remote-unavailable before its first Slice",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runId = "r-slices-unfetched";
        const { bin } = yield* onSlices(runId);
        yield* exec(["git", "remote", "set-url", "origin", `${rig.root}/gone.git`], {
          cwd: rig.projectDir,
        });
        const plan = yield* planOf(ONE_SLICE);
        const running = yield* Effect.forkChild(
          ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } }),
        );
        yield* until(
          () =>
            fs.readFileString(`${runDir(dir, runId)}/log.txt`).pipe(Effect.orElseSucceed(() => "")),
          (said) => pipe(said, Str.includes("not integrated: could not fetch")),
        );
        yield* Fiber.interrupt(running);
        yield* bin.restore();

        expect(yield* parkedCause(runId)).toBe("remote-unavailable");
        expect(yield* prompts()).not.toContainEqual(expect.stringContaining("01-first.md"));
      }),
    ),
);

scenario("an unchanged default branch is never merged", () =>
  runEffect(
    Effect.gen(function* () {
      const { git } = yield* withOrigin();
      const { log } = yield* builtUntilDelivering(
        "r-still",
        TWO_TICKETS,
        [null, CLEAN_SYNTHESIS, slicedAs("made the second"), CLEAN_SYNTHESIS],
        [
          {
            operation: "01-first.md",
            step: Effect.asVoid(
              git(rig.projectDir, "commit", "-q", "--allow-empty", "-m", "first"),
            ),
          },
        ],
      );

      expect(log).not.toContain("integrated");
      expect(yield* git(rig.projectDir, "rev-list", "--merges", "HEAD")).toBe("");
    }),
  ),
);

scenario(
  "the merge request says what was verified, and is assigned to whoever the config names",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${rig.userDir}/config.json`,
          asJson({ gitlab: { assignee: "someone-else" } }),
        );
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* noGitlabMrs(bin);
        yield* repository();
        yield* workBranch();
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        yield* approve("r-impl-mr", ["unit"]);
        yield* rig.queueOutputs([
          slicedAs("made the only one"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);

        yield* ran({ entry: shipped("implement"), runId: "r-impl-mr", input: { plan, ...FINISH } });
        yield* bin.restore();

        const opening = yield* asked("r-impl-mr", "mr");
        expect(opening).toContain("- Assignee: `someone-else`");
        const cleared = yield* clearance("r-impl-mr", "mr");
        expect(cleared).toBe(
          `Cleared for this step: pushing ${yield* checkoutBranch("r-impl-mr")} to origin (https://gitlab.example.com/group/project); opening or updating its merge request there.`,
        );
        expect(cleared).not.toContain("mk/one-registry");
        expect(cleared).not.toContain("merging");
        // WARNING: Collie ran the checks itself, so this is not the agent's claim.
        expect(opening).toContain("unit");
        expect(opening).toContain("by collie");
      }),
    ),
);

const placedOn: (branch: string) => HostOverride = (branch) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      return Host.of({
        ...host,
        place: (runId) => Effect.map(host.place(runId), (at) => ({ ...at, branch })),
      });
    }),
  );

const changeRunOpening = (runId: string, options: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* noGitlabMrs(bin);
    yield* repository();
    yield* workBranch();
    const plan = yield* planOf([
      {
        file: "01-schema.md",
        title: "the schema",
        checks: "unit",
        body: "\n**Repo:** .\n\n**Change:** schema\n",
      },
    ]);
    yield* approve(runId, ["unit"]);
    yield* rig.queueOutputs([
      slicedAs("made the schema"),
      CLEAN_SYNTHESIS,
      deliveredAs(forge, "passed"),
    ]);
    yield* ran({
      entry: shipped("implement"),
      runId,
      input: { plan, ...FINISH },
      options: { task: "one-registry", repo: ".", change: "schema", ...options },
      host: placedOn("mk/one-registry--schema"),
    });
    yield* bin.restore();
    return Arr.filter(Str.split(yield* asked(runId, "mr"), "\n"), (line) =>
      pipe(line, Str.includes(`collie run publish ${runId}`)),
    );
  });

scenario("a stacked Change run opens its merge request against its blocker's branch", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* changeRunOpening("r-impl-stacked", { stacked: "." })).toEqual([
        'collie run publish r-impl-stacked --onto mk/one-registry --title "<title>" --file <file> --request-id <request>',
      ]);
    }),
  ),
);

scenario(
  "an unstacked Change run opens its merge request against the default branch, as any Run does",
  () =>
    runEffect(
      Effect.gen(function* () {
        expect(yield* changeRunOpening("r-impl-unstacked", {})).toEqual([
          'collie run publish r-impl-unstacked --title "<title>" --file <file> --request-id <request>',
        ]);
      }),
    ),
);

const delivering = (runId: string) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* noGitlabMrs(bin);
    yield* repository();
    yield* workBranch();
    const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
    yield* approve(runId, ["unit"]);
    yield* rig.queueOutputs([
      slicedAs("made the only one"),
      CLEAN_SYNTHESIS,
      deliveredAs(forge, "passed"),
    ]);
    return { bin, plan };
  });

const deliveredAsking = (runId: string) =>
  Effect.gen(function* () {
    const { bin, plan } = yield* delivering(runId);
    const rows = yield* parked({
      entry: shipped("implement"),
      runId,
      input: { plan },
      decision: "next",
    });
    return { bin, plan, rows };
  });

const RELEASE_STARTED = {
  invocation: "release",
  workflow: "release",
  input: { mr: SLICES_MR },
};

scenario(
  "implement asks what next once its merge request is open, and Finish ends with its URL",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-next";
        const { bin, plan, rows } = yield* deliveredAsking(runId);
        expect(optionsOf(rows, "next")).toEqual(["Release", "Stage", "Finish"]);
        expect(recommendedOf(rows, "next")).toEqual({ recommended: "Release", shortfall: null });
        expect(
          Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "next"))?.prompt,
        ).toContain(SLICES_MR);
        expect(statesOf(yield* laneNow(runId, "waiting")).at(-1)).toEqual(["next", "needs-you"]);

        const result = yield* answered({
          entry: shipped("implement"),
          runId,
          input: { plan },
          decision: "next",
          value: "Finish",
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(started).toEqual([]);
      }),
    ),
);

const SHARED_BRANCH = "feature/checkout-v2";
const deliveredShared = (runId: string) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* noGitlabMrs(bin);
    yield* repository();
    yield* exec(["git", "push", "-q", "origin", `HEAD:${SHARED_BRANCH}`], { cwd: rig.projectDir });
    yield* workBranch();
    yield* session(
      writeProject({
        id: "project-shop",
        name: "Shop",
        created_at: "2026-12-11T00:00:00.000Z",
        repository: PROJECT.gitlab,
        shared_branches: [
          {
            name: "Checkout v2",
            branch: SHARED_BRANCH,
            created_at: "2026-12-11T00:00:00.000Z",
            by: "mk",
          },
        ],
      }),
    );
    const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
    yield* approve(runId, ["unit"]);
    yield* rig.queueOutputs([
      slicedAs("made the only one"),
      CLEAN_SYNTHESIS,
      deliveredAs(forge, "passed", SLICES_OPENED, "", "yes", {
        name: "gitlab",
        mr: { targetBranch: SHARED_BRANCH },
      }),
    ]);
    return { bin, plan };
  });

for (const then of ["", "release"] as const) {
  scenario(
    `implement then=${then || "empty"} on a merge request into a Project's shared branch asks Merge or Finish, saying Release and Stage wait for its final merge request, and Merge starts the release with ship merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-impl-shared-${then || "ask"}`;
          const { bin, plan } = yield* deliveredShared(runId);
          // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
          const input = { plan, then };
          const rows = yield* parked({
            entry: shipped("implement"),
            runId,
            input,
            decision: "next",
          });
          expect(optionsOf(rows, "next")).toEqual(["Merge", "Finish"]);
          expect(
            Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === "next"))?.prompt,
          ).toContain(`Release and Stage happen on ${SHARED_BRANCH}'s final merge request`);

          yield* answered({
            entry: shipped("implement"),
            runId,
            input,
            decision: "next",
            value: "Merge",
          });
          yield* bin.restore();

          expect(started).toEqual([
            { invocation: "release", workflow: "release", input: { mr: SLICES_MR, ship: "merge" } },
          ]);
        }),
      ),
  );
}

const KEPT = "feature/checkout-v2";
// WARNING: the Run is placed on the shared branch by the host; here the checkout is put there by hand.
const keptCurrent = (runId: string, unit = "true") =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* noGitlabMrs(bin);
    const { git, moveMaster } = yield* withOrigin();
    const fs = yield* FileSystem.FileSystem;
    const origin = `${rig.root}/origin.git`;
    const upstream = `${rig.root}/upstream`;
    yield* git(rig.projectDir, "remote", "add", "upstream", `https://${PROJECT.gitlab}.git`);
    yield* git(upstream, "checkout", "-q", "-b", KEPT);
    yield* fs.writeFileString(`${upstream}/feature.txt`, "merged in\n");
    yield* git(upstream, "add", "feature.txt");
    yield* git(upstream, "commit", "-qm", "A Task merged in");
    yield* git(upstream, "push", "-q", "origin", KEPT);
    yield* git(upstream, "checkout", "-q", "master");
    const before = yield* git(origin, "rev-parse", KEPT);
    yield* git(rig.projectDir, "fetch", "-q", "origin");
    yield* git(rig.projectDir, "checkout", "-q", "-B", KEPT, `origin/${KEPT}`);
    yield* freeze(runId, [{ name: "unit", executable: unit, argv: [], cwd: rig.projectDir }]);
    return { bin, forge, git, moveMaster, origin, before };
  });

scenario(
  "shared-branch merges the moved default branch into the shared branch and pushes the merge commit to origin without force",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-shared-current";
        const { bin, git, moveMaster, origin, before } = yield* keptCurrent(runId);
        const master = yield* moveMaster("upstream.txt", "theirs\n");

        const result = yield* ran({
          entry: shipped("shared-branch"),
          runId,
          input: { shared: KEPT },
        });
        yield* bin.restore();

        expect(result._tag).toBe("Success");
        const head = yield* git(origin, "rev-parse", KEPT);
        expect(
          Str.split(yield* git(origin, "rev-list", "--parents", "-n", "1", head), " ").slice(1),
        ).toEqual([before, master]);
        const kept = yield* exec(["git", "merge-base", "--is-ancestor", before, head], {
          cwd: origin,
        });
        expect(kept.exitCode).toBe(0);
      }),
    ),
);

scenario(
  "shared-branch hands a conflict with the default branch to its builder, and origin's shared branch moves only once the builder commits and its Checks pass",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-shared-conflict";
        const fs = yield* FileSystem.FileSystem;
        const { bin, git, moveMaster, origin, before } = yield* keptCurrent(runId);
        const master = yield* moveMaster("feature.txt", "theirs\n");
        yield* rig.queueOutputs(byHand([null]));
        const running = yield* Effect.forkChild(
          ran({ entry: shipped("shared-branch"), runId, input: { shared: KEPT } }),
        );
        const agents = `${dir}/agents/${runId}`;
        yield* until(
          () => fs.readFileString(`${agents}/agents.log`).pipe(Effect.orElseSucceed(() => "")),
          (said) => pipe(said, Str.includes(": launched for merge\n")),
        );

        expect(yield* asked(runId, "merge")).toContain("conflicts in: feature.txt");
        expect(yield* git(origin, "rev-parse", KEPT)).toBe(before);
        yield* fs.writeFileString(`${rig.projectDir}/feature.txt`, "merged in, and theirs\n");
        yield* git(rig.projectDir, "add", "feature.txt");
        yield* git(rig.projectDir, "commit", "-q", "--no-edit");
        yield* fs.writeFileString(`${agents}/merge.json`, asJson({ summary: "kept both" }));
        const result = yield* Fiber.join(running);
        yield* bin.restore();

        expect(result._tag).toBe("Success");
        const head = yield* git(origin, "rev-parse", KEPT);
        expect(
          Str.split(yield* git(origin, "rev-list", "--parents", "-n", "1", head), " ").slice(1),
        ).toEqual([before, master]);
        expect(yield* git(origin, "show", `${head}:feature.txt`)).toBe("merged in, and theirs");
      }),
    ),
);

scenario(
  "shared-branch whose Check fails on the merge ends failed and leaves origin's shared branch where it was",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-shared-red";
        const { bin, git, moveMaster, origin, before } = yield* keptCurrent(runId, "false");
        yield* moveMaster("upstream.txt", "theirs\n");

        const result = yield* ran({
          entry: shipped("shared-branch"),
          runId,
          input: { shared: KEPT },
        });
        yield* bin.restore();

        expect(result._tag).toBe("Failure");
        expect(String(result._tag === "Failure" ? result.failure : "")).toContain(
          `Nothing was pushed to ${KEPT}`,
        );
        expect(yield* git(origin, "rev-parse", KEPT)).toBe(before);
      }),
    ),
);

scenario(
  "shared-branch with final opens one merge request from the shared branch onto master, a second final Run finds it, and neither merges it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, moveMaster } = yield* keptCurrent("r-shared-final");
        yield* moveMaster("upstream.txt", "theirs\n");
        yield* freeze("r-shared-final-again", [
          { name: "unit", executable: "true", argv: [], cwd: rig.projectDir },
        ]);

        const first = yield* ran({
          entry: shipped("shared-branch"),
          runId: "r-shared-final",
          input: { shared: KEPT, final: "true" },
        });
        const again = yield* ran({
          entry: shipped("shared-branch"),
          runId: "r-shared-final-again",
          input: { shared: KEPT, final: "true" },
        });
        yield* bin.restore();

        const finals = Arr.filter((yield* forge.model()).mrs, (one) => one.sourceBranch === KEPT);
        expect(Arr.map(finals, (one) => [one.targetBranch, one.state])).toEqual([
          ["master", "open"],
        ]);
        const url = `https://${PROJECT.gitlab}/-/merge_requests/${finals[0]?.iid}`;
        expect(said(first)).toContain(url);
        expect(said(again)).toContain(url);
      }),
    ),
);

const REVERT_BRANCH = "feature/checkout-v2";
const REVERT_MR_IID = "713";
const revertMrUrl = `https://${PROJECT.gitlab}/-/merge_requests/${REVERT_MR_IID}`;

const revertRepo = (options: { readonly kind: "merge" | "squash"; readonly conflict?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { git } = yield* withOrigin();
    const origin = `${rig.root}/origin.git`;
    const upstream = `${rig.root}/upstream`;
    yield* git(rig.projectDir, "remote", "add", "upstream", `https://${PROJECT.gitlab}.git`);
    yield* git(upstream, "checkout", "-q", "-b", REVERT_BRANCH);
    yield* git(upstream, "checkout", "-q", "-b", "feature/checkout");
    yield* fs.writeFileString(`${upstream}/checkout.txt`, "checkout\n");
    yield* git(upstream, "add", "checkout.txt");
    yield* git(upstream, "commit", "-qm", "Add checkout");
    yield* fs.writeFileString(`${upstream}/extra.txt`, "extra\n");
    yield* git(upstream, "add", "extra.txt");
    yield* git(upstream, "commit", "-qm", "Add the extra file");
    const sourceHead = yield* git(upstream, "rev-parse", "HEAD");
    yield* git(upstream, "checkout", "-q", REVERT_BRANCH);
    if (options.conflict !== true) {
      yield* git(upstream, "checkout", "-q", "-b", "later");
      yield* fs.writeFileString(`${upstream}/other.txt`, "other\n");
      yield* git(upstream, "add", "other.txt");
      yield* git(upstream, "commit", "-qm", "Later change");
      yield* git(upstream, "checkout", "-q", REVERT_BRANCH);
    }
    if (options.kind === "merge") {
      yield* git(upstream, "merge", "--no-ff", "--no-edit", "feature/checkout");
    } else {
      yield* git(upstream, "merge", "--squash", "feature/checkout");
      yield* git(upstream, "commit", "-qm", "Add checkout");
    }
    const mergeSha = yield* git(upstream, "rev-parse", "HEAD");
    if (options.conflict === true) {
      yield* git(upstream, "checkout", "-q", "-b", "later");
      yield* fs.writeFileString(`${upstream}/checkout.txt`, "later\n");
      yield* git(upstream, "add", "checkout.txt");
      yield* git(upstream, "commit", "-qm", "Later change");
      yield* git(upstream, "checkout", "-q", REVERT_BRANCH);
    }
    yield* git(upstream, "merge", "--no-ff", "--no-edit", "later");
    yield* git(upstream, "push", "-q", "origin", REVERT_BRANCH);
    const before = yield* git(origin, "rev-parse", REVERT_BRANCH);
    yield* git(rig.projectDir, "fetch", "-q", "origin");
    yield* git(rig.projectDir, "checkout", "-q", "-B", "work", `origin/${REVERT_BRANCH}`);
    yield* session(
      writeProject({
        id: "project-shop",
        name: "Shop",
        created_at: "2026-12-11T00:00:00.000Z",
        repository: PROJECT.gitlab,
        shared_branches: [
          {
            name: "Checkout v2",
            branch: REVERT_BRANCH,
            created_at: "2026-12-11T00:00:00.000Z",
            by: "mk",
          },
        ],
      }),
    );
    return { git, origin, sourceHead, mergeSha, before };
  });

const revertMr = (over: Partial<FakeMr> = {}) => {
  const returned: ForgeModel = {
    installed: true,
    loggedIn: [FORGE_HOST.gitlab],
    login: "tester",
    mrs: [
      {
        project: PROJECT.gitlab,
        iid: REVERT_MR_IID,
        state: "merged",
        title: "Add checkout",
        sourceBranch: "feature/checkout",
        targetBranch: REVERT_BRANCH,
        mergedAt: "2026-12-11T00:00:00.000Z",
        ...over,
      },
    ],
  };
  return returned;
};

for (const kind of ["merge", "squash"] as const) {
  scenario(
    `revert-merge opens "Revert !713: Add checkout" onto the shared branch for a ${kind} merge, undoing exactly that merge without moving origin's branch`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-revert-${kind}`;
          const setup = yield* revertRepo({ kind });
          const bin = yield* FakeBin.make(`${rig.root}/bin`);
          const forge = yield* forgeOnPath(
            bin,
            "gitlab",
            revertMr({
              head: setup.sourceHead,
              mergedSha: setup.mergeSha,
            }),
          );
          yield* freeze(runId, [
            { name: "unit", executable: "true", argv: [], cwd: rig.projectDir },
          ]);
          const rows = yield* parked({
            entry: shipped("revert-merge"),
            runId,
            input: { mr: revertMrUrl },
            decision: "next",
          });
          yield* bin.restore();

          expect(optionsOf(rows, "next")).toEqual(["Merge", "Finish"]);
          const opened = Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== REVERT_MR_IID);
          expect(opened).toHaveLength(1);
          const mr = opened[0]!;
          expect(mr.title).toBe("Revert !713: Add checkout");
          expect(mr.targetBranch).toBe(REVERT_BRANCH);
          expect(mr.body).toContain(revertMrUrl);
          expect(mr.body).toContain(setup.mergeSha);
          expect(yield* setup.git(setup.origin, "rev-parse", REVERT_BRANCH)).toBe(setup.before);
          const pushed = yield* setup.git(setup.origin, "rev-parse", mr.sourceBranch ?? "");
          const changed = Str.split(
            yield* setup.git(setup.origin, "diff", "--name-status", setup.before, pushed),
            "\n",
          ).sort();
          expect(changed).toEqual(["D\tcheckout.txt", "D\textra.txt"]);
          expect(yield* setup.git(setup.origin, "show", `${pushed}:other.txt`)).toBe("other");
        }),
      ),
  );
}

scenario(
  "revert-merge hands a conflicting revert to its builder, and opens the merge request only after the builder's resolution passes the Checks",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-revert-conflict";
        const fs = yield* FileSystem.FileSystem;
        const setup = yield* revertRepo({ kind: "merge", conflict: true });
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* forgeOnPath(
          bin,
          "gitlab",
          revertMr({ head: setup.sourceHead, mergedSha: setup.mergeSha }),
        );
        yield* freeze(runId, [
          {
            name: "unit",
            executable: "grep",
            argv: ["-q", "resolved", "checkout.txt"],
            cwd: rig.projectDir,
          },
        ]);
        const running = yield* Effect.forkChild(
          parked({
            entry: shipped("revert-merge"),
            runId,
            input: { mr: revertMrUrl },
            decision: "next",
          }),
        );
        const agents = `${dir}/agents/${runId}`;
        yield* until(
          () => fs.readFileString(`${agents}/agents.log`).pipe(Effect.orElseSucceed(() => "")),
          (said) => pipe(said, Str.includes(": launched for revert\n")),
        );
        expect(yield* asked(runId, "revert")).toContain("conflicts in: checkout.txt");
        expect(Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== REVERT_MR_IID)).toEqual(
          [],
        );
        yield* fs.writeFileString(`${rig.projectDir}/checkout.txt`, "resolved\n");
        yield* setup.git(rig.projectDir, "add", "checkout.txt");
        yield* setup.git(rig.projectDir, "commit", "-q", "--no-edit");
        yield* fs.writeFileString(
          `${agents}/revert.json`,
          asJson({ summary: "kept the later line" }),
        );
        const rows = yield* Fiber.join(running);
        yield* bin.restore();

        expect(optionsOf(rows, "next")).toEqual(["Merge", "Finish"]);
        expect(
          Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== REVERT_MR_IID),
        ).toHaveLength(1);
        expect(yield* setup.git(setup.origin, "rev-parse", REVERT_BRANCH)).toBe(setup.before);
      }),
    ),
);

scenario(
  "revert-merge refuses an open merge request with why, and origin has no new branch afterwards",
  () =>
    runEffect(
      Effect.gen(function* () {
        const setup = yield* revertRepo({ kind: "merge" });
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* forgeOnPath(
          bin,
          "gitlab",
          revertMr({ state: "open", head: setup.sourceHead }),
        );
        const refs = () =>
          setup.git(
            setup.origin,
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/heads",
          );
        const before = yield* refs();
        const result = yield* ran({
          entry: shipped("revert-merge"),
          runId: "r-revert-open",
          input: { mr: revertMrUrl },
        });
        yield* bin.restore();

        expect(result._tag).toBe("Failure");
        expect(String(result._tag === "Failure" ? result.failure : "")).toContain("not merged");
        expect(yield* refs()).toBe(before);
        expect(Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== REVERT_MR_IID)).toEqual(
          [],
        );
      }),
    ),
);

scenario(
  "revert-merge refuses a rebase merge of several commits with why, and origin has no new branch afterwards",
  () =>
    runEffect(
      Effect.gen(function* () {
        const setup = yield* revertRepo({ kind: "merge" });
        const fs = yield* FileSystem.FileSystem;
        yield* setup.git(rig.projectDir, "checkout", "-q", "-b", "rebased");
        yield* fs.writeFileString(`${rig.projectDir}/rebased-1.txt`, "one\n");
        yield* setup.git(rig.projectDir, "add", "rebased-1.txt");
        yield* setup.git(rig.projectDir, "commit", "-qm", "First rebased commit");
        yield* fs.writeFileString(`${rig.projectDir}/rebased-2.txt`, "two\n");
        yield* setup.git(rig.projectDir, "add", "rebased-2.txt");
        yield* setup.git(rig.projectDir, "commit", "-qm", "Second rebased commit");
        const rebased = yield* setup.git(rig.projectDir, "rev-parse", "HEAD");
        yield* setup.git(rig.projectDir, "checkout", "-q", "work");
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        yield* forgeOnPath(bin, "gitlab", revertMr({ head: setup.sourceHead, mergedSha: rebased }));
        const refs = () =>
          setup.git(
            setup.origin,
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/heads",
          );
        const before = yield* refs();
        const result = yield* ran({
          entry: shipped("revert-merge"),
          runId: "r-revert-rebase",
          input: { mr: revertMrUrl },
        });
        yield* bin.restore();

        expect(result._tag).toBe("Failure");
        const said = String(result._tag === "Failure" ? result.failure : "");
        expect(said).toContain("rebase");
        expect(said).toContain("single commit");
        expect(yield* refs()).toBe(before);
      }),
    ),
);

scenario(
  "implement told at launch to finish takes Finish over the recommended Release, and never asks what next",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-decided";
        const { bin, plan } = yield* delivering(runId);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();
        expect(said(result)).toBe(SLICES_MR);
        expect(Arr.map(yield* questions(runId), (row) => row.decision)).toEqual([]);
        expect(started).toEqual([]);
      }),
    ),
);

scenario(
  "implement offers Stage beside Release, waits for each Stage child in its checkout, then asks again until Finish",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-stage";
        const { bin, plan } = yield* delivering(runId);
        const staged = yield* Deferred.make<void>();
        childWaits.set("stage-1", staged);
        const status = yield* driven(
          { entry: shipped("implement"), runId, input: { plan } },
          (run) =>
            Effect.gen(function* () {
              const next = yield* goAsked(run.asked, "next");
              expect(optionsOf([next], "next")).toEqual(["Release", "Stage", "Finish"]);
              yield* run.answer("next", "Stage");
              yield* until(
                () => Effect.sync(() => started),
                (now) => Arr.some(now, (child) => child.invocation === "stage-1"),
              );
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("next-2");
              yield* Deferred.succeed(staged, undefined);
              const again = yield* goAsked(run.asked, "next-2");
              expect(optionsOf([again], "next-2")).toEqual(["Release", "Stage", "Finish"]);
              yield* run.answer("next-2", "Stage");
              const third = yield* goAsked(run.asked, "next-3");
              expect(optionsOf([third], "next-3")).toEqual(["Release", "Stage", "Finish"]);
              yield* run.answer("next-3", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();

        expect(status.status).toBe("complete");
        expect(outcomeText(status)).toBe(SLICES_MR);
        expect(new Set(Arr.map(started, (child) => child.invocation))).toEqual(
          new Set(["stage-1", "stage-2"]),
        );
        expect(started).toContainEqual({
          invocation: "stage-1",
          workflow: "stage",
          input: { mr: SLICES_MR },
        });
        expect(started).toContainEqual({
          invocation: "stage-2",
          workflow: "stage",
          input: { mr: SLICES_MR },
        });
        const log = yield* runLog(runId);
        expect(log).toContain("stage-1: done");
        expect(log).toContain("stage-2: done");
      }),
    ),
);

scenario(
  "implement offers Stage again after a Stage child fails, records its reason and can Release from the next question",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-stage-fails";
        const { bin, plan } = yield* delivering(runId);
        failing = new Set(["stage-1"]);
        const status = yield* driven(
          { entry: shipped("implement"), runId, input: { plan } },
          (run) =>
            Effect.gen(function* () {
              const next = yield* goAsked(run.asked, "next");
              expect(next.prompt).toBe(`${SLICES_MR} is open. What next?`);
              yield* run.answer("next", "Stage");
              const resumed = yield* until(
                () => Effect.all({ status: run.status, rows: run.asked }),
                (now) =>
                  now.status.status === "failed" ||
                  Arr.some(now.rows, (row) => row.decision === "next-2" && row.answer === null),
              );
              expect(resumed.status.status).not.toBe("failed");
              expect(optionsOf(resumed.rows, "next-2")).toEqual(["Release", "Stage", "Finish"]);
              expect(
                Option.getOrUndefined(
                  Arr.findFirst(resumed.rows, (row) => row.decision === "next-2"),
                )?.prompt,
              ).toContain("stage-1 failed: stage-1 failed");
              yield* run.answer("next-2", "Release");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();

        expect(status.status).toBe("complete");
        expect(outcomeText(status)).toBe(`${SLICES_MR}; done`);
        expect(started).toContainEqual({
          invocation: "stage-1",
          workflow: "stage",
          input: { mr: SLICES_MR },
        });
        expect(yield* runLog(runId)).toContain("stage-1: stage-1 failed");
        expect(started).toContainEqual(RELEASE_STARTED);
      }),
    ),
);

scenario(
  "implement leaves Stage out of what next, saying why, while the checkout its failed Stage was refused is still held, and offers it again once a path is freed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-stage-held";
        const fs = yield* FileSystem.FileSystem;
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            {
              project: "gitlab.example.com/group/project",
              iid: "7",
              state: "open",
              sourceBranch: "feature",
            },
          ],
        });
        yield* repository();
        yield* workBranch();
        yield* exec(["git", "branch", "feature"], { cwd: rig.projectDir });
        const first = `${rig.root}/.collie/worktrees/${Str.split(rig.projectDir, "/").pop()}/feature`;
        for (const slot of [first, `${first}-2`, `${first}-3`]) {
          yield* fs.makeDirectory(slot, { recursive: true });
        }
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs([
          slicedAs("made the only one"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed", OPENED, "", "yes", {
            name: "gitlab",
            mr: { project: "gitlab.example.com/group/project", iid: "7", sourceBranch: "feature" },
          }),
        ]);
        failing = new Set(["stage-1"]);
        const stage = runDir(dir, `${runId}-stage-1`);
        yield* fs.makeDirectory(stage, { recursive: true });
        yield* fs.writeFileString(checkoutRefusedFile(stage), "every slot is held\n");
        const held = Arr.join(
          Arr.map(
            [first, `${first}-2`, `${first}-3`],
            (slot) => `${slot} is a checkout that does not say which repository it belongs to`,
          ),
          "; ",
        );
        const status = yield* driven(
          { entry: shipped("implement"), runId, input: { plan } },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "next");
              yield* run.answer("next", "Stage");
              const again = yield* goAsked(run.asked, "next-2");
              expect(optionsOf([again], "next-2")).toEqual([
                "Release",
                "Check Stage again",
                "Finish",
              ]);
              expect(again.prompt).toContain(
                `Stage is not offered: no worktree for feature: ${held}; free one of them and retry.`,
              );
              yield* fs.remove(`${first}-3`, { recursive: true });
              yield* run.answer("next-2", "Check Stage again");
              const freed = yield* goAsked(run.asked, "next-3");
              expect(optionsOf([freed], "next-3")).toEqual(["Release", "Stage", "Finish"]);
              expect(freed.prompt).not.toContain("Stage is not offered");
              yield* run.answer("next-3", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();

        expect(status.status).toBe("complete");
        expect(new Set(Arr.map(started, (child) => child.invocation))).toEqual(
          new Set(["stage-1"]),
        );
      }),
    ),
);

scenario(
  "Release starts the release on the merge request where implement works, and ends with its result",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-release";
        const { bin, plan } = yield* deliveredAsking(runId);

        const result = yield* answered({
          entry: shipped("implement"),
          runId,
          input: { plan },
          decision: "next",
          value: "Release",
        });
        yield* bin.restore();

        expect(said(result)).toBe(`${SLICES_MR}; done`);
        expect(started).toEqual([RELEASE_STARTED]);
      }),
    ),
);

scenario("a release that fails fails implement with the release's reason", () =>
  runEffect(
    Effect.gen(function* () {
      failing = new Set(["release"]);
      const runId = "r-impl-release-fails";
      const { bin, plan } = yield* deliveredAsking(runId);

      const result = yield* answered({
        entry: shipped("implement"),
        runId,
        input: { plan },
        decision: "next",
        value: "Release",
      });
      yield* bin.restore();

      expect(reasonOf(result)).toBe("release failed");
      expect(started).toEqual([RELEASE_STARTED]);
    }),
  ),
);

scenario("implement started with then=release releases its merge request without asking", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-impl-then-release";
      const { bin, plan } = yield* delivering(runId);

      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
        input: { plan, then: "release" },
      });
      yield* bin.restore();

      expect(said(result)).toBe(`${SLICES_MR}; done`);
      expect(yield* questions(runId)).toEqual([]);
      expect(started).toEqual([RELEASE_STARTED]);
    }),
  ),
);

for (const following of ["finish", "release"]) {
  for (const source of ["unavailable Linear", "refused plan"]) {
    scenario(
      `Flow: implement then=${following} omits What next before rejecting an ${source} source`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const runId = "r-impl-source-flow";
            const plan =
              source === "unavailable Linear"
                ? "APP-123"
                : yield* planOf([
                    {
                      file: "01-outside.md",
                      title: "Outside the root",
                      checks: "unit",
                      body: "\n**Repo:** ../outside\n",
                    },
                  ]);
            const result = yield* ran({
              entry: shipped("implement"),
              runId,
              // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
              input: { plan, then: following },
            });
            expect(reasonOf(result)).toContain(
              source === "unavailable Linear"
                ? "Cannot read the work source APP-123"
                : "not under the plan's root",
            );
            expect(Arr.map((yield* laneNow(runId, "failed")).nodes, (node) => node.id)).toEqual([
              "build",
              "checks",
              "merge-request",
            ]);
            expect(yield* questions(runId)).toEqual([]);
            expect(started).toEqual([]);
          }),
        ),
    );
  }
}

scenario(
  "Flow: implement started with then=finish forecasts no What next, and its Steps up to the merge request are done",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-finish-flow";
        const { bin, plan } = yield* delivering(runId);
        yield* ran({ entry: shipped("implement"), runId, input: { plan, ...FINISH } });
        yield* bin.restore();

        expect(statesOf(yield* laneNow(runId, "succeeded"))).toEqual([
          ["build", "done"],
          ["checks", "done"],
          ["merge-request", "done"],
        ]);
        expect(yield* questions(runId)).toEqual([]);
      }),
    ),
);

scenario(
  "Flow: implement started with then=release forecasts no What next, and shows the Release it starts",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-release-flow";
        const { bin, plan } = yield* delivering(runId);
        yield* ran({
          entry: shipped("implement"),
          runId,
          // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
          input: { plan, then: "release" },
        });
        yield* bin.restore();

        expect(statesOf(yield* laneNow(runId, "succeeded"))).toEqual([
          ["build", "done"],
          ["checks", "done"],
          ["merge-request", "done"],
        ]);
        expect(started).toEqual([RELEASE_STARTED]);
      }),
    ),
);

scenario(
  "a reviewer is handed the checks already recorded on its tree, and reads each rule once",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repository();
        const run = {
          entry: shipped("review"),
          runId: "r-review-recorded",
          input: { target: "worktree" },
        };
        const runId = run.runId;
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs([SYNTHESIS, SYNTHESIS]);
        yield* parked({ ...run, decision: "post-1" });
        yield* session(
          Host.pipe(
            Effect.flatMap((host) => host.verify({ runId, name: "unit", cwd: rig.projectDir })),
            Effect.orDie,
          ),
        );
        yield* answeredThen({ ...run, decision: "post-1", value: "Review again", until: "post-2" });
        expect(yield* asked(runId, "review-1")).toContain("(nothing is recorded for this Run)");
        const review = yield* asked(runId, "review-2-1");
        expect(review).toMatch(/- unit: pass \(by collie\), on this tree, at \d{4}-/);
        const text = pipe(review, Str.replaceAll(/\s+/g, " "));
        expect(text).toContain("never the whole suite");
        expect(text).toContain("read only the entries for the terms the diff touches");
        expect(text).toContain("list every instance of it in the diff in that finding");

        const both = pipe(
          `${yield* persona(runId, "review-2-1")}\n${review}`,
          Str.replaceAll(/\s+/g, " "),
        );
        const rules = [
          "is a follow-up",
          "Check the disputed reason against the code",
          "`collie verify -- <command>`",
          '`"scope_met": true`',
          "`summary` — two sentences",
          "Every `blocker` and `major`",
          "`minor` (worth fixing, not worth blocking)",
          "Change nothing outside your Output file",
          "```json",
        ];
        expect(Arr.map(rules, (rule) => [rule, Str.split(both, rule).length - 1])).toEqual(
          Arr.map(rules, (rule) => [rule, 1]),
        );
      }),
    ),
);

const plannedAs = (
  runId: string,
  tickets: ReadonlyArray<{
    file: string;
    title: string;
    blockedBy: string;
    repo?: string;
    domain?: string;
    criteria?: ReadonlyArray<string>;
  }>,
  spec = "# The spec\n",
) => ({
  writes: [
    { path: `${runDir(dir, runId)}/plan/SPEC.md`, text: spec },
    ...Arr.map(tickets, (one) => ({
      path: `${runDir(dir, runId)}/plan/issues/${one.file}`,
      text: `# ${one.title}\n\n**Repo:** ${one.repo ?? "."}\n\n**Domain:** ${one.domain ?? "general"}\n\n**Blocked by:** ${one.blockedBy}\n\n**Checks:** unit\n${Arr.join(
        Arr.map(one.criteria ?? [], (criterion) => `\n- [ ] ${criterion}`),
        "",
      )}\n`,
    })),
  ],
  output: { issues_dir: `${runDir(dir, runId)}/plan/issues` },
});

scenario(
  "slice path: words are planned on build, and the agent that planned them builds Slice 1",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-words";
        const { bin, forge } = yield* onSlices(runId);
        yield* rig.queueOutputs([
          plannedAs(runId, [
            { file: "01-first.md", title: "the first one", blockedBy: "None" },
            { file: "02-second.md", title: "the second one", blockedBy: "01" },
          ]),
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          slicedAs("made the second"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan: "Count the registries, then merge them.", ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const build = agentName(runId, "build", null, 1);
        expect(yield* implementedOn(runId)).toEqual([
          ["plan", build],
          ["01-first.md", build],
          ["02-second.md", agentName(runId, "build-02-second", null, 1)],
          ["mr", agentName(runId, "deliver", null, 1)],
        ]);
        expect(yield* asked(runId, "plan")).toContain("The work in the human's own words.");
        const first = yield* asked(runId, "01-first.md");
        expect(first).toContain(`${runDir(dir, runId)}/plan/issues/01-first.md`);
        expect(first).not.toContain("## Hand-over");
      }),
    ),
);

scenario("slice path: carry selected observations and their report across the hand-over", () =>
  runEffect(
    Effect.gen(function* () {
      const source = "r-investigated";
      const runId = "r-from-report";
      const report = {
        installation: "here",
        run: source,
        id: "peer",
        revision: 2,
        step: "investigate",
      };
      const { bin, forge } = yield* onSlices(runId);
      const ref = "here/r-investigated/peer@2";
      yield* rig.queueOutputs([
        {
          summary: "Peer issues",
          report,
          findings: [
            { what: "Retry", evidence: "lost response" },
            { what: "Cache", evidence: "old reply" },
            { what: "Leaks", evidence: "retained stream" },
          ],
        },

        plannedAs(
          runId,
          [
            { file: "01-first.md", title: "r-investigated-F1 Retry", blockedBy: "None" },
            { file: "02-second.md", title: "r-investigated-F3 Leaks", blockedBy: "01" },
          ],
          `# Peers from ${ref}`,
        ),
        slicedAs("fixed retries"),
        CLEAN_SYNTHESIS,
        slicedAs("fixed leaks"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const investigation = yield* ran({
        entry: shipped("investigate"),
        runId: source,
        input: { goal: "Check peers" },
      });
      expect(investigation).toMatchObject({ _tag: "Success", success: { report } });
      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        input: {
          plan: runDir(dir, source),
          findings: ["r-investigated-F1", "r-investigated-F3"],
          ...FINISH,
        },
      });
      yield* bin.restore();
      expect(said(result)).toBe(SLICES_MR);
      for (const step of ["plan", "01-first.md", "02-second.md"]) {
        const prompt = yield* asked(runId, step);
        expect(prompt).toContain(ref);
        expect(prompt).toContain("lost response");
        expect(prompt).toContain("retained stream");
        expect(prompt).not.toContain("r-investigated-F2");
      }
      const handed = Str.split("## Hand-over")(yield* asked(runId, "02-second.md"))[1];
      expect(handed).toContain(ref);
      expect(handed).toContain("r-investigated-F3");
    }),
  ),
);

scenario("slice path: pin two findings and refuse missing and extra work before building", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-selected";
      const { bin, forge } = yield* onSlices(runId);
      const fs = yield* FileSystem.FileSystem;
      const plan = runDir(dir, "r-source");
      yield* fs.makeDirectory(plan, { recursive: true });
      yield* fs.writeFileString(`${plan}/review.md`, "Source report");
      yield* fs.writeFileString(
        `${plan}/findings.json`,
        '[{"id":"F1","title":"Retry","severity":"major"},{"id":"F2","title":"Cache","severity":"minor"},{"id":"F3","title":"Leaks","severity":"major"}]',
      );
      const first = { file: "01-first.md", title: "F1 Retry", blockedBy: "None" };
      const second = { file: "02-second.md", title: "F3 Leaks", blockedBy: "01" };
      yield* rig.queueOutputs([
        plannedAs(runId, [first]),
        plannedAs(runId, [first, { ...second, title: "F3 Leaks and F2 Cache" }]),
        plannedAs(runId, [first, second]),
        slicedAs("fixed retries"),
        CLEAN_SYNTHESIS,
        slicedAs("fixed leaks"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        input: { plan, findings: ["F1", "F3"], ...FINISH },
      });
      yield* bin.restore();
      expect(said(result)).toBe(SLICES_MR);
      expect(yield* asked(runId, "plan-2")).toContain("Missing selected findings");
      expect(yield* asked(runId, "plan-3")).toContain("Unselected findings");
      for (const step of ["plan", "01-first.md", "02-second.md"]) {
        const prompt = yield* asked(runId, step);
        expect(prompt).toContain(`${plan}/review.md`);
        expect(prompt).toContain("F1");
        expect(prompt).toContain("F3");
        expect(prompt).not.toContain("F2 Cache");
      }
    }),
  ),
);

scenario("slice path: a follow-up builds one Slice, named recovery, on a fresh agent", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-slices-followup";
      const { bin, forge } = yield* onSlices(runId);
      yield* rig.queueOutputs([
        slicedAs("finished the registries"),
        CLEAN_SYNTHESIS,
        deliveredAs(forge, "passed"),
      ]);
      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        input: { plan: "Count the registries.", recovery: "r-slices-parent", ...FINISH },
      });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
      expect(yield* asked(runId, "mr")).toContain("- recovery — finished the registries");
      expect(yield* implementedOn(runId)).toEqual([
        ["recovery", agentName(runId, "build", null, 1)],
        ["mr", agentName(runId, "deliver", null, 1)],
      ]);
      const built = yield* asked(runId, "recovery");
      expect(built).toContain(`follows up the Run at \`${runDir(dir, "r-slices-parent")}\``);
      expect(built).toContain(`You start recovery (ticket recovery) of ${runId}`);
    }),
  ),
);

const LINKED_BRIEF =
  "Fix the title. Tracking issue https://linear.app/example/issue/ENG-123/example-title\nAlso preserve keyboard navigation.";
const briefBuilt = (runId: string, forge: Parameters<typeof deliveredAs>[0]) => [
  plannedAs(runId, [{ file: "01-title.md", title: "the title", blockedBy: "None" }]),
  slicedAs("fixed the title"),
  CLEAN_SYNTHESIS,
  deliveredAs(forge, "passed"),
];

// WARNING: the module stands in for the removed path's journal, which outcome.1 marks as built: it stops at What next, parked in CI delivery, or releasing unasked.
const classicAt = (at: "next" | "ci" | "release") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // WARNING: named as the shipped module, so both share one execution and journal.
    const entry = `${rig.root}/classic-${at}/${idOf("implement")}.workflow.ts`;
    yield* fs.makeDirectory(`${rig.root}/classic-${at}`, { recursive: true });
    yield* fs.writeFileString(
      entry,
      Arr.join(
        [
          `import shipped from "${shipped("implement")}";`,
          `import { Children, Host, Run, ask, defineWorkflow, step } from "collie";`,
          `import { Effect, Schema } from "${ROOT}node_modules/effect/dist/index.js";`,
          `import * as Activity from "${ROOT}node_modules/effect/dist/workflow/Activity.js";`,
          `import * as Workflow from "${ROOT}node_modules/effect/dist/workflow/Workflow.js";`,
          `import { WorkflowInstance } from "${ROOT}node_modules/effect/dist/workflow/WorkflowEngine.js";`,
          'const next = step({ id: "next", title: "What next", description: "Its question.", kind: "question" });',
          "export default defineWorkflow({ ...shipped, run: () => Effect.gen(function* () {",
          '  yield* Activity.make({ name: "outcome.1", success: Schema.String, execute: Effect.succeed("") });',
          at === "next"
            ? '  return yield* next(ask({ name: "next", prompt: "What next?", options: ["Release", "Finish"] }), { round: 1 });'
            : at === "ci"
              ? '  yield* (yield* Host).parked((yield* Run).id, "nuxi is left to CI and unproved", "ci-job-absent");\n  return yield* Workflow.suspend(yield* WorkflowInstance);'
              : `  yield* (yield* Children).start(${stringifyJson(RELEASE_STARTED)});\n  return yield* Workflow.suspend(yield* WorkflowInstance);`,
          "}) });",
          "",
        ],
        "\n",
      ),
    );
    return entry;
  }).pipe(Effect.orDie);
const CLASSIC = `{"review_delta":true,"inline_plan":false}`;
const KEEP_GOING = '"Keep going on this"';

scenario(
  "an implement Run started on the path this release removed that built fails, pointing at Keep going on this",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-left";
        yield* repository();
        yield* putFact(runId, "features.json", CLASSIC);
        const plan = yield* planOf(ONE_SLICE);
        const input = { plan, ...FINISH };
        yield* parked({ entry: yield* classicAt("next"), runId, input, decision: "next" });
        const result = yield* resumed({ entry: shipped("implement"), runId, input });

        expect(reasonOf(result)).toContain(
          `${runId} was started on the implement path this release removed`,
        );
        expect(reasonOf(result)).toContain(KEEP_GOING);
        expect(yield* prompts()).toEqual([]);
      }),
    ),
);

scenario(
  "an implement Run started on the path this release removed that parked in CI delivery after recording its merge request fails, pointing at Keep going on this",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-ci-parked";
        yield* repository();
        yield* putFact(runId, "features.json", CLASSIC);
        yield* putFact(runId, MERGE_REQUEST, SLICES_MR);
        const plan = yield* planOf(ONE_SLICE);
        const input = { plan, ...FINISH };
        expect(yield* parkedOn({ entry: yield* classicAt("ci"), runId, input })).toContain(
          "left to CI",
        );
        const result = yield* resumed({ entry: shipped("implement"), runId, input });

        expect(reasonOf(result)).toContain(KEEP_GOING);
        expect(yield* prompts()).toEqual([]);
      }),
    ),
);

scenario(
  "an implement Run started on the path this release removed that built nothing yet is built in Slices",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-unbuilt";
        const { bin, forge } = yield* onSlices(runId);
        yield* putFact(runId, "features.json", CLASSIC);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* asked(runId, "mr")).toContain("- 01-first.md — made the first");
      }),
    ),
);

scenario(
  "an implement Run started on the path this release removed that built nothing, parked after its Slice-path merge request opened, goes on in Slices when resumed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-unbuilt-parked";
        const { bin, forge } = yield* onSlices(runId);
        yield* putFact(runId, "features.json", CLASSIC);
        const plan = yield* planOf(ONE_SLICE);
        const options = { entry: shipped("implement"), runId, input: { plan, ...FINISH } };
        const parking = [
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "failed"),
          deliveredAs(forge, "failed"),
        ];
        yield* rig.queueOutputs(parking);
        expect(yield* parkedOn(options)).toContain("delivery: pipeline failed again at");
        expect(Str.trim((yield* factOf(runId, MERGE_REQUEST)) ?? "")).toBe(SLICES_MR);
        // WARNING: the fake agents count what they answered, so the queue is given whole again.
        yield* rig.queueOutputs([
          ...parking,
          deliveredAs(forge, "passed", SLICES_OPENED, committing("ci-fixed")),
        ]);
        const result = yield* resumed(options);
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* wasAsked(runId, "mr.round-3")).toBe(true);
      }),
    ),
);

scenario(
  "an implement Run started on the path this release removed that was at What next replays the question, and builds nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-opened";
        yield* noMergeRequests;
        yield* repository();
        yield* putFact(runId, "features.json", CLASSIC);
        yield* putFact(runId, MERGE_REQUEST, SLICES_MR);
        const plan = yield* planOf(ONE_SLICE);
        const input = { plan };
        yield* parked({ entry: yield* classicAt("next"), runId, input, decision: "next" });
        const result = yield* answered({
          entry: shipped("implement"),
          runId,
          input,
          decision: "next",
          value: "Finish",
        });

        expect(said(result)).toBe(SLICES_MR);
        expect(yield* prompts()).toEqual([]);
      }),
    ),
);

scenario(
  "an implement Run started on the path this release removed with then=release, whose release child is running, goes on releasing, and builds nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-classic-releasing";
        yield* repository();
        yield* putFact(runId, "features.json", CLASSIC);
        yield* putFact(runId, MERGE_REQUEST, SLICES_MR);
        const plan = yield* planOf(ONE_SLICE);
        // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
        const input = { plan, then: "release" };
        yield* stalled({ entry: yield* classicAt("release"), runId, input });
        yield* session(
          admit({
            runId: `${runId}.release`,
            workflow: "release",
            input: { mr: SLICES_MR },
            parent: runId,
          }),
        );
        const result = yield* resumed({ entry: shipped("implement"), runId, input });

        expect(said(result)).toBe(`${SLICES_MR}; done`);
        expect(started).toEqual([RELEASE_STARTED]);
        expect(yield* prompts()).toEqual([]);
      }),
    ),
);

// WARNING: parks at Checks, then sets the outcome to refactor, which no Slice review judged.
const outcomeChangedAtChecks = (
  runId: string,
  after: (forge: Parameters<typeof deliveredAs>[0]) => ReadonlyArray<Schema.Json>,
  how: {
    readonly recovery?: boolean;
    readonly stacked?: boolean;
    readonly onto?: boolean;
    readonly slices?: ReadonlyArray<Schema.Json>;
    readonly first?: Readonly<Record<string, string>>;
    readonly last?: Readonly<Record<string, string>>;
    readonly parksWith?: string;
    readonly masterMoves?: boolean;
    readonly between?: Effect.Effect<unknown, never, ChildProcessSpawner.ChildProcessSpawner>;
  } = {},
) =>
  Effect.gen(function* () {
    const { bin, forge } = yield* onSlices(runId);
    const committed = (file: string) =>
      exec(["sh", "-c", `touch ${file} && git add ${file} && git commit -qm ${file}`], {
        cwd: rig.projectDir,
      });
    // WARNING: a recovery's single Slice demands no check, so an approved unit that fails parks it at Checks.
    if (how.recovery === true) {
      yield* committed("inherited");
      yield* freeze(runId, [{ name: "unit", executable: "false", argv: [], cwd: rig.projectDir }]);
    }
    if (how.stacked === true) {
      yield* committed("blocker");
      yield* exec(["git", "push", "-q", "origin", "HEAD:mk/one-registry"], { cwd: rig.projectDir });
    }
    if (how.onto === true) {
      yield* committed("shared");
      yield* exec(["git", "push", "-q", "origin", "HEAD:shared/x"], { cwd: rig.projectDir });
      yield* committed("ours");
    }
    // WARNING: the default branch moves on origin, so the first Slice integrates it.
    if (how.masterMoves === true) {
      yield* exec(["git", "checkout", "-q", "-b", "mover", "master"], { cwd: rig.projectDir });
      yield* committed("moved");
      yield* exec(["git", "push", "-q", "origin", "HEAD:master"], { cwd: rig.projectDir });
      yield* exec(["git", "checkout", "-q", "feature"], { cwd: rig.projectDir });
    }
    const input =
      how.recovery === true
        ? { plan: "Count the registries.", recovery: "r-slices-parent", ...FINISH }
        : {
            plan: yield* planOf([
              {
                file: "01-first.md",
                title: "the first one",
                checks: "unit, lint",
                body: how.stacked === true ? "\n**Repo:** .\n\n**Change:** schema\n" : "",
              },
            ]),
            onto: how.onto === true ? "shared/x" : "",
            ...FINISH,
          };
    const host = how.stacked === true ? placedOn("mk/one-registry--schema") : undefined;
    const options = { entry: shipped("implement"), runId, input, host };
    const parking =
      how.recovery === true
        ? [slicedAs("made the first"), slicedAs("cannot make unit pass")]
        : [
            ...(how.slices ?? [slicedAs("made the first"), CLEAN_SYNTHESIS]),
            slicedAs("cannot run lint"),
          ];
    yield* rig.queueOutputs(parking);
    const answering = (
      run: Parameters<Parameters<typeof driven>[1]>[0],
      answers: Readonly<Record<string, string>>,
    ) =>
      Effect.forEach(Rec.toEntries(answers), ([question, value]) =>
        stallAsked(run, question).pipe(Effect.andThen(run.answer(question, value))),
      );
    const placed = {
      ...options,
      options: Rec.fromEntries(
        how.stacked === true
          ? [
              ["outcome", "feature"],
              ["repo", "."],
              ["change", "schema"],
              ["stacked", "."],
            ]
          : [["outcome", "feature"]],
      ),
    };
    const why =
      how.first === undefined
        ? yield* parkedOn(placed)
        : yield* driven(placed, (run) =>
            answering(run, how.first ?? {}).pipe(
              Effect.andThen(
                until(
                  () => parkedWhy(runId),
                  (got) => got !== "",
                ),
              ),
            ),
          );
    expect(why).toContain(how.recovery === true ? "recovery: check:unit" : "checks:");
    if (how.recovery !== true) {
      expect(yield* asked(runId, "gate.round-2")).not.toContain("scope_met");
    }
    yield* putFact(
      runId,
      "intent.json",
      asJson({
        version: 2,
        run: runId,
        goal: null,
        outcome: "refactor",
        constraints: [],
        authority: {
          auto_correct: true,
          max_corrections_per_constraint: 2,
          now_allowed: false,
          interrupt_allowed: false,
          stop_allowed: false,
          exclusive_steering: false,
          run_verification: [],
        },
        parent: null,
        history: [],
      }),
    );
    yield* approve(runId, ["unit", "lint"]);
    yield* how.between ?? Effect.void;
    // WARNING: the fake agents count what they answered, so the queue is given whole again.
    yield* rig.queueOutputs([
      ...parking,
      ...(how.recovery === true
        ? [slicedAs("made unit pass"), CLEAN_SYNTHESIS]
        : [slicedAs("ran lint")]),
      ...after(forge),
    ]);
    const ending =
      how.last === undefined && how.parksWith === undefined
        ? said(yield* resumed(options))
        : yield* driven({ ...options, restarted: true }, (run) =>
            run.resume.pipe(
              Effect.andThen(answering(run, how.last ?? {})),
              Effect.andThen(
                how.parksWith === undefined
                  ? Effect.map(ended(run.status), outcomeText)
                  : until(
                      () => parkedWhy(runId),
                      (got) => pipe(got, Str.includes(how.parksWith ?? "")),
                    ),
              ),
            ),
          );
    yield* bin.restore();
    const fs = yield* FileSystem.FileSystem;
    const ops = yield* fs.readDirectory(`${dir}/agents/${runId}`);
    return { said: ending, ops };
  });
const opened = (ops: ReadonlyArray<string>, prefix: string) =>
  Arr.some(ops, (one) => pipe(one, Str.startsWith(prefix)));

scenario(
  "slice path: an outcome changed after the Slices were reviewed gets one review of the whole change at Checks, and the gate agent is never handed a verdict",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          "r-slices-kind-changed",
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
        );

        expect(result).toBe(SLICES_MR);
        expect(opened(ops, "gate.review-3.")).toBe(true);
        expect(opened(ops, "gate.round-4")).toBe(false);
      }),
    ),
);

scenario(
  "slice path: a Keep going Run's whole-change review reads from the merge base, so the work it inherited is reviewed too",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-recovery";
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          { recovery: true },
        );

        expect(result).toBe(SLICES_MR);
        expect(opened(ops, "gate.review-1.")).toBe(true);
        const shaOf = (argv: ReadonlyArray<string>) =>
          exec(argv, { cwd: rig.projectDir }).pipe(Effect.map((got) => Str.trim(got.stdout)));
        const merged = yield* shaOf(["git", "merge-base", "origin/master", "feature"]);
        const inherited = yield* shaOf(["git", "rev-list", "-1", "feature", "--", "inherited"]);
        const reviewing = yield* asked(runId, "gate.review-1.review-1");
        expect(reviewing).toContain(`the whole change since ${merged}`);
        expect(reviewing).not.toContain(inherited);
      }),
    ),
);

scenario(
  "slice path: a stacked Change's whole-change review reads from its merge base with its blocker's branch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-stacked";
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          { stacked: true },
        );

        expect(result).toBe(SLICES_MR);
        expect(opened(ops, "gate.review-3.")).toBe(true);
        const shaOf = (argv: ReadonlyArray<string>) =>
          exec(argv, { cwd: rig.projectDir }).pipe(Effect.map((got) => Str.trim(got.stdout)));
        const blocker = yield* shaOf(["git", "rev-parse", "origin/mk/one-registry"]);
        const reviewing = yield* asked(runId, "gate.review-3.review-1");
        expect(reviewing).toContain(`the whole change since ${blocker}`);
        expect(reviewing).not.toContain(yield* shaOf(["git", "rev-parse", "origin/master"]));
      }),
    ),
);

scenario(
  "slice path: a stacked Change's whole-change review leaves out default-branch commits integrated during the Run",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-stacked-moved";
        const { said: result } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          { stacked: true, masterMoves: true },
        );

        expect(result).toBe(SLICES_MR);
        const shaOf = (argv: ReadonlyArray<string>) =>
          exec(argv, { cwd: rig.projectDir }).pipe(Effect.map((got) => Str.trim(got.stdout)));
        const reviewing = yield* asked(runId, "gate.review-3.review-1");
        const base = Option.getOrThrow(
          Option.flatMap(Str.match(/the whole change since ([0-9a-f]{40})/)(reviewing), (found) =>
            Option.fromNullishOr(found[1]),
          ),
        );
        const moved = yield* shaOf(["git", "rev-parse", "origin/master"]);
        const blocker = yield* shaOf(["git", "rev-parse", "origin/mk/one-registry"]);
        expect(yield* shaOf(["git", "merge-base", "--is-ancestor", moved, "feature"])).toBe("");
        expect(Str.split(yield* shaOf(["git", "rev-parse", `${base}^@`]), "\n")).toEqual([
          blocker,
          moved,
        ]);
        expect(yield* shaOf(["git", "rev-list", `${base}..feature`])).not.toContain(moved);
        expect(reviewing).toContain(`git diff ${base} HEAD`);
      }),
    ),
);

scenario(
  "slice path: an onto Run's whole-change review reads from its shared branch, never the moved default branch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-onto";
        const { said: result } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          { onto: true, masterMoves: true },
        );

        expect(result).toBe(SLICES_MR);
        const shaOf = (argv: ReadonlyArray<string>) =>
          exec(argv, { cwd: rig.projectDir }).pipe(Effect.map((got) => Str.trim(got.stdout)));
        const shared = yield* shaOf(["git", "rev-parse", "origin/shared/x"]);
        const reviewing = yield* asked(runId, "gate.review-3.review-1");
        expect(reviewing).toContain(`the whole change since ${shared}`);
        expect(yield* shaOf(["git", "diff", "--name-only", `${shared}..feature`])).toBe("ours");
      }),
    ),
);

scenario(
  "slice path: a whole-change review with no default branch to read reviews from the first Slice's base and says so",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-no-default";
        const { said: result } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...CLEAN_SYNTHESIS, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          {
            between: Effect.all([
              exec(["git", "branch", "-q", "-D", "master"], { cwd: rig.projectDir }),
              exec(["git", "update-ref", "-d", "refs/remotes/origin/master"], {
                cwd: rig.projectDir,
              }),
            ]).pipe(Effect.orDie),
          },
        );

        expect(result).toBe(SLICES_MR);
        const first = Str.trim(
          (yield* exec(["git", "rev-parse", "feature"], { cwd: rig.projectDir })).stdout,
        );
        expect(yield* runLog(runId)).toContain(
          `no merge base with the branch the merge request opens onto, so the whole change is reviewed from the first Slice's base ${first}`,
        );
        expect(yield* asked(runId, "gate.review-3.review-1")).toContain(
          `the whole change since ${first}`,
        );
      }),
    ),
);

scenario(
  "slice path: a whole-change review that rejects again with nothing changed parks no-progress",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-stuck";
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          runId,
          () => [CLEAN_SYNTHESIS, slicedAs("changed nothing"), CLEAN_SYNTHESIS],
          { parksWith: "checks: judged:" },
        );

        expect(result).toContain("failed again at");
        expect(yield* parkedCause(runId)).toBe("no-progress");
        expect(opened(ops, "gate.review-4.")).toBe(true);
        expect(opened(ops, "mr.")).toBe(false);
      }),
    ),
);

scenario(
  "slice path: a finding the user overruled at a Slice is not raised again by the whole-change review",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-overruled";
        const disputing = slicedAs("kept the count");
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [{ ...FOUND, behavior_preserved: true }, deliveredAs(forge, "passed")],
          {
            slices: [
              slicedAs("made the first"),
              FOUND,
              {
                ...disputing,
                output: { ...disputing.output, disputed: ["R1-1: the header is data here"] },
              },
              CLEAN_SYNTHESIS,
            ],
            first: { "01-first.dispute-2": "Builder stands" },
          },
        );

        expect(result).toBe(SLICES_MR);
        expect(yield* asked(runId, "gate.review-3.review-1")).toContain("the count is off by one");
        expect(opened(ops, "gate.round-4")).toBe(false);
      }),
    ),
);

scenario(
  "slice path: a whole-change review finding the gate agent disputes asks the user, and Builder stands drops it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-disputed";
        const disputing = slicedAs("kept the count");
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          runId,
          (forge) => [
            { ...FOUND, behavior_preserved: true },
            {
              ...disputing,
              output: { ...disputing.output, disputed: ["R1-1: the header is data here"] },
            },
            { ...FOUND, behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
          { last: { "gate.dispute-4": "Builder stands" } },
        );

        expect(result).toBe(SLICES_MR);
        expect(yield* asked(runId, "gate.review-4.review-2-1")).toContain(
          "the count is off by one",
        );
        expect(opened(ops, "gate.round-5")).toBe(false);
        expect(yield* runLog(runId)).toContain(
          "The whole change: the user ruled for the builder: R1-1: the header is data here",
        );
      }),
    ),
);

scenario(
  "slice path: a verdict the whole-change review does not give goes to the gate agent with its summary, and the next round's review gives it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-unjudged";
        const { said: result, ops } = yield* outcomeChangedAtChecks(runId, (forge) => [
          { ...CLEAN_SYNTHESIS, summary: "It never shows the behavior is kept." },
          slicedAs("showed the behavior is kept", committing("kept")),
          { ...CLEAN_SYNTHESIS, behavior_preserved: true },
          deliveredAs(forge, "passed"),
        ]);

        expect(result).toBe(SLICES_MR);
        const handed = yield* asked(runId, "gate.round-4");
        expect(handed).toContain("did not find outcome refactor proved");
        expect(handed).toContain("It never shows the behavior is kept.");
        expect(opened(ops, "gate.review-3.")).toBe(true);
        expect(opened(ops, "gate.review-4.")).toBe(true);
        expect(opened(ops, "gate.round-5")).toBe(false);
      }),
    ),
);

scenario(
  "slice path: blocking findings of a whole-change review that gives the verdict go to the gate agent before the merge request opens",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-found";
        const { said: result, ops } = yield* outcomeChangedAtChecks(runId, (forge) => [
          { ...FOUND, behavior_preserved: true },
          slicedAs("fixed the count", committing("count")),
          { ...CLEAN_SYNTHESIS, behavior_preserved: true },
          deliveredAs(forge, "passed"),
        ]);

        expect(result).toBe(SLICES_MR);
        const handed = yield* asked(runId, "gate.round-4");
        expect(handed).toContain("[R1-1] [major] the count is off by one (src/count.ts)");
        expect(handed).toContain("It counts rows. It counts one too many.");
        expect(handed).not.toContain("did not find outcome");
        expect(opened(ops, "gate.review-4.")).toBe(true);
        expect(yield* wasAsked(runId, "mr")).toBe(true);
      }),
    ),
);

scenario(
  "implement completes with nothing to land when its ticket is met with no commits and nothing uncommitted",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-nothing-to-land";
        const { bin } = yield* onSlices(runId, ["unit"], levelRepository);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([slicedAs("found it already met"), CLEAN_SYNTHESIS]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toStartWith("nothing to land: no commits over ");
        expect(yield* runLog(runId)).toContain(said(result));
        expect(yield* prompts()).toHaveLength(2);
        const declared = yield* loadEntry(shipped("implement")).pipe(
          Effect.map((described) => declaredByModule(described.metadata)),
          Effect.orDie,
        );
        const facts: ActionFacts = {
          outcome: "unspecified",
          succeeded: true,
          branch: "feature",
          mrUrl: null,
          nothingToLand: (yield* factOf(runId, NOTHING_TO_LAND)) !== null,
          planIssues: 0,
          disposed: false,
          openFindings: 0,
          diffTarget: null,
          claim: null,
        };
        expect(offersFrom(declared, facts)).toEqual([]);
      }),
    ),
);

scenario(
  "slice path: a bug's Slice is told to reproduce it first, and one whose Output names no reproduction goes back at Checks, before the merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-bug";
        const { bin, forge } = yield* onSlices(runId);
        const regression = {
          name: "regression",
          executable: "test",
          argv: ["-f", "fixed"],
          cwd: rig.projectDir,
        };
        yield* freeze(runId, [regression]);
        yield* collect(evidenceDir(dir, runId), {
          run: runId,
          ...regression,
          by: "agent",
          expect: "fail",
        }).pipe(Effect.orDie);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("fixed the count", committing("fixed")),
          CLEAN_SYNTHESIS,
          { ...SLICE_BUILT, changed: "named it", reproduced: "regression" },
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
          options: { outcome: "bug" },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(pipe(yield* asked(runId, "01-first.md"), Str.replaceAll(/\s+/g, " "))).toContain(
          "collie verify --name regression --expect fail",
        );
        expect(yield* asked(runId, "gate.round-2")).toContain(
          "the Output does not name the verification that reproduced the bug",
        );
        expect(Arr.map(yield* implementedOn(runId), ([operation]) => operation)).toEqual([
          "01-first.md",
          "gate.round-2",
          "mr",
        ]);
      }),
    ),
);

scenario(
  "slice path: an investigation is told where its report goes, has its review's support and its evidence handed back, and ends with nothing to land and no merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-investigation";
        const { bin } = yield* onSlices(runId, ["unit"], levelRepository);
        const plan = yield* planOf(ONE_SLICE);
        const report = `${runDir(dir, runId)}/plan/INVESTIGATION.md`;
        const answered = {
          ...SLICE_BUILT,
          changed: "read the board",
          conclusion: "The board redraws every card on each change.",
          patch: false,
        };
        yield* rig.queueOutputs([
          {
            ...slicedAs("read the board"),
            output: { ...answered, evidence: ["/elsewhere/notes.md"] },
          },
          CLEAN_SYNTHESIS,
          answered,
          { ...CLEAN_SYNTHESIS, supported: true },
          { ...answered, evidence: [report] },
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
          options: { outcome: "investigation" },
        });
        yield* bin.restore();

        expect(said(result)).toStartWith("nothing to land: no commits over ");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        const built = yield* asked(runId, "01-first.md");
        expect(built).toContain(report);
        expect(built).not.toContain("migrate-up");
        expect(yield* asked(runId, "01-first.round-2")).toContain(
          "the review did not report supported: true",
        );
        expect(yield* asked(runId, "gate.round-2")).toContain(
          'evidence reference "/elsewhere/notes.md" is outside this Run',
        );
      }),
    ),
);

scenario(
  "slice path: a ticket's after-merge outcomes and a Slice's assumptions reach the merge request as open questions",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-after-merge";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf([
          {
            ...ONE_SLICE[0]!,
            body: "\n## After merge\n\n- The nightly deploy counts each registry once.\n- [ ] The dashboard shows it.\n",
          },
        ]);
        yield* rig.queueOutputs([
          {
            ...slicedAs("counted them"),
            output: {
              ...SLICE_BUILT,
              changed: "counted them",
              assumed: ["Should empty registries be counted?"],
            },
          },
          CLEAN_SYNTHESIS,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const opening = yield* asked(runId, "mr");
        expect(opening).toContain("- after merge: The nightly deploy counts each registry once.");
        expect(opening).toContain("- after merge: The dashboard shows it.");
        expect(opening).toContain("- Should empty registries be counted?");
        expect(opening).toContain("**Open questions**");
      }),
    ),
);

const DESCRIPTION_GAP = "the description lists no inventory";
const describedAs = (file: string) => ({
  ...CLEAN_SYNTHESIS,
  verdict: "findings",
  summary: "It counts rows. Its merge request description lists no inventory.",
  findings: [{ severity: "major", title: DESCRIPTION_GAP, file, line: 3, forge: true }],
});
// WARNING: the queue is answered in order whichever step asks, so this one decodes for a builder and the deliverer alike.
const builtOrDelivered = (forge: Parameters<typeof deliveredAs>[0], changed: string) => ({
  ...deliveredAs(forge, "passed"),
  output: { ...SLICES_OPENED, ...SLICE_BUILT, changed },
});
const timesIn = (text: string, part: string) => Str.split(text, part).length - 1;

scenario(
  "slice path: a blocking finding about the merge request description, raised twice, goes to the deliverer and does not park the Slice",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const described = describedAs(`${plan}/issues/01-first.md`);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          described,
          builtOrDelivered(forge, "changed nothing"),
          described,
        ]);
        const ending = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.raceFirst(
              Effect.map(ended(run.status), outcomeText),
              Effect.map(
                until(
                  () => parkedWhy(runId),
                  (got) => got !== "",
                ),
                (why) => `parked: ${why}`,
              ),
            ),
        );
        yield* bin.restore();

        expect(ending).toBe(SLICES_MR);
        expect(yield* wasAsked(runId, "01-first.round-2")).toBe(false);
        expect(yield* asked(runId, "mr")).toContain(DESCRIPTION_GAP);
        expect(yield* runLog(runId)).toContain(
          `01-first.md: carried to delivery: ${DESCRIPTION_GAP}`,
        );
      }),
    ),
);

scenario(
  "slice path: a description finding two Slices' reviews raise reaches the merge request prompt once",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-twice";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(THREE_TICKETS.slice(0, 2));
        const described = describedAs(`${plan}/SPEC.md`);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          described,
          slicedAs("made the second"),
          described,
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        expect(timesIn(yield* asked(runId, "mr"), DESCRIPTION_GAP)).toBe(1);
      }),
    ),
);

scenario(
  "slice path: a whole-change review's only blocking finding, about the description, goes to the deliverer and not the gate agent",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { said: result, ops } = yield* outcomeChangedAtChecks(
          "r-slices-whole-description",
          (forge) => [
            { ...describedAs("SPEC.md"), behavior_preserved: true },
            deliveredAs(forge, "passed"),
          ],
        );

        expect(result).toBe(SLICES_MR);
        expect(opened(ops, "gate.review-3.")).toBe(true);
        expect(opened(ops, "gate.round-4")).toBe(false);
        expect(opened(ops, "gate.review-4.")).toBe(false);
        expect(yield* asked("r-slices-whole-description", "mr")).toContain(DESCRIPTION_GAP);
      }),
    ),
);

scenario(
  "implement with nothing to land drops a carried description finding with a record line and opens no merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-impl-nothing-carried";
        const { bin } = yield* onSlices(runId, ["unit"], levelRepository);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("found it already met"),
          describedAs(`${plan}/issues/01-first.md`),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toStartWith("nothing to land: no commits over ");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* runLog(runId)).toContain(
          `nothing to land, so dropped 1 carried description finding(s): ${DESCRIPTION_GAP}`,
        );
      }),
    ),
);

const DESCRIPTION_SAID = "merge request description lists no inventory";

scenario(
  "slice path: a gate agent handed a code finding beside a carried description finding is told neither the description finding nor the review's summary",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-whole-description-and-code";
        const { said: result } = yield* outcomeChangedAtChecks(runId, (forge) => [
          {
            ...describedAs("SPEC.md"),
            behavior_preserved: true,
            findings: [OFF_BY_ONE, ...describedAs("SPEC.md").findings],
          },
          slicedAs("fixed the count"),
          { ...CLEAN_SYNTHESIS, behavior_preserved: true },
          deliveredAs(forge, "passed"),
        ]);

        expect(result).toBe(SLICES_MR);
        const repair = yield* asked(runId, "gate.round-4");
        expect(repair).toContain(OFF_BY_ONE.title);
        expect(repair).not.toContain(DESCRIPTION_GAP);
        expect(repair).not.toContain(DESCRIPTION_SAID);
        expect(yield* asked(runId, "mr")).toContain(DESCRIPTION_GAP);
      }),
    ),
);

scenario(
  "slice path: a Slice builder handed an outcome gap beside a carried description finding is not told the review's summary",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-gap";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          describedAs(`${plan}/issues/01-first.md`),
          { ...SLICE_BUILT, changed: "showed the behaviour is kept" },
          { ...CLEAN_SYNTHESIS, behavior_preserved: true },
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
          options: { outcome: "refactor" },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const repair = yield* asked(runId, "01-first.round-2");
        expect(repair).toContain("did not find this Slice's outcome proved");
        expect(repair).not.toContain(DESCRIPTION_SAID);
      }),
    ),
);

scenario(
  "slice path: a carried description finding gives the deliverer the whole command that replaces an open merge request's description",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-replace";
        const { bin, forge } = yield* onSlices(runId);
        yield* exec(["git", "remote", "set-url", "upstream", DELIVERY.gitlab.origin], {
          cwd: rig.projectDir,
        });
        yield* forge.set({
          ...(yield* forge.model()),
          mrs: [{ project: PROJECT.gitlab, iid: "31", state: "open", sourceBranch: "feature" }],
        });
        const plan = yield* planOf(ONE_SLICE);
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          describedAs(`${plan}/issues/01-first.md`),
          deliveredAs(forge, "passed"),
        ]);
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(said(result)).toBe(SLICES_MR);
        const opening = yield* asked(runId, "mr");
        expect(opening).toContain(`This branch's open merge request: ${SLICES_MR}`);
        expect(
          Option.getOrNull(pipe(opening, Str.match(/^collie run publish .+ --file .+$/gm))),
        ).toEqual([
          expect.stringMatching(
            new RegExp(
              `^collie run publish ${runId}( --onto \\S+)? --title "<title>" --file <file> --replace-description --request-id <request>$`,
            ),
          ),
        ]);
      }),
    ),
);

const stillDescribing = (
  forge: Parameters<typeof deliveredAs>[0],
  cited: string,
  body: string,
  model: Partial<ForgeModel> = {},
) =>
  deliveredAs(
    forge,
    "passed",
    {
      ...SLICES_OPENED,
      verdict: "findings",
      findings: [{ severity: "major", title: DESCRIPTION_GAP, file: cited, line: 3, forge: true }],
    },
    "",
    "yes",
    { name: "gitlab", mr: { body }, model },
  );

scenario(
  "slice path: a deliverer reporting the same description finding twice, the description unchanged, parks no-progress on the description",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-stuck";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          stillDescribing(forge, cited, "the first wording"),
          stillDescribing(forge, cited, "the first wording"),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain(`delivery: finding:${DESCRIPTION_GAP} failed again at`);
        expect(why).toEndWith("changed the merge request description");
        expect(why).not.toContain(cited);
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

scenario(
  "slice path: a deliverer that replaces the description between two rounds reporting the same finding is not parked",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-replaced";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          stillDescribing(forge, cited, "the first wording"),
          stillDescribing(forge, cited, "the second wording"),
          deliveredAs(forge, "passed"),
        ]);
        const ending = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.raceFirst(
              Effect.map(ended(run.status), outcomeText),
              Effect.map(
                until(
                  () => parkedWhy(runId),
                  (got) => got !== "",
                ),
                (why) => `parked: ${why}`,
              ),
            ),
        );
        yield* bin.restore();

        expect(ending).toBe(SLICES_MR);
        expect(yield* wasAsked(runId, "mr.round-3")).toBe(true);
      }),
    ),
);

scenario(
  "slice path: a description the forge refuses to read counts as unchanged, so the same description finding twice parks no-progress",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-unreadable";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        const refusing = { refusesDescription: true };
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          stillDescribing(forge, cited, "the first wording", refusing),
          stillDescribing(forge, cited, "the second wording", refusing),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain(`delivery: finding:${DESCRIPTION_GAP} failed again at`);
        expect(why).toEndWith("changed the merge request description");
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

scenario(
  "slice path: a pipeline red twice is parked no-progress though the deliverer only replaced the description",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-red-redescribed";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const worded = (body: string) =>
          deliveredAs(forge, "failed", SLICES_OPENED, "", "yes", { name: "gitlab", mr: { body } });
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          worded("the first wording"),
          worded("the second wording"),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain("delivery: pipeline failed again at");
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

scenario(
  "slice path: a committed file named like the description is not a description edit, so the same description finding twice parks no-progress",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-namesake";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        const namesake = stillDescribing(forge, cited, "the first wording");
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          stillDescribing(forge, cited, "the first wording"),
          {
            ...namesake,
            sh: pipe(
              namesake.sh,
              Str.replace(
                "git push",
                "printf x > 'the merge request description' && git add -A && git commit -qm namesake && git push",
              ),
            ),
          },
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain(`delivery: finding:${DESCRIPTION_GAP} failed again at`);
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

scenario(
  "slice path: a description read after one the forge refused is not compared with the reading before it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-gap-in-reads";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          deliveredAs(
            forge,
            "passed",
            {
              ...SLICES_OPENED,
              verdict: "findings",
              findings: [{ severity: "major", title: "another gap", file: cited, line: 1 }],
            },
            "",
            "yes",
            { name: "gitlab", mr: { body: "the first wording" } },
          ),
          stillDescribing(forge, cited, "the second wording", { refusesDescription: true }),
          stillDescribing(forge, cited, "the second wording"),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain(`delivery: finding:${DESCRIPTION_GAP} failed again at`);
        expect(yield* wasAsked(runId, "mr.round-3")).toBe(true);
        expect(yield* parkedCause(runId)).toBe("no-progress");
      }),
    ),
);

const citing = (
  forge: Parameters<typeof deliveredAs>[0],
  title: string,
  file: string,
  body: string,
) =>
  deliveredAs(
    forge,
    "passed",
    {
      ...SLICES_OPENED,
      verdict: "findings",
      findings: [{ severity: "major", title, file, line: 1 }],
    },
    "",
    "yes",
    { name: "gitlab", mr: { body } },
  );

scenario(
  "slice path: a description finding is not the code finding of the same title the round before, so it is not parked",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-same-title";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          citing(forge, DESCRIPTION_GAP, cited, "the first wording"),
          stillDescribing(forge, cited, "the first wording"),
          deliveredAs(forge, "passed"),
        ]);
        const ending = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.raceFirst(
              Effect.map(ended(run.status), outcomeText),
              Effect.map(
                until(
                  () => parkedWhy(runId),
                  (got) => got !== "",
                ),
                (why) => `parked: ${why}`,
              ),
            ),
        );
        yield* bin.restore();

        expect(ending).toBe(SLICES_MR);
      }),
    ),
);

scenario(
  "slice path: a description finding unchanged in the sixth round parks on the description, not on the round limit",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-sixth";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          ...Arr.map(["one", "two", "three", "four"], (gap) =>
            citing(forge, `gap ${gap}`, cited, "the first wording"),
          ),
          stillDescribing(forge, cited, "the first wording"),
          stillDescribing(forge, cited, "the first wording"),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain(`delivery: finding:${DESCRIPTION_GAP} failed again at`);
        expect(why).toEndWith("changed the merge request description");
      }),
    ),
);

scenario(
  "slice path: a code finding whose title ends like a description finding's identity is not that description finding",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-key-collision";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          citing(
            forge,
            `${DESCRIPTION_GAP} on the merge request description`,
            cited,
            "the first wording",
          ),
          stillDescribing(forge, cited, "the first wording"),
          deliveredAs(forge, "passed"),
        ]);
        const ending = yield* driven(
          { entry: shipped("implement"), runId, input: { plan, ...FINISH } },
          (run) =>
            Effect.raceFirst(
              Effect.map(ended(run.status), outcomeText),
              Effect.map(
                until(
                  () => parkedWhy(runId),
                  (got) => got !== "",
                ),
                (why) => `parked: ${why}`,
              ),
            ),
        );
        yield* bin.restore();

        expect(ending).toBe(SLICES_MR);
      }),
    ),
);

scenario(
  "slice path: an unpushed head and an unchanged description finding that both come back are both named in the park",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-slices-description-unpushed";
        const { bin, forge } = yield* onSlices(runId);
        const plan = yield* planOf(ONE_SLICE);
        const cited = `${plan}/issues/01-first.md`;
        const unpushed = () => {
          const round = stillDescribing(forge, cited, "the first wording");
          return {
            ...round,
            sh: pipe(
              round.sh,
              Str.replace("git push -q origin HEAD", "git commit --allow-empty -qm unpushed"),
            ),
          };
        };
        yield* rig.queueOutputs([
          slicedAs("made the first"),
          CLEAN_SYNTHESIS,
          unpushed(),
          unpushed(),
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();

        expect(why).toContain("delivery: unpushed failed again at");
        expect(why).toContain(`finding:${DESCRIPTION_GAP} failed again at`);
        expect(why).toEndWith("changed the merge request description");
      }),
    ),
);

scenario("a brief that links its Linear issue is built from the whole brief, not the issue", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-brief-linear-url";
      const { bin, forge } = yield* onSlices(runId);
      yield* rig.queueOutputs(briefBuilt(runId, forge));

      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        input: { plan: LINKED_BRIEF, ...FINISH },
      });
      yield* bin.restore();

      expect(yield* asked(runId, "plan")).toContain(`Work source (text): ${LINKED_BRIEF}`);
      expect(said(result)).toBe(SLICES_MR);
    }).pipe(withLinear),
  ),
);

scenario("a brief that links its Linear issue is built without a Linear connection", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-brief-linear-unconnected";
      const { bin, forge } = yield* onSlices(runId);
      yield* rig.queueOutputs(briefBuilt(runId, forge));

      const result = yield* ran({
        entry: shipped("implement"),
        runId,
        input: { plan: LINKED_BRIEF, ...FINISH },
      });
      yield* bin.restore();

      expect(said(result)).toBe(SLICES_MR);
    }),
  ),
);

once("no shipped prompt sends an agent to a step directory a Run no longer has", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const name of yield* fs.readDirectory(`${ROOT}workflows`)) {
        if (!pipe(name, Str.endsWith(".md"))) {
          continue;
        }
        const text = yield* fs.readFileString(`${ROOT}workflows/${name}`);
        expect([name, /\/steps\//.test(text)]).toEqual([name, false]);
      }
    }).pipe(Effect.orDie),
  ),
);

const leftToCi = (runId: string, jobs: ReadonlyArray<string>) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.makeDirectory(evidenceDir(dir, runId), { recursive: true }).pipe(
        Effect.andThen(
          freeze(runId, [
            { name: "unit", executable: "true", argv: [], cwd: rig.projectDir },
            ...Arr.map(jobs, (job) => ({
              ...counting(job, `${rig.root}/${job}-runs`),
              ci: `${job}-job`,
            })),
          ]),
        ),
      ),
    ),
    Effect.orDie,
  );

const CI_MR = `https://${PROJECT.gitlab}/-/merge_requests/31`;
const OPENED_CI = { ...OPENED, mr_url: CI_MR };
const ciRecords = (runId: string) =>
  Effect.map(readVerifications(evidenceDir(dir, runId)), (all) =>
    Arr.filter(all, (one) => one.pass === "ci"),
  );
const headOf = () =>
  Effect.map(exec(["git", "rev-parse", "HEAD"], { cwd: rig.projectDir }), (ran) =>
    Str.trim(ran.stdout),
  );

const CI_BASE = pipe("b", Str.repeat(40));
const ciOn: (head: string, job: FakeJob, base?: FakeJob["state"], target?: string) => ForgeModel = (
  head: string,
  job: FakeJob,
  base?: FakeJob["state"],
  target = "master",
) => ({
  installed: true,
  loggedIn: [FORGE_HOST.gitlab],
  login: "tester",
  mrs: [
    {
      project: PROJECT.gitlab,
      iid: "31",
      state: "open",
      head,
      targetBranch: target,
      jobs: [job],
      base: { at: CI_BASE, jobs: base === undefined ? [] : [{ name: "nuxi-job", state: base }] },
    },
  ],
});
const ciFailing: FakeJob = { name: "nuxi-job", state: "failed", retried: "failed" };

const failedTrace = (file: string, name: string) =>
  Arr.join(
    [
      "\u001b[0Ksection_start:1700000000:step_script\r\u001b[0Kbun test v1.4.4",
      "",
      `${file}:`,
      `\u001b[0m\u001b[31m(fail)\u001b[0m ${name} \u001b[0m\u001b[2m[1.00ms]\u001b[0m`,
      "\u001b[0Ksection_end:1700000001:step_script\r\u001b[0K",
    ],
    "\r\n",
  );
const OWN_TEST = "a new thing settles on its first try";
const OWN_FILE = "test/new-thing.test.ts";

const ownTestCommitted = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${cwd}/test`, { recursive: true }).pipe(Effect.orDie);
    yield* fs
      .writeFileString(`${cwd}/${OWN_FILE}`, `test("${OWN_TEST}", () => {});\n`)
      .pipe(Effect.orDie);
    yield* exec(["git", "add", OWN_FILE], { cwd });
    yield* exec(["git", "commit", "-qm", "a new test"], { cwd });
    return yield* revParse("HEAD", cwd);
  });

const ciNotes = <E>(forge: { readonly model: () => Effect.Effect<ForgeModel, E> }) =>
  Effect.map(forge.model(), (model) => model.notes?.[`${PROJECT.gitlab}!31`] ?? []);

const counting = (name: string, counter: string, holds = "true") => ({
  name,
  executable: "sh",
  argv: ["-c", `echo >> ${counter}; wc -l < ${counter} | { read n; ${holds}; }`],
  cwd: rig.projectDir,
});

const runsOf = (counter: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(counter)),
    Effect.map((text) => Str.split(text, "\n").length - 1),
    Effect.orElseSucceed(() => 0),
  );

const GATE_FIX = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };

interface ShippedRun {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly options?: Readonly<Record<string, string>>;
  readonly host?: HostOverride;
}

const DELIVERY = {
  gitlab: { origin: "git@gitlab.example.com:group/app.git", other: "gh" },
  github: { origin: "git@github.com:owner/repo.git", other: "glab" },
} as const;
const DIRECT_PUBLISH = /glab (?:mr (?:create|note)|api)|gh pr (?:create|comment)|git push/;

const deliveringOn = (name: MrForge, mrs: ForgeModel["mrs"] = []) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* forgeOnPath(bin, name, {
      installed: true,
      loggedIn: [FORGE_HOST[name]],
      login: "tester",
      mrs,
    });
    const other = yield* forgeOnPath(bin, name === "gitlab" ? "github" : "gitlab", {
      installed: true,
      loggedIn: [],
      login: null,
      mrs: [],
    });
    yield* repository();
    yield* workBranch();
    yield* exec(["git", "remote", "set-url", "upstream", DELIVERY[name].origin], {
      cwd: rig.projectDir,
    });
    yield* exec(["git", "remote", "add", "gitlab", "git@gitlab.example.com:old/app.git"], {
      cwd: rig.projectDir,
    });
    return { bin, forge, other };
  });

for (const name of ["gitlab", "github"] as const) {
  const noun = name === "gitlab" ? "merge request" : "pull request";

  scenario(`a missing ${name} login parks delivery naming login-missing`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* deliveringOn(name);
        const denied = forge.holding({ installed: true, loggedIn: [], login: null, mrs: [] });
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        const runId = `r-${name}-login-missing`;
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs([
          { ...slicedAs("made the only one"), writes: [denied] },
          CLEAN_SYNTHESIS,
        ]);
        const why = yield* parkedOn({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();
        expect(why).toContain("login");
        expect(yield* parkedCause(runId)).toBe("login-missing");
        expect(yield* halts(runId)).toEqual([
          expect.objectContaining({ cause: "login-missing", build: BUILD }),
        ]);
      }),
    ),
  );

  scenario(`implement opens a ${noun} on a ${name} checkout through the host`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, other } = yield* deliveringOn(name);
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        const runId = `r-impl-${name}-open`;
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs(builtOn(forge));
        const result = yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();
        expect(said(result)).toBe(MR_31);
        const prompt = yield* asked(runId, "mr");
        expect(prompt).toContain(`collie run publish ${runId}`);
        expect(prompt).toContain("- Assignee: `tester`");
        expect(prompt).not.toMatch(DIRECT_PUBLISH);
        expect(prompt).not.toMatch(new RegExp(`\\b${DELIVERY[name].other}\\b`));
        expect(prompt).toContain("repository's own commands and results");
        expect(prompt).toContain("**Open questions**");
        expect(prompt).not.toContain("Not settled by the run");
        expect(yield* other.calls()).toEqual([]);
      }),
    ),
  );

  scenario(`implement updates a ${name} branch's open ${noun} rather than opening a second`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* deliveringOn(name, [
          { project: PROJECT[name], iid: "31", state: "open", sourceBranch: "work" },
        ]);
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        const runId = `r-impl-${name}-existing`;
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs(builtOn(forge, { sourceBranch: "work" }));
        yield* ran({
          entry: shipped("implement"),
          runId,
          input: { plan, ...FINISH },
        });
        yield* bin.restore();
        const prompt = yield* asked(runId, "mr");
        expect(prompt).toContain(`collie run publish ${runId}`);
        expect(prompt).not.toMatch(DIRECT_PUBLISH);
        expect(prompt).toContain(
          name === "gitlab"
            ? "https://gitlab.example.com/group/app/-/merge_requests/31"
            : "https://github.com/owner/repo/pull/31",
        );
        expect(prompt).toContain(`An existing ${noun} gets the note; no second one is opened.`);
      }),
    ),
  );

  const autoMerging: (autoMerge: boolean) => ForgeModel["mrs"] = (autoMerge) => [
    { project: PROJECT[name], iid: "31", state: "open", sourceBranch: "work", autoMerge },
  ];
  const MR_31 =
    name === "gitlab"
      ? "https://gitlab.example.com/group/app/-/merge_requests/31"
      : "https://github.com/owner/repo/pull/31";
  const notPushed = `not pushed: auto-merge is on for ${MR_31}`;
  const builtOn = (
    forge: Parameters<typeof deliveredAs>[0],
    mr: Partial<ForgeModel["mrs"][number]> = {},
  ) => [
    slicedAs("made the only one"),
    CLEAN_SYNTHESIS,
    deliveredAs(forge, "passed", { ...OPENED, mr_url: MR_31 }, "", "yes", { name, mr }),
  ];

  scenario(`implement starts no build while its ${name} ${noun} merges itself once green`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* deliveringOn(name, autoMerging(true));
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        const options = {
          entry: shipped("implement"),
          runId: `r-impl-${name}-auto-merge`,
          input: { plan, ...FINISH },
        };
        yield* approve(options.runId, ["unit"]);
        yield* rig.queueOutputs(builtOn(forge, { sourceBranch: "work" }));
        expect(yield* stalled(options)).toBe("suspended");
        expect(yield* prompts()).toHaveLength(0);
        expect(yield* parkedWhy(options.runId)).toStartWith(notPushed);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(`${runDir(dir, options.runId)}/log.txt`)).toContain(
          notPushed,
        );

        yield* forge.set({
          ...(yield* forge.model()),
          mrs: autoMerging(false),
        });
        expect(said(yield* resumed(options))).toBe(MR_31);
        expect(yield* prompts()).toHaveLength(3);
        expect(yield* parkedWhy(options.runId)).toBe("");
        yield* bin.restore();
      }),
    ),
  );

  scenario(`implement asks nothing once its ${name} ${noun} merges itself once green`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* deliveringOn(name, autoMerging(false));
        const plan = yield* planOf([{ file: "01-only.md", title: "the only one", checks: "unit" }]);
        const runId = `r-impl-${name}-merges-itself`;
        yield* approve(runId, ["unit"]);
        yield* rig.queueOutputs(builtOn(forge, { sourceBranch: "work", autoMerge: true }));

        const result = yield* ran({ entry: shipped("implement"), runId, input: { plan } });
        yield* bin.restore();

        expect(said(result)).toBe(MR_31);
        expect(yield* questions(runId)).toEqual([]);
        expect(started).toEqual([]);
      }),
    ),
  );

  scenario(
    `Flow: implement forecasts no What next once its ${name} ${noun} merges itself once green`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* deliveringOn(name, autoMerging(false));
          const plan = yield* planOf([
            { file: "01-only.md", title: "the only one", checks: "unit" },
          ]);
          const runId = `r-impl-${name}-merges-itself-flow`;
          yield* approve(runId, ["unit"]);
          yield* rig.queueOutputs(builtOn(forge, { sourceBranch: "work", autoMerge: true }));
          yield* ran({ entry: shipped("implement"), runId, input: { plan } });
          yield* bin.restore();

          expect(statesOf(yield* laneNow(runId, "succeeded"))).toEqual([
            ["build", "done"],
            ["checks", "done"],
            ["merge-request", "done"],
          ]);
        }),
      ),
  );
}

const answeredUntilParked = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly decision: string;
  readonly value: string;
}) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* answerDecision(made, {
          name: options.decision,
          executionId: yield* made.workflow.executionId(payload),
          value: options.value,
        }).pipe(Effect.orDie);
        yield* made.workflow.execute(payload, { discard: true });
        return yield* parkedWhy(options.runId).pipe(
          Effect.filterOrFail((why) => why !== ""),
          Effect.retry({ schedule: Schedule.spaced("20 millis") }),
        );
      }).pipe(Effect.provide(made.layer));
    }),
  );

for (const name of ["gitlab", "github"] as const) {
  const noun = name === "gitlab" ? "merge request" : "pull request";
  scenario(
    `review's fix starts no round while the reviewed ${name} ${noun} merges itself once green`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* deliveringOn(name, [
            {
              project: PROJECT[name],
              iid: "31",
              state: "open",
              sourceBranch: "feature",
              autoMerge: true,
            },
          ]);
          yield* exec(["git", "worktree", "add", "-q", "-b", "feature", `${rig.root}/reviewed`], {
            cwd: rig.projectDir,
          });
          const fixed = { verdict: "clean", findings: [], fixed: [], disputed: [], checks: [] };
          yield* rig.queueOutputs([SYNTHESIS, fixed]);
          const run = {
            entry: shipped("review"),
            runId: `r-review-${name}-auto-merge`,
            input: { target: "branch:main...feature" },
          };
          yield* parked({ ...run, decision: "post-1" });
          const why = yield* answeredUntilParked({
            ...run,
            decision: "post-1",
            value: "Fix findings",
          });
          yield* bin.restore();
          expect(why).toStartWith(
            `not pushed: auto-merge is on for ${
              name === "gitlab"
                ? "https://gitlab.example.com/group/app/-/merge_requests/31"
                : "https://github.com/owner/repo/pull/31"
            }`,
          );
          expect(yield* prompts()).toHaveLength(1);
        }),
      ),
  );
}

const flat = (text: string) => pipe(text, Str.replaceAll(/\s+/g, " "));

const running = <A, E>(
  options: ShippedRun,
  waiting: (status: Effect.Effect<string>) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const engine = yield* WorkflowEngine.WorkflowEngine;
      yield* admit({
        runId: options.runId,
        workflow: made.workflow.name,
        hints: made.hints,
        input: options.input,
        options: options.options,
      });
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* made.workflow.execute(payload, { discard: true });
        const id = yield* made.workflow.executionId(payload);
        return yield* waiting(
          engine.poll(made.workflow, id).pipe(Effect.map((got) => pollStatus(got, "").status)),
        );
      }).pipe(Effect.provide(made.layer));
    }),
    options.host,
  );

const stalled = (options: ShippedRun) =>
  running(options, (status) =>
    until(
      () => status,
      (got) => got === "suspended",
    ),
  );

const parkedOn = (options: ShippedRun) =>
  running(options, () =>
    parkedWhy(options.runId).pipe(
      Effect.filterOrFail((why) => why !== ""),
      Effect.retry({ schedule: Schedule.spaced("20 millis") }),
    ),
  );

const awaitingIn = (options: ShippedRun) =>
  running(options, () =>
    awaitingOn(options.runId).pipe(
      Effect.filterOrFail((on) => on !== ""),
      Effect.retry({ schedule: Schedule.spaced("20 millis") }),
    ),
  );

const resumed = (options: {
  readonly entry: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly host?: HostOverride;
}) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(options.entry, options.runId);
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* engine.resume(made.workflow, yield* made.workflow.executionId(payload));
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Authored modules expose Schema.Unknown failures; this test records their actual result.
        return yield* made.workflow.execute(payload).pipe(Effect.result);
      }).pipe(Effect.provide(made.layer));
    }),
    options.host,
  );

const controls = hostRunRecords(() => dir);

const setControl = (control: string, runId: string) =>
  Effect.flatMap(nowIso, (at) => controls.setControl(control, runId, at));

const clearControl = (control: string, runId: string) => controls.setControl(control, runId, null);

const controlText = (control: string, runId: string) =>
  hostRecords(
    dir,
    RunRecords.use((records) => records.control(control, runId)),
  ).pipe(
    Effect.map((data) => data ?? ""),
    Effect.orElseSucceed(() => ""),
  );

const parkedWhy = (runId: string) => controlText(PARKED, runId);

const parkedCause = (runId: string) => controlText(PARK_CAUSE, runId);

const parkRecheck = (runId: string, mr: string, cwd: string) =>
  Effect.gen(function* () {
    const cause = yield* Schema.decodeUnknownEffect(ParkCause)(yield* parkedCause(runId));
    return yield* recheckPark(
      { runId, cwd, branch: "feature", mr, park: { cause, kind: PARK_CAUSES[cause].kind } },
      dir,
      { agentList: () => Effect.die("a park recheck here must not ask core") },
    );
  }).pipe(
    Effect.provide(
      forgeHttpLayer.pipe(
        Layer.provideMerge(platformLayer),
        Layer.provideMerge(
          ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: forgeApi })),
        ),
      ),
    ),
    Effect.orDie,
  );

const halts = (runId: string) =>
  Effect.map(readMetrics(evidenceDir(dir, runId)), (lines) =>
    Arr.filter(lines, (line) => line.kind === "halt"),
  );

const awaitingOn = (runId: string) =>
  controlText(AWAITING, runId).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AwaitingJson)),
    Effect.map((awaiting) => awaiting.on),
    Effect.orElseSucceed(() => ""),
  );

const awaitedLine = (runId: string) =>
  controlText(AWAITING, runId).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AwaitingJson)),
    Effect.map(awaitingLine),
    Effect.orElseSucceed(() => ""),
  );

const claimed: Array<string> = [];
const helleAnswers: (claim: "held" | "none", production: "deployed" | "read") => HostOverride = (
  claim,
  production,
) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      const answered = Host.of({
        ...host,
        claim: (options) =>
          claim === "none"
            ? Effect.succeed({ none: "no Helle project for app" })
            : Effect.as(
                options
                  .say("holding the claim")
                  .pipe(
                    Effect.tap(() => Effect.sync(() => claimed.push(`claim ${options.runId}`))),
                  ),
                { slugs: ["project"] },
              ),
        release: (runId) => Effect.sync(() => (claimed.push(`release ${runId}`), [])),
      });
      if (production === "read") {
        return answered;
      }
      return Host.of({
        ...answered,
        defaultHead: () => Effect.succeed(pipe("0", Str.repeat(40))),
        awaitProduction: () => Effect.succeed(true),
      });
    }),
  );
const withoutHelle = helleAnswers("held", "deployed");
const holdingClaim = helleAnswers("held", "read");
const helleSaying: (helle: () => HelleSays) => HostOverride = (helle) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      return Host.of({
        ...host,
        claim: (options) =>
          Effect.gen(function* () {
            claimedFor.push(options.deploys ?? { applications: [], jobs: [] });
            const says = helle();
            if (says.adopts === true && !(yield* options.adopting)) {
              return yield* new WorkflowError({
                reason: "the Helle claim on project was already yours and was not taken over",
              });
            }
            if ("slugs" in says.held && says.held.slugs.length > 0) {
              claimed.push(`claim ${options.runId}`);
            }
            return says.held;
          }),
        release: (runId) => Effect.sync(() => (claimed.push(`release ${runId}`), [])),
        defaultHead: () => Effect.succeed(pipe("0", Str.repeat(40))),
        awaitProduction: () => Effect.succeed(true),
      });
    }),
  );

const renovatable = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${rig.userDir}/config.json`,
      asJson({
        gitlab: { assignee: "whoever-is-configured" },
        linear: { team: "Platform" },
        renovate: { logs: "the logs are at logs.example.invalid" },
      }),
    );
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    yield* noGitlabMrs(bin);
    yield* levelRepository();
    return bin;
  });

const TRACKED = {
  verdict: "clean",
  findings: [],
  issue: "REN-1",
  issue_url: "https://linear.app/team/issue/REN-1",
  team: "Platform",
  repository: "project",
  created_issue: false,
};
const BUMPS = [{ iid: 12, title: "Update effect", bumps: "effect 3 -> 4", risk: "routine" }];
const APP_BUMPS = {
  verdict: "clean",
  up_to_date: false,
  is_package: false,
  merge_requests: BUMPS,
  applications: ["app"],
  stage_jobs: { merge_request: ["deploy-stage-review"], tag: ["deploy-stage"] },
};
const MERGED = {
  verdict: "clean",
  findings: [],
  outcomes: [{ iid: 12, url: "https://gitlab.example.com/x!12", outcome: "merged" }],
};
const RELEASED = { verdict: "clean", findings: [], version: "1.2.0", tagged: true };
const RECORDED = { verdict: "clean", findings: [], checked_off: true, status: "renovated" };

const RENOVATING = {
  gitlab: {
    origin: "git@gitlab.example.com:group/app.git",
    url: "https://gitlab.example.com/group/app",
    noun: "merge request",
    preamble: "Repository checkout or GitLab URL",
    create: "glab mr create --assignee whoever-is-configured",
  },
  github: {
    origin: "git@github.com:owner/repo.git",
    url: "https://github.com/owner/repo",
    noun: "pull request",
    preamble: "Repository checkout or GitHub URL",
    create: "gh pr create --assignee tester",
  },
} as const;

for (const name of ["gitlab", "github"] as const) {
  scenario(
    `renovate on a ${name} checkout is given that forge's content, assigned as that forge assigns`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const bin = yield* renovatable();
          yield* forgeOnPath(bin, name, {
            installed: true,
            loggedIn: [FORGE_HOST[name]],
            login: "tester",
            mrs: [],
          });
          yield* exec(["git", "remote", "set-url", "origin", RENOVATING[name].origin], {
            cwd: rig.projectDir,
          });
          const runId = `r-ren-${name}`;
          yield* rig.queueOutputs([
            TRACKED,
            APP_BUMPS,
            { verdict: "clean", branch: "deps/batch" },
            { verdict: "clean", verified: false },
          ]);
          const result = yield* ran({
            entry: shipped("renovate"),
            runId,
            input: {},
            host: withoutHelle,
          });
          yield* bin.restore();
          expect(reasonOf(result)).toContain("stage was not verified");
          const other = new RegExp(`\\b${name === "gitlab" ? "gh" : "glab"}\\b`);
          for (const step of ["track", "assess", "batch", "stage"]) {
            const prompt = yield* asked(runId, step);
            expect(prompt).toContain(RENOVATING[name].preamble);
            expect(prompt).not.toMatch(other);
          }
          expect(yield* asked(runId, "batch")).toContain(RENOVATING[name].create);
          expect(yield* clearance(runId, "stage")).toBe(
            `Cleared for this step: playing, retrying and watching the stage deploy, e2e-stage and smoke jobs of ${RENOVATING[name].url}'s pipelines; rolling stage back to the newest tag whose production deploy succeeded, never a production job.`,
          );
        }),
      ),
  );

  scenario(
    `renovate's merge and release on a ${name} checkout are cleared in that forge's words`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const bin = yield* renovatable();
          yield* forgeOnPath(bin, name, {
            installed: true,
            loggedIn: [FORGE_HOST[name]],
            login: "tester",
            mrs: [],
          });
          yield* exec(["git", "remote", "set-url", "origin", RENOVATING[name].origin], {
            cwd: rig.projectDir,
          });
          const runId = `r-land-${name}`;
          yield* rig.queueOutputs([TRACKED, PACKAGE, MERGED, RELEASED, RECORDED]);
          yield* ran({ entry: shipped("renovate"), runId, input: {}, host: withoutHelle });
          yield* bin.restore();
          const { url, noun } = RENOVATING[name];
          expect(yield* clearance(runId, "merge")).toBe(
            `Cleared for this step: approving the reviewed head of, and merging, Renovate's own ${noun}s on ${url}; merging this Run's batch ${noun} there once a teammate has approved it; using the forge's own commands as this step's content names them.`,
          );
          expect(yield* clearance(runId, "release")).toBe(
            `Cleared for this step: pushing an annotated version tag of ${url}'s default branch to origin; creating its release where the repository is a package; watching the tag's pipeline, never playing a production deploy job.`,
          );
          expect(yield* clearance(runId, "record")).toBe("");
        }),
      ),
  );
}

scenario(
  "renovate takes over a claim already the operator's own only on their say, No is recommended, and No asks whether to go on without it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [],
        });
        yield* exec(["git", "remote", "set-url", "origin", RENOVATING.gitlab.origin], {
          cwd: rig.projectDir,
        });
        yield* rig.queueOutputs([TRACKED, APP_BUMPS]);
        const adopting: HostOverride = Layer.effect(Host)(
          Effect.gen(function* () {
            const host = yield* Host;
            return Host.of({
              ...host,
              claim: (options) =>
                Effect.flatMap(options.adopting, (adopt) =>
                  adopt
                    ? Effect.succeed({ slugs: ["project"] })
                    : Effect.fail(new WorkflowError({ reason: "the claim was not taken over" })),
                ),
            });
          }),
        );
        const status = yield* driven(
          { entry: shipped("renovate"), runId: "r-ren-adopt", input: {}, host: adopting },
          (run) =>
            Effect.gen(function* () {
              const adopt = yield* goAsked(run.asked, "adopt-claim");
              expect(optionsOf([adopt], "adopt-claim")).toEqual(["yes", "no"]);
              expect(recommendedOf([adopt], "adopt-claim")).toEqual({
                recommended: "no",
                shortfall: null,
              });
              yield* run.answer("adopt-claim", "no");
              const unclaimed = yield* goAsked(run.asked, "claim.unclaimed");
              expect(unclaimed.prompt).toContain("the claim was not taken over");
              yield* run.answer("claim.unclaimed", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "failed" });
        expect(outcomeText(status)).toContain("nothing was batched, staged or merged");
      }),
    ),
);

const EARLIER_FEATURES = `{"review_delta":true,"before_review":true}`;

for (const admitted of ["current", "before upgrade"] as const) {
  scenario(
    `renovate asks before any batch when an application's Helle claim cannot be resolved, and Finish merges nothing${admitted === "before upgrade" ? " after an upgrade" : ""}`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const bin = yield* renovatable();
          claimed.length = 0;
          const runId = "r-ren-unresolved";
          const entry = shipped("renovate");
          yield* rig.queueOutputs([TRACKED, APP_BUMPS]);
          if (admitted === "before upgrade") {
            yield* putFact(runId, FEATURES_FILE, EARLIER_FEATURES);
            yield* pauseBefore(runDir(dir, runId), "assess", "operator", true);
            expect(yield* stalled({ entry, runId, input: {} })).toBe("suspended");
            expect(yield* prompts()).toHaveLength(1);
            yield* clearControl(HOLD, runId);
          }
          const why = "no Helle project in group's group for the application app";
          const status = yield* driven(
            {
              entry,
              runId,
              input: {},
              host: helleSaying(() => ({ held: { unresolved: why } })),
              restarted: admitted === "before upgrade",
            },
            (run) =>
              Effect.gen(function* () {
                if (admitted === "before upgrade") {
                  yield* run.resume;
                }
                yield* until(
                  () => Effect.all([run.asked, prompts(), run.status]),
                  ([rows, launched, got]) =>
                    launched.length > 2 ||
                    got.status === "failed" ||
                    got.status === "complete" ||
                    Arr.some(rows, (row) => row.decision === "claim.unclaimed"),
                );
                expect(yield* prompts()).toHaveLength(2);
                const unclaimed = yield* goAsked(run.asked, "claim.unclaimed");
                expect(unclaimed.prompt).toContain(why);
                expect(optionsOf([unclaimed], "claim.unclaimed")).toEqual([
                  "Try again",
                  "Renovate without a Helle claim",
                  "Finish",
                ]);
                expect(recommendedOf([unclaimed], "claim.unclaimed")).toEqual({
                  recommended: "Try again",
                  shortfall: null,
                });
                yield* run.answer("claim.unclaimed", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(status.status).toBe("failed");
          expect(outcomeText(status)).toContain("nothing was batched, staged or merged");
          expect(yield* prompts()).toHaveLength(2);
          expect(claimed).toEqual([`release ${runId}`]);
        }),
      ),
  );
}

scenario(
  "renovate claims every application and stage job its Assess names, and lands under that claim",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        claimedFor.length = 0;
        const runId = "r-ren-deploys";
        yield* rig.queueOutputs([...APPLICATION, RELEASED, RECORDED]);
        const result = yield* ran({
          entry: shipped("renovate"),
          runId,
          input: {},
          host: helleSaying(() => ({ held: { slugs: ["app", "project"] } })),
        });
        yield* bin.restore();
        expect(said(result)).toBe("REN-1: renovated 1.2.0; production carries it");
        expect(claimedFor).toEqual([
          { applications: ["app"], jobs: ["deploy-stage-review", "deploy-stage"] },
        ]);
        expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
      }),
    ),
);

scenario(
  "renovate goes on to batch and stage holding no claim only on the human's say, and its log says why",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        const runId = "r-ren-without";
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          { verdict: "clean", mr_url: "https://gitlab.example.com/x!99", branch: "deps/batch" },
          { verdict: "clean", verified: false },
        ]);
        const why = "helle has 2 projects matching app: app, app-legacy";
        const status = yield* driven(
          {
            entry: shipped("renovate"),
            runId,
            input: {},
            host: helleSaying(() => ({ held: { unresolved: why } })),
          },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claim.unclaimed");
              yield* run.answer("claim.unclaimed", "Renovate without a Helle claim");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(outcomeText(status)).toContain("stage was not verified");
        expect(yield* prompts()).toHaveLength(4);
        expect(claimed).toEqual([`release ${runId}`]);
        expect(
          occurrences(
            yield* runLog(runId),
            `renovated without a Helle claim on the human's say: ${why}`,
          ),
        ).toBe(1);
      }),
    ),
);

scenario(
  "renovate whose Helle claim is none goes on to batch without asking, holding no claim",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        const runId = "r-ren-none";
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          { verdict: "clean", mr_url: "https://gitlab.example.com/x!99", branch: "deps/batch" },
          { verdict: "clean", verified: false },
        ]);
        const why = "no Helle project for app, its applications or its deploy jobs";
        const [status, decisions] = yield* driven(
          {
            entry: shipped("renovate"),
            runId,
            input: {},
            host: helleSaying(() => ({ held: { none: why } })),
          },
          (run) =>
            Effect.all([
              ended(run.status),
              Effect.map(
                run.asked,
                Arr.map((row) => row.decision),
              ),
            ]),
        );
        yield* bin.restore();
        expect(outcomeText(status)).toContain("stage was not verified");
        expect(decisions).toEqual([]);
        expect(yield* prompts()).toHaveLength(4);
        expect(claimed).toEqual([]);
        expect(occurrences(yield* runLog(runId), `no Helle claim to take: ${why}`)).toBe(1);
      }),
    ),
);

for (const [named, id, assessed] of [
  [
    "names nothing it deploys",
    "empty",
    { applications: [], stage_jobs: { merge_request: [], tag: [] } },
  ],
  ["reports neither applications nor stage jobs", "unreported", {}],
] as const) {
  scenario(`renovate fails an application whose Assess ${named}, before any claim or batch`, () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        claimedFor.length = 0;
        const runId = `r-ren-no-target-${id}`;
        if (id === "unreported") {
          yield* putFact(runId, FEATURES_FILE, EARLIER_FEATURES);
        }
        yield* rig.queueOutputs([
          TRACKED,
          {
            verdict: "clean",
            up_to_date: false,
            is_package: false,
            merge_requests: BUMPS,
            ...assessed,
          },
          { verdict: "clean", mr_url: "https://gitlab.example.com/x!99", branch: "deps/batch" },
          { verdict: "clean", verified: false },
        ]);
        const result = yield* ran({
          entry: shipped("renovate"),
          runId,
          input: {},
          host: helleSaying(() => ({ held: { slugs: ["project"] } })),
        });
        yield* bin.restore();
        expect(reasonOf(result)).toContain("names no application and no stage deploy job");
        expect(claimedFor).toEqual([]);
        expect(claimed).toEqual([]);
        expect(yield* prompts()).toHaveLength(2);
      }),
    ),
  );
}

const { applications: _applications, stage_jobs: _stageJobs, ...EARLIER_BUMPS } = APP_BUMPS;
const earlierClaimCompleted = (runId: string) =>
  Effect.gen(function* () {
    yield* putFact(runId, FEATURES_FILE, EARLIER_FEATURES);
    yield* appendStepLine(runDir(dir, runId), { kind: "leave", key: "claim", at: yield* nowIso });
  });

scenario(
  "a renovation started before Claim asked, holding its claim, resumes past it without asking",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head, deployed } = yield* deploying("gitlab", [
          { name: "production", tier: "production", deployed: OLDER },
        ]);
        claimed.length = 0;
        const runId = "r-ren-pre-claims";
        const entry = shipped("renovate");
        yield* earlierClaimCompleted(runId);
        yield* rig.queueOutputs([
          TRACKED,
          EARLIER_BUMPS,
          ...APPLICATION.slice(2),
          RELEASED,
          RECORDED,
        ]);
        expect(yield* awaitingIn({ entry, runId, input: {}, host: holdingClaim })).toContain(
          "production to carry",
        );

        yield* deployed(head);
        const result = yield* resumed({ entry, runId, input: {}, host: holdingClaim });
        yield* bin.restore();
        expect(said(result)).toBe("REN-1: renovated 1.2.0; production carries it");
        expect(yield* prompts()).toHaveLength(8);
        expect(claimed).toEqual([`claim ${runId}`, `claim ${runId}`, `release ${runId}`]);
      }),
    ),
);

scenario(
  "a renovation started before Claim asked carries on past an unresolved claim as it did then, asking nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        const runId = "r-ren-pre-unresolved";
        const why = "no Helle project in group's group for the application app";
        yield* earlierClaimCompleted(runId);
        yield* rig.queueOutputs([
          TRACKED,
          EARLIER_BUMPS,
          ...APPLICATION.slice(2),
          RELEASED,
          RECORDED,
        ]);
        const [status, decisions] = yield* driven(
          {
            entry: shipped("renovate"),
            runId,
            input: {},
            host: helleSaying(() => ({ held: { unresolved: why } })),
          },
          (run) =>
            Effect.all([
              ended(run.status),
              Effect.map(
                run.asked,
                Arr.map((row) => row.decision),
              ),
            ]),
        );
        yield* bin.restore();
        expect(status.status).toBe("complete");
        expect(decisions).toEqual([]);
        expect(yield* prompts()).toHaveLength(8);
        expect(occurrences(yield* runLog(runId), `${why} — carrying on without one`)).toBe(1);
      }),
    ),
);

scenario(
  "a renovation started before Claim asked, resumed past it without a claim, takes over none it would ask for",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        const runId = "r-ren-pre-resumed";
        const entry = shipped("renovate");
        claimedFor.length = 0;
        const holdWritten = yield* Deferred.make<void>();
        const unresolved: HostOverride = Layer.effect(Host)(
          Effect.gen(function* () {
            const host = yield* Host;
            return Host.of({
              ...host,
              claim: () =>
                Effect.sync(() => claimedFor.push({ applications: [], jobs: [] })).pipe(
                  Effect.andThen(Deferred.await(holdWritten)),
                  Effect.as({ unresolved: "helle has 2 projects matching app: app, app-legacy" }),
                ),
            });
          }),
        );
        yield* earlierClaimCompleted(runId);
        yield* rig.queueOutputs([
          TRACKED,
          EARLIER_BUMPS,
          ...APPLICATION.slice(2),
          RELEASED,
          RECORDED,
        ]);
        yield* running({ entry, runId, input: {}, host: unresolved }, (status) =>
          Effect.gen(function* () {
            yield* until(
              () => Effect.succeed(claimedFor.length),
              (claims) => claims > 0,
            );
            yield* setControl(HOLD, runId);
            yield* Deferred.succeed(holdWritten, undefined);
            return yield* until(
              () => status,
              (got) => got === "suspended",
            );
          }),
        );
        expect(yield* prompts()).toHaveLength(2);

        yield* clearControl(HOLD, runId);
        const result = yield* resumed({
          entry,
          runId,
          input: {},
          host: helleSaying(() => ({ adopts: true, held: { slugs: ["project"] } })),
        }).pipe(Effect.timeoutOption("15 seconds"));
        yield* bin.restore();
        expect(Arr.map(yield* questions(runId), (row) => row.decision)).toEqual([]);
        expect(said(Option.getOrThrow(result))).toContain("REN-1: renovated 1.2.0");
        expect(
          occurrences(
            yield* runLog(runId),
            "the Helle claim on project was already yours and was not taken over — carrying on without one",
          ),
        ).toBe(1);
      }),
    ),
);

scenario(
  "a renovation started before Claim asked still asks before taking over a claim when it first reaches Claim",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        const runId = "r-ren-pre-adopt";
        yield* putFact(runId, FEATURES_FILE, EARLIER_FEATURES);
        yield* rig.queueOutputs([TRACKED, APP_BUMPS]);
        const status = yield* driven(
          {
            entry: shipped("renovate"),
            runId,
            input: {},
            host: helleSaying(() => ({ adopts: true, held: { slugs: ["project"] } })),
          },
          (run) =>
            Effect.gen(function* () {
              const adopt = yield* goAsked(run.asked, "adopt-claim");
              expect(optionsOf([adopt], "adopt-claim")).toEqual(["yes", "no"]);
              yield* run.answer("adopt-claim", "no");
              yield* until(
                () => Effect.all([run.asked, run.status]),
                ([rows, current]) =>
                  current.status === "failed" ||
                  Arr.some(rows, (row) => row.decision === "claim.unclaimed"),
              );
              expect(Arr.map(yield* run.asked, (row) => row.decision)).toContain("claim.unclaimed");
              const unclaimed = yield* goAsked(run.asked, "claim.unclaimed");
              expect(unclaimed.prompt).toContain("was already yours and was not taken over");
              yield* run.answer("claim.unclaimed", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "failed" });
        expect(outcomeText(status)).toContain("nothing was batched, staged or merged");
        expect(yield* prompts()).toHaveLength(2);
      }),
    ),
);

scenario("a fork's landing reads its forge, and gets the GitHub content on a GitHub checkout", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fork = `${rig.root}/fork-on`;
      yield* fs.makeDirectory(fork, { recursive: true });
      for (const name of [
        "renovate.workflow.ts",
        "renovate.gitlab.md",
        "renovate.github.md",
        "staging.ts",
        "step-history.ts",
      ]) {
        yield* fs.copyFile(`${ROOT}workflows/${name}`, `${fork}/${name}`);
      }
      yield* fs.copyFile(`${fixtures}/landing-on.workflow.ts`, `${fork}/landing-on.workflow.ts`);
      const bin = yield* renovatable();
      yield* forgeOnPath(bin, "github", {
        installed: true,
        loggedIn: ["github.com"],
        login: "tester",
        mrs: [],
      });
      yield* exec(["git", "remote", "set-url", "origin", RENOVATING.github.origin], {
        cwd: rig.projectDir,
      });
      yield* rig.queueOutputs([TRACKED, PACKAGE, MERGED, RELEASED, RECORDED]);
      yield* ran({
        entry: `${fork}/landing-on.workflow.ts`,
        runId: "r-fork-on",
        input: {},
        host: withoutHelle,
      });
      yield* bin.restore();
      const merging = yield* asked("r-fork-on", "merge");
      expect(merging).toContain("gh pr merge <n> --match-head-commit");
      expect(merging).toContain("Here, squash every merge.");
      expect(merging).not.toMatch(/\bglab\b/);
    }),
  ),
);

scenario("renovate on a checkout on neither forge renovates nothing, and says why", () =>
  runEffect(
    Effect.gen(function* () {
      const bin = yield* renovatable();
      yield* exec(["git", "remote", "set-url", "origin", "git@bitbucket.org:team/project.git"], {
        cwd: rig.projectDir,
      });
      const result = yield* ran({
        entry: shipped("renovate"),
        runId: "r-ren-neither",
        input: {},
      });
      yield* bin.restore();
      expect(said(result)).toBe(
        "nothing to renovate here: bitbucket.org is neither GitHub nor GitLab",
      );
      expect(yield* prompts()).toHaveLength(0);
    }),
  ),
);

scenario(
  "a package never reaches batch, stage or approval: no agent, no Output, and a reason on the record",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        yield* rig.queueOutputs([
          TRACKED,
          { verdict: "clean", up_to_date: false, is_package: true, merge_requests: BUMPS },
          MERGED,
          { ...RELEASED, prod_jobs: [{ name: "deploy-prod" }] },
          RECORDED,
        ]);

        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-pkg",
          input: {},
          host: withoutHelle,
        });
        yield* bin.restore();

        expect(said(result)).toBe(
          "REN-1: renovated 1.2.0; production jobs left to play: `deploy-prod`",
        );
        const track = yield* asked("r-pkg", "track");
        expect(track).toMatch(/^Linear team \(not given means .*\): not given$/m);
        expect(track).toContain("Linear Renovate issue (not given means find it): not given");
        expect(yield* prompts()).toHaveLength(5);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${dir}/agents/r-pkg/batch.prompt.md`)).toBe(false);
        expect(yield* fs.readFileString(`${runDir(dir, "r-pkg")}/log.txt`)).toContain(
          "a package has no batch branch: skipped batch, stage, approval",
        );
      }),
    ),
);

scenario(
  "nothing to renovate: no claim is taken, nothing is merged, and the repository is checked off",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          { verdict: "clean", up_to_date: true, is_package: false },
          { verdict: "clean", tagged: false, up_to_date: true },
          { ...RECORDED, status: "up to date" },
        ]);

        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-empty",
          input: {},
          host: withoutHelle,
        });
        yield* bin.restore();

        expect(said(result)).toBe("REN-1: up to date");
        expect(claimed).toEqual([]);
        expect(yield* prompts()).toHaveLength(4);
      }),
    ),
);

scenario(
  "an application batches under the claim, proves it on stage and waits for a teammate",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          { verdict: "clean", mr_url: "https://gitlab.example.com/x!99", branch: "deps/batch" },
          { verdict: "clean", verified: true, verified_by: "e2e-stage" },
          { verdict: "clean", approved_by: ["a-teammate"], head_sha: "abc" },
          MERGED,
          RELEASED,
          RECORDED,
        ]);

        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-app",
          input: {},
          host: withoutHelle,
        });
        yield* bin.restore();

        expect(said(result)).toBe("REN-1: renovated 1.2.0; production carries it");
        expect(yield* prompts()).toHaveLength(8);
        expect(claimed).toEqual(["claim r-app", "release r-app"]);
        const batching = yield* asked("r-app", "batch");
        expect(batching).toContain("glab mr create --assignee whoever-is-configured");
        expect(yield* asked("r-app", "stage")).toContain("logs.example.invalid");
        expect(yield* persona("r-app", "track")).toContain("You are renovating one repository");
      }),
    ),
);

scenario(
  "a stage that was not proved merges nothing, and keeps the claim for whoever recovers stage",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          { verdict: "clean", mr_url: "https://gitlab.example.com/x!99" },
          { verdict: "findings", verified: false, findings: [] },
        ]);

        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-stage",
          input: {},
          host: withoutHelle,
        });
        yield* bin.restore();

        expect(reasonOf(result)).toContain("stage was not verified");
        expect(yield* prompts()).toHaveLength(4);
        expect(claimed).toEqual(["claim r-stage"]);
      }),
    ),
);

const STAGE_BLOCKED = {
  verdict: "findings",
  findings: [],
  verified: false,
  blocked: "every stage job failed before testing: the stage secret STAGE_TOKEN is empty",
};

scenario(
  "a stage blocked before testing asks the Run what next, offering only staging again or leaving the batch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          {
            verdict: "clean",
            mr_url: "https://gitlab.example.com/x/app/-/merge_requests/99",
            branch: "deps/batch",
          },
          STAGE_BLOCKED,
          STAGE_BLOCKED,
          { verdict: "clean", verified: true, verified_by: "e2e-stage" },
          { verdict: "clean", approved_by: ["a-teammate"], head_sha: "abc" },
          MERGED,
          RELEASED,
          RECORDED,
        ]);
        const status = yield* driven(
          { entry: shipped("renovate"), runId: "r-stage-blocked", input: {}, host: withoutHelle },
          (run) =>
            Effect.gen(function* () {
              const first = yield* goAsked(run.asked, "stage-blocked");
              expect(optionsOf([first], "stage-blocked")).toEqual(["stage-again", "leave"]);
              expect(recommendedOf([first], "stage-blocked")).toEqual({
                recommended: "stage-again",
                shortfall: null,
              });
              expect(first.prompt).toContain("the stage secret STAGE_TOKEN is empty");
              expect(first.prompt).toContain(
                "https://gitlab.example.com/x/app/-/merge_requests/99",
              );
              yield* run.answer("stage-blocked", "stage-again");
              yield* goAsked(run.asked, "stage-blocked-2");
              yield* run.answer("stage-blocked-2", "stage-again");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({
          status: "complete",
          value: "REN-1: renovated 1.2.0; production carries it",
        });
        expect(yield* asked("r-stage-blocked", "stage-3")).toContain("logs.example.invalid");
        expect(yield* prompts()).toHaveLength(10);
        expect(claimed).toContain("release r-stage-blocked");
      }),
    ),
);

scenario(
  "leaving a blocked stage merges nothing, names the blocker, and keeps the claim for recovery",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          {
            verdict: "clean",
            mr_url: "https://gitlab.example.com/x/app/-/merge_requests/99",
            branch: "deps/batch",
          },
          STAGE_BLOCKED,
        ]);
        const status = yield* driven(
          { entry: shipped("renovate"), runId: "r-stage-left", input: {}, host: withoutHelle },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "stage-blocked");
              yield* run.answer("stage-blocked", "leave");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "failed" });
        const reason = status.status === "failed" ? status.reason : "";
        expect(reason).toContain("the stage secret STAGE_TOKEN is empty");
        expect(reason).toContain("nothing is merged");
        expect(reason).toContain(
          "https://gitlab.example.com/x/app/-/merge_requests/99 is left open",
        );
        expect(yield* prompts()).toHaveLength(4);
        expect(claimed).toContain("claim r-stage-left");
        expect(claimed).not.toContain("release r-stage-left");
      }),
    ),
);

for (const [given, url] of [
  ["mr:gitlab.example.com/x/app!99", "https://gitlab.example.com/x/app/-/merge_requests/99"],
  ["https://GitHub.com/owner/repo/pull/99", "https://github.com/owner/repo/pull/99"],
  [
    "https://gitlab.example.com:443/x/app/-/merge_requests/99",
    "https://gitlab.example.com/x/app/-/merge_requests/99",
  ],
  [
    "https://gitlab.example.com:0443/x/app/-/merge_requests/99",
    "https://gitlab.example.com/x/app/-/merge_requests/99",
  ],
  [
    "https://gitlab.example.com:08443/x/app/-/merge_requests/99",
    "https://gitlab.example.com:8443/x/app/-/merge_requests/99",
  ],
  ["https://github.com:443/owner/repo/pull/99", "https://github.com/owner/repo/pull/99"],
  ["mr:gitlab.example.com:443/x/app!99", "https://gitlab.example.com/x/app/-/merge_requests/99"],
  [
    "gitlab.example.com:443/x/app/-/merge_requests/99",
    "https://gitlab.example.com/x/app/-/merge_requests/99",
  ],
  ["mr:github.com:443/owner/repo#99", "https://github.com/owner/repo/pull/99"],
  ["gitlab.example.com/group/app!99", "https://gitlab.example.com/group/app/-/merge_requests/99"],
  ["github.com/owner/repo#99", "https://github.com/owner/repo/pull/99"],
] as const) {
  scenario(`a blocked stage names a batch given as ${given} by its forge URL`, () =>
    runEffect(
      Effect.gen(function* () {
        const runId = `r-stage-ref-${given.length}`;
        const bin = yield* renovatable();
        claimed.length = 0;
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          {
            verdict: "clean",
            mr_url: given,
            branch: "deps/batch",
          },
          STAGE_BLOCKED,
        ]);
        const status = yield* driven(
          { entry: shipped("renovate"), runId, input: {}, host: withoutHelle },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "stage-blocked");
              yield* run.answer("stage-blocked", "leave");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "failed" });
        const reason = status.status === "failed" ? status.reason : "";
        expect(reason).toContain("the stage secret STAGE_TOKEN is empty");
        expect(reason).toContain("nothing is merged");
        expect(reason).toContain(`${url} is left open`);
        expect(yield* prompts()).toHaveLength(4);
        expect(claimed).toContain(`claim ${runId}`);
        expect(claimed).not.toContain(`release ${runId}`);
      }),
    ),
  );
}

scenario(
  "a blocked stage of a batch that named no merge request fails naming the blocker, asking nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        yield* rig.queueOutputs([
          TRACKED,
          APP_BUMPS,
          { verdict: "clean", branch: "deps/batch" },
          STAGE_BLOCKED,
        ]);
        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-stage-unnamed",
          input: {},
          host: withoutHelle,
        });
        yield* bin.restore();
        expect(reasonOf(result)).toContain("the stage secret STAGE_TOKEN is empty");
        expect(reasonOf(result)).toContain("nothing is merged");
        expect(yield* questions("r-stage-unnamed")).toEqual([]);
      }),
    ),
);

for (const named of [
  " ",
  "not opened",
  "mr:99",
  "mr:cego/collie!99",
  "mr:github.com/owner#99",
  "mr:github.com/owner/..#99",
  String.raw`https://gitlab.example.com\group/subgroup/app/-/merge_requests/99`,
]) {
  scenario(
    `a blocked stage of a batch that named "${named}" as its merge request fails naming the blocker, asking nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const bin = yield* renovatable();
          yield* rig.queueOutputs([
            TRACKED,
            APP_BUMPS,
            { verdict: "clean", mr_url: named, branch: "deps/batch" },
            STAGE_BLOCKED,
          ]);
          const result = yield* ran({
            entry: shipped("renovate"),
            runId: `r-stage-blank-${named.length}`,
            input: {},
            host: withoutHelle,
          });
          yield* bin.restore();
          expect(reasonOf(result)).toContain("the stage secret STAGE_TOKEN is empty");
          expect(reasonOf(result)).toContain("named no merge request");
          expect(yield* questions(`r-stage-blank-${named.length}`)).toEqual([]);
        }),
      ),
  );
}

scenario("a batch nobody approved merges nothing, and gives the claim back", () =>
  runEffect(
    Effect.gen(function* () {
      const bin = yield* renovatable();
      claimed.length = 0;
      yield* rig.queueOutputs([
        TRACKED,
        APP_BUMPS,
        { verdict: "clean", mr_url: "https://gitlab.example.com/x!99" },
        { verdict: "clean", verified: true, verified_by: "e2e-stage" },
        { verdict: "clean", approved_by: [] },
      ]);

      const result = yield* ran({
        entry: shipped("renovate"),
        runId: "r-unapproved",
        input: {},
        host: withoutHelle,
      });
      yield* bin.restore();

      expect(said(result)).toBe("REN-1: the batch was not approved");
      expect(claimed).toEqual(["claim r-unapproved", "release r-unapproved"]);
    }),
  ),
);

const PACKAGE = { verdict: "clean", up_to_date: false, is_package: true, merge_requests: BUMPS };

scenario("Flow: renovate merges its second MR as Slice 2 of 2 on the same agent", () =>
  runEffect(
    Effect.gen(function* () {
      const bin = yield* renovatable();
      const second = { ...MERGED, outcomes: [{ iid: 13, outcome: "merged" }] };
      const lane = yield* laneWhen({
        entry: shipped("renovate"),
        runId: "r-renovate-flow",
        input: {},
        host: withoutHelle,
        outputs: [
          TRACKED,
          { ...PACKAGE, merge_requests: [...BUMPS, { iid: 13, title: "Update Bun" }] },
          MERGED,
        ],
        ready: (one) =>
          Arr.some(
            one.nodes,
            (node) =>
              (node.id === "release" && node.state === "running") ||
              (node.id === "merge" && node.runs[1]?.state === "running"),
          ),
        working: { operation: "merge-2", output: second },
        rest: [RELEASED, RECORDED],
        continueWith: (one) =>
          nodeIn(one, "merge")?.runs[1]?.state === "running"
            ? { operation: "merge-2", output: second, rest: [RELEASED, RECORDED] }
            : { operation: "release", output: RELEASED, rest: [RECORDED] },
      });
      yield* bin.restore();
      const merging = nodeIn(lane, "merge");
      expect(merging?.said).toBe("Slice 2 of 2");
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(merging), (present_) =>
            Arr.map(present_.runs, (one) => [one.place, one.state]),
          ),
        ),
      ).toEqual([
        ["12", "done"],
        ["13", "running"],
      ]);
      expect(yield* asked("r-renovate-flow", "merge-2")).toContain("request `13`");
      expect(
        new Set(Arr.map(yield* launchesAt(dir, "r-renovate-flow"), (one) => one.agent)).size,
      ).toBe(1);
    }),
  ),
);

const APPLICATION: ReadonlyArray<Schema.Json> = [
  TRACKED,
  APP_BUMPS,
  { verdict: "clean", mr_url: "https://gitlab.example.com/x!99", branch: "deps/batch" },
  { verdict: "clean", verified: true, verified_by: "e2e-stage" },
  { verdict: "clean", approved_by: ["a-teammate"], head_sha: "abc" },
  MERGED,
];
const OLDER = pipe("1", Str.repeat(40));
const LATER = pipe("2", Str.repeat(40));

const deploying = (name: MrForge, environments: ForgeModel["environments"]) =>
  Effect.gen(function* () {
    const bin = yield* renovatable();
    const model: ForgeModel = {
      installed: true,
      loggedIn: [FORGE_HOST[name]],
      login: "tester",
      mrs: [],
      environments,
    };
    const forge = yield* forgeOnPath(bin, name, model);
    yield* exec(["git", "remote", "set-url", "upstream", RENOVATING[name].origin], {
      cwd: rig.projectDir,
    });
    const head = Str.trim(
      (yield* exec(["git", "rev-parse", "HEAD"], { cwd: rig.projectDir })).stdout,
    );
    const deployed = (sha: string, more: Partial<ForgeModel> = {}) =>
      forge.set({
        ...model,
        environments: [{ name: "production", tier: "production", deployed: sha }],
        ...more,
      });
    return { bin, forge, head, deployed };
  });

for (const name of ["gitlab", "github"] as const) {
  const url = RENOVATING[name].url;

  scenario(
    `an application on ${name} names its production job and holds its claim, with no turn, until production carries the merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, deployed } = yield* deploying(name, [
            { name: "production", tier: "production", deployed: OLDER },
          ]);
          claimed.length = 0;
          const runId = `r-prod-${name}`;
          yield* rig.queueOutputs([
            ...APPLICATION,
            { ...RELEASED, prod_jobs: [{ name: "deploy-prod", url: `${url}/jobs/9` }] },
            RECORDED,
          ]);
          const status = yield* running(
            { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
            (status) =>
              Effect.gen(function* () {
                expect(
                  yield* until(
                    () => parkedWhy(runId),
                    (why) => why !== "",
                  ),
                ).toBe(
                  `Waiting for production: play \`deploy-prod\` at ${url}/jobs/9. The claim on \`project\` is held until the forge shows production carries \`${pipe(head, Str.slice(0, 8))}\`.`,
                );
                expect(yield* prompts()).toHaveLength(8);
                expect(claimed).toEqual([`claim ${runId}`]);
                yield* deployed(head);
                return yield* until(
                  () => status,
                  (got) => got === "complete",
                );
              }),
          );
          yield* bin.restore();
          expect(status).toBe("complete");
          expect(yield* prompts()).toHaveLength(8);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* parkedWhy(runId)).toBe("");
        }),
      ),
  );

  const productionWait = (runId: string, released: Schema.Json) =>
    Effect.gen(function* () {
      const setup = yield* deploying(name, [
        { name: "production", tier: "production", deployed: OLDER },
      ]);
      claimed.length = 0;
      yield* setup.deployed(OLDER);
      yield* rig.queueOutputs([...APPLICATION, released, RECORDED]);
      const waiting = `production to carry \`${pipe(setup.head, Str.slice(0, 8))}\` of ${url}, holding the claim on \`project\``;
      const waited = until(
        () => awaitingOn(runId),
        (on) => on !== "",
      );
      return { ...setup, waiting, waited };
    });

  scenario(
    `a renovation on ${name} waits for production whatever its Output names, and only a deployment carrying the merge ends it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-omit-${name}`;
          const { bin, forge, head, deployed, waiting, waited } = yield* productionWait(
            runId,
            RELEASED,
          );
          const polled = (more: number) =>
            Effect.gen(function* () {
              const before = forge.requests().length;
              yield* until(
                () => Effect.sync(forge.requests),
                (requests) => requests.length >= before + more,
              );
            });
          const omitted = yield* running(
            { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
            (status) =>
              Effect.gen(function* () {
                expect(yield* waited).toBe(waiting);
                for (const behind of [
                  deployed(OLDER),
                  deployed(OLDER, {
                    environments: [
                      { name: "production", tier: "production", deployed: OLDER, failed: head },
                    ],
                  }),
                  deployed(head, { deploysDown: true }),
                ]) {
                  yield* behind;
                  yield* polled(6);
                  expect(yield* status).not.toBe("complete");
                  expect(yield* parkedWhy(runId)).toBe("");
                  expect(claimed).not.toContain(`release ${runId}`);
                }
                yield* deployed(LATER, { ancestry: { [LATER]: [head] } });
                return yield* until(
                  () => status,
                  (got) => got === "complete",
                );
              }),
          );
          yield* bin.restore();
          expect(omitted).toBe("complete");
          expect(claimed.at(-1)).toBe(`release ${runId}`);
        }),
      ),
  );

  scenario(
    `a renovation on ${name} whose Output names no production job still waits until production carries the merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-empty-jobs-${name}`;
          const { bin, head, deployed, waiting, waited } = yield* productionWait(runId, {
            ...RELEASED,
            prod_jobs: [],
          });
          const empty = yield* running(
            { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
            (status) =>
              Effect.gen(function* () {
                expect(yield* waited).toBe(waiting);
                expect(claimed).not.toContain(`release ${runId}`);
                yield* deployed(head);
                return yield* until(
                  () => status,
                  (got) => got === "complete",
                );
              }),
          );
          yield* bin.restore();
          expect(empty).toBe("complete");
          expect(claimed.at(-1)).toBe(`release ${runId}`);
        }),
      ),
  );
}

for (const name of ["gitlab", "github"] as const) {
  const url = RENOVATING[name].url;
  const absent = (short: string, play = "") =>
    `Waiting for production: the forge lists no production environment for ${url}, so nothing can show production carries \`${short}\`.${play} The claim on \`project\` is held.`;

  scenario(
    `a renovation on ${name} whose forge lists no production environment parks as Needs you until one appears and carries the merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, deployed } = yield* deploying(name, []);
          claimed.length = 0;
          const runId = `r-prod-none-${name}`;
          const short = pipe(head, Str.slice(0, 8));
          yield* rig.queueOutputs([...APPLICATION, { ...RELEASED, prod_jobs: [] }, RECORDED]);
          const status = yield* running(
            { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
            (status) =>
              Effect.gen(function* () {
                expect(
                  yield* until(
                    () => parkedWhy(runId),
                    (why) => why !== "",
                  ),
                ).toBe(absent(short));
                expect(yield* parkedCause(runId)).toBe("production-absent");
                yield* deployed(OLDER, { environments: [], deploysDown: true });
                const before = forge.requests().length;
                yield* until(
                  () => Effect.sync(forge.requests),
                  (requests) => requests.length >= before + 4,
                );
                expect(yield* parkedWhy(runId)).toBe(absent(short));
                yield* deployed(OLDER, {
                  environments: [
                    {
                      name: "production",
                      tier: "production",
                      deployments: [{ sha: head, status: "running" }],
                    },
                  ],
                });
                expect(
                  yield* until(
                    () => parkedWhy(runId),
                    (why) => why === "",
                  ),
                ).toBe("");
                expect(yield* awaitingOn(runId)).toBe(
                  `production to carry \`${short}\` of ${url}, holding the claim on \`project\``,
                );
                expect(claimed).toEqual([`claim ${runId}`]);
                yield* deployed(head);
                return yield* until(
                  () => status,
                  (got) => got === "complete",
                );
              }),
          );
          yield* bin.restore();
          expect(status).toBe("complete");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* parkedWhy(runId)).toBe("");
        }),
      ),
  );

  scenario(
    `a renovation on ${name} naming its production job, whose forge lists no production environment, says both`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, deployed } = yield* deploying(name, []);
          claimed.length = 0;
          const runId = `r-prod-none-job-${name}`;
          const short = pipe(head, Str.slice(0, 8));
          yield* rig.queueOutputs([
            ...APPLICATION,
            { ...RELEASED, prod_jobs: [{ name: "deploy-prod", url: `${url}/jobs/9` }] },
            RECORDED,
          ]);
          const status = yield* running(
            { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
            (status) =>
              Effect.gen(function* () {
                expect(
                  yield* until(
                    () => parkedWhy(runId),
                    (why) => why !== "" && pipe(why, Str.includes("lists no production")),
                  ),
                ).toBe(absent(short, ` Play \`deploy-prod\` at ${url}/jobs/9.`));
                yield* deployed(head);
                return yield* until(
                  () => status,
                  (got) => got === "complete",
                );
              }),
          );
          yield* bin.restore();
          expect(status).toBe("complete");
          expect(yield* parkedWhy(runId)).toBe("");
        }),
      ),
  );
}

scenario(
  "a host restarted while a renovation waits for production goes back into the wait, with no turn",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head, deployed } = yield* deploying("gitlab", [
          { name: "production", tier: "production", deployed: OLDER },
        ]);
        claimed.length = 0;
        const runId = "r-prod-restart";
        const entry = shipped("renovate");
        yield* rig.queueOutputs([...APPLICATION, RELEASED, RECORDED]);
        expect(yield* awaitingIn({ entry, runId, input: {}, host: holdingClaim })).toContain(
          "production to carry",
        );
        expect(yield* prompts()).toHaveLength(8);

        yield* deployed(head);
        const result = yield* resumed({ entry, runId, input: {}, host: holdingClaim });
        yield* bin.restore();
        expect(said(result)).toBe("REN-1: renovated 1.2.0; production carries it");
        expect(yield* prompts()).toHaveLength(8);
        expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
      }),
    ),
);

scenario("a hold ends the wait for production with the claim still held", () =>
  runEffect(
    Effect.gen(function* () {
      const { bin, forge } = yield* deploying("gitlab", [
        { name: "production", tier: "production", deployed: OLDER },
      ]);
      claimed.length = 0;
      const runId = "r-prod-held";
      yield* rig.queueOutputs([...APPLICATION, RELEASED, RECORDED]);
      productionPoll = "1 hour";
      const status = yield* running(
        { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
        (status) =>
          Effect.gen(function* () {
            yield* until(
              () => awaitingOn(runId),
              (on) => on !== "",
            );
            yield* until(
              () => Effect.sync(forge.requests),
              (requests) =>
                Arr.some(requests, (request) => pipe(request.url, Str.includes("deployments"))),
            );
            yield* setControl(HOLD, runId);
            return yield* until(
              () => status,
              (got) => got === "suspended",
            );
          }),
      ).pipe(Effect.ensuring(Effect.sync(() => (productionPoll = "20 millis"))));
      yield* bin.restore();
      expect(status).toBe("suspended");
      expect(claimed).toEqual([`claim ${runId}`]);
      expect(yield* parkedWhy(runId)).toBe("");
      expect(yield* awaitingOn(runId)).toBe("");
    }),
  ),
);

scenario(
  "a wait for production that outlasts its patience parks as Needs you, while production is still read",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head, deployed } = yield* deploying("gitlab", [
          { name: "production", tier: "production", deployed: OLDER },
        ]);
        claimed.length = 0;
        const runId = "r-prod-overdue";
        yield* rig.queueOutputs([...APPLICATION, RELEASED, RECORDED]);
        const status = yield* running(
          { entry: shipped("renovate"), runId, input: {}, host: holdingClaim },
          (status) =>
            Effect.gen(function* () {
              const on = yield* until(
                () => awaitingOn(runId),
                (got) => got !== "",
              );
              const threeHoursAgo = DateTime.subtract(yield* DateTime.now, { hours: 3 });
              const overdue = yield* Schema.encodeEffect(AwaitingJson)({
                on,
                who: null,
                since: DateTime.formatIso(threeHoursAgo),
              }).pipe(Effect.orDie);
              yield* controls.setControl(AWAITING, runId, overdue);
              expect(
                yield* until(
                  () => parkedWhy(runId),
                  (why) => why !== "",
                ),
              ).toContain("for over 2 hours");
              yield* deployed(head);
              return yield* until(
                () => status,
                (got) => got === "complete",
              );
            }),
        );
        yield* bin.restore();
        expect(status).toBe("complete");
        expect(yield* parkedWhy(runId)).toBe("");
        expect(yield* awaitingOn(runId)).toBe("");
      }),
    ),
);

scenario(
  "a package holding the claim is never watched for production: it gives the claim back after Record, though its forge has no environments",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge } = yield* deploying("gitlab", []);
        claimed.length = 0;
        const runId = "r-pkg-no-env";
        yield* rig.queueOutputs([
          TRACKED,
          PACKAGE,
          MERGED,
          { ...RELEASED, prod_jobs: [{ name: "deploy-prod" }] },
          RECORDED,
        ]);
        const result = yield* ran({
          entry: shipped("renovate"),
          runId,
          input: {},
          host: holdingClaim,
        });
        yield* bin.restore();
        expect(said(result)).toBe(
          "REN-1: renovated 1.2.0; production jobs left to play: `deploy-prod`",
        );
        expect(yield* parkedWhy(runId)).toBe("");
        expect(yield* awaitingOn(runId)).toBe("");
        expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        expect(
          Arr.some(forge.requests(), (request) => pipe(request.url, Str.includes("environments"))),
        ).toBe(false);
      }),
    ),
);

scenario(
  "a renovation holding no claim does not wait for production, and its result names the jobs left to play",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* renovatable();
        yield* rig.queueOutputs([
          ...APPLICATION,
          {
            ...RELEASED,
            prod_jobs: [
              { name: "deploy-prod", url: "https://gitlab.example.com/group/project/-/jobs/9" },
              { name: "deploy-prod-eu" },
            ],
          },
          RECORDED,
        ]);
        const result = yield* ran({
          entry: shipped("renovate"),
          runId: "r-unclaimed",
          input: {},
          host: helleAnswers("none", "read"),
        });
        yield* bin.restore();
        expect(said(result)).toBe(
          "REN-1: renovated 1.2.0; production jobs left to play: `deploy-prod` at https://gitlab.example.com/group/project/-/jobs/9, `deploy-prod-eu`",
        );
        expect(yield* parkedWhy("r-unclaimed")).toBe("");
        expect(yield* runLog("r-unclaimed")).toContain(
          "no Helle claim to take: no Helle project for app",
        );
      }),
    ),
);

scenario("a fork changes what lands and keeps everything that decides whether it should", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fork = `${rig.root}/fork`;
      yield* fs.makeDirectory(fork, { recursive: true });
      for (const name of [
        "renovate.workflow.ts",
        "renovate.gitlab.md",
        "renovate.github.md",
        "staging.ts",
        "step-history.ts",
      ]) {
        yield* fs.copyFile(`${ROOT}workflows/${name}`, `${fork}/${name}`);
      }
      yield* fs.copyFile(`${fixtures}/landing.workflow.ts`, `${fork}/landing.workflow.ts`);
      const bin = yield* renovatable();
      yield* rig.queueOutputs([
        TRACKED,
        PACKAGE,
        MERGED,
        RELEASED,
        RECORDED,
        TRACKED,
        PACKAGE,
        MERGED,
        { verdict: "clean", version: "deploy-7", tagged: false },
        RECORDED,
      ]);
      yield* ran({
        entry: shipped("renovate"),
        runId: "r-shipped",
        input: {},
        host: withoutHelle,
      });

      const result = yield* ran({
        entry: `${fork}/landing.workflow.ts`,
        runId: "r-fork",
        input: {},
        host: withoutHelle,
      });
      yield* bin.restore();

      expect(said(result)).toBe("REN-1: renovated deploy-7");
      for (const step of ["track", "assess"]) {
        expect(byRun(yield* asked("r-fork", step))).toBe(byRun(yield* asked("r-shipped", step)));
      }
      const merging = yield* asked("r-fork", "merge");
      expect(merging).toContain("Every relevant merge request ends with exactly one outcome");
      expect(merging).toContain("merge fast-forward only");
      expect(yield* asked("r-fork", "release")).toContain("Nothing is tagged here");
      expect(yield* asked("r-fork", "release")).not.toContain("Tag annotated");
    }),
  ),
);

const byRun = (prompt: string) => pipe(prompt, Str.replaceAll(/r-(fork|shipped)/g, "<run>"));

const RELEASING = {
  gitlab: {
    remote: "git@gitlab.example.com:group/app.git",
    url: "https://gitlab.example.com/group/app",
    mr: `https://${PROJECT.gitlab}/-/merge_requests/30`,
    target: `mr:${PROJECT.gitlab}!30`,
  },
  github: {
    remote: "git@github.com:owner/repo.git",
    url: "https://github.com/owner/repo",
    mr: `https://${PROJECT.github}/pull/30`,
    target: `mr:${PROJECT.github}#30`,
  },
} as const;

const APP_ASSESSED = {
  verdict: "clean",
  is_package: false,
  kind_evidence: "a stage and a production environment",
  stage_jobs: { merge_request: [], tag: ["deploy-stage"] },
};

const PACKAGED = {
  verdict: "clean",
  is_package: true,
  kind_evidence: "a publish job on tags, and no deploy",
};
const TAGGED = { verdict: "clean", tag: "v1.2.0", version: "1.2.0" };

const readyMr: (name: MrForge, head: string, merged: string, over?: Partial<FakeMr>) => FakeMr = (
  name,
  head,
  merged,
  over = {},
) => ({
  project: PROJECT[name],
  iid: "30",
  state: "open",
  head,
  mergedSha: merged,
  sourceBranch: "feature",
  targetBranch: "main",
  checks: [{ name: "build", state: "passed" }],
  ...(name === "gitlab"
    ? { approvers: ["alice"], required: 1 }
    : {
        reviews: [{ id: 1, author: "alice", state: "APPROVED", at: "2026-10-20T10:00:00Z" }],
      }),
  ...over,
});

const STILL_RUNNING = {
  checks: [{ name: "build", state: "running" }],
  mergeable: "running",
} satisfies Partial<FakeMr>;
const PIPELINE_PASSED = {
  checks: [{ name: "build", state: "passed" }],
  mergeable: "yes",
} satisfies Partial<FakeMr>;

const revParse = (ref: string, cwd = rig.projectDir) =>
  exec(["git", "rev-parse", ref], { cwd }).pipe(Effect.map((ran) => Str.trim(ran.stdout)));

const pushedBySomebody = (parent: string, force = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const content = `${rig.root}/pushed-by-somebody`;
    yield* fs.writeFileString(content, `${parent}\n`).pipe(Effect.orDie);
    const cwd = rig.projectDir;
    const blob = Str.trim((yield* exec(["git", "hash-object", "-w", content], { cwd })).stdout);
    const env = { ...process.env, GIT_INDEX_FILE: `${rig.root}/pushed-by-somebody.index` };
    yield* exec(["git", "read-tree", parent], { cwd, env });
    yield* exec(["git", "update-index", "--add", "--cacheinfo", `100644,${blob},pushed.txt`], {
      cwd,
      env,
    });
    const tree = Str.trim((yield* exec(["git", "write-tree"], { cwd, env })).stdout);
    const sha = Str.trim(
      (yield* exec(["git", "commit-tree", tree, "-p", parent, "-m", "pushed by somebody"], {
        cwd,
      })).stdout,
    );
    yield* exec(
      ["git", "push", "-q", ...(force ? ["-f"] : []), "origin", `${sha}:refs/heads/feature`],
      { cwd: rig.projectDir },
    );
    return sha;
  });

const tagRun = (merged: string) => ({ ref: "v1.2.0", sha: merged });
// WARNING: a rebase keeps the tree and changes the parent, so the target must not carry the old head.
const rebasedBySomebody = (parent: string) =>
  Effect.gen(function* () {
    const cwd = rig.projectDir;
    const tree = `${parent}^{tree}`;
    const target = Str.trim(
      (yield* exec(["git", "commit-tree", tree, "-m", "the newer target"], { cwd })).stdout,
    );
    const rebased = Str.trim(
      (yield* exec(["git", "commit-tree", tree, "-p", target, "-m", "rebased onto the target"], {
        cwd,
      })).stdout,
    );
    yield* exec(["git", "push", "-q", "-f", "origin", `${rebased}:refs/heads/feature`], { cwd });
    return rebased;
  });

const tagOnOrigin = (sha: string) =>
  Effect.gen(function* () {
    yield* exec(["git", "tag", "-a", "v1.2.0", "-m", "1.2.0", sha], { cwd: rig.projectDir });
    yield* exec(["git", "push", "-q", "origin", "v1.2.0"], { cwd: rig.projectDir });
  });

const releasable = (name: MrForge, over: Partial<FakeMr> = {}, tagged = true) =>
  Effect.gen(function* () {
    const reviewed = yield* reviewedBranch();
    yield* exec(["git", "commit", "-qm", "the change", "--allow-empty"], { cwd: reviewed });
    yield* exec(["git", "push", "-q", "origin", "feature"], { cwd: reviewed });
    const head = yield* revParse("HEAD", reviewed);
    const base = yield* revParse("HEAD");
    const merged = Str.trim(
      (yield* exec(
        ["git", "commit-tree", `${head}^{tree}`, "-p", base, "-p", head, "-m", "Merge feature"],
        { cwd: rig.projectDir },
      )).stdout,
    );
    yield* exec(["git", "push", "-q", "origin", `${merged}:refs/heads/main`], {
      cwd: rig.projectDir,
    });
    if (tagged) {
      yield* tagOnOrigin(merged);
    }
    yield* exec(["git", "remote", "set-url", "upstream", RELEASING[name].remote], {
      cwd: rig.projectDir,
    });
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const model: ForgeModel = {
      installed: true,
      loggedIn: [FORGE_HOST[name]],
      login: "tester",
      mrs: [readyMr(name, head, merged, over)],
      reviewsRequired: { classic: name === "github" ? 1 : 0 },
    };
    const forge = yield* forgeOnPath(bin, name, model);
    const changed = (over: Partial<FakeMr>) =>
      Effect.gen(function* () {
        const now = yield* forge.model();
        yield* forge.set({ ...now, mrs: Arr.map(now.mrs, (one) => ({ ...one, ...over })) });
      });
    return { bin, forge, head, base, merged, reviewed, changed };
  });

scenario("release waits for renumbering after a queue rejects competing migrations", () =>
  runEffect(
    Effect.gen(function* () {
      const project = "github.com/cego/collie";
      const { bin, forge, head } = yield* releasable("github", { project }, false);
      yield* exec(["git", "remote", "set-url", "upstream", "git@github.com:cego/collie.git"], {
        cwd: rig.projectDir,
      });
      const ready = yield* forge.model();
      const pull = ready.mrs[0]!;
      const migrationRecord = migrations(migrationSteps);
      const next =
        Math.max(...Arr.map(yield* Migrator.fromRecord(migrationRecord), ([id]) => id)) + 1;
      const landed = { ...migrationRecord, [`${next}_first`]: Effect.void };
      const rejected = yield* migrationProblem({ ...landed, [`${next}_second`]: Effect.void });
      expect(rejected).toBe(`duplicate migration ${next}`);
      yield* forge.set({ ...ready, mergeQueues: ["main"] });
      const runId = "r-queue-migration";
      yield* rig.queueOutputs([PACKAGED]);
      const wall = yield* Clock.Clock;
      const status = yield* fastForward(
        driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: `mr:${project}#30`, ship: "merge" },
            host: releaseHost(),
          },
          (run) =>
            Effect.gen(function* () {
              const start = yield* until(
                () => Effect.all({ status: run.status, asked: run.asked, why: parkedWhy(runId) }),
                (one) => one.status.status === "failed" || one.why !== "" || one.asked.length > 0,
              );
              expect(start.asked[0]?.decision, stringifyJson(start)).toBe("go-1");
              yield* run.answer("go-1", "Merge");
              const first = yield* until(
                () => forge.model(),
                (model) => model.mrs[0]?.queued === head,
              );
              yield* forge.set({ ...first, mrs: [{ ...pull, dequeuedFor: rejected! }] });
              const stopped = yield* until(
                () => Effect.all({ status: run.status, why: parkedWhy(runId) }),
                ({ status, why }) =>
                  status.status === "failed" || (status.status === "suspended" && why !== ""),
              );
              expect(stopped.status.status, stringifyJson(stopped)).toBe("suspended");
              expect(stopped.why).toContain(rejected!);
              const moved = yield* pushedBySomebody(head);
              const fixed = { ...pull, head: moved };
              yield* forge.set({ ...first, mrs: [fixed] });
              yield* run.resume;
              const go = yield* goAsked(run.asked, "go-2");
              expect(go.prompt).toContain(pipe(moved, Str.slice(0, 8)));
              yield* run.answer("go-2", "Merge");
              const second = yield* until(
                () => forge.model(),
                (model) => model.mrs[0]?.queued === moved,
              );
              expect(
                yield* migrationProblem({ ...landed, [`${next + 1}_second`]: Effect.void }),
              ).toBeNull();
              yield* forge.set({
                ...second,
                mrs: [
                  { ...fixed, state: "merged", mergedBy: "github-merge-queue", mergedSha: moved },
                ],
              });
              return yield* ended(run.status);
            }).pipe(Effect.provideService(Clock.Clock, wall)),
        ),
        250,
      );
      const model = yield* forge.model();
      yield* bin.restore();
      expect(status.status, outcomeText(status)).toBe("complete");
      expect(outcomeText(status)).toContain(`merged at ${model.mrs[0]?.head}`);
      expect(model.enqueued).toHaveLength(2);
      expect(model.merges ?? []).toEqual([]);
    }),
  ),
);

const mergingAfter: <E>(before: Effect.Effect<void, E, FileSystem.FileSystem>) => HostOverride = <
  E,
>(
  before: Effect.Effect<void, E, FileSystem.FileSystem>,
) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      const services = yield* Effect.context<PlatformServices>();
      return Host.of({
        ...host,
        merge: (asked) =>
          before.pipe(
            Effect.orDie,
            Effect.provideContext(services),
            Effect.andThen(host.merge(asked)),
          ),
      });
    }),
  );

type Ends = Readonly<Record<string, { succeeded: boolean; failure: string } | null>>;

interface HelleSays {
  readonly said?: ReadonlyArray<string>;
  readonly waits?: Effect.Effect<void>;
  readonly adopts?: true;
  readonly held: Claimed;
}
const claimedFor: Array<{ applications: ReadonlyArray<string>; jobs: ReadonlyArray<string> }> = [];
const refusedBack: Array<ReadonlyArray<string>> = [];

const releaseHost = <E = never>(
  ends: Ends = {},
  whileClaiming: Effect.Effect<void, E, FileSystem.FileSystem | Path.Path> = Effect.void,
  stallAfterReplies = Infinity,
  helle?: () => HelleSays,
  beforeAlignment: Effect.Effect<void, E, FileSystem.FileSystem | Path.Path> = Effect.void,
) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      const services = yield* Effect.context<
        PlatformServices | ForgeHttp | RunRecords | Registered
      >();
      let replies = 0;
      let aligned = false;
      return Host.of({
        ...host,
        evidence: (runId, cwd) =>
          host.evidence(runId, cwd).pipe(
            Effect.tap(() =>
              aligned
                ? Effect.void
                : Effect.sync(() => {
                    aligned = true;
                  }).pipe(
                    Effect.andThen(
                      beforeAlignment.pipe(Effect.orDie, Effect.provideContext(services)),
                    ),
                  ),
            ),
          ),
        reply: (asked) =>
          host
            .reply(asked)
            .pipe(Effect.tap(() => (++replies >= stallAfterReplies ? Effect.never : Effect.void))),
        holders: () => Effect.succeed({ _tag: "Read", projects: [], applications: [], jobs: [] }),
        claim: (options) =>
          helle !== undefined
            ? Effect.gen(function* () {
                claimedFor.push(options.deploys ?? { applications: [], jobs: [] });
                const says = helle();
                if (says.adopts === true && !(yield* options.adopting)) {
                  return yield* new WorkflowError({
                    reason: "the Helle claim on project was already yours and was not taken over",
                  });
                }
                for (const line of says.said ?? []) {
                  yield* options.say(line);
                }
                yield* says.waits ?? Effect.void;
                if ("slugs" in says.held && says.held.slugs.length > 0) {
                  claimed.push(`claim ${options.runId}`);
                }
                return says.held;
              })
            : claimed.lastIndexOf(`claim ${options.runId}`) >
                claimed.lastIndexOf(`release ${options.runId}`)
              ? Effect.succeed({ slugs: ["project"] })
              : options.say("holding the claim").pipe(
                  Effect.tap(() => Effect.sync(() => claimed.push(`claim ${options.runId}`))),
                  Effect.tap(() =>
                    whileClaiming.pipe(Effect.orDie, Effect.provideContext(services)),
                  ),
                  Effect.as({ slugs: ["project"] }),
                ),
        release: (runId) =>
          Effect.sync(() => {
            claimed.push(`release ${runId}`);
            return refusedBack.shift() ?? [];
          }),
        takeOverLanding: (asked) =>
          Effect.gen(function* () {
            const runs = yield* Effect.forEach(Rec.toEntries(ends), ([runId, ended]) =>
              Effect.map(readLanding(runDir(dir, runId)), (landing) => ({
                runId,
                landing,
                ended,
              })),
            );
            const mr = yield* factOf(asked.runId, MERGE_REQUEST);
            if (mr === null) {
              return yield* Effect.die(`${asked.runId} has no merge request`);
            }
            return yield* takeOver({
              runDir: runDir(dir, asked.runId),
              mr: Str.trim(mr),
              runs,
              cwd: asked.cwd,
              run: shell,
            });
          }).pipe(Effect.orDie, Effect.provideContext(services)),
      });
    }),
  );

const driven = <A, E>(
  options: ShippedRun & {
    readonly restarted?: boolean;
    readonly reached?: Deferred.Deferred<void>;
    readonly runsChildren?: boolean | "tags";
  },
  drive: (run: {
    readonly status: Effect.Effect<typeof RunStatus.Type>;
    readonly asked: Effect.Effect<
      ReadonlyArray<{
        decision: string;
        prompt: string;
        options: string;
        answer: string | null;
        shipping?: ShippingGo | null;
      }>
    >;
    readonly answer: (decision: string, value: string) => Effect.Effect<void>;
    readonly taken: (decision: string) => Effect.Effect<boolean>;
    readonly resume: Effect.Effect<void>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Records>,
) =>
  session(
    Effect.gen(function* () {
      const childScope = options.runsChildren ? yield* Scope.make() : null;
      if (childScope !== null) {
        runningChildren = {
          context: yield* Effect.context<SessionServices>(),
          scope: childScope,
          tagsOnly: options.runsChildren === "tags",
        };
      }
      const made = yield* loaded(options.entry, options.runId);
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      const reached = options.reached;
      const answering =
        reached === undefined
          ? engine
          : WorkflowEngine.WorkflowEngine.of({
              ...engine,
              poll: (workflow, id) =>
                Effect.tap(engine.poll(workflow, id), () => Deferred.succeed(reached, undefined)),
              deferredDone: (deferred, done) =>
                Effect.tap(engine.deferredDone(deferred, done), () =>
                  Deferred.succeed(reached, undefined),
                ),
            });
      if (options.restarted !== true) {
        yield* admit({
          runId: options.runId,
          workflow: made.workflow.name,
          hints: made.hints,
          input: options.input,
          options: options.options,
        });
      }
      const payload = { runId: options.runId, input: options.input };
      return yield* Effect.gen(function* () {
        yield* made.workflow.execute(payload, { discard: true });
        const id = yield* made.workflow.executionId(payload);
        const status = engine
          .poll(made.workflow, id)
          .pipe(Effect.map((got) => pollStatus(got, "")));
        return yield* drive({
          status,
          asked: store.asked(options.runId),
          resume: engine.resume(made.workflow, id),
          answer: (decision, value) =>
            answerDecision(made, { name: decision, executionId: id, value }).pipe(
              Effect.orDie,
              Effect.provideService(WorkflowEngine.WorkflowEngine, answering),
            ),
          taken: (decision) =>
            sql
              .unsafe<{ processed: number }>(
                `SELECT processed FROM cluster_messages WHERE tag = 'deferred' AND payload LIKE '%"name":"${decision}"%'`,
              )
              .pipe(Effect.map(Arr.some((row) => row.processed === 1)), Effect.orDie),
        });
      }).pipe(
        Effect.provide(made.layer),
        Effect.ensuring(childScope === null ? Effect.void : Scope.close(childScope, Exit.void)),
      );
    }),
    options.host,
  );

const answeredEarly = (question: string, over: HostOverride) => {
  const held = Deferred.makeUnsafe<void>();
  const reached = Deferred.makeUnsafe<void>();
  const host: HostOverride = Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      return Host.of({
        ...host,
        asking: (runId, asked, asker) =>
          host
            .asking(runId, asked, asker)
            .pipe(
              Effect.tap(() =>
                asked.name === question && !Deferred.isDoneUnsafe(held)
                  ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(reached)))
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(over));
  return { host, held, reached };
};

const goAsked = (
  asked: Effect.Effect<
    ReadonlyArray<{
      decision: string;
      prompt: string;
      options: string;
      answer: string | null;
      shipping?: ShippingGo | null;
    }>
  >,
  name: string,
) =>
  until(
    () => asked,
    (rows) => Arr.some(rows, (row) => row.decision === name && row.answer === null),
  ).pipe(
    Effect.map((rows) =>
      Option.getOrUndefined(Arr.findFirst(rows, (row) => row.decision === name))!,
    ),
  );

const openAfter = (
  asked: Effect.Effect<ReadonlyArray<{ decision: string; answer: string | null }>>,
  ...answered: ReadonlyArray<string>
) =>
  until(
    () => asked,
    (rows) => Arr.some(rows, (row) => row.answer === null && !answered.includes(row.decision)),
  ).pipe(
    Effect.map((rows) =>
      Arr.map(
        Arr.filter(rows, (row) => row.answer === null && !answered.includes(row.decision)),
        (row) => row.decision,
      ),
    ),
  );

const PIPELINE_OF = {
  gitlab: "https://gitlab.example.com/group/app/-/pipelines/7",
  github: "https://github.com/owner/repo/actions/runs/7",
} as const;

const runLog = (runId: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${runDir(dir, runId)}/log.txt`)),
    Effect.orElseSucceed(() => ""),
  );

const healStarted = (runId: string) =>
  Effect.map(readMetrics(evidenceDir(dir, runId)), (lines) =>
    Arr.filter(lines, (line) => line.action === "healed" && line.outcome !== "skipped"),
  );

const workingIn = (
  owned: string,
  runId: string,
  core: { report: (name: string, state: string) => Effect.Effect<void> },
  dirty: boolean,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paneId = yield* rig.addAgent("helper", owned, { run: runId });
    yield* registerAgent(scopeFor(owned), {
      role: "implementer",
      agent: "helper",
      paneId,
      workspaceId: null,
      runId,
      workflow: "release",
      at: yield* nowIso,
      incarnation: { terminalId: paneId, agentSession: null, backend: "core" },
    }).pipe(Effect.provide(recordsAt(dir)), Effect.orDie);
    yield* core.report("helper", "working");
    if (dirty) {
      yield* fs.writeFileString(`${owned}/notes.txt`, "work in progress\n");
    }
  });

const checkedBy = (runId: string, name: string, executable = "true", argv: Array<string> = []) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs
        .makeDirectory(evidenceDir(dir, runId), { recursive: true })
        .pipe(Effect.andThen(freeze(runId, [{ name, executable, argv, cwd: "worktree" }]))),
    ),
    Effect.orDie,
  );

const ended = (status: Effect.Effect<typeof RunStatus.Type>) =>
  until(
    () => status,
    (got) => got.status === "complete" || got.status === "failed",
  );

const outcomeText = (status: typeof RunStatus.Type) =>
  status.status === "complete"
    ? flow(Schema.decodeUnknownResult(Schema.String), Result.getOrThrow)(status.value)
    : status.status === "failed"
      ? status.reason
      : status.status;

const commentUrl = (name: MrForge, id: number) =>
  `${RELEASING[name].mr}#${name === "gitlab" ? "note_" : "issuecomment-"}${id}`;

const UNAPPROVED = { gitlab: { approvers: [], required: 1 }, github: { reviews: [] } } as const;
const approvedBy: (name: MrForge, who: string) => Partial<FakeMr> = (name, who) =>
  name === "gitlab"
    ? { approvers: [who], required: 1 }
    : { reviews: [{ id: 2, author: who, state: "APPROVED", at: "2026-10-20T12:10:00Z" }] };

const agentPush = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  model: ForgeModel,
  parent: string,
) =>
  Effect.gen(function* () {
    const sha = yield* pushedBySomebody(parent);
    const moved = { ...model, mrs: Arr.map(model.mrs, (one) => ({ ...one, head: sha })) };
    return {
      sha,
      writes: [
        { path: `${rig.projectDir}/.git/refs/heads/feature`, text: `${sha}\n` },
        { path: `${rig.root}/reviewed/pushed.txt`, text: `${parent}\n` },
        forge.holding(moved),
      ],
      sh: `git -C '${rig.root}/reviewed' read-tree ${sha}`,
    };
  });

const ciRepair = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  model: ForgeModel,
  reviewed: string,
  state: "running" | "failed" = "running",
  jobs?: FakeMr["jobs"],
) => {
  const repaired = forge.holding({
    ...model,
    mrs: Arr.map(model.mrs, (one) => ({
      ...one,
      head: "REPAIRED_HEAD",
      checks: [{ name: "build", state }],
      ...(jobs !== undefined && { jobs }),
    })),
  });
  return {
    writes: [repaired],
    sh: `cd '${reviewed}' && git rev-parse HEAD >> ci-repair.txt && git add ci-repair.txt && git commit -qm repair-ci && git push -q origin HEAD:feature && sed -i "s/REPAIRED_HEAD/$(git rev-parse HEAD)/" '${repaired.path}'`,
    output: { verdict: "clean", fixed: [{ title: "repaired CI" }] },
  };
};

const conflictRepair = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  model: ForgeModel,
  reviewed: string,
  target = "main",
  stillConflicting = false,
) => {
  const repaired = forge.holding({
    ...model,
    mrs: Arr.map(model.mrs, (one) => ({
      ...one,
      head: "REPAIRED_HEAD",
      mergeable: stillConflicting ? "conflict" : "yes",
      checks: [{ name: "build", state: "passed" }],
      jobs: [
        { name: "static", state: "passed" },
        { name: "test", state: "passed" },
      ],
    })),
  });
  return {
    writes: [repaired],
    sh: `cd '${reviewed}' && test -z "$(git status --porcelain)" && git rev-parse HEAD >> '${rig.root}/repair-heads' && git fetch -q origin && git merge --no-ff --no-edit 'origin/${target}'${stillConflicting ? " && git commit --allow-empty -qm another-repair" : ""} && git push -q origin HEAD:feature && sed -i "s/REPAIRED_HEAD/$(git rev-parse HEAD)/" '${repaired.path}'`,
    output: { verdict: "clean", fixed: [{ title: "merged the target into the source" }] },
  };
};

const sharingIn = (channel: string | null) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(
        `${rig.userDir}/config.json`,
        asJson({
          release:
            channel === null
              ? { share_for_approval: true }
              : { share_for_approval: true, approval_channel: channel },
        }),
      ),
    ),
    Effect.andThen(botLeftOver(hostOf().env, true)),
    Effect.andThen(signedInToSlack(hostOf().env, "U456")),
    Effect.orDie,
  );

const POSTED = { posted: true, link: "https://example.slack.com/archives/D123/p1503435956000247" };

const repliesOf = (model: ForgeModel) => Rec.values(model.replies ?? {}).flat();

const signed = (runId: string) => `\n\n<!-- collie:${runId} -->`;

const failingIn = (...failed: ReadonlyArray<string>) =>
  Arr.join(["test/a.test.ts:", ...Arr.map(failed, (one) => `(fail) ${one} [1.00ms]`)], "\n");

const targetTest = (at: string, state: "failed" | "passed", ...failed: ReadonlyArray<string>) => ({
  target: { at, jobs: [{ name: "test", state, trace: failingIn(...failed) }] },
});

const TARGET_JOB = {
  gitlab: "https://gitlab.example.com/group/app/-/jobs/2001",
  github: "https://github.com/owner/repo/actions/runs/6030/job/2001",
} as const;

const recoveriesHealed = (runId: string) =>
  Effect.map(readMetrics(evidenceDir(dir, runId)), (lines) =>
    Arr.filter(lines, (line) => line.action === "healed"),
  );

const targetTaken = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  model: ForgeModel,
  reviewed: string,
  over: Partial<FakeMr>,
) => {
  const taken = forge.holding({
    ...model,
    mrs: Arr.map(model.mrs, (one) => ({ ...one, head: "REPAIRED_HEAD", ...over })),
  });
  return {
    writes: [taken],
    sh: `cd '${reviewed}' && git fetch -q origin && git merge --no-ff --no-edit origin/main && git push -q origin HEAD:feature && sed -i "s/REPAIRED_HEAD/$(git rev-parse HEAD)/" '${taken.path}'`,
    output: { verdict: "clean", fixed: [{ title: "took the target" }] },
  };
};

const ownCheck = (runId: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs
        .makeDirectory(evidenceDir(dir, runId), { recursive: true })
        .pipe(
          Effect.andThen(
            freeze(runId, [{ ...counting("check", `${rig.root}/check-runs`), ci: "test" }]),
          ),
        ),
    ),
    Effect.orDie,
  );

scenario(
  "a Release whose check is left to CI's test job is asked its go once the job passed at the head, never running the check",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head } = yield* releasable("github", {
          jobs: [{ name: "test", state: "passed" }],
        });
        const runId = "r-release-own-check";
        yield* ownCheck(runId);
        yield* rig.queueOutputs([PACKAGED]);
        yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: RELEASING.github.target },
            host: releaseHost(),
          },
          (run) =>
            Effect.gen(function* () {
              const go = yield* goAsked(run.asked, "go-1");
              expect(go.shipping).toEqual({ action: "merge", head, target: "main" });
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(yield* runsOf(`${rig.root}/check-runs`)).toBe(0);
        const [proof, ...more] = yield* ciRecords(runId);
        expect(more).toEqual([]);
        expect(proof).toMatchObject({
          name: "check",
          result: "pass",
          end: { head_sha: head },
          job: { name: "test" },
        });
      }),
    ),
);

scenario(
  "a Release whose check is left to CI's test job is not asked its go on a retried pass of the branch's own test, and starts fix round 1",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, base, reviewed, changed } = yield* releasable("gitlab", {
          jobs: [
            {
              name: "test",
              state: "passed",
              id: 101,
              attempts: [{ id: 1, state: "failed", trace: failedTrace(OWN_FILE, OWN_TEST) }],
            },
          ],
        });
        const head = yield* ownTestCommitted(reviewed);
        yield* exec(["git", "push", "-q", "origin", "feature"], { cwd: reviewed });
        yield* exec(["git", "push", "-qf", "origin", `${base}:refs/heads/main`], {
          cwd: rig.projectDir,
        });
        yield* changed({ head });
        const now = yield* forge.model();
        const pushed = yield* agentPush(
          forge,
          {
            ...now,
            mrs: Arr.map(now.mrs, (one) => ({ ...one, jobs: [{ name: "test", state: "passed" }] })),
          },
          head,
        );
        const runId = "r-release-own-flake";
        yield* ownCheck(runId);
        yield* rig.queueOutputs([
          PACKAGED,
          {
            writes: pushed.writes,
            sh: pushed.sh,
            output: { verdict: "clean", fixed: [{ title: "check failed" }] },
          },
        ]);
        yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: RELEASING.gitlab.target },
            host: releaseHost(),
          },
          (run) =>
            Effect.gen(function* () {
              const go = yield* goAsked(run.asked, "go-1");
              expect(go.shipping).toEqual({ action: "merge", head: pushed.sha, target: "main" });
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(yield* asked(runId, "fix-1")).toContain(
          `failed in this branch's own test "${OWN_TEST}", and passed only when retried`,
        );
        const [proof, ...more] = yield* ciRecords(runId);
        expect(more).toEqual([]);
        expect(proof).toMatchObject({ name: "check", end: { head_sha: pushed.sha } });
      }),
    ),
);

scenario(
  "a Release whose check is left to CI's test job records a retried pass of a test the branch does not touch as unsettled, naming the job, the head and the failed test",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head } = yield* releasable("gitlab", {
          jobs: [
            {
              name: "test",
              state: "passed",
              id: 101,
              attempts: [
                {
                  id: 1,
                  state: "failed",
                  trace: failedTrace(
                    "test/old-thing.test.ts",
                    "an old thing settles on its first try",
                  ),
                },
              ],
            },
          ],
        });
        const runId = "r-release-flake";
        yield* ownCheck(runId);
        yield* rig.queueOutputs([PACKAGED]);
        yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: RELEASING.gitlab.target },
            host: releaseHost(),
          },
          (run) =>
            Effect.gen(function* () {
              const go = yield* goAsked(run.asked, "go-1");
              expect(go.shipping).toEqual({ action: "merge", head, target: "main" });
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(`${runDir(dir, runId)}/log.txt`)).toContain(
          `unsettled: check: job test failed on ${pipe(head, Str.slice(0, 12))} in test "an old thing settles on its first try", then passed when retried — a Flake, so this Run has not settled it.`,
        );
      }),
    ),
);

scenario(
  "a Release whose retried job failed in two tests the branch does not touch names both in its unsettled line",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head } = yield* releasable("gitlab", {
          jobs: [
            {
              name: "test",
              state: "passed",
              id: 101,
              attempts: [
                {
                  id: 1,
                  state: "failed",
                  trace: Arr.join(
                    [
                      failedTrace(
                        "test/old-thing.test.ts",
                        "an old thing settles on its first try",
                      ),
                      failedTrace("test/other-thing.test.ts", "another old thing settles"),
                    ],
                    "\r\n",
                  ),
                },
              ],
            },
          ],
        });
        const runId = "r-release-flakes";
        yield* ownCheck(runId);
        yield* rig.queueOutputs([PACKAGED]);
        yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: RELEASING.gitlab.target },
            host: releaseHost(),
          },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(`${runDir(dir, runId)}/log.txt`)).toContain(
          `unsettled: check: job test failed on ${pipe(head, Str.slice(0, 12))} in tests "an old thing settles on its first try", "another old thing settles", then passed when retried — a Flake, so this Run has not settled it.`,
        );
      }),
    ),
);

const member = (path: string, iid: string, source: string, target = "main") => {
  const project = `${FORGE_HOST.gitlab}/group/${path}`;
  return {
    project,
    iid,
    source,
    target,
    ref: `mr:${project}!${iid}`,
    url: `https://${project}/-/merge_requests/${iid}`,
    invocation: (workflow: "release" | "stage" | "tag") =>
      invocationFor(workflow, {
        id: `${project}!${iid}`,
        target: `mr:${project}!${iid}`,
        url: `https://${project}/-/merge_requests/${iid}`,
      }),
  };
};
type Member = ReturnType<typeof member>;

const setOnForge = (mrs: ReadonlyArray<Member>) =>
  Effect.gen(function* () {
    yield* repository();
    const bin = yield* FakeBin.make(`${rig.root}/bin`);
    const forge = yield* forgeOnPath(bin, "gitlab", {
      installed: true,
      loggedIn: [FORGE_HOST.gitlab],
      login: "tester",
      mrs: Arr.map(mrs, (one) =>
        readyMr("gitlab", Str.repeat(40)("a"), "", {
          project: one.project,
          iid: one.iid,
          sourceBranch: one.source,
          targetBranch: one.target,
        }),
      ),
    });
    const merged = (one: Member) =>
      Effect.gen(function* () {
        const now = yield* forge.model();
        yield* forge.set({
          ...now,
          mrs: Arr.map(now.mrs, (mr) =>
            mr.project === one.project && mr.iid === one.iid
              ? { ...mr, state: "merged" as const, mergedSha: Str.repeat(40)("b") }
              : mr,
          ),
        });
      });
    return { bin, forge, merged };
  });

const startedChild = (one: Member, workflow: "release" | "stage") => {
  const input: ChildAsk["input"] =
    workflow === "release" ? { mr: one.ref, merge_only: true } : { mr: one.ref };
  const asked: ChildAsk = { invocation: one.invocation(workflow), workflow: "self", input };
  return asked;
};

const startedTag = (one: Member) => ({
  invocation: one.invocation("tag"),
  workflow: "self",
  input: { mr: one.ref, together: [one.ref] },
});

const releasableSet = (
  twoRepositories = false,
  application = false,
  productionCarriesFirst = false,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    dir = rig.root;
    const first = member("a", "1", "feature");
    const second = member(twoRepositories ? "b" : "a", "2", "feature-b");
    const made = yield* releasable("gitlab", { project: first.project, iid: first.iid }, false);
    yield* exec(["git", "remote", "set-url", "upstream", `https://${first.project}.git`], {
      cwd: rig.projectDir,
    });
    const other = `${rig.root}/reviewed-b`;
    yield* exec(["git", "worktree", "add", "-q", "-b", "feature-b", other], {
      cwd: rig.projectDir,
    });
    yield* exec(["git", "commit", "-qm", "second change", "--allow-empty"], { cwd: other });
    yield* exec(["git", "push", "-q", "origin", "feature-b"], { cwd: other });
    const head = yield* revParse("HEAD", other);
    const merged = Str.trim(
      (yield* exec(
        [
          "git",
          "commit-tree",
          `${head}^{tree}`,
          "-p",
          made.merged,
          "-p",
          head,
          "-m",
          "Merge second change",
        ],
        { cwd: rig.projectDir },
      )).stdout,
    );
    yield* exec(["git", "push", "-q", "origin", `${merged}:refs/heads/main`], {
      cwd: rig.projectDir,
    });
    const secondCheckout = `${rig.root}/api`;
    if (twoRepositories) {
      yield* exec(["git", "clone", "-q", `${rig.root}/project-origin.git`, secondCheckout]);
      yield* exec(["git", "checkout", "-q", "feature-b"], { cwd: secondCheckout });
      yield* exec(["git", "remote", "add", "upstream", `https://${second.project}.git`], {
        cwd: secondCheckout,
      });
    }
    yield* fs.writeFileString(
      `${rig.userDir}/config.json`,
      asJson({ projects: { root: rig.root } }),
    );
    yield* made.forge.set({
      ...(yield* made.forge.model()),
      ancestry: { [merged]: [made.merged] },
      mrs: [
        readyMr("gitlab", made.head, made.merged, { project: first.project, iid: first.iid }),
        readyMr("gitlab", head, merged, {
          project: second.project,
          iid: second.iid,
          sourceBranch: second.source,
        }),
      ],
    });
    const script = {
      writes: [],
      sh: `bun '${ROOT}test/fixtures/release-set-agent.ts' '${made.forge.holding(yield* made.forge.model()).path}' '${rig.projectDir}' '${application ? "application" : "package"}' '${productionCarriesFirst ? made.merged : made.base}'`,
      output: null,
    };
    yield* rig.queueOutputs(Arr.replicate(script, 10));
    return { ...made, first, second, lastMerge: merged, secondCheckout };
  });

scenario(
  "release of a set of two merge requests tags its repository once after both children end merged",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, first, second, lastMerge } = yield* releasableSet();
        const runId = "r-set-one-tag";
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: `${first.ref} ${second.ref}` },
            host: releaseHost(),
            runsChildren: true,
          },
          (run) =>
            Effect.gen(function* () {
              const a = yield* childDriven(first.invocation("release"));
              const b = yield* childDriven(second.invocation("release"));
              const goA = yield* goAsked(a.asked, "go-1");
              const goB = yield* goAsked(b.asked, "go-1");
              yield* a.answer("go-1", optionsOf([goA], "go-1")[0]!);
              const end = yield* ended(a.status);
              expect(outcomeText(end)).toBe(
                `${first.url} merged at ${(yield* forge.model()).mrs[0]!.mergedSha}`,
              );
              expect((yield* forge.model()).tags ?? []).toEqual([]);
              yield* b.answer("go-1", optionsOf([goB], "go-1")[0]!);
              return yield* ended(run.status);
            }),
        );
        const model = yield* forge.model();
        yield* bin.restore();
        expect(status).toMatchObject({ status: "complete" });
        expect(model.tags).toEqual([
          {
            project: first.project,
            run: `${runId}-${second.invocation("tag")}`,
            sha: lastMerge,
            merged: [`${first.project}!1`, `${second.project}!2`],
          },
        ]);
        for (const one of [first, second]) {
          const child = `${runId}-${one.invocation("release")}`;
          const enters = Arr.flatMap(yield* readStepLines(runDir(dir, child)), (line) =>
            line.kind === "enter" ? [Str.split(line.key, "#")[0]] : [],
          );
          expect(enters).toContain("merge");
          for (const step of ["tag", "stage", "production-go", "production"]) {
            expect(enters).not.toContain(step);
          }
        }
      }),
    ),
);

scenario(
  "release of a set across two repositories tags each once without waiting on the other's Merge or Production Go",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, first, second } = yield* releasableSet(true, true);
        const runId = "s";
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: `${first.ref} ${second.ref}` },
            host: releaseHost(),
            runsChildren: true,
          },
          (run) =>
            Effect.gen(function* () {
              const tags = [];
              for (const one of [first, second]) {
                const child = yield* childDriven(one.invocation("release"));
                const asking = yield* until(
                  () => Effect.all({ status: child.status, asked: child.asked }),
                  ({ status, asked }) => status.status === "failed" || asked.length > 0,
                );
                if (asking.status.status === "failed") {
                  throw new Error(asking.status.reason);
                }
                const go = yield* goAsked(child.asked, "go-1");
                yield* child.answer("go-1", optionsOf([go], "go-1")[0]!);
                const end = yield* until(
                  () => Effect.all({ status: child.status, asked: child.asked }),
                  ({ status, asked }) =>
                    status.status === "complete" ||
                    Arr.some(asked, (one) => one.decision === "production"),
                );
                expect(end.status).toMatchObject({ status: "complete" });
                expect(Arr.map(end.asked, (row) => row.decision)).not.toContain("production");
                const tagChild = yield* childDriven(one.invocation("tag"), run.status);
                const ready = yield* until(
                  () => Effect.all({ status: tagChild.status, asked: tagChild.asked }),
                  ({ status, asked }) => status.status === "failed" || asked.length > 0,
                );
                if (ready.status.status === "failed") {
                  throw new Error(ready.status.reason);
                }
                yield* goAsked(tagChild.asked, "production");
                expect(
                  Arr.filter(yield* tagChild.asked, (row) => row.decision === "production"),
                ).toHaveLength(1);
                expect(Arr.map(yield* tagChild.asked, (row) => row.decision)).not.toContain("go-1");
                tags.push(tagChild);
                if (one === first) {
                  const other = yield* childDriven(second.invocation("release"));
                  expect((yield* goAsked(other.asked, "go-1")).answer).toBeNull();
                  expect((yield* forge.model()).tags).toHaveLength(1);
                }
              }
              expect((yield* goAsked(tags[0]!.asked, "production")).answer).toBeNull();
              expect((yield* forge.model()).tags).toHaveLength(2);
              for (const tagChild of tags) {
                yield* tagChild.answer("production", "Send to production");
                expect(yield* ended(tagChild.status)).toMatchObject({ status: "complete" });
              }
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "complete" });
        const tags = (yield* forge.model()).tags ?? [];
        expect(Arr.map(tags, (tag) => ({ project: tag.project, run: tag.run }))).toEqual(
          Arr.map([first, second], (one) => ({
            project: one.project,
            run: `${runId}-${one.invocation("tag")}`,
          })),
        );
      }),
    ),
);

scenario(
  "release of a set whose reference order differs from merge order sends every merge to production",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, first, second, lastMerge } = yield* releasableSet(false, true, true);
        const runId = "r-set-reversed";
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: `${second.ref} ${first.ref}` },
            host: releaseHost(),
            runsChildren: true,
          },
          (run) =>
            Effect.gen(function* () {
              for (const one of [first, second]) {
                const child = yield* childDriven(one.invocation("release"));
                yield* goAsked(child.asked, "go-1");
                yield* child.answer("go-1", "Merge");
                expect(yield* ended(child.status)).toMatchObject({ status: "complete" });
              }
              const child = yield* childDriven(first.invocation("tag"));
              const ready = yield* until(
                () => Effect.all({ status: child.status, asked: child.asked }),
                ({ status, asked }) =>
                  status.status === "complete" || status.status === "failed" || asked.length > 0,
              );
              expect(ready.asked).toMatchObject([{ decision: "production", answer: null }]);
              yield* child.answer("production", "Send to production");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(status).toMatchObject({ status: "complete" });
        const model = yield* forge.model();
        expect(model.tags).toMatchObject([{ sha: lastMerge }]);
        expect(Arr.findFirst(model.environments ?? [], (one) => one.tier === "production")).toEqual(
          Option.some(expect.objectContaining({ deployed: lastMerge })),
        );
      }),
    ),
);

scenario(
  "release of app!12 and api!7, where api!7 targets a branch only app!12's repository has, leaves api!7 out and still releases and tags app!12",
  () =>
    runEffect(
      Effect.gen(function* () {
        const app = member("app", "12", "app-schema");
        const api = member("api", "7", "api-schema", "app-schema");
        const { bin } = yield* tagsOnlySet([app, api], [app]);
        const status = yield* driven(
          { entry: shipped("release"), runId: "r-set", input: { mr: `${api.ref}, ${app.ref}` } },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(new Set(started)).toEqual(new Set([startedChild(app, "release"), startedTag(app)]));
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(
          `1 released, 0 failed, 0 not started, 1 left out: ${app.url} released: done; ${api.url} left out: it lands on app-schema, and the set tags main`,
        );
      }),
    ),
);

scenario(
  "release of app!12 and api!7 in two repositories, where the plan's api Change is blocked by its app Change, starts api!7's Release Run only once app!12's merged it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const app = member("app", "12", "mk/plan");
        const api = member("api", "7", "mk/plan");
        const { bin, merged } = yield* setOnForge([app, api]);
        const plan = `${rig.root}/fan-plan`;
        yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
        yield* fs.writeFileString(`${plan}/SPEC.md`, "# Two repositories\n");
        yield* fs.writeFileString(
          `${plan}/issues/01-app.md`,
          "# app\n\n**Blocked by:** None\n\n**Repo:** app\n",
        );
        yield* fs.writeFileString(
          `${plan}/issues/02-api.md`,
          "# api\n\n**Blocked by:** 01\n\n**Repo:** api\n",
        );
        yield* session(
          Effect.gen(function* () {
            yield* admit({ runId: "r-fan", workflow: "implement", input: { plan } });
            for (const [one, repo] of [
              [app, "app"],
              [api, "api"],
            ] as const) {
              yield* fs.makeDirectory(`${rig.projectDir}/${repo}/.git`, { recursive: true });
              yield* admit({
                runId: `r-fan.${repo}`,
                workflow: "implement",
                input: {},
                options: { repo },
                parent: "r-fan",
              });
              yield* fs.makeDirectory(runDir(dir, `r-fan.${repo}`), { recursive: true });
              yield* putFact(`r-fan.${repo}`, MERGE_REQUEST, one.url);
            }
          }),
        );
        const appReleased = yield* Deferred.make<void>();
        childWaits.set(app.invocation("release"), appReleased);
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-waves",
            input: { mr: `${api.ref} ${app.ref}` },
          },
          (run) =>
            Effect.gen(function* () {
              yield* until(
                () => Effect.sync(() => started),
                (now) => now.length > 0,
              );
              expect(started).toEqual([startedChild(app, "release")]);
              yield* merged(app);
              yield* Deferred.succeed(appReleased, undefined);
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(new Set(started)).toEqual(
          new Set([startedChild(app, "release"), startedChild(api, "release"), startedTag(app)]),
        );
        expect(status.status).toBe("complete");
      }),
    ),
);

scenario(
  "release of a set whose child fails names one released, one failed and the one waiting on it not started, and offers Release again for the failed one alone",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, first: app, lastMerge, secondCheckout } = yield* releasableSet(true);
        const api = member("a", "2", "api-schema", "feature");
        const web = member("web", "3", "feature-b");
        yield* exec(["git", "remote", "set-url", "upstream", `https://${web.project}.git`], {
          cwd: secondCheckout,
        });
        const model = yield* forge.model();
        yield* forge.set({
          ...model,
          mrs: [
            model.mrs[0]!,
            {
              ...model.mrs[1]!,
              project: api.project,
              sourceBranch: api.source,
              targetBranch: api.target,
            },
            { ...model.mrs[1]!, project: web.project, iid: web.iid, state: "merged" },
          ],
        });
        failing = new Set([app.invocation("release")]);
        const set = `${app.ref} ${api.ref} ${web.ref}`;
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-fails",
            input: { mr: set },
            host: releaseHost(),
            runsChildren: "tags",
          },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(new Set(Arr.map(started, (one) => one.invocation))).toEqual(
          new Set([app.invocation("release"), web.invocation("release"), web.invocation("tag")]),
        );
        expect(outcomeText(status)).toContain(
          `1 released, 1 failed, 1 not started: ${app.url} failed: ${app.invocation("release")} failed; ${web.url} released: done; ${api.url} was not started: it waits on ${app.url}, whose release failed`,
        );
        expect((yield* forge.model()).tags).toEqual([
          {
            project: web.project,
            run: `r-set-fails-${web.invocation("tag")}`,
            sha: lastMerge,
            merged: [],
          },
        ]);

        const declared = yield* loadEntry(shipped("release")).pipe(
          Effect.map((described) => declaredByModule(described.metadata)),
          Effect.orDie,
        );
        const facts: (diffTarget: string, succeeded: boolean) => ActionFacts = (
          diffTarget,
          succeeded,
        ) => ({
          outcome: "feature",
          succeeded,
          branch: null,
          mrUrl: null,
          planIssues: 0,
          disposed: false,
          openFindings: 0,
          diffTarget,
          claim: null,
        });
        const again = (diffTarget: string, succeeded: boolean) =>
          Arr.map(
            Arr.filter(
              offersFrom(declared, facts(diffTarget, succeeded), { self: idOf("release") }),
              (offer) => offer.id === "release-again",
            ),
            (offer) =>
              inputsFor(offer, {
                runId: "r",
                runDir: "/r",
                facts: facts(diffTarget, succeeded),
                input: { mr: diffTarget },
              }),
          );
        expect(again(set, false)).toEqual([]);
        expect(again(app.ref, false)).toEqual([{ mr: app.ref }]);
        expect(again(web.ref, true)).toEqual([]);
      }),
    ),
);

scenario(
  "release of a set naming a reference that is no merge request is refused before any Release Run starts, naming it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const app = member("app", "12", "app-schema");
        const { bin } = yield* setOnForge([app]);
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-unresolved",
            input: { mr: `${app.ref} add-picker` },
          },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(started).toEqual([]);
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toBe(
          "add-picker is not a merge request this Run can find, so nothing was released",
        );
      }),
    ),
);

const stackedSet = (retargetsOnMerge: boolean) =>
  Effect.gen(function* () {
    const made = yield* releasableSet();
    const model = yield* made.forge.model();
    yield* made.forge.set({
      ...model,
      retargetsOnMerge,
      mrs: [model.mrs[0]!, { ...model.mrs[1]!, targetBranch: made.first.source }],
    });
    return made;
  });

const releasedStack = (runId: string, retargetsOnMerge: boolean) =>
  Effect.gen(function* () {
    const { bin, forge, first, second, lastMerge } = yield* stackedSet(retargetsOnMerge);
    const status = yield* driven(
      {
        entry: shipped("release"),
        runId,
        input: { mr: `${first.ref} ${second.ref}` },
        host: releaseHost(),
        runsChildren: true,
      },
      (run) =>
        Effect.gen(function* () {
          const a = yield* childDriven(first.invocation("release"));
          const goA = yield* goAsked(a.asked, "go-1");
          yield* a.answer("go-1", optionsOf([goA], "go-1")[0]!);
          yield* ended(a.status);
          yield* Deferred.await(startSignal(second.invocation("release")));
          const atStart = Arr.findFirst(
            (yield* forge.model()).mrs,
            (one) => one.iid === second.iid,
          );
          expect(Option.map(atStart, (one) => one.targetBranch)).toEqual(Option.some("main"));
          const b = yield* childDriven(second.invocation("release"));
          const goB = yield* goAsked(b.asked, "go-1");
          yield* b.answer("go-1", optionsOf([goB], "go-1")[0]!);
          return yield* ended(run.status);
        }),
    );
    const model = yield* forge.model();
    yield* bin.restore();
    expect(status).toMatchObject({ status: "complete" });
    expect(model.tags).toEqual([
      {
        project: first.project,
        run: `${runId}-${second.invocation("tag")}`,
        sha: lastMerge,
        merged: [`${first.project}!1`, `${second.project}!2`],
      },
    ]);
    expect(Arr.map(model.merges ?? [], (one) => one.key)).toEqual([
      `${first.project}!1`,
      `${second.project}!2`,
    ]);
    const fs = yield* FileSystem.FileSystem;
    return { model, second, log: yield* fs.readFileString(`${runDir(dir, runId)}/log.txt`) };
  });

scenario(
  "release of a set retargets a stacked merge request onto the default branch before its Release Run starts, where the forge has not",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { model, second, log } = yield* releasedStack("r-set-retarget", false);
        expect(model.retargets).toEqual([{ key: `${second.project}!2`, onto: "main" }]);
        expect(log).toContain(`retargeted ${second.url} from feature to main`);
      }),
    ),
);

scenario("release of a set leaves a stacked merge request the forge retargeted as it is", () =>
  runEffect(
    Effect.gen(function* () {
      const { model, log } = yield* releasedStack("r-set-forge-retargeted", true);
      expect(model.retargets ?? []).toEqual([]);
      expect(log).not.toContain("retargeted");
    }),
  ),
);

const tagsOnlySet = (members: ReadonlyArray<Member>, merged: ReadonlyArray<Member>) =>
  Effect.gen(function* () {
    const set = yield* setOnForge(members);
    for (const one of merged) {
      yield* set.merged(one);
    }
    return set;
  });

scenario(
  "release of a set leaves out a merge request whose stack lands on a branch no member merges, and still releases and tags the rest",
  () =>
    runEffect(
      Effect.gen(function* () {
        const c = member("app", "3", "app-picker", "elsewhere");
        const d = member("app", "4", "app-schema");
        const { bin } = yield* tagsOnlySet([c, d], [d]);
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-left-out",
            input: { mr: `${c.ref} ${d.ref}` },
          },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(new Set(started)).toEqual(new Set([startedChild(d, "release"), startedTag(d)]));
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(
          `1 released, 0 failed, 0 not started, 1 left out: ${c.url} left out: it lands on elsewhere, and the set tags main`,
        );
      }),
    ),
);

scenario(
  "release of a set leaves out a stacked merge request whose retarget the forge refuses, naming the forge's reason",
  () =>
    runEffect(
      Effect.gen(function* () {
        const a = member("app", "5", "app-schema");
        const b = member("app", "6", "app-picker", "app-schema");
        const { bin, forge } = yield* tagsOnlySet([a, b], [a]);
        yield* forge.set({ ...(yield* forge.model()), refusesRetarget: "403 Forbidden" });
        const status = yield* driven(
          { entry: shipped("release"), runId: "r-set-refused", input: { mr: `${a.ref} ${b.ref}` } },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(new Set(started)).toEqual(new Set([startedChild(a, "release"), startedTag(a)]));
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(`${b.url} left out: could not retarget`);
        expect(outcomeText(status)).toContain("403 Forbidden");
      }),
    ),
);

scenario(
  "release of a set leaves out a stacked merge request someone retargeted elsewhere while it waited, and retargets nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const a = member("app", "7", "app-schema");
        const b = member("app", "8", "app-picker", "app-schema");
        const { bin, forge } = yield* tagsOnlySet([a, b], [a]);
        const waiting = Deferred.makeUnsafe<void>();
        childWaits.set(a.invocation("release"), waiting);
        const status = yield* driven(
          { entry: shipped("release"), runId: "r-set-moved", input: { mr: `${a.ref} ${b.ref}` } },
          (run) =>
            Effect.gen(function* () {
              yield* Deferred.await(startSignal(a.invocation("release")));
              const now = yield* forge.model();
              yield* forge.set({
                ...now,
                mrs: Arr.map(now.mrs, (one) =>
                  one.iid === b.iid ? { ...one, targetBranch: "release-2" } : one,
                ),
              });
              yield* Deferred.succeed(waiting, undefined);
              return yield* ended(run.status);
            }),
        );
        const model = yield* forge.model();
        yield* bin.restore();
        expect(new Set(started)).toEqual(new Set([startedChild(a, "release"), startedTag(a)]));
        expect(model.retargets ?? []).toEqual([]);
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(
          `${b.url} left out: it now targets release-2, and the set tags main`,
        );
      }),
    ),
);

scenario(
  "release of a set whose repository's default branch cannot be read starts no Release Run, naming the repository",
  () =>
    runEffect(
      Effect.gen(function* () {
        const a = member("app", "9", "app-schema");
        const b = member("app", "10", "app-picker");
        const { bin, forge } = yield* tagsOnlySet([a, b], []);
        yield* forge.set({ ...(yield* forge.model()), protectionDown: true });
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-no-default",
            input: { mr: `${a.ref} ${b.ref}` },
          },
          (run) => ended(run.status),
        );
        yield* bin.restore();
        expect(started).toEqual([]);
        expect(status.status).toBe("failed");
        expect(outcomeText(status)).toContain(`${a.project}'s default branch could not be read`);
      }),
    ),
);

scenario("stage of two merge requests starts a Stage Run for each and reports each", () =>
  runEffect(
    Effect.gen(function* () {
      const app = member("app", "12", "app-schema");
      const api = member("api", "7", "api-schema");
      const status = yield* driven(
        { entry: shipped("stage"), runId: "r-stage-set", input: { mr: `${app.ref},${api.ref}` } },
        (run) => ended(run.status),
      );
      expect(new Set(started)).toEqual(
        new Set([startedChild(app, "stage"), startedChild(api, "stage")]),
      );
      expect(status.status).toBe("complete");
      expect(outcomeText(status)).toBe(
        `2 staged, 0 failed: ${app.url} staged: done; ${api.url} staged: done`,
      );
    }),
  ),
);

scenario(
  "release of two merge requests whose one head moves after its go withdraws only that go, and the other merges",
  () =>
    runEffect(
      Effect.gen(function* () {
        const reviewed = yield* reviewedBranch();
        yield* exec(["git", "commit", "-qm", "the change", "--allow-empty"], { cwd: reviewed });
        yield* exec(["git", "push", "-q", "origin", "feature"], { cwd: reviewed });
        const moving = yield* revParse("HEAD", reviewed);
        const other = `${rig.root}/reviewed-b`;
        yield* exec(["git", "worktree", "add", "-q", "-b", "feature-b", other], {
          cwd: rig.projectDir,
        });
        yield* exec(["git", "commit", "-qm", "the other change", "--allow-empty"], { cwd: other });
        yield* exec(["git", "push", "-q", "origin", "feature-b"], { cwd: other });
        const head = yield* revParse("HEAD", other);
        const base = yield* revParse("HEAD");
        const landed = Str.trim(
          (yield* exec(
            [
              "git",
              "commit-tree",
              `${head}^{tree}`,
              "-p",
              base,
              "-p",
              head,
              "-m",
              "Merge feature-b",
            ],
            { cwd: rig.projectDir },
          )).stdout,
        );
        yield* exec(["git", "push", "-q", "origin", `${landed}:refs/heads/main`], {
          cwd: rig.projectDir,
        });
        yield* tagOnOrigin(landed);
        yield* exec(["git", "remote", "set-url", "upstream", RELEASING.gitlab.remote], {
          cwd: rig.projectDir,
        });
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            readyMr("gitlab", moving, "", { iid: "30" }),
            readyMr("gitlab", head, landed, { iid: "31", sourceBranch: "feature-b" }),
          ],
          reviewsRequired: { classic: 0 },
        });
        const moves = member("app", "30", "feature");
        const merges = member("app", "31", "feature-b");
        claimed.length = 0;
        yield* rig.queueOutputs([PACKAGED, PACKAGED, PACKAGED, TAGGED]);
        let moved = "";
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId: "r-set-moved",
            input: { mr: `${moves.ref} ${merges.ref}` },
            host: releaseHost(),
            runsChildren: true,
          },
          (run) =>
            Effect.gen(function* () {
              const movesRun = yield* childDriven(moves.invocation("release"));
              const mergesRun = yield* childDriven(merges.invocation("release"));
              const asked = yield* goAsked(movesRun.asked, "go-1");
              expect(asked.prompt).toContain(
                `Release ${moves.url} at ${pipe(moving, Str.slice(0, 8))}`,
              );
              expect((yield* goAsked(mergesRun.asked, "go-1")).prompt).toContain(
                `Release ${merges.url} at ${pipe(head, Str.slice(0, 8))}`,
              );
              moved = yield* pushedBySomebody(moving);
              const now = yield* forge.model();
              yield* forge.set({
                ...now,
                mrs: Arr.map(now.mrs, (one) => (one.iid === "30" ? { ...one, head: moved } : one)),
              });
              yield* movesRun.answer("go-1", "Merge");
              yield* mergesRun.answer("go-1", "Merge");
              const again = yield* goAsked(movesRun.asked, "go-2");
              expect(again.prompt).toContain(pipe(moved, Str.slice(0, 8)));
              yield* movesRun.answer("go-2", "Finish");
              return yield* ended(run.status);
            }),
        );
        const model = yield* forge.model();
        yield* bin.restore();
        expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
        const movesLog = yield* runLog(`r-set-moved-${moves.invocation("release")}`);
        expect(movesLog).toContain(`go 1 no longer holds for ${pipe(moving, Str.slice(0, 8))}`);
        expect(yield* runLog(`r-set-moved-${merges.invocation("release")}`)).not.toContain(
          "no longer holds",
        );
        expect(outcomeText(status)).toBe(
          `1 released, 0 failed, 0 not started, 1 left open: ${moves.url} left open: ${moves.url} was left open; ${merges.url} released: ${merges.url} merged at ${landed}; ${merges.project} released: ${merges.url} merged at ${landed}, released as v1.2.0`,
        );
      }),
    ),
);

scenario(
  "a Release whose check is left to CI's test job is not asked its go on a job that passed before its head moved, and is asked once it passes at the new head",
  () =>
    runEffect(
      Effect.gen(function* () {
        const wall = yield* Clock.Clock;
        const onWall = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
          Effect.provideService(wait, Clock.Clock, wall);
        const { bin, forge, head, reviewed } = yield* releasable("gitlab", {
          jobs: [{ name: "test", state: "passed" }],
        });
        const before = yield* revParse(`${head}^`, reviewed);
        const passed = yield* forge.model();
        yield* forge.set({
          ...passed,
          ancestry: { [before]: [] },
          mrs: Arr.map(passed.mrs, (one) => ({ ...one, pipelineAt: before })),
        });
        const runId = "r-release-own-check-moved";
        yield* ownCheck(runId);
        yield* rig.queueOutputs([PACKAGED]);
        const asked = yield* fastForward(
          driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: RELEASING.gitlab.target },
              host: releaseHost(),
            },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () =>
                    FileSystem.FileSystem.pipe(
                      Effect.flatMap((fs) => fs.readFileString(`${runDir(dir, runId)}/log.txt`)),
                      Effect.orElseSucceed(() => ""),
                    ),
                  (log) => pipe(log, Str.includes(`ci: waiting on job test for check on ${head}`)),
                );
                expect(
                  Arr.filter(yield* run.asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
                ).toEqual([]);
                const now = yield* forge.model();
                yield* forge.set({
                  ...now,
                  mrs: Arr.map(now.mrs, (one) => Struct.omit(one, ["pipelineAt"])),
                });
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                yield* ended(run.status);
                return yield* run.asked;
              }).pipe(onWall),
          ),
        );
        yield* bin.restore();
        expect(Arr.filter(asked, (row) => pipe(row.decision, Str.startsWith("go-")))).toHaveLength(
          1,
        );
        expect(yield* runsOf(`${rig.root}/check-runs`)).toBe(0);
        const [proof, ...more] = yield* ciRecords(runId);
        expect(more).toEqual([]);
        expect(proof).toMatchObject({ name: "check", result: "pass", end: { head_sha: head } });
      }),
    ),
);

for (const [state, jobs] of [
  ["failing", [{ name: "test", state: "failed", retried: "failed" }]],
  ["not reported", [{ name: "static", state: "passed" }]],
] as const) {
  scenario(
    `a Release whose check is left to CI's test job is not asked its go while the job is ${state}`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head } = yield* releasable("github", { jobs });
          const runId = `r-release-own-check-${pipe(state, Str.replace(" ", "-"))}`;
          yield* ownCheck(runId);
          yield* rig.queueOutputs([PACKAGED, { verdict: "clean", fixed: [] }]);
          const why = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: RELEASING.github.target },
              host: releaseHost(),
            },
            (run) =>
              Effect.gen(function* () {
                const why = yield* until(
                  () => parkedWhy(runId),
                  (why) => why !== "",
                );
                expect(
                  Arr.filter(yield* run.asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
                ).toEqual([]);
                return why;
              }),
          );
          yield* bin.restore();
          expect(why).toContain(
            `check is left to CI and unproved: job test on ${pipe(head, Str.slice(0, 12))} is ${state === "failing" ? "failed" : "not in its pipeline"}`,
          );
          expect(yield* runsOf(`${rig.root}/check-runs`)).toBe(0);
          expect(yield* ciRecords(runId)).toEqual([]);
        }),
      ),
  );
}

const checkedOutThenAssessed = (runId: string) =>
  Effect.gen(function* () {
    const lines = yield* readStepLines(runDir(dir, runId));
    expect(
      Arr.flatMap(lines, (line) => ("key" in line && line.key === "checkout" ? [line.kind] : [])),
    ).toEqual(["enter", "leave"]);
    expect(
      Arr.flatMap(lines, (line) => (line.kind === "enter" ? [line.key] : [])).slice(0, 2),
    ).toEqual(["checkout", "assess"]);
  });

const refusingCheckout: (refused: string) => HostOverride = (refused) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      return Host.of({ ...host, checkoutReviewed: () => Effect.succeed({ refused }) });
    }),
  );

const goGiven: (
  given: {
    readonly started?: "board";
    readonly answered?: "board" | "agent";
    readonly reviewed?: Readonly<Record<string, string>>;
    readonly approvers?: Readonly<Record<string, ReadonlyArray<string>>>;
  },
  afterStart?: Effect.Effect<void, never, FileSystem.FileSystem>,
) => HostOverride = (given, afterStart = Effect.void) =>
  Layer.effect(Host)(
    Effect.gen(function* () {
      const host = yield* Host;
      const services = yield* Effect.context<PlatformServices>();
      return Host.of({
        ...host,
        place: (runId) =>
          host.place(runId).pipe(
            Effect.map((place) => ({
              ...place,
              lineage: [runId, "r-implement"],
              authority: {
                ...place.authority,
                started:
                  runId === "r-implement" && given.reviewed !== undefined
                    ? {
                        door: "desktop",
                        words: "",
                        reviewed: given.reviewed,
                        ...(given.approvers !== undefined && { approvers: given.approvers }),
                      }
                    : given.started === undefined
                      ? null
                      : { door: given.started, words: "" },
              },
            })),
          ),
        asked: (runId) =>
          runId !== "r-implement"
            ? host.asked(runId)
            : Effect.succeed(
                given.answered === undefined
                  ? []
                  : [{ name: "next", answer: "Release", by: { origin: given.answered } }],
              ),
        autoMerging: (cwd) =>
          afterStart.pipe(Effect.provideContext(services), Effect.andThen(host.autoMerging(cwd))),
      });
    }),
  );

{
  const { mr, target } = RELEASING.gitlab;

  scenario("a reviewed release set gives a child its own Go only for its selected head", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, forge, head, merged } = yield* releasable("gitlab");
        const other = `${mr}99`;
        const release = (runId: string, reviewed: Readonly<Record<string, string>>) =>
          driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target, merge_only: true },
              host: Layer.provide(
                goGiven({ reviewed, approvers: { [mr]: ["alice"], [other]: ["bob"] } }),
                releaseHost(),
              ),
            },
            (run) =>
              Effect.gen(function* () {
                const result = yield* until(
                  () => Effect.all([run.status, run.asked]),
                  ([status, asks]) =>
                    status.status === "complete" || status.status === "failed" || asks.length > 0,
                );
                expect(result[1]).toEqual([]);
                return result[0];
              }),
          );
        const stale = yield* release("r-set-stale", { [mr]: "deadbeef", [other]: head });
        expect(stale.status).toBe("failed");
        expect(outcomeText(stale)).toContain("as reviewed");
        expect((yield* forge.model()).merges ?? []).toEqual([]);
        yield* rig.queueOutputs([PACKAGED]);
        const shippedAt = yield* release("r-set-reviewed", { [mr]: head, [other]: "deadbeef" });
        expect(outcomeText(shippedAt)).toBe(`${mr} merged at ${merged}`);
        expect(Arr.map((yield* forge.model()).merges ?? [], (one) => one.sha)).toEqual([head]);
        yield* bin.restore();
      }),
    ),
  );

  for (const lost of ["withdrawn", "unknown"]) {
    scenario(`a reviewed release set asks a delayed child again when its approval is ${lost}`, () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head } = yield* releasable("gitlab", { approvers: ["bob"] });
          const other = `${mr}99`;
          const given = {
            reviewed: { [other]: "deadbeef", [mr]: head },
            approvers: { [other]: ["bob"], ...(lost === "withdrawn" && { [mr]: ["alice"] }) },
          };
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            {
              entry: shipped("release"),
              runId: `r-set-${lost}`,
              input: { mr: target, merge_only: true },
              host: Layer.provide(goGiven(given), releaseHost()),
            },
            (run) =>
              Effect.gen(function* () {
                const [, asked] = yield* until(
                  () => Effect.all([run.status, run.asked]),
                  ([status, asks]) =>
                    status.status === "complete" || status.status === "failed" || asks.length > 0,
                );
                expect(asked).toHaveLength(1);
                expect(asked[0]!.prompt).toContain("approved by bob");
                yield* run.answer("go-1", "Finish");
                yield* ended(run.status);
              }),
          );
          expect((yield* forge.model()).merges ?? []).toEqual([]);
          yield* bin.restore();
        }),
      ),
    );
  }

  for (const given of [{ answered: "board" }, { started: "board" }] as const) {
    scenario(
      `release: a human's Release at an unchanged head is the go (${"started" in given ? "a human took the offer" : "a human answered implement"}), so it merges and tags without asking it again`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, merged } = yield* releasable("gitlab");
            claimed.length = 0;
            const runId = `r-release-go-${"started" in given ? "offer" : "answer"}`;
            yield* rig.queueOutputs([PACKAGED, TAGGED]);
            const status = yield* driven(
              {
                entry: shipped("release"),
                runId,
                input: { mr: target },
                host: Layer.provide(goGiven(given), releaseHost()),
              },
              (run) => ended(run.status),
            );
            const model = yield* forge.model();
            yield* bin.restore();
            expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
            expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
            expect(yield* questions(runId)).toEqual([]);
            expect(yield* runLog(runId)).toContain(
              `go 1: the human's Release at ${pipe(head, Str.slice(0, 8))} is the go, so nobody was asked`,
            );
          }),
        ),
    );
  }

  scenario(
    "release: a human's Release is asked again once the head has moved since it was given",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, changed } = yield* releasable("gitlab");
          claimed.length = 0;
          const runId = "r-release-go-moved";
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          const pushed = Effect.gen(function* () {
            moved = yield* pushedBySomebody(head);
            yield* changed({ head: moved });
          }).pipe(Effect.orDie);
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: Layer.provide(goGiven({ answered: "board" }, pushed), releaseHost()),
            },
            (run) =>
              Effect.gen(function* () {
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
        }),
      ),
  );

  for (const retarget of [true, false]) {
    scenario(
      `release: a human's Release given while the pipeline ran is asked again once ${retarget ? "the target changes during assessment" : "an approver of it is gone"}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, changed, forge } = yield* releasable("gitlab", STILL_RUNNING);
            claimed.length = 0;
            const runId = "r-release-go-unapproved";
            yield* rig.queueOutputs([PACKAGED]);
            const swapped = changed({
              ...PIPELINE_PASSED,
              ...(retarget ? { targetBranch: "other" } : { approvers: ["bob"] }),
            }).pipe(Effect.orDie);
            const status = yield* driven(
              {
                entry: shipped("release"),
                runId,
                input: { mr: target },
                host: Layer.provide(goGiven({ answered: "board" }, swapped), releaseHost()),
              },
              (run) =>
                Effect.gen(function* () {
                  const seen = yield* until(
                    () =>
                      Effect.all({ asked: run.asked, status: run.status, model: forge.model() }),
                    ({ asked, status, model }) =>
                      asked.length > 0 || status.status === "failed" || !!model.merges?.length,
                  );
                  expect(seen.model.merges ?? []).toEqual([]);
                  expect(seen.asked[0]?.prompt).toContain(retarget ? "other" : "approved by bob");
                  yield* run.answer("go-1", "Finish");
                  return yield* ended(run.status);
                }),
            );
            yield* bin.restore();
            expect(outcomeText(status)).toBe(`${mr} was left open`);
          }),
        ),
    );
  }
  scenario(
    "release: a human's Release at the head it reviewed merges at that head without asking again",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* releasable("gitlab");
          claimed.length = 0;
          const runId = "r-release-at-head";
          yield* rig.queueOutputs([PACKAGED, TAGGED]);
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target, head },
              host: Layer.provide(goGiven({ started: "board" }), releaseHost()),
            },
            (run) => ended(run.status),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
          expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
          expect(yield* questions(runId)).toEqual([]);
        }),
      ),
  );

  scenario(
    "release: a human's Release at a head a push has since moved is refused before anything is asked, claimed or merged",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, changed } = yield* releasable("gitlab");
          claimed.length = 0;
          const runId = "r-release-at-old-head";
          const moved = yield* pushedBySomebody(head);
          yield* changed({ head: moved });
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target, head },
              host: Layer.provide(goGiven({ started: "board" }), releaseHost()),
            },
            (run) => ended(run.status),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} is at ${pipe(moved, Str.slice(0, 8))} now, not at ${pipe(head, Str.slice(0, 8))} as reviewed, so nothing was released`,
          );
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([]);
          expect(yield* questions(runId)).toEqual([]);
        }),
      ),
  );

  scenario("release: an agent's Release on implement is no human's go, so the go is asked", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin } = yield* releasable("gitlab");
        claimed.length = 0;
        const runId = "r-release-go-agent";
        yield* rig.queueOutputs([PACKAGED]);
        const status = yield* driven(
          {
            entry: shipped("release"),
            runId,
            input: { mr: target },
            host: Layer.provide(goGiven({ answered: "agent" }), releaseHost()),
          },
          (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
        );
        yield* bin.restore();
        expect(outcomeText(status)).toBe(`${mr} was left open`);
      }),
    ),
  );
}

scenario(
  "a refused checkout fails Stage and Release on their checkout step, before anything is assessed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { mr, target } = RELEASING.gitlab;
        const refused = "every slot of mk/run-x is held; free one of them and retry";
        for (const workflow of ["stage", "release"] as const) {
          const runId = `r-${workflow}-unchecked`;
          const result = yield* ran({
            entry: shipped(workflow),
            runId,
            input: { mr: target },
            host: refusingCheckout(refused),
          });
          expect(reasonOf(result)).toBe(`${mr} has no checkout to ${workflow} from: ${refused}`);
          const lines = yield* readStepLines(runDir(dir, runId));
          expect(Arr.flatMap(lines, (line) => (line.kind === "enter" ? [line.key] : []))).toEqual([
            "checkout",
          ]);
          expect(
            Option.getOrUndefined(Arr.findFirst(lines, (line) => line.kind === "fail")),
          ).toEqual(
            expect.objectContaining({
              key: "checkout",
              why: expect.stringContaining(refused),
            }),
          );
          const lane = yield* laneNow(runId, "failed");
          expect(lane.nodes[0]).toMatchObject({
            id: "checkout",
            state: "failed",
            declared: true,
            offPath: false,
          });
        }
      }),
    ),
);

for (const name of ["gitlab", "github"] as const) {
  const { mr, url, target } = RELEASING[name];

  scenario(
    `release on ${name}: an approved, green, mergeable package is asked go 1 once, merged at that head, tagged and read back under the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-release-${name}`;
          yield* rig.queueOutputs([PACKAGED, TAGGED]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(mr);
                expect(go.prompt).toContain(pipe(head, Str.slice(0, 8)));
                expect(go.prompt).toContain("alice");
                expect(optionsOf([go], "go-1")).toEqual(["Release", "Finish"]);
                expect(recommendedOf([go], "go-1")).toEqual({
                  recommended: "Release",
                  shortfall: null,
                });
                expect(claimed).toEqual([]);
                yield* run.answer("go-1", "Release");
                const end = yield* ended(run.status);
                expect(
                  Arr.filter(yield* run.asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
                ).toHaveLength(1);
                return end;
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present__) =>
                Arr.map(present__, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* clearance(runId, "tag")).toBe(
            `Cleared for this step: a release commit to ${url}'s default branch, where it makes one; pushing an annotated version tag to origin; creating its release there, where the package publishes from its tags; watching the tag's pipeline there, never playing a production job.`,
          );
          const other = new RegExp(`\\b${name === "gitlab" ? "gh" : "glab"}\\b`);
          for (const step of ["assess", "tag"]) {
            expect(yield* asked(runId, step)).not.toMatch(other);
          }
          expect(yield* asked(runId, "tag")).toContain(`merged commit is \`${merged}\``);
          yield* checkedOutThenAssessed(runId);
        }),
      ),
  );

  scenario(
    `release on ${name}: ship merge asks a Merge go, merges at the proved head under the claim, and tags and deploys nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-merge-${name}`;
          yield* rig.queueOutputs([
            { ...APP_ASSESSED, stage_jobs: { merge_request: ["deploy-stage"], tag: [] } },
          ]);
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target, ship: "merge" },
              host: releaseHost(),
            },
            (run) =>
              Effect.gen(function* () {
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toStartWith(`Merge ${mr} at ${pipe(head, Str.slice(0, 8))}`);
                expect(go.prompt).toContain("nothing is tagged or deployed");
                expect(optionsOf([go], "go-1")).toEqual(["Merge", "Finish"]);
                expect(claimed).toEqual([]);
                yield* run.answer("go-1", "Merge");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} merged at ${merged}`);
          expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* wasAsked(runId, "tag")).toBe(false);
        }),
      ),
  );

  scenario(
    `release on ${name}: ship merge is refused with a set's own inputs or several merge requests, before anything is read`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* releasable(name);
          claimed.length = 0;
          const refusable: ReadonlyArray<Record<string, Schema.Json>> = [
            { mr: target, ship: "merge", merge_only: true },
            { mr: target, ship: "merge", together: [target] },
            { mr: `${target} ${pipe(target, Str.replace(/30$/, "31"))}`, ship: "merge" },
          ];
          for (const [at, input] of refusable.entries()) {
            const result = yield* ran({
              entry: shipped("release"),
              runId: `r-merge-refused-${name}-${at}`,
              input,
              host: releaseHost(),
            });
            expect(reasonOf(result)).toBe(
              "Merge takes one merge request, and a release set's own inputs are the set's to give",
            );
          }
          yield* bin.restore();
          expect(yield* prompts()).toHaveLength(0);
          expect(claimed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: Finish leaves the merge request open, with no claim and no merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-finish-${name}`;
          yield* rig.queueOutputs([PACKAGED]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(model.mrs[0]?.state).toBe("open");
          expect(claimed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a go answered after the head moved is asked again on the new head`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, changed } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-moved-${name}`;
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved });
                yield* run.answer("go-1", "Release");
                const again = yield* goAsked(run.asked, "go-2");
                expect(again.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          const log = yield* runLog(runId);
          expect(log).toContain(`go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}`);
          expect(log).toContain(`moved the checkout from ${head} to ${moved}`);
        }),
      ),
  );

  scenario(
    `release on ${name}: a head somebody else pushed during the wait is fast-forwarded and proved by the checks before go 1`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const running = [{ name: "build", state: "running" }] as const;
          const { bin, head, reviewed, changed } = yield* releasable(name, { checks: running });
          const runId = `r-pushed-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                expect(
                  yield* until(
                    () => awaitingOn(runId),
                    (on) => on !== "",
                  ),
                ).toBe(`CI on ${mrLabel(mr)}`);
                expect(yield* parkedWhy(runId)).toBe("");
                moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved, checks: [{ name: "build", state: "passed" }] });
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(yield* revParse("HEAD", reviewed)).toBe(moved);
          const proved = Arr.map(
            yield* readVerifications(evidenceDir(dir, runId)),
            (one) => one.end.head_sha,
          );
          expect(proved).toEqual([head, moved]);
          expect(yield* runLog(runId)).toContain(`moved the checkout from ${head} to ${moved}`);
        }),
      ),
  );

  scenario(
    `release on ${name}: a merge request rebased on the forge before the Release starts takes its checkout to the new head and asks its go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, reviewed, changed } = yield* releasable(name);
          const rebased = yield* rebasedBySomebody(head);
          yield* changed({ head: rebased });
          const runId = `r-rebased-before-${name}`;
          const healed = healStarted(runId);
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(rebased, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(yield* revParse("HEAD", reviewed)).toBe(rebased);
          expect(yield* parkedCause(runId)).toBe("");
          expect(yield* healed).toEqual([]);
          expect(yield* runLog(runId)).toContain(
            `moved the checkout from ${head} to ${rebased}, which origin's feature no longer carries`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a merge request rebased on the forge during the review wait proves the new head and asks its go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, reviewed, changed } = yield* releasable(name, UNAPPROVED[name]);
          const runId = `r-rebased-wait-${name}`;
          let rebased = "";
          const healed = healStarted(runId);
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.includes("approval")),
                );
                rebased = yield* rebasedBySomebody(head);
                yield* changed({ head: rebased });
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes(`moved the checkout from ${head} to ${rebased}`)),
                );
                yield* changed({ head: rebased, ...approvedBy(name, "alice") });
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(rebased, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(yield* revParse("HEAD", reviewed)).toBe(rebased);
          expect(yield* parkedCause(runId)).toBe("");
          expect(yield* healed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a checkout holding a commit the forge never had parks branch-force-pushed, naming it, with no Heal`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name);
          yield* exec(["git", "commit", "-qm", "a local fix", "--allow-empty"], { cwd: reviewed });
          const local = yield* revParse("HEAD", reviewed);
          const rebased = yield* rebasedBySomebody(head);
          yield* changed({ head: rebased });
          const runId = `r-rebased-unpushed-${name}`;
          const healed = healStarted(runId);
          yield* rig.queueOutputs([PACKAGED]);
          const why = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            () =>
              until(
                () => parkedWhy(runId),
                (said) => said !== "",
              ),
          );
          yield* bin.restore();
          expect(yield* parkedCause(runId)).toBe("branch-force-pushed");
          expect(why).toContain(pipe(local, Str.slice(0, 8)));
          expect(yield* healed).toEqual([]);
          expect(yield* revParse("HEAD", reviewed)).toBe(local);
          expect(yield* wasAsked(runId, "tag")).toBe(false);
          expect((yield* forge.model()).merges ?? []).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: an agent of the Run still working in the checkout is waited for, and Prove reads it only after the turn ends`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { bin, reviewed, changed } = yield* releasable(name);
          const runId = `r-midturn-${name}`;
          const healed = healStarted(runId);
          const core = yield* rig.startCore();
          const paneId = yield* rig.addAgent("helper", reviewed, { run: runId });
          yield* registerAgent(scopeFor(reviewed), {
            role: "implementer",
            agent: "helper",
            paneId,
            workspaceId: null,
            runId,
            workflow: "release",
            at: yield* nowIso,
            incarnation: { terminalId: paneId, agentSession: null, backend: "core" },
          }).pipe(Effect.provide(recordsAt(dir)), Effect.orDie);
          yield* core.report("helper", "working");
          yield* fs.writeFileString(`${reviewed}/half-written.txt`, "mid-turn").pipe(Effect.orDie);
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes("to stop working in")),
                );
                expect(yield* parkedWhy(runId)).toBe("");
                expect(yield* wasAsked(runId, "go-1")).toBe(false);
                yield* exec(["git", "add", "half-written.txt"], { cwd: reviewed });
                yield* exec(["git", "commit", "-qm", "the mid-turn fix"], { cwd: reviewed });
                yield* exec(["git", "push", "-q", "origin", "HEAD:refs/heads/feature"], {
                  cwd: reviewed,
                });
                const fixed = yield* revParse("HEAD", reviewed);
                yield* changed({ head: fixed });
                yield* core.report("helper", "idle");
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(yield* parkedCause(runId)).toBe("");
          expect(yield* healed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a dirty Collie checkout its one commit-and-push round cannot settle parks checkout-dirty-collie, with no Heal`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { bin, reviewed } = yield* releasable(name);
          yield* exec(["git", "worktree", "remove", "--force", reviewed], { cwd: rig.projectDir });
          const owned = `${rig.root}/.collie/worktrees/project/feature`;
          const runId = `r-dirty-parks-${name}`;
          const healed = healStarted(runId);
          yield* rig.queueOutputs([PACKAGED, "committed and pushed nothing"]);
          const why = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: releaseHost(
                {},
                undefined,
                Infinity,
                undefined,
                fs.writeFileString(`${owned}/notes.txt`, "work in progress\n"),
              ),
            },
            () =>
              until(
                () => parkedWhy(runId),
                (said) => said !== "",
              ),
          );
          yield* bin.restore();
          expect(yield* parkedCause(runId)).toBe("checkout-dirty-collie");
          expect(why).toContain("notes.txt");
          expect(yield* asked(runId, "conflict-0.fast-forward.commit")).toContain(
            "never a force push, and never a reset or a discard",
          );
          expect(yield* healed).toEqual([]);
          expect(yield* fs.readFileString(`${owned}/notes.txt`)).toBe("work in progress\n");
        }),
      ),
  );

  scenario(
    `release on ${name}: a wait that outlives the collect budget hands the checkout to its one commit-and-push round, then parks`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { bin, reviewed } = yield* releasable(name);
          yield* exec(["git", "worktree", "remove", "--force", reviewed], { cwd: rig.projectDir });
          const owned = `${rig.root}/.collie/worktrees/project/feature`;
          const runId = `r-bound-${name}`;
          const healed = healStarted(runId);
          const core = yield* rig.startCore();
          hostOver = { collectMs: 300 };
          yield* rig.queueOutputs([PACKAGED, "committed and pushed nothing"]);
          const why = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: releaseHost(
                {},
                undefined,
                Infinity,
                undefined,
                workingIn(owned, runId, core, true),
              ),
            },
            () =>
              Effect.gen(function* () {
                yield* until(
                  () => wasAsked(runId, "conflict-0.fast-forward.commit"),
                  (asked) => asked,
                );
                yield* core.report("helper", "idle");
                return yield* until(
                  () => parkedWhy(runId),
                  (said) => said !== "",
                );
              }),
          );
          yield* bin.restore();
          expect(yield* parkedCause(runId)).toBe("checkout-dirty-collie");
          expect(why).toContain("notes.txt");
          expect(yield* wasAsked(runId, "conflict-0.fast-forward.commit")).toBe(true);
          expect(yield* fs.readFileString(`${owned}/notes.txt`)).toBe("work in progress\n");
          expect(yield* healed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a stop sent while it waits for its agent ends the wait at once and starts no commit-and-push round`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, reviewed } = yield* releasable(name);
          yield* exec(["git", "worktree", "remove", "--force", reviewed], { cwd: rig.projectDir });
          const owned = `${rig.root}/.collie/worktrees/project/feature`;
          const runId = `r-stopped-wait-${name}`;
          const core = yield* rig.startCore();
          hostOver = { collectMs: 600_000 };
          yield* rig.queueOutputs([PACKAGED, "committed and pushed nothing"]);
          const running = yield* Effect.forkChild(
            driven(
              {
                entry: shipped("release"),
                runId,
                input: { mr: target },
                host: releaseHost(
                  {},
                  undefined,
                  Infinity,
                  undefined,
                  workingIn(owned, runId, core, true),
                ),
              },
              (run) =>
                until(
                  () => run.status,
                  (status) => status.status !== "pending" && status.status !== "suspended",
                ),
            ),
          );
          yield* until(
            () => runLog(runId),
            (log) => pipe(log, Str.includes("to stop working in")),
          );
          yield* setControl(STOP, runId);
          const status = yield* Fiber.join(running);
          yield* bin.restore();
          expect(["ended", "failed"]).toContain(status.status);
          expect(yield* wasAsked(runId, "conflict-0.fast-forward.commit")).toBe(false);
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI during Review wait reaches its fixer despite green local Checks`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "running" }],
          });
          const runId = `r-red-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([PACKAGED, ciRepair(forge, yield* forge.model(), reviewed)]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => on !== "",
                );
                expect(yield* wasAsked(runId, "fix-1")).toBe(false);
                yield* changed({
                  checks: [{ name: "build", state: "failed" }],
                  checksUrl: PIPELINE_OF[name],
                });
                const started = yield* until(
                  () =>
                    Effect.all({
                      fixing: wasAsked(runId, "fix-1"),
                      why: parkedWhy(runId),
                      status: run.status,
                    }),
                  ({ fixing, why, status }) => fixing || why !== "" || status.status === "failed",
                );
                expect(started).toMatchObject({ fixing: true, why: "" });
                yield* until(
                  () => Effect.all({ model: forge.model(), on: awaitingOn(runId) }),
                  ({ model, on }) => model.mrs[0]?.head !== head && on !== "",
                );
                expect(yield* run.asked).toEqual([]);
                const repaired = (yield* forge.model()).mrs[0]!.head!;
                expect(yield* revParse("HEAD", reviewed)).toBe(repaired);
                yield* changed({ checks: [{ name: "build", state: "passed" }] });
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(repaired, Str.slice(0, 8)));
                const proof = yield* readVerifications(evidenceDir(dir, runId));
                expect(Arr.map(proof, (one) => one.end.head_sha)).toContain(repaired);
                expect(Arr.every(proof, (one) => one.result === "pass")).toBe(true);
                const finding = yield* asked(runId, "fix-1");
                expect(finding).toContain(head);
                expect(finding).toContain(name === "gitlab" ? "pipeline" : "build");
                expect(finding).toContain(PIPELINE_OF[name]);
                expect(yield* parkedWhy(runId)).toBe("");
                expect(yield* awaitingOn(runId)).toBe("");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect((yield* forge.model()).merges ?? []).toEqual([]);
          expect((yield* forge.model()).tags ?? []).toEqual([]);
        }),
      ),
  );

  for (const advances of [false, true]) {
    scenario(
      `release on ${name}: failed CI ${advances ? "exhausts four advancing repairs across Review wait" : "parks when its fixer claims success without remote progress"} despite green local Checks`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
              checks: [{ name: "build", state: "failed" }],
              checksUrl: PIPELINE_OF[name],
            });
            const runId = `r-ci-bound-${name}`;
            yield* checkedBy(runId, "unit");
            const repair = advances
              ? ciRepair(forge, yield* forge.model(), reviewed, "failed")
              : { verdict: "clean", fixed: [{ title: "claimed CI repaired" }] };
            yield* rig.queueOutputs([PACKAGED, ...Arr.replicate(repair, advances ? 4 : 1)]);
            const stopped = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  const stopped = yield* until(
                    () => Effect.all({ why: parkedWhy(runId), status: run.status }),
                    ({ why, status }) => why !== "" || status.status === "failed",
                  );
                  expect(stopped.status.status).not.toBe("failed");
                  expect(yield* wasAsked(runId, advances ? "fix-4" : "fix-1")).toBe(true);
                  expect(yield* wasAsked(runId, advances ? "fix-5" : "fix-2")).toBe(false);
                  expect(yield* run.asked).toEqual([]);
                  expect(stopped.why).toContain(
                    pipe((yield* forge.model()).mrs[0]!.head!, Str.slice(0, 8)),
                  );
                  expect(
                    Arr.map(
                      yield* readVerifications(evidenceDir(dir, runId)),
                      (one) => one.end.head_sha,
                    ),
                  ).toHaveLength(advances ? 5 : 1);
                  yield* until(
                    () => run.status,
                    (status) => status.status === "suspended",
                  );
                  const repaired = advances
                    ? yield* pushedBySomebody((yield* forge.model()).mrs[0]!.head!)
                    : head;
                  yield* changed({ head: repaired, checks: [{ name: "build", state: "passed" }] });
                  yield* run.resume;
                  const go = yield* goAsked(run.asked, "go-1");
                  expect(go.prompt).toContain(pipe(repaired, Str.slice(0, 8)));
                  expect(yield* wasAsked(runId, advances ? "fix-5" : "fix-2")).toBe(false);
                  yield* run.answer("go-1", "Finish");
                  expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
                  return stopped;
                }),
            );
            yield* bin.restore();
            const current = (yield* forge.model()).mrs[0]!.head!;
            expect(stopped.why).toContain("failed");
            expect(stopped.why).toContain(PIPELINE_OF[name]);
            expect(stopped.why).toContain(
              advances ? "4 CI repair rounds" : "remote head did not advance",
            );
            const proofs = yield* readVerifications(evidenceDir(dir, runId));
            expect(proofs.length).toBe(advances ? 6 : 1);
            expect(Arr.every(proofs, (one) => one.result === "pass")).toBe(true);
            expect(Arr.dedupe(Arr.map(proofs, (one) => one.end.head_sha)).length).toBe(
              advances ? 6 : 1,
            );
            if (advances) {
              expect(current).not.toBe(head);
            }
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: failed CI whose fixer cannot move the head parks as ci-failed, cleared by a new head without a Heal`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "failed" }],
            checksUrl: PIPELINE_OF[name],
          });
          const runId = `r-ci-recheck-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", fixed: [{ title: "claimed CI repaired" }] },
          ]);
          const healed = Effect.map(readMetrics(evidenceDir(dir, runId)), (lines) =>
            Arr.filter(lines, (line) => line.action === "healed"),
          );
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.status,
                  (status) => status.status === "suspended" || status.status === "failed",
                );
                expect(yield* parkedCause(runId)).toBe("ci-failed");
                expect(yield* healed).toEqual([]);
                const recheck = parkRecheck(runId, mr, reviewed);
                expect(yield* recheck).toMatchObject({ cleared: false, error: false });
                const moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved, checks: [{ name: "build", state: "passed" }] });
                expect(yield* recheck).toMatchObject({ cleared: true, error: false });
                yield* run.resume;
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                expect(yield* wasAsked(runId, "fix-2")).toBe(false);
                expect(yield* healed).toEqual([]);
                yield* run.answer("go-1", "Finish");
                expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
              }),
          );
          yield* bin.restore();
          expect((yield* forge.model()).merges ?? []).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI whose last allowed repair cannot move the head parks as release-failed for a Heal`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "failed" }],
            checksUrl: PIPELINE_OF[name],
          });
          const runId = `r-ci-spent-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([
            PACKAGED,
            ...Arr.replicate(ciRepair(forge, yield* forge.model(), reviewed, "failed"), 3),
            { verdict: "clean", fixed: [{ title: "claimed CI repaired" }] },
          ]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => run.status,
                  (status) => status.status === "suspended" || status.status === "failed",
                );
                expect(yield* wasAsked(runId, "fix-4")).toBe(true);
                expect(yield* wasAsked(runId, "fix-5")).toBe(false);
                expect(yield* parkedWhy(runId)).toContain(
                  "remote head did not advance after fix-4",
                );
                expect(yield* parkedCause(runId)).toBe("release-failed");
                const repaired = yield* pushedBySomebody((yield* forge.model()).mrs[0]!.head!);
                yield* changed({ head: repaired, checks: [{ name: "build", state: "passed" }] });
                yield* run.resume;
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: a moved head with failed CI is adopted and proved before its CI fixer`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "running" }],
          });
          const runId = `r-ci-moved-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([PACKAGED, ciRepair(forge, yield* forge.model(), reviewed)]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => on !== "",
                );
                const moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved, checks: [{ name: "build", state: "failed" }] });
                yield* until(
                  () => Effect.all({ model: forge.model(), on: awaitingOn(runId) }),
                  ({ model, on }) =>
                    model.mrs[0]?.head !== head && model.mrs[0]?.head !== moved && on !== "",
                );
                const proofs = yield* readVerifications(evidenceDir(dir, runId));
                expect(Arr.map(proofs, (one) => one.end.head_sha)).toEqual([
                  head,
                  moved,
                  (yield* forge.model()).mrs[0]!.head!,
                ]);
                expect(yield* asked(runId, "fix-1")).toContain(moved);
                yield* changed(PIPELINE_PASSED);
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: a head moved during failed CI handback is proved before its CI fixer`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "failed" }],
          });
          const moved = yield* pushedBySomebody(head);
          const runId = `r-ci-handback-moved-${name}`;
          yield* checkedBy(runId, "unit");
          const handback = Layer.effect(Host)(
            Effect.gen(function* () {
              const host = yield* Host;
              const services = yield* Effect.context<PlatformServices | ForgeHttp>();
              let first = true;
              return Host.of({
                ...host,
                awaitReview: (asked) =>
                  host.awaitReview(asked).pipe(
                    Effect.tap((standing) => {
                      if (!first || standing._tag !== "FailedCi") {
                        return Effect.void;
                      }
                      first = false;
                      return changed({ head: moved }).pipe(
                        Effect.orDie,
                        Effect.provideContext(services),
                      );
                    }),
                  ),
              });
            }),
          ).pipe(Layer.provide(releaseHost()));
          yield* rig.queueOutputs([PACKAGED, ciRepair(forge, yield* forge.model(), reviewed)]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: handback },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => Effect.all({ model: forge.model(), on: awaitingOn(runId) }),
                  ({ model, on }) =>
                    model.mrs[0]?.head !== head &&
                    model.mrs[0]?.head !== moved &&
                    model.mrs[0]?.head !== "REPAIRED_HEAD" &&
                    on !== "",
                );
                expect(
                  Arr.map(
                    yield* readVerifications(evidenceDir(dir, runId)),
                    (one) => one.end.head_sha,
                  ),
                ).toEqual([head, moved, (yield* forge.model()).mrs[0]!.head!]);
                expect(yield* asked(runId, "fix-1")).toContain(moved);
                yield* changed(PIPELINE_PASSED);
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  for (const ciCheck of [false, true]) {
    scenario(
      `release on ${name}: failed CI already present ${ciCheck ? "is repaired without approval and its CI-backed Check proves the new head" : "is repaired with no local Checks"}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const wall = yield* Clock.Clock;
            const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
              checks: [{ name: "build", state: "failed" }],
              ...(ciCheck && { ...UNAPPROVED[name], jobs: [{ name: "test", state: "passed" }] }),
            });
            const runId = `r-ci-entry-${name}`;
            if (ciCheck) {
              yield* ownCheck(runId);
            }
            yield* rig.queueOutputs([
              PACKAGED,
              ciRepair(
                forge,
                yield* forge.model(),
                reviewed,
                "running",
                ciCheck ? [{ name: "test", state: "running" }] : undefined,
              ),
            ]);
            yield* fastForward(
              driven(
                { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
                (run) =>
                  Effect.gen(function* () {
                    yield* until(
                      () =>
                        Effect.all({
                          model: forge.model(),
                          fixing: wasAsked(runId, "fix-1"),
                          why: parkedWhy(runId),
                        }),
                      ({ model, fixing, why }) =>
                        (fixing &&
                          model.mrs[0]?.head !== head &&
                          model.mrs[0]?.head !== "REPAIRED_HEAD") ||
                        why !== "",
                    );
                    expect(yield* wasAsked(runId, "fix-1")).toBe(true);
                    const repaired = (yield* forge.model()).mrs[0]!.head!;
                    if (ciCheck) {
                      yield* until(
                        () => runLog(runId),
                        (log) => Str.includes(`waiting on job test for check on ${repaired}`)(log),
                      );
                    } else {
                      yield* until(
                        () => awaitingOn(runId),
                        (on) => on !== "",
                      );
                    }
                    expect(repaired).not.toBe(head);
                    expect(yield* run.asked).toEqual([]);
                    if (ciCheck) {
                      expect(
                        Arr.map(yield* ciRecords(runId), (one) => one.end.head_sha),
                      ).not.toContain(repaired);
                    }
                    yield* changed({
                      checks: [{ name: "build", state: "passed" }],
                      jobs: [{ name: "test", state: "passed" }],
                      ...approvedBy(name, "alice"),
                    });
                    const go = yield* goAsked(run.asked, "go-1");
                    expect(go.prompt).toContain(pipe(repaired, Str.slice(0, 8)));
                    if (ciCheck) {
                      expect(Arr.map(yield* ciRecords(runId), (one) => one.end.head_sha)).toEqual([
                        head,
                        repaired,
                      ]);
                    }
                    yield* run.answer("go-1", "Finish");
                    expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
                  }).pipe(Effect.provideService(Clock.Clock, wall)),
              ),
            );
            yield* bin.restore();
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: a failed CI-backed Check and Review wait share four repair rounds`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, reviewed } = yield* releasable(name, {
            checks: [{ name: "build", state: "failed" }],
            jobs: [{ name: "test", state: "failed", retried: "failed" }],
            checksUrl: PIPELINE_OF[name],
          });
          const runId = `r-ci-proof-bound-${name}`;
          yield* ownCheck(runId);
          const repair = ciRepair(forge, yield* forge.model(), reviewed, "failed", [
            { name: "test", state: "passed" },
          ]);
          yield* rig.queueOutputs([PACKAGED, ...Arr.replicate(repair, 5)]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const stopped = yield* until(
                  () => Effect.all({ why: parkedWhy(runId), status: run.status }),
                  ({ why, status }) => why !== "" || status.status === "failed",
                );
                expect(stopped.status.status).not.toBe("failed");
                expect(stopped.why).toContain("4 CI repair rounds");
                expect(yield* wasAsked(runId, "fix-4")).toBe(true);
                expect(yield* wasAsked(runId, "fix-5")).toBe(false);
                expect(yield* run.asked).toEqual([]);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI the target branch shares test by test parks target-red, naming the target, with no fix round and no Heal`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const shared = failingIn("a shared thing works");
          const { bin, forge, head, merged, changed } = yield* releasable(name, {
            checks: [{ name: "test", state: "failed" }],
            jobs: [{ name: "test", state: "failed", retried: "failed", trace: shared }],
          });
          yield* changed(targetTest(merged, "failed", "a shared thing works", "another"));
          const runId = `r-target-red-${name}`;
          yield* ownCheck(runId);
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const stopped = yield* until(
                  () => Effect.all({ why: parkedWhy(runId), status: run.status }),
                  ({ why, status }) => why !== "" || status.status === "failed",
                );
                expect(stopped.status.status).not.toBe("failed");
                expect(yield* parkedCause(runId)).toBe("target-red");
                expect(stopped.why).toContain("main");
                expect(stopped.why).toContain(pipe(merged, Str.slice(0, 8)));
                expect(stopped.why).toContain(pipe(head, Str.slice(0, 8)));
                expect(stopped.why).toContain(TARGET_JOB[name]);
                expect(stopped.why).not.toContain("Repair it");
                expect(yield* wasAsked(runId, "fix-1")).toBe(false);
                expect(yield* recoveriesHealed(runId)).toEqual([]);
              }),
          );
          yield* bin.restore();
          expect((yield* forge.model()).merges ?? []).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI during Review wait that the target branch shares parks target-red with no repair round`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, merged, changed } = yield* releasable(name, {
            checks: [{ name: "build", state: "running" }],
            jobs: [{ name: "test", state: "passed" }],
          });
          const runId = `r-target-red-wait-${name}`;
          yield* ownCheck(runId);
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => on !== "",
                );
                const shared = failingIn("a shared thing works");
                yield* changed({
                  checks: [{ name: "test", state: "failed" }],
                  checksUrl: PIPELINE_OF[name],
                  jobs: [{ name: "test", state: "failed", trace: shared }],
                  ...targetTest(merged, "failed", "a shared thing works"),
                });
                const stopped = yield* until(
                  () =>
                    Effect.all({
                      why: parkedWhy(runId),
                      fixing: wasAsked(runId, "fix-1"),
                      status: run.status,
                    }),
                  ({ why, fixing, status }) => why !== "" || fixing || status.status === "failed",
                );
                expect(stopped.fixing).toBe(false);
                expect(yield* parkedCause(runId)).toBe("target-red");
                expect(stopped.why).toContain(TARGET_JOB[name]);
                expect(yield* recoveriesHealed(runId)).toEqual([]);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI the target branch shared resumes by taking the green target before CI is read, then keeps all four repair rounds`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const shared = failingIn("a shared thing works");
          const { bin, forge, head, merged, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "test", state: "failed" }],
            jobs: [{ name: "test", state: "failed", retried: "failed", trace: shared }],
          });
          yield* changed(targetTest(merged, "failed", "a shared thing works"));
          const runId = `r-target-red-resume-${name}`;
          yield* ownCheck(runId);
          const own = failingIn("this branch's thing works");
          const later = { ...(yield* forge.model()) };
          const repair = ciRepair(forge, later, reviewed, "failed", [
            { name: "test", state: "passed" },
          ]);
          yield* rig.queueOutputs([
            PACKAGED,
            targetTaken(forge, later, reviewed, {
              checks: [{ name: "build", state: "failed" }],
              jobs: [{ name: "test", state: "failed", retried: "failed", trace: own }],
              ...targetTest(merged, "passed"),
            }),
            ...Arr.replicate(repair, 5),
          ]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => parkedCause(runId),
                  (cause) => cause === "target-red",
                );
                yield* until(
                  () => run.status,
                  (status) => status.status === "suspended",
                );
                yield* changed(targetTest(merged, "passed"));
                yield* run.resume;
                const stopped = yield* until(
                  () => Effect.all({ why: parkedWhy(runId), status: run.status }),
                  ({ why, status }) =>
                    (why !== "" && !Str.includes("main")(why)) || status.status === "failed",
                );
                expect(stopped.status.status).not.toBe("failed");
                const taking = yield* asked(runId, "fix-1");
                expect(taking).toContain("Take the green target branch");
                expect(taking).not.toContain("CI failed");
                expect(taking).not.toContain("unproved");
                expect(yield* runLog(runId)).not.toContain(`retried job test for check on ${head}`);
                const proved = Arr.map(yield* ciRecords(runId), (one) => one.end.head_sha);
                expect(proved).not.toContain(head);
                expect(stopped.why).toContain("4 CI repair rounds");
                expect(yield* wasAsked(runId, "fix-5")).toBe(true);
                expect(yield* wasAsked(runId, "fix-6")).toBe(false);
                const taken = Str.trim(
                  (yield* exec(["git", "log", "--merges", "-1", "--format=%H", `${head}..HEAD`], {
                    cwd: reviewed,
                  })).stdout,
                );
                expect(yield* revParse(`${taken}^2`, reviewed)).toBe(merged);
                expect(yield* asked(runId, "fix-2")).toContain(pipe(taken, Str.slice(0, 12)));
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: failed CI the target branch shares only in part reaches its fixer, naming the target's tests`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged, reviewed, changed } = yield* releasable(name, {
            checks: [{ name: "test", state: "failed" }],
            jobs: [
              {
                name: "test",
                state: "failed",
                retried: "failed",
                trace: failingIn("a shared thing works", "this branch's thing works"),
              },
            ],
          });
          yield* changed(targetTest(merged, "failed", "a shared thing works"));
          const runId = `r-target-red-part-${name}`;
          yield* ownCheck(runId);
          yield* rig.queueOutputs([
            PACKAGED,
            ciRepair(forge, yield* forge.model(), reviewed, "running", [
              { name: "test", state: "passed" },
            ]),
          ]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => Effect.all({ on: awaitingOn(runId), why: parkedWhy(runId) }),
                  ({ on, why }) => on !== "" || why !== "",
                );
                expect(yield* parkedWhy(runId)).toBe("");
                const finding = yield* asked(runId, "fix-1");
                expect(finding).toContain(
                  `"a shared thing works" also fails on main at ${pipe(merged, Str.slice(0, 12))}`,
                );
                yield* changed({ checks: [{ name: "build", state: "passed" }] });
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
              }),
          );
          yield* bin.restore();
        }),
      ),
  );

  for (const control of [HOLD, STOP]) {
    scenario(
      `release on ${name}: a ${control} during failed CI handback prevents its fixer and release`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge } = yield* releasable(name, {
              checks: [{ name: "build", state: "failed" }],
            });
            const runId = `r-ci-${control}-${name}`;
            const controlled = Layer.effect(Host)(
              Effect.gen(function* () {
                const host = yield* Host;
                return Host.of({
                  ...host,
                  awaitReview: (asked) =>
                    host
                      .awaitReview(asked)
                      .pipe(
                        Effect.tap((standing) =>
                          standing._tag === "FailedCi" ? setControl(control, runId) : Effect.void,
                        ),
                      ),
                });
              }),
            ).pipe(Layer.provide(releaseHost()));
            yield* rig.queueOutputs([PACKAGED]);
            const status = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: controlled },
              (run) =>
                until(
                  () => run.status,
                  (status) => status.status !== "pending",
                ),
            );
            yield* bin.restore();
            expect(status.status).toBe("suspended");
            expect(yield* wasAsked(runId, "fix-1")).toBe(false);
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  for (const conflicting of [false, true]) {
    scenario(
      `release on ${name}: a force-pushed head parks the Run rather than drop an unpublished commit, naming why, with nothing reset${conflicting ? " during a target conflict" : ""}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const running = [{ name: "build", state: "running" }] as const;
            const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
              checks: running,
            });
            const runId = `r-forced-${name}`;
            let local = "";
            yield* rig.queueOutputs([PACKAGED]);
            const why = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  yield* until(
                    () => awaitingOn(runId),
                    (why) => why !== "",
                  );
                  yield* exec(["git", "commit", "-qm", "only here", "--allow-empty"], {
                    cwd: reviewed,
                  });
                  local = yield* revParse("HEAD", reviewed);
                  const forced = yield* pushedBySomebody(`${head}~1`, true);
                  yield* changed({
                    head: forced,
                    checks: [{ name: "build", state: "passed" }],
                    mergeable: conflicting ? "conflict" : "yes",
                  });
                  yield* until(
                    () => run.status,
                    (got) => got.status === "suspended",
                  );
                  return yield* until(
                    () => parkedWhy(runId),
                    (why) => pipe(why, Str.includes("never carried")),
                  );
                }),
            );
            yield* bin.restore();
            expect(why).toContain("holds commits origin's feature never carried");
            expect(why).toContain("only here");
            expect(why).toContain(`Repair it, then resume ${runId}.`);
            expect(yield* revParse("HEAD", reviewed)).toBe(local);
            expect(
              Str.trim(
                (yield* exec(["git", "branch", "--show-current"], { cwd: reviewed })).stdout,
              ),
            ).toBe("feature");
            expect(
              Str.trim((yield* exec(["git", "status", "--porcelain"], { cwd: reviewed })).stdout),
            ).toBe("");
            expect(yield* wasAsked(runId, "fix-1")).toBe(false);
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: an auto-merging, closed or hand-merged merge request fails at the start`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable(name);
          claimed.length = 0;
          const started = (runId: string, over: Partial<FakeMr>) =>
            Effect.gen(function* () {
              yield* changed(over);
              return reasonOf(
                yield* ran({
                  entry: shipped("release"),
                  runId,
                  input: { mr: target },
                  host: releaseHost(),
                }),
              );
            });
          expect(yield* started(`r-auto-${name}`, { autoMerge: true })).toBe(
            `${mr} is set to merge itself once green, so this Run leaves it to do that`,
          );
          expect(yield* started(`r-closed-${name}`, { autoMerge: false, state: "closed" })).toBe(
            `${mr} is closed, so nothing was released`,
          );
          expect(
            yield* started(`r-hand-${name}`, {
              state: "merged",
              mergedBy: "alice",
              mergedAt: "2026-10-20T11:00:00Z",
            }),
          ).toBe(`${mr} was merged outside a Release Run: no Run on this host landed it`);
          yield* bin.restore();
          expect(yield* prompts()).toEqual([]);
          expect(claimed).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a merge by hand between the go and Collie's merge fails as merged outside this Run, and gives the claim back`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, changed } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-raced-${name}`;
          yield* rig.queueOutputs([PACKAGED]);
          const byHand = changed({
            state: "merged",
            mergedBy: "alice",
            mergedAt: "2026-10-20T12:30:00Z",
          });
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: releaseHost({}, byHand),
            },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was merged outside this Run by alice, so nothing was tagged`,
          );
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a target conflict after release go returns its claim, uses its own fixer, and asks a fresh go for the repaired head`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, {
            jobs: [{ name: "test", state: "passed" }],
          });
          claimed.length = 0;
          const runId = `r-overtaken-${name}`;
          yield* ownCheck(runId);
          yield* rig.queueOutputs([
            PACKAGED,
            conflictRepair(forge, yield* forge.model(), reviewed),
          ]);
          const { taken, status } = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: Layer.provide(mergingAfter(changed({ mergeable: "conflict" })), releaseHost()),
            },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                const started = yield* until(
                  () =>
                    Effect.all({
                      fixing: wasAsked(runId, "fix-1"),
                      why: parkedWhy(runId),
                      status: run.status,
                    }),
                  ({ fixing, why, status }) => fixing || why !== "" || status.status === "failed",
                );
                expect(started).toMatchObject({ fixing: true, why: "" });
                expect(yield* runLog(runId)).toContain(
                  `go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}: ${CONFLICTS}`,
                );
                expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
                const go = yield* goAsked(run.asked, "go-2");
                const taken = yield* revParse("HEAD", reviewed);
                expect(go.prompt).toContain(pipe(taken, Str.slice(0, 8)));
                expect((yield* forge.model()).merges ?? []).toEqual([]);
                expect((yield* forge.model()).tags ?? []).toEqual([]);
                yield* run.answer("go-2", "Finish");
                return { taken, status: yield* ended(run.status) };
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* revParse("HEAD", reviewed)).toBe(taken);
          expect(Arr.map(yield* ciRecords(runId), (one) => one.end.head_sha)).toContain(taken);
        }),
      ),
  );

  for (const branch of ["main", "stable/1"]) {
    scenario(
      `release on ${name}: a confirmed target conflict goes to its own fixer and proves the repaired head before asking release go${branch === "main" ? "" : " on a nondefault target"}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, merged, reviewed, changed } = yield* releasable(
              name,
              {
                mergeable: "conflict",
                targetBranch: branch,
                checks: [{ name: "build", state: "failed" }],
                jobs: [{ name: "static", state: "passed" }],
              },
              false,
            );
            const runId = `r-conflicting-${name}`;
            yield* ownCheck(runId);
            const fs = yield* FileSystem.FileSystem;
            yield* fs.writeFileString(`${reviewed}/source.txt`, "source work\n");
            yield* exec(["git", "add", "source.txt"], { cwd: reviewed });
            yield* exec(["git", "commit", "-qm", "source work"], { cwd: reviewed });
            yield* exec(["git", "push", "-q", "origin", "feature"], { cwd: reviewed });
            const head = yield* revParse("HEAD", reviewed);
            yield* changed({ head });
            yield* exec(["git", "merge", "--ff-only", "--quiet", merged], { cwd: rig.projectDir });
            yield* fs.writeFileString(`${rig.projectDir}/target.txt`, "target work\n");
            yield* exec(["git", "add", "target.txt"], { cwd: rig.projectDir });
            yield* exec(["git", "commit", "-qm", "target work"], { cwd: rig.projectDir });
            const targetHead = yield* revParse("HEAD");
            yield* exec(["git", "push", "-q", "origin", `${targetHead}:refs/heads/${branch}`], {
              cwd: reviewed,
            });
            yield* rig.queueOutputs([
              PACKAGED,
              conflictRepair(forge, yield* forge.model(), reviewed, branch),
            ]);
            const status = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  const started = yield* until(
                    () =>
                      Effect.all({
                        fixing: wasAsked(runId, "fix-1"),
                        why: parkedWhy(runId),
                        status: run.status,
                      }),
                    ({ fixing, why, status }) => fixing || why !== "" || status.status === "failed",
                  );
                  expect(started).toMatchObject({ fixing: true, why: "" });
                  const go = yield* goAsked(run.asked, "go-1");
                  const taken = yield* revParse("HEAD", reviewed);
                  expect(go.prompt).toContain(pipe(taken, Str.slice(0, 8)));
                  expect((yield* forge.model()).merges ?? []).toEqual([]);
                  expect((yield* forge.model()).tags ?? []).toEqual([]);
                  yield* run.answer("go-1", "Finish");
                  return yield* ended(run.status);
                }),
            );
            yield* bin.restore();
            const taken = yield* revParse("HEAD", reviewed);
            expect(taken).not.toBe(head);
            expect(outcomeText(status)).toBe(`${mr} was left open`);
            expect((yield* forge.model()).mrs[0]?.head).toBe(taken);
            expect(
              Str.trim(
                (yield* exec(["git", "ls-remote", "origin", "refs/heads/feature"], {
                  cwd: reviewed,
                })).stdout,
              ),
            ).toBe(`${taken}\trefs/heads/feature`);
            expect(yield* fs.readFileString(`${reviewed}/source.txt`)).toBe("source work\n");
            expect(yield* fs.readFileString(`${reviewed}/target.txt`)).toBe("target work\n");
            expect(
              (yield* exec(["git", "merge-base", "--is-ancestor", head, taken], { cwd: reviewed }))
                .exitCode,
            ).toBe(0);
            expect(
              (yield* exec(["git", "merge-base", "--is-ancestor", targetHead, taken], {
                cwd: reviewed,
              })).exitCode,
            ).toBe(0);
            const [proof, ...more] = yield* ciRecords(runId);
            expect(more).toEqual([]);
            expect(proof).toMatchObject({
              name: "check",
              result: "pass",
              end: { head_sha: taken },
            });
            expect(yield* asked(runId, "fix-1")).toContain(branch);
            expect(yield* asked(runId, "fix-1")).not.toContain("CI failed:");
            expect(
              yield* (yield* FileSystem.FileSystem).readFileString(`${rig.root}/repair-heads`),
            ).toBe(`${head}\n`);
            expect(yield* clearance(runId, "fix-1")).toBe(
              `Cleared for this step: committing to the merge request's source branch on ${url} and pushing it with a plain push, never a force push.`,
            );
          }),
        ),
    );
  }

  if (name === "gitlab") {
    for (const late of [false, true]) {
      scenario(
        `release rechecks a retarget at the same head ${late ? "at merge submission" : "before merging"}`,
        () =>
          runEffect(
            Effect.gen(function* () {
              const { bin, forge, changed } = yield* releasable(name, {}, false);
              const runId = "r-retarget-before-merge";
              yield* checkedBy(runId, "check");
              yield* rig.queueOutputs([PACKAGED]);
              yield* driven(
                {
                  entry: shipped("release"),
                  runId,
                  input: { mr: target, ship: "merge" },
                  host: late
                    ? Layer.provide(mergingAfter(changed({ targetBranch: "other" })), releaseHost())
                    : releaseHost({}, changed({ targetBranch: "other" })),
                },
                (run) =>
                  Effect.gen(function* () {
                    yield* goAsked(run.asked, "go-1");
                    yield* run.answer("go-1", "Merge");
                    const seen = yield* until(
                      () => Effect.all({ asked: run.asked, status: run.status }),
                      ({ asked, status }) =>
                        Arr.some(asked, (one) => one.decision === "go-2") ||
                        status.status === "complete" ||
                        status.status === "failed",
                    );
                    expect((yield* forge.model()).merges ?? []).toEqual([]);
                    expect(Arr.some(seen.asked, (one) => one.decision === "go-2")).toBe(true);
                    yield* run.answer("go-2", "Finish");
                    yield* ended(run.status);
                  }),
              );
              yield* bin.restore();
            }),
          ),
      );
    }
    scenario("release repairs four conflicts per target and rechecks the exhausted target", () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, reviewed } = yield* releasable(
            name,
            { mergeable: "conflict" },
            false,
          );
          const runId = "r-moving-conflict";
          yield* checkedBy(runId, "check");
          const model = yield* forge.model();
          const again = conflictRepair(forge, model, reviewed, "main", true);
          const moved = { ...again, sh: again.sh + " && git push -q origin HEAD:main" };
          yield* rig.queueOutputs([
            PACKAGED,
            moved,
            again,
            again,
            again,
            again,
            conflictRepair(forge, model, reviewed),
          ]);
          const wall = yield* Clock.Clock;
          const status = yield* fastForward(
            driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  const stopped = yield* Effect.all({
                    status: run.status,
                    why: parkedWhy(runId),
                  }).pipe(
                    Effect.repeat({
                      schedule: Schedule.spaced("100 millis"),
                      until: ({ status, why }) =>
                        status.status === "failed" || (status.status === "suspended" && why !== ""),
                    }),
                  );
                  expect(
                    Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes("/fix-"))),
                  ).toHaveLength(5);
                  expect(stopped.why).toContain("after 4 repair rounds");
                  expect(yield* wasAsked(runId, "fix-6")).toBe(false);
                  expect(yield* parkedCause(runId)).toBe("target-conflict");
                  expect((yield* parkRecheck(runId, mr, reviewed)).cleared).toBe(false);
                  yield* exec(["git", "push", "-q", "origin", "HEAD:main"], { cwd: reviewed });
                  expect((yield* parkRecheck(runId, mr, reviewed)).cleared).toBe(true);
                  yield* run.resume;
                  yield* goAsked(run.asked, "go-1");
                  expect(yield* wasAsked(runId, "fix-6")).toBe(true);
                  yield* run.answer("go-1", "Finish");
                  return yield* ended(run.status);
                }).pipe(Effect.provideService(Clock.Clock, wall)),
            ),
            250,
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain("left open");
          expect((yield* forge.model()).merges ?? []).toEqual([]);
        }),
      ),
    );
  }

  for (const advances of [false, true]) {
    scenario(
      `release on ${name}: a target conflict ${advances ? "still present after four pushed repairs" : "whose fixer leaves the remote head unchanged"} stops visibly without release go`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, reviewed } = yield* releasable(
              name,
              { mergeable: "conflict" },
              false,
            );
            const runId = `r-conflict-stalled-${name}`;
            yield* checkedBy(runId, "check");
            const tried = advances
              ? conflictRepair(forge, yield* forge.model(), reviewed, "main", true)
              : { verdict: "clean", fixed: [{ title: "claimed the conflict was fixed" }] };
            yield* rig.queueOutputs([PACKAGED, ...Arr.replicate(tried, advances ? 4 : 1)]);
            const stopped = yield* fastForward(
              driven(
                { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
                (run) =>
                  Effect.gen(function* () {
                    if (advances) {
                      for (const round of [1, 2, 3, 4]) {
                        const entered = yield* until(
                          () =>
                            Effect.all({
                              fixing: wasAsked(runId, `fix-${round}`),
                              status: run.status,
                              why: parkedWhy(runId),
                            }),
                          ({ fixing, status, why }) =>
                            fixing ||
                            status.status === "failed" ||
                            (status.status === "suspended" && why !== ""),
                        );
                        expect(entered.fixing).toBe(true);
                      }
                    }
                    const stopped = yield* until(
                      () => Effect.all({ status: run.status, why: parkedWhy(runId) }),
                      ({ status, why }) =>
                        status.status === "failed" || (status.status === "suspended" && why !== ""),
                    );
                    expect(yield* run.asked).toEqual([]);
                    return stopped;
                  }),
              ),
            );
            yield* bin.restore();
            expect(stopped.status.status).toBe("suspended");
            expect(stopped.why).toContain("conflict");
            const current = (yield* forge.model()).mrs[0]?.head ?? "";
            expect(current).not.toBe("");
            expect(stopped.why).toContain(pipe(current, Str.slice(0, 8)));
            expect(stopped.why).toContain(advances ? "after 4 repair rounds" : "did not advance");
            expect(
              Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes("/fix-"))),
            ).toHaveLength(advances ? 4 : 1);
            expect(yield* wasAsked(runId, advances ? "fix-5" : "fix-2")).toBe(false);
            expect(yield* readVerifications(evidenceDir(dir, runId))).toEqual([]);
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
            if (!advances) {
              expect(yield* revParse("HEAD", reviewed)).toBe(head);
            }
          }),
        ),
    );
  }

  for (const held of [false, true]) {
    scenario(
      `release on ${name}: delayed forge visibility after its conflict repair ${held ? "honors a Hold before reading again" : "gets a fresh read before proving the repaired head"}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, reviewed } = yield* releasable(
              name,
              { mergeable: "conflict" },
              false,
            );
            const runId = `r-conflict-delayed-${name}`;
            yield* ownCheck(runId);
            let reads = 0;
            const delayed = Layer.effect(Host)(
              Effect.gen(function* () {
                const host = yield* Host;
                return Host.of({
                  ...host,
                  awaitReview: (asked) =>
                    Effect.gen(function* () {
                      if (asked.returnConflicts) {
                        reads++;
                        if (reads === 2) {
                          return { _tag: "Conflicting", head } as const;
                        }
                        if (held && reads === 3) {
                          yield* setControl(HOLD, runId);
                        }
                      }
                      return yield* host.awaitReview(asked);
                    }),
                });
              }),
            ).pipe(Layer.provide(releaseHost()));
            yield* rig.queueOutputs([
              PACKAGED,
              conflictRepair(forge, yield* forge.model(), reviewed),
            ]);
            const status = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: delayed },
              (run) =>
                Effect.gen(function* () {
                  const reached = yield* until(
                    () =>
                      Effect.all({ status: run.status, why: parkedWhy(runId), asked: run.asked }),
                    ({ status, why, asked }) =>
                      status.status === "failed" ||
                      why !== "" ||
                      Arr.some(asked, (row) => row.decision === "go-1") ||
                      (held && status.status === "suspended"),
                  );
                  expect(reached.why).toBe("");
                  expect(reached.status.status).not.toBe("failed");
                  if (held) {
                    expect(reached.asked).toEqual([]);
                    return reached.status;
                  }
                  const go = yield* goAsked(run.asked, "go-1");
                  expect(go.prompt).toContain(
                    pipe(yield* revParse("HEAD", reviewed), Str.slice(0, 8)),
                  );
                  yield* run.answer("go-1", "Finish");
                  return yield* ended(run.status);
                }),
            );
            yield* bin.restore();
            expect(status.status).toBe(held ? "suspended" : "complete");
            expect(yield* prompts()).toHaveLength(2);
            expect(yield* wasAsked(runId, "fix-2")).toBe(false);
            const proved = Arr.map(yield* ciRecords(runId), (one) => one.end.head_sha);
            expect(proved).toEqual(held ? [] : [yield* revParse("HEAD", reviewed)]);
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: a conflict repair parked for no remote-head progress resumes after an external source repair without repeating its fixer`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(
            name,
            { mergeable: "conflict" },
            false,
          );
          const runId = `r-conflict-resumed-${name}`;
          yield* checkedBy(runId, "check");
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", fixed: [{ title: "claimed the conflict was fixed" }] },
          ]);
          const { status, repaired } = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const stopped = yield* until(
                  () => Effect.all({ status: run.status, why: parkedWhy(runId) }),
                  ({ status, why }) =>
                    status.status === "failed" || (status.status === "suspended" && why !== ""),
                );
                expect(stopped.status.status).toBe("suspended");
                expect(stopped.why).toContain("conflict");
                expect(yield* wasAsked(runId, "fix-1")).toBe(true);
                const repaired = yield* pushedBySomebody(head);
                yield* changed({ head: repaired, mergeable: "yes" });
                yield* run.resume;
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(repaired, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return { status: yield* ended(run.status), repaired };
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* revParse("HEAD", reviewed)).toBe(repaired);
          expect(yield* prompts()).toHaveLength(2);
          expect(yield* wasAsked(runId, "fix-2")).toBe(false);
          expect(
            Arr.map(yield* readVerifications(evidenceDir(dir, runId)), (one) => one.end.head_sha),
          ).toEqual([repaired]);
          expect((yield* forge.model()).merges ?? []).toEqual([]);
          expect((yield* forge.model()).tags ?? []).toEqual([]);
        }),
      ),
  );

  for (const detached of [false, true]) {
    scenario(
      `release on ${name}: a conflict on a checkout ${detached ? "with detached HEAD" : "on the target branch at the same head"} parks before its fixer`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, reviewed } = yield* releasable(
              name,
              { mergeable: "conflict" },
              false,
            );
            const runId = `r-conflict-wrong-branch-${name}`;
            yield* checkedBy(runId, "check");
            const changed = Layer.effect(Host)(
              Effect.gen(function* () {
                const host = yield* Host;
                return Host.of({
                  ...host,
                  awaitReview: (asked) =>
                    exec(
                      [
                        "git",
                        "checkout",
                        "-q",
                        ...(detached ? ["--detach"] : ["-b", "main"]),
                        head,
                      ],
                      { cwd: reviewed },
                    ).pipe(Effect.andThen(host.awaitReview(asked))),
                });
              }),
            ).pipe(Layer.provide(releaseHost()));
            yield* rig.queueOutputs([PACKAGED]);
            const stopped = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: changed },
              (run) =>
                until(
                  () =>
                    Effect.all({
                      status: run.status,
                      why: parkedWhy(runId),
                      fixing: wasAsked(runId, "fix-1"),
                    }),
                  ({ status, why, fixing }) =>
                    fixing ||
                    status.status === "failed" ||
                    (status.status === "suspended" && why !== ""),
                ),
            );
            yield* bin.restore();
            expect(stopped.fixing).toBe(false);
            expect(stopped.status.status).toBe("suspended");
            expect(stopped.why).toContain("branch");
            expect(stopped.why).toContain("feature");
            expect(yield* revParse("HEAD", reviewed)).toBe(head);
            expect(
              Str.trim(
                (yield* exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: reviewed }))
                  .stdout,
              ),
            ).toBe(detached ? "HEAD" : "main");
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  for (const conflicting of [false, true]) {
    scenario(
      `release on ${name}: a checkout with changes its merge request does not carry parks before its checks pass on them${conflicting ? " during a target conflict" : ""}`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { bin, head, reviewed } = yield* releasable(name, {
              mergeable: conflicting ? "conflict" : "yes",
            });
            const runId = `r-dirty-start-${name}`;
            yield* checkedBy(runId, "check", "test", ["-f", "only-local"]);
            yield* fs.writeFileString(`${reviewed}/only-local`, "never committed\n");
            yield* rig.queueOutputs([PACKAGED]);
            const why = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  const [why] = yield* until(
                    () => Effect.all([parkedWhy(runId), run.asked]),
                    ([why, asked]) =>
                      why !== "" || Arr.some(asked, (row) => row.decision === "go-1"),
                  );
                  return why;
                }),
            );
            yield* bin.restore();
            expect(why).toStartWith(
              `the checkout at ${reviewed} has uncommitted changes, so it is not taken as ${pipe(head, Str.slice(0, 8))}.`,
            );
            expect(yield* wasAsked(runId, "fix-1")).toBe(false);
            expect(yield* fs.readFileString(`${reviewed}/only-local`)).toBe("never committed\n");
            expect(yield* revParse("HEAD", reviewed)).toBe(head);
            expect(
              Str.trim(
                (yield* exec(["git", "branch", "--show-current"], { cwd: reviewed })).stdout,
              ),
            ).toBe("feature");
          }),
        ),
    );
  }

  for (const duringWait of [false, true]) {
    scenario(
      `release on ${name}: a conflicting head pushed ${duringWait ? "during Review wait" : "after go"} is adopted before its own fixer and only the repaired head is proved for a fresh go`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, head, reviewed, changed } = yield* releasable(
              name,
              duringWait ? STILL_RUNNING : {},
            );
            const runId = `r-pushed-conflicting-${name}`;
            yield* checkedBy(runId, "check");
            yield* rig.queueOutputs([
              PACKAGED,
              conflictRepair(forge, yield* forge.model(), reviewed),
            ]);
            const checkedAt = readVerifications(evidenceDir(dir, runId)).pipe(
              Effect.map(Arr.map((one) => one.end.head_sha)),
              Effect.provide(Path.layer),
            );
            const { pushed, taken } = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
              (run) =>
                Effect.gen(function* () {
                  if (duringWait) {
                    yield* until(
                      () => awaitingOn(runId),
                      (on) => on !== "",
                    );
                    expect(yield* checkedAt).toEqual([head]);
                    expect(yield* wasAsked(runId, "fix-1")).toBe(false);
                    expect(yield* run.asked).toEqual([]);
                  } else {
                    yield* goAsked(run.asked, "go-1");
                  }
                  const pushed = yield* pushedBySomebody(head);
                  yield* changed({ head: pushed, mergeable: "conflict" });
                  if (!duringWait) {
                    yield* run.answer("go-1", "Release");
                  }
                  const started = yield* until(
                    () =>
                      Effect.all({
                        fixing: wasAsked(runId, "fix-1"),
                        why: parkedWhy(runId),
                        status: run.status,
                      }),
                    ({ fixing, why, status }) => fixing || why !== "" || status.status === "failed",
                  );
                  expect(started).toMatchObject({ fixing: true, why: "" });
                  const decision = duringWait ? "go-1" : "go-2";
                  const go = yield* goAsked(run.asked, decision);
                  const taken = yield* revParse("HEAD", reviewed);
                  expect(go.prompt).toContain(pipe(taken, Str.slice(0, 8)));
                  expect((yield* forge.model()).merges ?? []).toEqual([]);
                  expect((yield* forge.model()).tags ?? []).toEqual([]);
                  yield* run.answer(decision, "Finish");
                  yield* ended(run.status);
                  return { pushed, taken };
                }),
            );
            yield* bin.restore();
            expect(yield* revParse("HEAD", reviewed)).toBe(taken);
            const heads = yield* checkedAt;
            expect(heads).toContain(taken);
            expect(heads).not.toContain(pushed);
            expect(
              yield* (yield* FileSystem.FileSystem).readFileString(`${rig.root}/repair-heads`),
            ).toBe(`${pushed}\n`);
            expect(
              (yield* exec(["git", "merge-base", "--is-ancestor", pushed, taken], {
                cwd: reviewed,
              })).exitCode,
            ).toBe(0);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: a merge the forge refuses while the merge request still reads ready, and no conflicts with its target, fails the Run and asks no further go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* releasable(name);
          const refusing = yield* forge.model();
          yield* forge.set({ ...refusing, refusesMerge: true });
          claimed.length = 0;
          const runId = `r-refused-${name}`;
          yield* rig.queueOutputs([PACKAGED]);
          const { status, asked } = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                return { status: yield* ended(run.status), asked: yield* run.asked };
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toStartWith(`the forge refused to merge ${mr}: `);
          expect(
            Arr.filter(asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
          ).toHaveLength(1);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  if (name === "github") {
    for (const [failure, message] of [
      ["502", "Server Error"],
      ["405", "Base branch was modified. Review and try the merge again."],
    ] as const) {
      scenario(
        `release on ${name}: a first merge the forge answers ${failure} "${message}" at an unchanged head is merged on retry in the same go`,
        () =>
          runEffect(
            Effect.gen(function* () {
              const { bin, forge, head, merged } = yield* releasable(name);
              const ready = yield* forge.model();
              yield* forge.set({ ...ready, mergeFailures: [{ status: Number(failure), message }] });
              claimed.length = 0;
              const runId = `r-merge-retried-${failure}-${name}`;
              yield* rig.queueOutputs([PACKAGED, TAGGED]);
              const { status, asked } = yield* driven(
                { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
                (run) =>
                  Effect.gen(function* () {
                    yield* goAsked(run.asked, "go-1");
                    yield* run.answer("go-1", "Release");
                    return { status: yield* ended(run.status), asked: yield* run.asked };
                  }),
              );
              const model = yield* forge.model();
              yield* bin.restore();
              expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
              expect(
                Arr.filter(asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
              ).toHaveLength(1);
              expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
              expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
            }),
          ),
      );
    }
  }

  scenario(
    `release on ${name}: a go whose every merge attempt answers 502 parks forge-unavailable holding its claim, and merges that head once resumed`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, reviewed } = yield* releasable(name);
          const ready = yield* forge.model();
          yield* forge.set({
            ...ready,
            mergeFailures: Arr.replicate({ status: 502, message: "Server Error" }, 3),
          });
          claimed.length = 0;
          const runId = `r-merge-unavailable-${name}`;
          yield* rig.queueOutputs([PACKAGED, TAGGED]);
          const { status, asked } = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                const { cause, parked } = yield* until(
                  () => Effect.all({ cause: parkedCause(runId), parked: run.status }),
                  ({ cause, parked }) =>
                    (cause !== "" && parked.status !== "pending") || parked.status === "failed",
                );
                expect(parked.status).toBe("suspended");
                expect(cause).toBe("forge-unavailable");
                expect(PARK_CAUSES["forge-unavailable"].kind).toBe("rechecks");
                const why = yield* parkedWhy(runId);
                expect(why).toContain(pipe(head, Str.slice(0, 8)));
                expect(why).toContain("502");
                expect((yield* forge.model()).merges ?? []).toEqual([]);
                expect(claimed).toEqual([`claim ${runId}`]);
                expect(yield* parkRecheck(runId, mr, reviewed)).toMatchObject({ cleared: true });
                yield* run.resume;
                return { status: yield* ended(run.status), asked: yield* run.asked };
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
          expect(
            Arr.filter(asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
          ).toHaveLength(1);
          expect(Arr.map(model.merges ?? [], (one) => one.sha)).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a last transient merge attempt whose re-read is no longer ready gives the claim back and asks a fresh go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head } = yield* releasable(name);
          const ready = yield* forge.model();
          const late = { id: 91, author: "bob", at: "2026-10-20T11:00:00Z", body: "wait" };
          const failed = { status: 502, message: "Server Error" };
          yield* forge.set({
            ...ready,
            mergeFailures: [failed, failed, { ...failed, comments: [late] }],
          });
          claimed.length = 0;
          const runId = `r-merge-unheld-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", answers: [{ id: "91", answer: "disputed", note: "as meant" }] },
          ]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                const { cause } = yield* until(
                  () => Effect.all({ cause: parkedCause(runId), asked: run.asked }),
                  ({ cause, asked }) =>
                    cause !== "" || Arr.some(asked, (row) => row.decision === "go-2"),
                );
                expect(cause).toBe("");
                expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(model.mergeFailures ?? []).toEqual([]);
          expect(yield* runLog(runId)).toContain(
            `go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}: 1 unanswered comment(s)`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: an application whose assessment named no stage deploy fails before any wait or claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-app-${name}`;
          yield* rig.queueOutputs([
            { ...APP_ASSESSED, stage_jobs: { merge_request: [], tag: [] } },
          ]);
          const result = yield* ran({
            entry: shipped("release"),
            runId,
            input: { mr: target },
            host: releaseHost(),
          });
          yield* bin.restore();
          expect(reasonOf(result)).toBe(
            `${mr} is an application with no stage deploy that Collie can prove, on its merge request's pipeline or its tags', so nothing was released: a stage and a production environment`,
          );
          expect(yield* prompts()).toHaveLength(1);
          expect(claimed).toEqual([]);
          expect(yield* parkedWhy(runId)).toBe("");
        }),
      ),
  );

  scenario(
    `release on ${name}: a tag missing on origin keeps the claim and offers Release again, which finishes the release without merging again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged } = yield* releasable(name, {}, false);
          claimed.length = 0;
          const first = `r-untagged-${name}`;
          const again = `r-again-${name}`;
          yield* rig.queueOutputs([PACKAGED, TAGGED, PACKAGED, TAGGED]);
          const status = yield* driven(
            { entry: shipped("release"), runId: first, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                return yield* ended(run.status);
              }),
          );
          const failure = outcomeText(status);
          expect(failure).toBe(
            `${mr} merged at ${merged}, but v1.2.0 is not released: v1.2.0 is not on origin`,
          );
          expect(claimed).toEqual([`claim ${first}`]);

          const declared = yield* loadEntry(shipped("release")).pipe(
            Effect.map((described) => declaredByModule(described.metadata)),
            Effect.orDie,
          );
          const facts: ActionFacts = {
            outcome: "unspecified",
            succeeded: false,
            branch: null,
            mrUrl: mr,
            planIssues: 0,
            disposed: false,
            openFindings: 0,
            diffTarget: target,
            claim: "project",
          };
          const offered = offersFrom(declared, facts, { self: idOf("release") });
          expect(Arr.map(offered, (offer) => [offer.id, offer.title, offer.workflow])).toEqual([
            ["release-again", "Release again", idOf("release")],
          ]);
          expect(
            inputsFor(offered[0]!, { runId: "r", runDir: "/r", facts, input: { mr: target } }),
          ).toEqual({
            mr: target,
          });

          yield* tagOnOrigin(merged);
          const result = yield* ran({
            entry: shipped("release"),
            runId: again,
            input: { mr: target },
            host: releaseHost({ [first]: { succeeded: false, failure } }),
          });
          const model = yield* forge.model();
          yield* bin.restore();
          expect(said(result)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
          expect(model.merges ?? []).toHaveLength(1);
          expect(claimed).toEqual([`claim ${first}`, `claim ${again}`, `release ${again}`]);
          const tagging = yield* asked(again, "tag");
          expect(tagging).toContain(`recovers the release of ${mr} that ${first} merged`);
          expect(tagging).toContain(failure);
          expect(yield* readLanding(runDir(dir, again))).toMatchObject({
            state: "landed",
            sha: merged,
            from: first,
          });
        }),
      ),
  );

  scenario(
    `release on ${name}: a tag agent reporting findings with no tag fails with its findings and reads no tag on origin`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, merged } = yield* releasable(name, {}, false);
          claimed.length = 0;
          const runId = `r-tag-findings-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            {
              verdict: "findings",
              tag: "",
              findings: [{ severity: "blocker", title: "no merged commit carries every merge" }],
            },
          ]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          const failure = outcomeText(status);
          expect(failure).toBe(
            `${mr} merged at ${merged}, but nothing was released: - [blocker] no merged commit carries every merge`,
          );
          expect(failure).not.toContain("is not on origin");
          expect(failure).not.toContain("but  is");
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a merge request whose landing Run succeeded fails at the start, naming that Run`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, merged } = yield* releasable(name, {
            state: "merged",
            mergedBy: "tester",
            mergedAt: "2026-10-20T11:00:00Z",
          });
          yield* writeLanding(runDir(dir, "r-done"), {
            state: "landed",
            mr,
            head,
            at: "2026-10-20T10:59:00Z",
            sha: merged,
          });
          const result = yield* ran({
            entry: shipped("release"),
            runId: `r-released-${name}`,
            input: { mr: target },
            host: releaseHost({ "r-done": { succeeded: true, failure: "" } }),
          });
          yield* bin.restore();
          expect(reasonOf(result)).toBe(`${mr} was already released by r-done`);
          expect(yield* prompts()).toEqual([]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a tag pipeline still waiting on a job somebody must start by hand fails the read-back, naming the job`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged } = yield* releasable(name);
          const now = yield* forge.model();
          yield* forge.set({
            ...now,
            runs: {
              "7": {
                ...tagRun(merged),
                ...(name === "gitlab"
                  ? { status: "success" }
                  : { status: "completed", conclusion: "success" }),
                jobs: [
                  { name: "build", state: "passed" },
                  { name: "publish", state: "manual" },
                ],
              },
            },
          });
          claimed.length = 0;
          const runId = `r-manual-${name}`;
          const pipeline = PIPELINE_OF[name];
          yield* rig.queueOutputs([PACKAGED, { ...TAGGED, pipeline_url: pipeline }]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain(
            `v1.2.0's pipeline at ${pipeline} has not finished: \`publish\` waits for somebody to start it by hand`,
          );
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  for (const control of [HOLD, STOP]) {
    scenario(
      `release on ${name}: a ${control} before a confirmed target conflict is read prevents its repair`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge } = yield* releasable(name, { mergeable: "conflict" }, false);
            const runId = `r-conflict-${control}-${name}`;
            const controlled = Layer.effect(Host)(
              Effect.gen(function* () {
                const host = yield* Host;
                return Host.of({
                  ...host,
                  awaitReview: (asked) =>
                    setControl(control, runId).pipe(Effect.andThen(host.awaitReview(asked))),
                });
              }),
            ).pipe(Layer.provide(releaseHost()));
            yield* rig.queueOutputs([PACKAGED]);
            const status = yield* driven(
              { entry: shipped("release"), runId, input: { mr: target }, host: controlled },
              (run) =>
                until(
                  () => run.status,
                  (got) => got.status !== "pending",
                ),
            );
            yield* bin.restore();
            expect(status.status).toBe("suspended");
            expect(yield* wasAsked(runId, "fix-1")).toBe(false);
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        ),
    );
  }

  scenario(`release on ${name}: a Hold during the review wait suspends the Run`, () =>
    runEffect(
      Effect.gen(function* () {
        const running = [{ name: "build", state: "running" }] as const;
        const { bin } = yield* releasable(name, { checks: running });
        claimed.length = 0;
        const runId = `r-held-${name}`;
        yield* rig.queueOutputs([PACKAGED]);
        const status = yield* driven(
          { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
          (run) =>
            Effect.gen(function* () {
              yield* until(
                () => awaitingOn(runId),
                (why) => why !== "",
              );
              yield* setControl(HOLD, runId);
              return yield* until(
                () => Effect.map(run.status, (got) => got.status),
                (got) => got === "suspended",
              );
            }),
        );
        yield* bin.restore();
        expect(status).toBe("suspended");
        expect(yield* parkedWhy(runId)).toBe("");
        expect(claimed).toEqual([]);
      }),
    ),
  );

  scenario(
    `release on ${name}: a reviewer's comment is fixed, pushed, proved and replied to with its commit, a second is disputed with its reason, and the approval asks go 1`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name, UNAPPROVED[name]);
          const runId = `r-answered-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([PACKAGED]);
          const unopened: ReadonlyArray<FakeComment> = [
            { id: 43, author: "renovate", kind: "bot", at: "2026-10-20T11:00:00Z", body: "bump" },
            { id: 45, author: "tester", at: "2026-10-20T11:00:00Z", body: "my own note" },
            ...(name === "gitlab"
              ? [
                  {
                    id: 44,
                    author: "bob",
                    kind: "system" as const,
                    at: "2026-10-20T11:00:00Z",
                    body: "added 1 commit",
                  },
                ]
              : []),
          ];
          const comments = [
            { id: 41, author: "bob", at: "2026-10-20T11:01:00Z", body: "please rename this" },
            { id: 42, author: "carol", at: "2026-10-20T11:02:00Z", body: "use a map here" },
          ];
          let fix = "";
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.includes("approval")),
                );
                const now = yield* forge.model();
                const commented = {
                  ...now,
                  mrs: Arr.map(now.mrs, (one) => ({
                    ...one,
                    comments: [...unopened, ...comments],
                  })),
                };
                const pushed = yield* agentPush(forge, commented, head);
                fix = pushed.sha;
                yield* rig.queueOutputs([
                  PACKAGED,
                  {
                    writes: pushed.writes,
                    sh: pushed.sh,
                    output: {
                      verdict: "clean",
                      answers: [
                        { id: "41", answer: "fixed", commit: fix, note: "renamed it" },
                        { id: "42", answer: "disputed", note: "a map costs more here" },
                      ],
                    },
                  },
                ]);
                yield* forge.set(commented);
                yield* until(
                  () => forge.model(),
                  (model) => repliesOf(model).length === 2,
                );
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.includes("approval")),
                );
                yield* changed(approvedBy(name, "dave"));
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain("dave");
                expect(go.prompt).toContain(pipe(fix, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          const fixed = `${commentUrl(name, 41)}\n\nFixed in \`${pipe(fix, Str.slice(0, 8))}\`: renamed it${signed(runId)}`;
          const disputed = `${commentUrl(name, 42)}\n\nNot changed: a map costs more here${signed(runId)}`;
          expect(Arr.map(repliesOf(model), (one) => one.body)).toEqual([fixed, disputed]);
          const recorded = yield* session(readReplies(runDir(dir, runId)));
          expect(
            Arr.map(recorded, ({ comment, kind, body, mr: on }) => ({ comment, kind, body, on })),
          ).toEqual([
            { comment: commentUrl(name, 41), kind: "fixed", body: fixed, on: mr },
            { comment: commentUrl(name, 42), kind: "disputed", body: disputed, on: mr },
          ]);
          expect(
            Arr.map(yield* disputesIn([{ id: runId, dir: runDir(dir, runId) }]), (one) => one.key),
          ).toEqual([`${runId}:disputed:${commentUrl(name, 42)}`]);
          const answering = yield* asked(runId, "answer-1");
          expect(answering).toContain(commentUrl(name, 41));
          expect(answering).toContain("please rename this");
          expect(answering).toContain("use a map here");
          for (const quiet of unopened) {
            expect(answering).not.toContain(quiet.body);
          }
          expect(yield* clearance(runId, "answer-1")).toBe(
            `Cleared for this step: committing to the merge request's source branch on ${url} and pushing it with a plain push, never a force push; never posting or resolving a thread there: Collie replies.`,
          );
          expect(yield* revParse("HEAD", reviewed)).toBe(fix);
          const proved = Arr.map(
            yield* readVerifications(evidenceDir(dir, runId)),
            (one) => one.end.head_sha,
          );
          expect(proved).toEqual([head, fix]);
          expect(
            Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes("/answer-"))),
          ).toHaveLength(1);
        }),
      ),
  );

  if (name === "gitlab") {
    const releaseReachHostReply = () =>
      Layer.effect(Host)(
        Effect.map(Host, (host) =>
          Host.of({
            ...host,
            isOwnRepository: () => Effect.succeed(true),
          }),
        ),
      ).pipe(Layer.provide(releaseHost()));

    scenario(
      "release public text: host.reply refusal automatically rewords within 2 attempts without crashing",
      () =>
        runEffect(
          Effect.gen(function* () {
            const comment = {
              id: 42,
              author: "carol",
              at: "2026-10-20T11:02:00Z",
              body: "use a map here",
            };
            const { bin, forge, changed } = yield* releasable(name, {
              ...UNAPPROVED[name],
              comments: [comment],
            });
            const runId = "run-0036fe44";
            yield* checkedBy(runId, "unit");
            yield* rig.queueOutputs([
              PACKAGED,
              {
                verdict: "clean",
                answers: [
                  {
                    id: "42",
                    answer: "disputed",
                    note: `Collie review-step kept the array in ${runId}`,
                  },
                ],
              },
              { body: "Still mentions collie verify here" },
              { body: "Not changed: a map costs more here" },
            ]);
            const status = yield* driven(
              {
                entry: shipped("release"),
                runId,
                input: { mr: target },
                host: releaseReachHostReply(),
              },
              (run) =>
                Effect.gen(function* () {
                  yield* until(
                    () => forge.model(),
                    (model) => repliesOf(model).length === 1,
                  );
                  yield* until(
                    () => awaitingOn(runId),
                    (on) => pipe(on, Str.includes("approval")),
                  );
                  yield* changed(approvedBy(name, "dave"));
                  yield* goAsked(run.asked, "go-1");
                  yield* run.answer("go-1", "Finish");
                  return yield* ended(run.status);
                }),
            );
            const model = yield* forge.model();
            yield* bin.restore();

            expect(status.status).toBe("complete");
            expect(outcomeText(status)).toBe(`${mr} was left open`);
            const replies = repliesOf(model);
            expect(replies).toHaveLength(1);
            expect(replies[0]!.body).toContain("Not changed: a map costs more here");
            expect(replies[0]!.body).not.toContain("review-step");
            expect(replies[0]!.body).not.toContain("collie verify");
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-1")).toBe(true);
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-2")).toBe(true);
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-3")).toBe(false);
            const rewordPrompt = yield* asked(runId, "answer-1-reply-42-reword-1");
            expect(rewordPrompt).toContain('"review-step"');
            expect(rewordPrompt).toContain(`Collie review-step kept the array in ${runId}`);
          }),
        ),
    );

    scenario(
      "release public text: host.reply refusal fails cleanly with refusal reason after 2 failed automatic rewords",
      () =>
        runEffect(
          Effect.gen(function* () {
            const comment = {
              id: 42,
              author: "carol",
              at: "2026-10-20T11:02:00Z",
              body: "use a map here",
            };
            const { bin, forge } = yield* releasable(name, {
              ...UNAPPROVED[name],
              comments: [comment],
            });
            const runId = "run-0036fe45";
            yield* checkedBy(runId, "unit");
            yield* rig.queueOutputs([
              PACKAGED,
              {
                verdict: "clean",
                answers: [
                  {
                    id: "42",
                    answer: "disputed",
                    note: `Collie review-step kept the array in ${runId}`,
                  },
                ],
              },
              { body: "Still mentions collie verify here" },
              { body: `Still mentions ${runId} here` },
            ]);
            const status = yield* driven(
              {
                entry: shipped("release"),
                runId,
                input: { mr: target },
                host: releaseReachHostReply(),
              },
              (run) => ended(run.status),
            );
            const model = yield* forge.model();
            yield* bin.restore();

            expect(status.status).toBe("failed");
            expect(status.status === "failed" ? status.reason : "").toContain(
              "after 2 automatic reword attempts",
            );
            expect(status.status === "failed" ? status.reason : "").toContain(`"${runId}"`);
            expect(repliesOf(model)).toEqual([]);
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-1")).toBe(true);
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-2")).toBe(true);
            expect(yield* wasAsked(runId, "answer-1-reply-42-reword-3")).toBe(false);
          }),
        ),
    );
  }

  scenario(
    `release on ${name}: the host's reply is signed with the Run and its Machine, and a second reply to the comment is already`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const comment = { id: 46, author: "bob", at: "2026-10-20T11:00:00Z", body: "rename it" };
          const { bin, forge } = yield* releasable(name, { comments: [comment] });
          const runId = `r-signed-${name}`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
          yield* putFact(
            runId,
            MERGE_REQUEST,
            `${mr}
`,
          );
          const said = yield* session(
            Effect.gen(function* () {
              const host = yield* Host;
              const asked = {
                runId,
                cwd: rig.projectDir,
                comment: "46",
                body: `${commentUrl(name, 46)}\n\nNot changed: the name is the domain's`,
                kind: "disputed" as const,
              };
              return [yield* host.reply(asked), yield* host.reply(asked)];
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(said).toEqual(["posted", "already"]);
          expect(Arr.map(repliesOf(model), (one) => one.body)).toEqual([
            `${commentUrl(name, 46)}\n\nNot changed: the name is the domain's${signed(runId)}`,
          ]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a reply the forge took before its record was written is recorded on the next try`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const comment = { id: 47, author: "bob", at: "2026-10-20T11:00:00Z", body: "rename it" };
          const { bin, forge } = yield* releasable(name, { comments: [comment] });
          const runId = `r-lost-${name}`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
          yield* putFact(
            runId,
            MERGE_REQUEST,
            `${mr}
`,
          );
          const asked = {
            runId,
            cwd: rig.projectDir,
            comment: "47",
            body: `${commentUrl(name, 47)}\n\nNot changed: the name is the domain's`,
            kind: "disputed" as const,
          };
          const said = yield* session(
            Effect.gen(function* () {
              const host = yield* Host;
              const first = yield* host.reply(asked);
              yield* forgetJournal([runId], "replies.jsonl");
              return [first, yield* host.reply(asked), yield* host.reply(asked)];
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(said).toEqual(["posted", "already", "already"]);
          const body = `${commentUrl(name, 47)}\n\nNot changed: the name is the domain's${signed(runId)}`;
          expect(Arr.map(repliesOf(model), (one) => one.body)).toEqual([body]);
          expect(
            Arr.map(
              yield* session(readReplies(runDir(dir, runId))),
              ({ comment, kind, body, mr: on }) => ({
                comment,
                kind,
                body,
                on,
              }),
            ),
          ).toEqual([{ comment: commentUrl(name, 47), kind: "disputed", body, on: mr }]);
        }),
      ),
  );

  for (const operation of ["post", "note", "share"] as const) {
    scenario(
      `public text on ${name}: ${operation} redacts credentials before checking and sending`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge, changed } = yield* releasable(name);
            const fs = yield* FileSystem.FileSystem;
            const runId = `r-redacted-${operation}-${name}`;
            const body = "Verified glpat-run-67a6e669abcdef.";
            const file = `${rig.root}/redacted-review.md`;
            yield* fs.writeFileString(file, body);
            yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
            yield* putFact(
              runId,
              MERGE_REQUEST,
              `${mr}
`,
            );
            yield* changed({ title: body });
            const head = (yield* forge.model()).mrs[0]?.head ?? "";
            slack = fakeSlack();
            yield* signedInToSlack(hostOf().env, "U456").pipe(Effect.orDie);
            const sent = yield* session(
              Effect.gen(function* () {
                const host = yield* Host;
                if (operation === "share") {
                  return yield* host.shareForApproval({
                    runId,
                    cwd: rig.projectDir,
                    channel: "C123",
                  });
                }
                return yield* operation === "post"
                  ? host.post({
                      runId,
                      target,
                      cwd: rig.projectDir,
                      file,
                      head,
                      round: 1,
                    })
                  : host.note({ runId, cwd: rig.projectDir, body });
              }),
            );
            const model = yield* forge.model();
            yield* bin.restore();
            if (operation === "share") {
              expect(sent).toEqual({ posted: true, link: expect.any(String) });
              expect(
                Arr.map(
                  Arr.filter(slack.calls, (call) => call.method === "chat.postMessage"),
                  (call) => call.parameters.text,
                ),
              ).toEqual([`<${mr}|Verified &lt;gitlab token&gt;.>`]);
            } else {
              expect(sent).toMatchObject({ ok: true });
              expect(Rec.values(model.notes ?? {}).flat()).toEqual([
                operation === "post"
                  ? `Review at ${head}\n\nVerified <gitlab token>.\n\n<!-- collie:${runId} round 1 at ${head} by tester -->`
                  : "Verified <gitlab token>.",
              ]);
            }
          }),
        ),
    );
  }

  scenario(
    `public text on ${name}: the !522 review note is refused before it reaches the merge request`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* releasable(name);
          const fs = yield* FileSystem.FileSystem;
          const runId = name === "gitlab" ? "run-0036fe24" : "run-0036fe25";
          const file = `${rig.root}/review-${name}.md`;
          yield* fs.writeFileString(file, leakingReview);
          const posted = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(posted.ok).toBe(false);
          expect(posted.publicTextRefused).toBe(true);
          expect(posted.refusal).toBe("public_text");
          for (const phrase of ["this Run", "collie verify", "review-step", "Tautologies"]) {
            expect(posted.message).toContain(`"${phrase}"`);
          }
          expect(model.notes ?? {}).toEqual({});
        }),
      ),
  );

  scenario(`public text on ${name}: a note or reply naming Collie's process reaches no one`, () =>
    runEffect(
      Effect.gen(function* () {
        const comment = { id: 47, author: "bob", at: "2026-10-20T11:00:00Z", body: "rename it" };
        const { bin, forge } = yield* releasable(name, { comments: [comment] });
        const runId = name === "gitlab" ? "run-0036fe26" : "run-0036fe27";
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
        yield* putFact(
          runId,
          MERGE_REQUEST,
          `${mr}
`,
        );
        const [noted, replied] = yield* session(
          Effect.gen(function* () {
            const host = yield* Host;
            return [
              yield* host.note({
                runId,
                cwd: rig.projectDir,
                body: "This Run left it unsettled.",
              }),
              yield* host.reply({
                runId,
                cwd: rig.projectDir,
                comment: "47",
                body: "Not changed: the review-step rule keeps it.",
                kind: "disputed",
              }),
            ] as const;
          }),
        );
        const model = yield* forge.model();
        yield* bin.restore();
        expect(noted).toEqual({
          ok: false,
          message: expect.stringContaining('"This Run"'),
          publicTextRefused: true,
          refusal: "public_text",
        });
        expect(replied).toEqual({
          ok: false,
          message: expect.stringContaining('"review-step"'),
          publicTextRefused: true,
        });
        expect(model.notes ?? {}).toEqual({});
        expect(repliesOf(model)).toEqual([]);
      }),
    ),
  );

  scenario(
    `public text on ${name}: an MR title naming Collie's process is not shared to Slack`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable(name);
          yield* changed({ title: "Fix what run-67a6e669 found" });
          slack = fakeSlack();
          yield* signedInToSlack(hostOf().env, "U456").pipe(Effect.orDie);
          const runId = name === "gitlab" ? "run-0036fe28" : "run-0036fe29";
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
          yield* putFact(
            runId,
            MERGE_REQUEST,
            `${mr}
`,
          );
          const shared = yield* session(
            Effect.flatMap(Host, (host) =>
              host.shareForApproval({ runId, cwd: rig.projectDir, channel: "C123" }),
            ),
          );
          yield* bin.restore();
          expect(shared).toEqual({
            posted: false,
            why: expect.stringContaining('"run-67a6e669"'),
            publicTextRefused: true,
          });
          expect(slack.calls).toEqual([]);
        }),
      ),
  );

  scenario(
    `public text on ${name}: host.post classifies superseded, permanent, and transient refusals`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, changed } = yield* releasable(name);
          const fs = yield* FileSystem.FileSystem;
          const runId = name === "gitlab" ? "run-0036fe2a" : "run-0036fe2b";
          const file = `${rig.root}/review-clean-${name}.md`;
          yield* fs.writeFileString(file, "Looks good overall; one minor naming suggestion.");

          yield* changed({ head: "moved-head-sha" });
          const superseded = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          expect(superseded.ok).toBe(false);
          expect(superseded.refusal).toBe("superseded");
          expect(superseded.superseded).toBe("moved-head-sha");

          yield* changed({ head: REVIEW_HEAD, state: "closed" });
          const closed = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          expect(closed.ok).toBe(false);
          expect(closed.refusal).toBe("permanent");

          yield* changed({ state: "merged" });
          const merged = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          expect(merged.ok).toBe(false);
          expect(merged.refusal).toBe("permanent");

          yield* changed({ state: "open", assignees: ["tester"] });
          const assigned = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          expect(assigned.ok).toBe(false);
          expect(assigned.refusal).toBe("permanent");

          const notMr = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({
                runId,
                target: "branch:main",
                cwd: rig.projectDir,
                file,
                head: REVIEW_HEAD,
                round: 1,
              }),
            ),
          );
          expect(notMr.ok).toBe(false);
          expect(notMr.refusal).toBe("permanent");

          yield* changed({ assignees: [] });
          const currentModel = yield* forge.model();
          yield* forge.set({
            ...currentModel,
            httpFault: { status: 503, message: "service unavailable" },
          });
          const transient = yield* session(
            Effect.flatMap(Host, (host) =>
              host.post({ runId, target, cwd: rig.projectDir, file, head: REVIEW_HEAD, round: 1 }),
            ),
          );
          expect(transient.ok).toBe(false);
          expect(transient.refusal).toBe("transient");

          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: a lost reply in a thread is recorded as the one posted after its comment, not an earlier one`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const thread = name === "gitlab" ? "d48" : "48";
          const where = { thread, file: "src/app.ts", line: 3 };
          const { bin, forge } = yield* releasable(name, {
            comments: [
              { id: 48, author: "bob", at: "2026-10-20T10:00:00Z", body: "rename it", ...where },
              { id: 49, author: "bob", at: "2026-10-20T12:00:00Z", body: "and this", ...where },
            ],
          });
          const runId = `r-lost-thread-${name}`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
          yield* putFact(
            runId,
            MERGE_REQUEST,
            `${mr}
`,
          );
          const ask = (comment: string, body: string) => ({
            runId,
            cwd: rig.projectDir,
            comment,
            body,
            kind: "disputed" as const,
          });
          const at = (now: string) =>
            Effect.flatMap(forge.model(), (model) => forge.set({ ...model, now }));
          const said = yield* session(
            Effect.gen(function* () {
              const host = yield* Host;
              yield* at("2026-10-20T11:00:00Z");
              const first = yield* host.reply(ask("48", "Not changed: the name is the domain's"));
              yield* at("2026-10-20T13:00:00Z");
              const second = yield* host.reply(ask("49", "Not changed: this one too"));
              yield* forgetJournal([runId], "replies.jsonl");
              return [first, second, yield* host.reply(ask("49", "Not changed: this one too"))];
            }),
          );
          yield* bin.restore();
          expect(said).toEqual(["posted", "posted", "already"]);
          expect(
            Arr.map(yield* session(readReplies(runDir(dir, runId))), (one) => one.body),
          ).toEqual([`Not changed: this one too${signed(runId)}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a reply to a comment whose address starts with another's is not recorded for that other`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* releasable(name, {
            comments: [
              { id: 52, author: "bob", at: "2026-10-20T10:00:00Z", body: "rename it" },
              { id: 520, author: "bob", at: "2026-10-20T10:30:00Z", body: "and this" },
              {
                id: 53,
                author: "tester",
                at: "2026-10-20T11:00:00Z",
                body: `${commentUrl(name, 52)} renamed by hand`,
              },
            ],
          });
          const runId = `r-prefix-${name}`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
          yield* putFact(
            runId,
            MERGE_REQUEST,
            `${mr}
`,
          );
          const ask = (id: number) => ({
            runId,
            cwd: rig.projectDir,
            comment: String(id),
            body: `${commentUrl(name, id)}\n\nNot changed: the name is the domain's`,
            kind: "disputed" as const,
          });
          const said = yield* session(
            Effect.gen(function* () {
              const host = yield* Host;
              return [yield* host.reply(ask(520)), yield* host.reply(ask(52))];
            }),
          );
          yield* bin.restore();
          expect(said).toEqual(["posted", "already"]);
          expect(
            Arr.map(yield* session(readReplies(runDir(dir, runId))), (one) => one.comment),
          ).toEqual([commentUrl(name, 520)]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a reply in a comment's thread after Collie's starts a round of its own`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const thread = name === "gitlab" ? "d51" : "51";
          const original = {
            id: 51,
            author: "bob",
            at: "2026-10-20T11:00:00Z",
            body: "please rename this",
            thread,
            file: "src/app.ts",
            line: 3,
          };
          const { bin, forge, changed } = yield* releasable(name, {
            ...UNAPPROVED[name],
            comments: [original],
          });
          const runId = `r-thread-${name}`;
          const disputing = (id: string, note: string) => ({
            verdict: "clean",
            answers: [{ id, answer: "disputed", note }],
          });
          yield* rig.queueOutputs([
            PACKAGED,
            disputing("51", "the name is the domain's"),
            disputing("53", "still the domain's"),
          ]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => forge.model(),
                  (model) => repliesOf(model).length === 1,
                );
                const now = yield* forge.model();
                const followUp = {
                  id: 53,
                  author: "bob",
                  at: "2026-10-20T12:05:00Z",
                  body: "why is it the domain's?",
                  thread,
                };
                yield* forge.set({
                  ...now,
                  mrs: Arr.map(now.mrs, (one) => ({
                    ...one,
                    comments: [...(one.comments ?? []), followUp],
                  })),
                });
                yield* until(
                  () => forge.model(),
                  (model) => repliesOf(model).length === 2,
                );
                yield* changed(approvedBy(name, "dave"));
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(Arr.map(repliesOf(model), (one) => one.thread)).toEqual([thread, thread]);
          expect(yield* asked(runId, "answer-1")).toContain("src/app.ts:3");
          const second = yield* asked(runId, "answer-2");
          expect(second).toContain("why is it the domain's?");
          expect(second).not.toContain("please rename this");
        }),
      ),
  );

  scenario(
    `release on ${name}: a host restarted in the middle of the replies posts none of them twice`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const comments = Arr.map([61, 62], (id) => ({
            id,
            author: "bob",
            at: `2026-10-20T11:0${id - 60}:00Z`,
            body: `comment ${id}`,
          }));
          const { bin, forge } = yield* releasable(name, { comments });
          const runId = `r-restart-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            {
              verdict: "clean",
              answers: Arr.map(comments, (one) => ({
                id: String(one.id),
                answer: "disputed",
                note: `not ${one.id}`,
              })),
            },
          ]);
          const options = { entry: shipped("release"), runId, input: { mr: target } };
          yield* driven({ ...options, host: releaseHost({}, Effect.void, 2) }, () =>
            until(
              () => forge.model(),
              (model) => repliesOf(model).length === 2,
            ),
          );
          const status = yield* driven(
            { ...options, host: releaseHost(), restarted: true },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(Arr.map(repliesOf(model), (one) => one.body)).toEqual([
            `${commentUrl(name, 61)}\n\nNot changed: not 61${signed(runId)}`,
            `${commentUrl(name, 62)}\n\nNot changed: not 62${signed(runId)}`,
          ]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a comment left out of a round is carried into the next, and a round that answers nothing parks the Run`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const comments = [
            { id: 71, author: "bob", at: "2026-10-20T11:01:00Z", body: "rename this" },
            { id: 72, author: "carol", at: "2026-10-20T11:02:00Z", body: "split that" },
          ];
          const { bin, forge } = yield* releasable(name, { comments });
          const runId = `r-carried-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", answers: [{ id: "71", answer: "disputed", note: "kept" }] },
            { verdict: "clean", answers: [] },
          ]);
          const why = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            () =>
              until(
                () => parkedWhy(runId),
                (why) => pipe(why, Str.includes("answered none")),
              ),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(why).toBe(
            `answer-2 answered none of the comments it was given: ${commentUrl(name, 72)}. Repair it, then resume ${runId}.`,
          );
          expect(repliesOf(model)).toHaveLength(1);
          const second = yield* asked(runId, "answer-2");
          expect(second).toContain("split that");
          expect(second).not.toContain("rename this");
        }),
      ),
  );

  scenario(
    `release on ${name}: a check failing on the head a round pushed goes to a fix round, whose head is proved again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const comment = { id: 81, author: "bob", at: "2026-10-20T11:00:00Z", body: "rename" };
          const { bin, forge, head, changed } = yield* releasable(name, {
            ...UNAPPROVED[name],
            comments: [comment],
          });
          const runId = `r-fixround-${name}`;
          const flag = `${rig.root}/unit-${name}`;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(flag, "ok\n").pipe(Effect.orDie);
          yield* checkedBy(runId, "unit", "grep", ["-qx", "ok", flag]);
          const pushed = yield* agentPush(forge, yield* forge.model(), head);
          yield* rig.queueOutputs([
            PACKAGED,
            {
              writes: [...pushed.writes, { path: flag, text: "broken\n" }],
              sh: pushed.sh,
              output: {
                verdict: "clean",
                answers: [{ id: "81", answer: "fixed", commit: pushed.sha, note: "renamed" }],
              },
            },
            {
              writes: [{ path: flag, text: "ok\n" }],
              output: { verdict: "clean", fixed: [{ title: "unit failed" }] },
            },
          ]);
          yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.includes("approval")),
                );
                yield* until(
                  () => prompts(),
                  (typed) => Arr.some(typed, (one) => pipe(one, Str.includes("/fix-1.prompt.md"))),
                );
                yield* changed(approvedBy(name, "dave"));
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          const proved = Arr.map(yield* readVerifications(evidenceDir(dir, runId)), (one) => [
            one.end.head_sha,
            one.result,
          ]);
          expect(proved).toEqual([
            [head, "pass"],
            [pushed.sha, "fail"],
            [pushed.sha, "pass"],
          ]);
          expect(yield* asked(runId, "fix-1")).toContain("unit failed");
          expect(yield* clearance(runId, "fix-1")).toBe(
            `Cleared for this step: committing to the merge request's source branch on ${url} and pushing it with a plain push, never a force push.`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: four fix rounds that leave a check failing park the Run with why`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head } = yield* releasable(name);
          const runId = `r-unfixed-${name}`;
          yield* checkedBy(runId, "unit", "false");
          const tried = { verdict: "clean", fixed: [{ title: "unit failed" }] };
          yield* rig.queueOutputs([PACKAGED, tried, tried, tried, tried]);
          const why = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const why = yield* until(
                  () => parkedWhy(runId),
                  (why) => pipe(why, Str.includes("fix rounds")),
                );
                expect(yield* run.asked).toEqual([]);
                return why;
              }),
          );
          yield* bin.restore();
          expect(why).toBe(
            `The checks failed at ${pipe(head, Str.slice(0, 8))} after 4 fix rounds: unit failed. Repair it, then resume ${runId}.`,
          );
          expect(
            Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes("/fix-"))),
          ).toHaveLength(4);
        }),
      ),
  );

  scenario(
    `release on ${name}: a comment between go 1 and its answer sends the Run back to the wait, and go 2 is asked once it is answered`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-pinned-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", answers: [{ id: "91", answer: "disputed", note: "as meant" }] },
          ]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                const now = yield* forge.model();
                const late = { id: 91, author: "bob", at: "2026-10-20T11:00:00Z", body: "wait" };
                yield* forge.set({
                  ...now,
                  mrs: Arr.map(now.mrs, (one) => ({ ...one, comments: [late] })),
                });
                yield* run.answer("go-1", "Release");
                yield* goAsked(run.asked, "go-2");
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(repliesOf(model)).toHaveLength(1);
          expect(yield* runLog(runId)).toContain(
            `go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}: 1 unanswered comment(s)`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a go answered while the head's pipeline still runs waits it out and merges on that go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, changed } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-go-ci-${name}`;
          yield* rig.queueOutputs([PACKAGED, TAGGED]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* changed(STILL_RUNNING);
                yield* run.answer("go-1", "Release");
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.startsWith("CI")),
                );
                expect(yield* runLog(runId)).not.toContain("no longer holds");
                yield* changed(PIPELINE_PASSED);
                const end = yield* ended(run.status);
                expect(
                  Arr.filter(yield* run.asked, (row) => pipe(row.decision, Str.startsWith("go-"))),
                ).toHaveLength(1);
                return end;
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} merged at ${merged}, released as v1.2.0`);
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present___) =>
                Arr.map(present___, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a go whose pipeline fails while it still runs returns its claim and repairs before a fresh go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, reviewed, changed } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-go-ci-failed-${name}`;
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([PACKAGED, ciRepair(forge, yield* forge.model(), reviewed)]);
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* changed(STILL_RUNNING);
                yield* run.answer("go-1", "Release");
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.startsWith("CI")),
                );
                yield* changed({ checks: [{ name: "build", state: "failed" }], mergeable: "yes" });
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes("no longer holds")),
                );
                yield* until(
                  () => Effect.all({ model: forge.model(), on: awaitingOn(runId) }),
                  ({ model, on }) => model.mrs[0]?.head !== head && on !== "",
                );
                expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
                expect(yield* wasAsked(runId, "fix-1")).toBe(true);
                expect(Arr.map(yield* run.asked, (row) => row.decision)).toEqual(["go-1"]);
                expect((yield* forge.model()).merges ?? []).toEqual([]);
                expect((yield* forge.model()).tags ?? []).toEqual([]);
                yield* changed(PIPELINE_PASSED);
                const go = yield* goAsked(run.asked, "go-2");
                expect(go.prompt).toContain(
                  pipe((yield* forge.model()).mrs[0]!.head!, Str.slice(0, 8)),
                );
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          const at = pipe(head, Str.slice(0, 8));
          expect(yield* runLog(runId)).toMatch(
            new RegExp(`go 1 no longer holds for ${at}: the pipeline at ${at}, whose \\S+ failed`),
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a go whose head moves while its pipeline still runs no longer holds, naming the moved head`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, changed } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-go-ci-moved-${name}`;
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          const status = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* changed(STILL_RUNNING);
                yield* run.answer("go-1", "Release");
                yield* until(
                  () => awaitingOn(runId),
                  (on) => pipe(on, Str.startsWith("CI")),
                );
                moved = yield* pushedBySomebody(head);
                yield* changed({ ...PIPELINE_PASSED, head: moved });
                yield* goAsked(run.asked, "go-2");
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* runLog(runId)).toContain(
            `go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}: its head moved to ${pipe(moved, Str.slice(0, 8))}`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a comment while the claim is taken merges nothing, gives the claim back and asks again once it is answered`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head } = yield* releasable(name);
          claimed.length = 0;
          const runId = `r-claiming-${name}`;
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", answers: [{ id: "92", answer: "disputed", note: "as meant" }] },
          ]);
          const late = { id: 92, author: "bob", at: "2026-10-20T11:00:00Z", body: "wait" };
          const commented = Effect.gen(function* () {
            const now = yield* forge.model();
            yield* forge.set({
              ...now,
              mrs: Arr.map(now.mrs, (one) => ({ ...one, comments: [late] })),
            });
          });
          const status = yield* driven(
            {
              entry: shipped("release"),
              runId,
              input: { mr: target },
              host: releaseHost({}, commented),
            },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Release");
                yield* goAsked(run.asked, "go-2");
                yield* run.answer("go-2", "Finish");
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* runLog(runId)).toContain(
            `go 1 no longer holds for ${pipe(head, Str.slice(0, 8))}: 1 unanswered comment(s)`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: the host posts approval once through Slack and records the returned message's permalink`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, changed } = yield* releasable(name, UNAPPROVED[name]);
          slack = fakeSlack();
          yield* changed({ title: "Fix the settings" });
          const runId = `r-share-${name}`;
          yield* sharingIn("C123");
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          const { status, decisions } = yield* driven(
            { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                const share = yield* goAsked(run.asked, "share-for-approval");
                expect(share.prompt).toContain(mr);
                expect(share.prompt).toContain(pipe(head, Str.slice(0, 8)));
                expect(share.prompt).toContain("Check it first");
                expect(share.prompt).toContain("C123");
                expect(slack.calls).toEqual([{ method: "auth.test", parameters: {} }]);
                expect(optionsOf([share], "share-for-approval")).toEqual([
                  "Post for approval",
                  "Wait for changes",
                ]);
                expect(recommendedOf([share], "share-for-approval")).toEqual({
                  recommended: "Post for approval",
                  shortfall: null,
                });
                yield* run.answer("share-for-approval", "Post for approval");
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes(`shared ${mr}`)),
                );
                moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved });
                yield* until(
                  () => Effect.all([revParse("refs/heads/feature"), awaitingOn(runId)]),
                  ([at, on]) => at === moved && pipe(on, Str.includes("approval")),
                );
                yield* changed(approvedBy(name, "dave"));
                const go = yield* goAsked(run.asked, "go-1");
                expect(go.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                yield* run.answer("go-1", "Finish");
                const status = yield* ended(run.status);
                return { status, decisions: Arr.map(yield* run.asked, (row) => row.decision) };
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(Arr.filter(decisions, (one) => pipe(one, Str.startsWith("share")))).toEqual([
            "share-for-approval",
          ]);
          expect(yield* runLog(runId)).toContain(
            `shared ${mr} in C123 for approval: ${POSTED.link}`,
          );
          expect(
            Arr.filter(slack.calls, (call) => pipe(call.method, Str.startsWith("chat."))),
          ).toEqual([
            {
              method: "chat.postMessage",
              parameters: { channel: "C123", text: `<${mr}|Fix the settings>` },
            },
            {
              method: "chat.getPermalink",
              parameters: { channel: "D123", message_ts: "1503435956.000247" },
            },
          ]);
          expect(
            Arr.filter(slack.authorized, (call) => pipe(call.method, Str.startsWith("chat."))),
          ).toEqual([
            { method: "chat.postMessage", by: "user" },
            { method: "chat.getPermalink", by: "user" },
          ]);
          expect(Arr.filter(slack.authorized, (call) => call.by !== "user")).toEqual([]);
          expect(
            Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes(`/${runId}/share`))),
          ).toEqual([]);
          expect(repliesOf(model)).toEqual([]);
          expect(model.merges ?? []).toEqual([]);
        }),
      ),
  );
}

{
  const { mr, target } = RELEASING.gitlab;
  const options = (runId: string) => ({ entry: shipped("release"), runId, input: { mr: target } });

  scenario(
    "release with Slack absent in the registry asks the operator to share its address and sends no Slack requests",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-manually";
          yield* sharingIn("#frontend");
          yield* botLeftOver(hostOf().env, false);
          yield* signedInToSlack(hostOf().env, null);
          yield* rig.queueOutputs([PACKAGED]);
          const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              const share = yield* goAsked(run.asked, "share-for-approval");
              expect(share.prompt).toContain("Share it in #frontend yourself");
              expect(share.prompt).toContain(mr);
              expect(share.prompt).toContain("Not signed in to Slack on this Machine");
              expect(optionsOf([share], "share-for-approval")).toEqual([
                "I shared it",
                "Wait for changes",
              ]);
              expect(recommendedOf([share], "share-for-approval")).toEqual({
                recommended: "I shared it",
                shortfall: null,
              });
              yield* run.answer("share-for-approval", "I shared it");
              yield* changed(approvedBy("gitlab", "dave"));
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* runLog(runId)).toContain(`shared by the operator: ${mr} in #frontend`);
          expect(
            Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.run"),
          ).toHaveLength(1);
          expect(slack.calls).toEqual([]);
        }),
      ),
  );

  once(
    "release on gitlab: Wait for changes shares nothing, is asked again only at a new head, and a teammate's approval goes on to go 1",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-wait";
          yield* sharingIn("#frontend");
          yield* rig.queueOutputs([PACKAGED]);
          let moved = "";
          const { status, decisions } = yield* driven(
            { ...options(runId), host: releaseHost() },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "share-for-approval");
                yield* run.answer("share-for-approval", "Wait for changes");
                moved = yield* pushedBySomebody(head);
                yield* changed({ head: moved });
                const again = yield* goAsked(run.asked, "share-for-approval-2");
                expect(again.prompt).toContain(pipe(moved, Str.slice(0, 8)));
                yield* run.answer("share-for-approval-2", "Wait for changes");
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes(`not shared at ${pipe(moved, Str.slice(0, 8))}`)),
                );
                yield* changed(approvedBy("gitlab", "dave"));
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                const status = yield* ended(run.status);
                return { status, decisions: Arr.map(yield* run.asked, (row) => row.decision) };
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(Arr.filter(decisions, (one) => pipe(one, Str.startsWith("share")))).toEqual([
            "share-for-approval",
            "share-for-approval-2",
          ]);
          expect(yield* runLog(runId)).toContain(
            `not shared at ${pipe(head, Str.slice(0, 8))}: waiting for ${mr} to change`,
          );
          expect(
            Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes(`/${runId}/share`))),
          ).toEqual([]);
        }),
      ),
  );

  once(
    "release on gitlab: sharing turned on with no channel says so on the Run's log and asks nothing",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-nowhere";
          yield* sharingIn(null);
          yield* rig.queueOutputs([PACKAGED]);
          const decisions = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* until(
                () => awaitingOn(runId),
                (on) => pipe(on, Str.includes("approval")),
              );
              yield* changed(approvedBy("gitlab", "dave"));
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              yield* ended(run.status);
              return Arr.map(yield* run.asked, (row) => row.decision);
            }),
          );
          yield* bin.restore();
          expect(Arr.filter(decisions, (one) => pipe(one, Str.startsWith("share")))).toEqual([]);
          expect(yield* runLog(runId)).toContain(
            "release.share_for_approval is on but release.approval_channel names no channel, so nothing is shared for approval",
          );
        }),
      ),
  );

  once(
    "release on gitlab: channel_not_found is recorded and the host continues to its review wait",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-failed";
          yield* sharingIn("#frontend");
          slack.refuse("channel_not_found", "chat.postMessage");
          yield* rig.queueOutputs([PACKAGED]);
          const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "share-for-approval");
              yield* run.answer("share-for-approval", "Post for approval");
              yield* until(
                () => runLog(runId),
                (log) => pipe(log, Str.includes("did not share")),
              );
              yield* until(
                () => awaitingOn(runId),
                (on) => pipe(on, Str.includes("approval")),
              );
              yield* changed(approvedBy("gitlab", "dave"));
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* runLog(runId)).toContain(
            `did not share ${mr} in #frontend: Slack chat.postMessage: channel_not_found`,
          );
          expect(
            Arr.filter(slack.calls, (call) => call.method === "chat.postMessage"),
          ).toHaveLength(1);
          expect(Arr.some(slack.calls, (call) => call.method === "chat.getPermalink")).toBe(false);
        }),
      ),
  );

  const sharedByHand = (runId: string, user: string | null, said: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
      yield* sharingIn("#frontend");
      yield* signedInToSlack(hostOf().env, user);
      yield* rig.queueOutputs([PACKAGED]);
      const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
        Effect.gen(function* () {
          const share = yield* goAsked(run.asked, "share-for-approval");
          expect(share.prompt).toContain("Share it in #frontend yourself");
          for (const one of said) {
            expect(share.prompt).toContain(one);
          }
          expect(optionsOf([share], "share-for-approval")).toEqual([
            "I shared it",
            "Wait for changes",
          ]);
          yield* run.answer("share-for-approval", "I shared it");
          yield* changed(approvedBy("gitlab", "dave"));
          yield* goAsked(run.asked, "go-1");
          yield* run.answer("go-1", "Finish");
          return yield* ended(run.status);
        }),
      );
      yield* bin.restore();
      expect(outcomeText(status)).toBe(`${mr} was left open`);
      expect(Arr.filter(slack.calls, (call) => call.method === "chat.postMessage")).toEqual([]);
    });

  once(
    "release on gitlab: a Machine with only an older Collie's Slack bot token asks the human to sign in, share it by hand, and posts nothing",
    () =>
      runEffect(
        sharedByHand("r-share-bot-only", null, [
          "Collie no longer posts with a Slack bot token: sign in to Slack",
          "Sign in to Slack in Desktop Settings › Connections",
        ]),
      ),
  );

  once(
    "release on gitlab: a Slack user token that is someone else's asks the human to share it, logs why and posts nothing",
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = "r-share-not-yours";
          yield* sharedByHand(runId, "U999", ["token belongs to U456, not U999", "sign in again"]);
          expect(yield* runLog(runId)).toContain("token belongs to U456, not U999");
        }),
      ),
  );

  once(
    "release on gitlab: Slack refusing the human's share with not_in_channel posts nothing more, and never as the bot",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-not-in-channel";
          yield* sharingIn("#frontend");
          slack.refuse("not_in_channel", "chat.postMessage");
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "share-for-approval");
              yield* run.answer("share-for-approval", "Post for approval");
              yield* until(
                () => awaitingOn(runId),
                (on) => pipe(on, Str.includes("approval")),
              );
              yield* changed(approvedBy("gitlab", "dave"));
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(yield* runLog(runId)).toContain(
            `did not share ${mr} in #frontend: Slack chat.postMessage: not_in_channel`,
          );
          expect(
            Arr.filter(slack.authorized, (call) => call.method === "chat.postMessage"),
          ).toEqual([{ method: "chat.postMessage", by: "user" }]);
          expect(Arr.filter(slack.authorized, (call) => call.by === "bot")).toEqual([]);
        }),
      ),
  );

  once(
    "release on gitlab: a missing permalink still counts as shared and a host restart does not repost",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-no-permalink";
          yield* sharingIn("C123");
          slack.refuse("channel_not_found", "chat.getPermalink");
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "share-for-approval");
              yield* run.answer("share-for-approval", "Post for approval");
              yield* until(
                () => awaitingOn(runId),
                (on) => pipe(on, Str.includes("approval")),
              );
            }),
          );
          yield* changed(approvedBy("gitlab", "dave"));
          const status = yield* driven(
            { ...options(runId), host: releaseHost(), restarted: true },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* runLog(runId)).toContain(
            `shared ${mr} in C123 for approval: permalink missing: Slack chat.getPermalink: channel_not_found`,
          );
          expect(
            Arr.filter(slack.calls, (call) => call.method === "chat.postMessage"),
          ).toHaveLength(1);
          expect(
            Arr.filter(slack.calls, (call) => call.method === "chat.getPermalink"),
          ).toHaveLength(1);
        }),
      ),
  );

  once(
    "release on gitlab: a host restarted after sharing was turned off still asks what it asked, and a share that posted nothing says why",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-replayed";
          yield* sharingIn("#frontend");
          slack.refuse("not_in_channel", "chat.postMessage");
          yield* rig.queueOutputs([PACKAGED]);
          yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            goAsked(run.asked, "share-for-approval"),
          );
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${rig.userDir}/config.json`, asJson({})).pipe(Effect.orDie);
          const status = yield* driven(
            { ...options(runId), host: releaseHost(), restarted: true },
            (run) =>
              Effect.gen(function* () {
                yield* run.answer("share-for-approval", "Post for approval");
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes("did not share")),
                );
                yield* changed(approvedBy("gitlab", "dave"));
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(yield* runLog(runId)).toContain(
            `did not share ${mr} in #frontend: Slack chat.postMessage: not_in_channel`,
          );
        }),
      ),
  );

  once(
    "release on gitlab: Wait for changes is not asked again after a round of replies leaves the head where it was",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-same-head";
          yield* sharingIn("#frontend");
          yield* rig.queueOutputs([
            PACKAGED,
            { verdict: "clean", answers: [{ id: "96", answer: "disputed", note: "as meant" }] },
          ]);
          const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "share-for-approval");
              const late = { id: 96, author: "bob", at: "2026-10-20T11:00:00Z", body: "wait" };
              yield* changed({ comments: [late] });
              yield* run.answer("share-for-approval", "Wait for changes");
              const [, rows] = yield* until(
                () => Effect.all([forge.model(), run.asked, awaitingOn(runId)]),
                ([model, rows, on]) =>
                  repliesOf(model).length === 1 &&
                  (pipe(on, Str.includes("approval")) ||
                    Arr.some(rows, (row) => row.decision === "share-for-approval-2")),
              );
              expect(
                Arr.filter(
                  Arr.map(rows, (row) => row.decision),
                  (one) => pipe(one, Str.startsWith("share")),
                ),
              ).toEqual(["share-for-approval"]);
              yield* changed(approvedBy("gitlab", "dave"));
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
        }),
      ),
  );

  once("release on gitlab: sharing on for an approved merge request asks nothing", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin } = yield* releasable("gitlab");
        const runId = "r-share-approved";
        yield* sharingIn("#frontend");
        yield* rig.queueOutputs([PACKAGED]);
        const decisions = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
          Effect.gen(function* () {
            const rows = yield* until(
              () => run.asked,
              (rows) =>
                Arr.some(
                  rows,
                  (row) => row.decision === "go-1" || row.decision === "share-for-approval",
                ),
            );
            if (Arr.some(rows, (row) => row.decision === "go-1")) {
              yield* run.answer("go-1", "Finish");
              yield* ended(run.status);
            }
            return Arr.map(rows, (row) => row.decision);
          }),
        );
        yield* bin.restore();
        expect(decisions).toEqual(["go-1"]);
      }),
    ),
  );

  once("release on gitlab: a share that posted nothing is asked again at the next head", () =>
    runEffect(
      Effect.gen(function* () {
        const { bin, head, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
        const runId = "r-share-failed-moved";
        yield* sharingIn("#frontend");
        slack.refuse("not_in_channel", "chat.postMessage");
        yield* rig.queueOutputs([PACKAGED]);
        const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
          Effect.gen(function* () {
            yield* goAsked(run.asked, "share-for-approval");
            yield* run.answer("share-for-approval", "Post for approval");
            yield* until(
              () => runLog(runId),
              (log) => pipe(log, Str.includes("did not share")),
            );
            const moved = yield* pushedBySomebody(head);
            yield* changed({ head: moved });
            const again = yield* goAsked(run.asked, "share-for-approval-2");
            expect(again.prompt).toContain(pipe(moved, Str.slice(0, 8)));
            yield* run.answer("share-for-approval-2", "Wait for changes");
            yield* changed(approvedBy("gitlab", "dave"));
            yield* goAsked(run.asked, "go-1");
            yield* run.answer("go-1", "Finish");
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();
        expect(outcomeText(status)).toBe(`${mr} was left open`);
      }),
    ),
  );

  once(
    "release on gitlab: Post for approval answered after a teammate approved posts nothing",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, changed } = yield* releasable("gitlab", UNAPPROVED.gitlab);
          const runId = "r-share-late";
          yield* sharingIn("#frontend");
          yield* rig.queueOutputs([PACKAGED]);
          const status = yield* driven({ ...options(runId), host: releaseHost() }, (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "share-for-approval");
              yield* changed(approvedBy("gitlab", "dave"));
              yield* run.answer("share-for-approval", "Post for approval");
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(
            Arr.filter(yield* prompts(), (one) => pipe(one, Str.includes(`/${runId}/share`))),
          ).toEqual([]);
          expect(yield* runLog(runId)).toContain(
            `not shared: ${mr} no longer waits for a teammate's approval`,
          );
        }),
      ),
  );
}

const followUpOffered = (name: Shipped, id: string, target: string) =>
  Effect.gen(function* () {
    const declared = yield* loadEntry(shipped(name)).pipe(
      Effect.map((described) => declaredByModule(described.metadata)),
      Effect.orDie,
    );
    const facts: ActionFacts = {
      outcome: "unspecified",
      succeeded: false,
      branch: null,
      mrUrl: null,
      planIssues: 0,
      disposed: false,
      openFindings: 0,
      diffTarget: target,
      claim: "project",
    };
    return Arr.some(offersFrom(declared, facts, { self: idOf(name) }), (offer) => offer.id === id);
  });

const releaseAgainOffered = (target: string) => followUpOffered("release", "release-again", target);

const TAG_JOBS = ["build", "deploy-stage", "e2e-stage", "deploy-production"] as const;
type TagJob = (typeof TAG_JOBS)[number];

const tagJob = (name: MrForge, job: TagJob) => {
  const id = TAG_JOBS.indexOf(job) + 1;
  return name === "gitlab"
    ? `https://gitlab.example.com/group/app/-/jobs/${id}`
    : `https://github.com/owner/repo/actions/runs/7/job/${id}`;
};

const stagedTag = (name: MrForge) => ({
  ...TAGGED,
  pipeline_url: PIPELINE_OF[name],
  stage_jobs: ["deploy-stage", "e2e-stage"],
  production_jobs: [{ name: "deploy-production", url: `${RELEASING[name].url}/said-by-the-agent` }],
});

const deploys = (stage: string, production: string) => [
  { name: "stage", tier: "staging", deployed: stage, job: "deploy-stage" },
  { name: "production", tier: "production", deployed: production },
];

const stageable = (
  name: MrForge,
  states: Partial<Record<TagJob, "passed" | "failed" | "manual" | "running">> = {},
) =>
  Effect.gen(function* () {
    const made = yield* releasable(name);
    const jobs = {
      build: "passed",
      "deploy-stage": "passed",
      "e2e-stage": "passed",
      "deploy-production": "manual",
      ...states,
    } as const;
    const model: ForgeModel = {
      ...(yield* made.forge.model()),
      environments: deploys(made.merged, made.base),
      runs: {
        "7": {
          ...tagRun(made.merged),
          status: name === "gitlab" ? "manual" : "waiting",
          jobs: Arr.map(TAG_JOBS, (job) => ({ name: job, state: jobs[job] })),
        },
      },
    };
    yield* made.forge.set(model);
    const now = (over: Partial<ForgeModel>) =>
      Effect.map(made.forge.model(), (current) => ({ ...current, ...over }));
    return { ...made, model, now };
  });

const waiting = (name: MrForge) => `\`deploy-production\` at ${tagJob(name, "deploy-production")}`;

const clearedJob = (name: MrForge) =>
  `\`deploy-production\` at ${name === "gitlab" ? "/-/jobs/4" : "/actions/runs/7/job/4"}`;

const MONOREPO_ASSESSED = { ...APP_ASSESSED, applications: ["spilnu", "happytiger"] };

{
  const { mr, target } = RELEASING.gitlab;
  const helleRun = (runId: string, helle: () => HelleSays) => ({
    entry: shipped("release"),
    runId,
    input: { mr: target },
    host: releaseHost({}, Effect.void, Infinity, helle),
  });
  const carried = (
    run: { readonly answer: (decision: string, value: string) => Effect.Effect<void> },
    forge: Effect.Success<ReturnType<typeof stageable>>["forge"],
    runId: string,
    merged: string,
  ) =>
    Effect.gen(function* () {
      yield* run.answer("production", "Leave production to me");
      yield* until(
        () => parkedWhy(runId),
        (why) => why !== "",
      );
      yield* forge.set({ ...(yield* forge.model()), environments: deploys(merged, merged) });
    });

  scenario(
    "release: a monorepo's release holds the Helle claim of every application it deploys before it merges",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* stageable("gitlab");
          claimed.length = 0;
          claimedFor.length = 0;
          const runId = "r-helle-monorepo";
          yield* rig.queueOutputs([MONOREPO_ASSESSED, stagedTag("gitlab")]);
          yield* driven(
            helleRun(runId, () => ({
              said: ["✓ this Run holds happytiger", "✓ this Run holds spilnu"],
              held: { slugs: ["happytiger", "spilnu"] },
            })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                yield* goAsked(run.asked, "production");
                yield* carried(run, forge, runId, merged);
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(claimedFor).toEqual([
            { applications: ["spilnu", "happytiger"], jobs: ["deploy-stage"] },
          ]);
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr((yield* forge.model()).merges), (present____) =>
                Arr.map(present____, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          const log = yield* runLog(runId);
          expect(log).toContain("holds happytiger");
          expect(log).toContain("holds spilnu");
        }),
      ),
  );

  scenario(
    "release: a release whose Helle projects cannot be resolved asks the human before any merge, and Finish merges nothing",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* stageable("gitlab");
          claimed.length = 0;
          const runId = "r-helle-unknown";
          yield* rig.queueOutputs([MONOREPO_ASSESSED]);
          const why = "no Helle project in spilnu/frontend's group for the application newapp";
          const status = yield* driven(
            helleRun(runId, () => ({ held: { unresolved: why } })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                const unclaimed = yield* goAsked(run.asked, "go-1.claim.unclaimed");
                expect(unclaimed.prompt).toContain(why);
                expect(optionsOf([unclaimed], "go-1.claim.unclaimed")).toEqual([
                  "Try again",
                  "Release without a Helle claim",
                  "Finish",
                ]);
                expect(recommendedOf([unclaimed], "go-1.claim.unclaimed")).toEqual({
                  recommended: "Try again",
                  shortfall: null,
                });
                expect((yield* forge.model()).merges ?? []).toEqual([]);
                yield* run.answer("go-1.claim.unclaimed", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          const model = yield* forge.model();
          expect(model.merges ?? []).toEqual([]);
          expect(model.mrs[0]?.state).toBe("open");
          expect(claimed).toEqual([`release ${runId}`]);
        }),
      ),
  );

  scenario(
    "release: a claim already the operator's own is taken over only on their say, and No is recommended",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* stageable("gitlab");
          claimed.length = 0;
          const runId = "r-helle-adopt";
          yield* rig.queueOutputs([MONOREPO_ASSESSED]);
          const status = yield* driven(
            helleRun(runId, () => ({ adopts: true, held: { slugs: ["project"] } })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                const adopt = yield* goAsked(run.asked, "adopt-claim");
                expect(optionsOf([adopt], "adopt-claim")).toEqual(["yes", "no"]);
                expect(recommendedOf([adopt], "adopt-claim")).toEqual({
                  recommended: "no",
                  shortfall: null,
                });
                yield* run.answer("adopt-claim", "no");
                const unclaimed = yield* goAsked(run.asked, "go-1.claim.unclaimed");
                expect(unclaimed.prompt).toContain("was already yours and was not taken over");
                yield* run.answer("go-1.claim.unclaimed", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect((yield* forge.model()).merges ?? []).toEqual([]);
        }),
      ),
  );

  for (const answer of ["Finish", "Release without a Helle claim"]) {
    scenario(
      `release: a claim Helle will not take back parks the release on ${answer}, unmerged, naming it`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, forge } = yield* stageable("gitlab");
            claimed.length = 0;
            refusedBack.length = 0;
            refusedBack.push(["happytiger"]);
            const runId = `r-helle-kept-${answer === "Finish" ? "finish" : "without"}`;
            yield* rig.queueOutputs([MONOREPO_ASSESSED]);
            const why = "helle POST /projects/spilnu/claim answered 500: down";
            yield* driven(
              helleRun(runId, () => ({ held: { unresolved: why } })),
              (run) =>
                Effect.gen(function* () {
                  yield* goAsked(run.asked, "go-1");
                  yield* run.answer("go-1", "Merge, tag and stage");
                  yield* goAsked(run.asked, "go-1.claim.unclaimed");
                  yield* run.answer("go-1.claim.unclaimed", answer);
                  const parked = yield* until(
                    () => parkedWhy(runId),
                    (said) => said !== "",
                  );
                  expect(parked).toContain("happytiger");
                  expect((yield* run.status).status).not.toBe("complete");
                }),
            );
            yield* bin.restore();
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect(yield* runLog(runId)).not.toContain("released without a Helle claim");
          }),
        ),
    );
  }

  scenario(
    "release: a claim Helle will not take back parks the release, unmerged, on an answer that reached the engine before the Run awaited it",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge } = yield* stageable("gitlab");
          claimed.length = 0;
          refusedBack.length = 0;
          refusedBack.push(["happytiger"]);
          const runId = "r-helle-kept-early";
          yield* rig.queueOutputs([MONOREPO_ASSESSED]);
          const why = "helle POST /projects/spilnu/claim answered 500: down";
          const early = answeredEarly(
            "go-1.claim.unclaimed",
            helleRun(runId, () => ({ held: { unresolved: why } })).host,
          );
          const [status, model] = yield* driven(
            {
              ...helleRun(runId, () => ({ held: { unresolved: why } })),
              host: early.host,
              reached: early.reached,
            },
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                yield* Deferred.await(early.held);
                yield* run.answer("go-1.claim.unclaimed", "Release without a Helle claim");
                const merged = forge
                  .model()
                  .pipe(Effect.map((model) => (model.merges ?? []).length > 0));
                yield* until(
                  () => Effect.all([run.taken("go-1.claim.unclaimed"), merged]),
                  ([taken, merged]) => taken || merged,
                );
                return yield* until(
                  () => Effect.all([run.status, forge.model()]),
                  ([status, model]) =>
                    status.status !== "pending" || (model.merges ?? []).length > 0,
                );
              }),
          );
          yield* bin.restore();
          expect(model.merges ?? []).toEqual([]);
          expect(status.status).toBe("suspended");
          expect(yield* parkedWhy(runId)).toContain("happytiger");
          expect(yield* runLog(runId)).not.toContain("released without a Helle claim");
        }),
      ),
  );

  scenario(
    "release: a release goes on without a Helle claim only on the human's recorded say",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* stageable("gitlab");
          claimed.length = 0;
          const runId = "r-helle-without";
          yield* rig.queueOutputs([MONOREPO_ASSESSED, stagedTag("gitlab")]);
          const why = "helle has 2 projects matching monorepo: monorepo, monorepo-legacy";
          yield* driven(
            helleRun(runId, () => ({ held: { unresolved: why } })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                yield* goAsked(run.asked, "go-1.claim.unclaimed");
                yield* run.answer("go-1.claim.unclaimed", "Release without a Helle claim");
                yield* goAsked(run.asked, "production");
                yield* carried(run, forge, runId, merged);
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr((yield* forge.model()).merges), (present_____) =>
                Arr.map(present_____, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`release ${runId}`]);
          expect(
            occurrences(
              yield* runLog(runId),
              `released without a Helle claim on the human's say: ${why}`,
            ),
          ).toBe(1);
        }),
      ),
  );

  scenario(
    "release: a repository with no Helle project releases without asking about the claim, and says so once",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* stageable("gitlab");
          claimed.length = 0;
          const runId = "r-helle-none";
          yield* rig.queueOutputs([MONOREPO_ASSESSED, stagedTag("gitlab")]);
          const why = "no Helle project for monorepo, its applications or its deploy jobs";
          yield* driven(
            helleRun(runId, () => ({ held: { none: why } })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                expect(yield* openAfter(run.asked, "go-1")).toEqual(["production"]);
                yield* carried(run, forge, runId, merged);
                yield* ended(run.status);
                expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain(
                  "go-1.claim.unclaimed",
                );
              }),
          );
          yield* bin.restore();
          expect(Arr.map((yield* forge.model()).merges ?? [], (one) => one.sha)).toEqual([head]);
          expect(claimed).toEqual([]);
          expect(occurrences(yield* runLog(runId), `no Helle claim to take: ${why}`)).toBe(1);
        }),
      ),
  );

  scenario(
    "release: a Helle claim someone else holds keeps the release waiting, unmerged, until it is this Run's",
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged } = yield* stageable("gitlab");
          claimed.length = 0;
          const runId = "r-helle-held";
          yield* rig.queueOutputs([MONOREPO_ASSESSED, stagedTag("gitlab")]);
          const free = yield* Deferred.make<void>();
          yield* driven(
            helleRun(runId, () => ({
              said: ["⏳ waiting for spilnu — position 1"],
              waits: Deferred.await(free),
              held: { slugs: ["happytiger", "spilnu"] },
            })),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                yield* until(
                  () => runLog(runId),
                  (log) => pipe(log, Str.includes("waiting for spilnu")),
                );
                yield* Effect.sleep("300 millis");
                expect((yield* forge.model()).merges ?? []).toEqual([]);
                expect((yield* run.status).status).not.toBe("complete");
                yield* Deferred.succeed(free, undefined);
                yield* goAsked(run.asked, "production");
                yield* carried(run, forge, runId, merged);
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr((yield* forge.model()).merges), (present______) =>
                Arr.map(present______, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );
}

for (const name of ["gitlab", "github"] as const) {
  const { mr, url, target } = RELEASING[name];
  const options = (runId: string, ends: Ends = {}) => ({
    entry: shipped("release"),
    runId,
    input: { mr: target },
    host: releaseHost(ends),
  });
  const staged = (run: {
    readonly asked: Parameters<typeof goAsked>[0];
    readonly answer: (decision: string, value: string) => Effect.Effect<void>;
  }) =>
    Effect.gen(function* () {
      yield* goAsked(run.asked, "go-1");
      yield* run.answer("go-1", "Merge, tag and stage");
      return yield* goAsked(run.asked, "production");
    });

  scenario(
    `release on ${name}: an application is merged, tagged and staged, sent to production on go 2, and waited on until production carries it, under the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, now } = yield* stageable(name);
          claimed.length = 0;
          const runId = `r-app-prod-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              const go = yield* goAsked(run.asked, "go-1");
              expect(go.shipping).toEqual({ action: "merge", head, target: "main" });
              expect(optionsOf([go], "go-1")).toEqual(["Merge, tag and stage", "Finish"]);
              expect(recommendedOf([go], "go-1")).toEqual({
                recommended: "Merge, tag and stage",
                shortfall: null,
              });
              expect(go.prompt).toContain(pipe(head, Str.slice(0, 8)));
              expect(go.prompt).toContain("stage gets the tag; production waits for a second go");
              expect(claimed).toEqual([]);
              yield* run.answer("go-1", "Merge, tag and stage");
              const production = yield* goAsked(run.asked, "production");
              expect(production.shipping).toEqual({ action: "deploy", tag: "v1.2.0" });
              expect(yield* readStageProof(runDir(dir, runId))).toEqual({
                head: merged,
                tag: "v1.2.0",
                proved: true,
                why: null,
              });
              expect(optionsOf([production], "production")).toEqual([
                "Send to production",
                "Leave production to me",
              ]);
              expect(recommendedOf([production], "production")).toEqual({
                recommended: "Send to production",
                shortfall: null,
              });
              expect(production.prompt).toContain("v1.2.0");
              expect(production.prompt).toContain(
                `stage carries \`${pipe(merged, Str.slice(0, 8))}\``,
              );
              expect(production.prompt).toContain(waiting(name));
              expect(claimed).toEqual([`claim ${runId}`]);
              expect(yield* wasAsked(runId, "production")).toBe(false);
              const played = yield* now({ environments: deploys(merged, merged) });
              yield* rig.queueOutputs([
                APP_ASSESSED,
                stagedTag(name),
                {
                  writes: [forge.holding(played)],
                  output: { verdict: "clean", played: ["deploy-production"] },
                },
              ]);
              yield* run.answer("production", "Send to production");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present_______) =>
                Arr.map(present_______, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* clearance(runId, "tag")).toBe(
            `Cleared for this step: a release commit to ${url}'s default branch, where it makes one; pushing an annotated version tag to origin, with no forge release; playing, retrying and watching the tag's stage deploy and check jobs; rolling stage back to the newest release production carries; never a production job.`,
          );
          expect(yield* clearance(runId, "production")).toBe(
            `Cleared for this step: playing ${clearedJob(name)} on ${url}, and no other job.`,
          );
          expect(yield* asked(runId, "tag")).toContain("`deploy-stage`");
          const other = new RegExp(`\\b${name === "gitlab" ? "gh" : "glab"}\\b`);
          for (const step of ["tag", "production"]) {
            expect(yield* asked(runId, step)).not.toMatch(other);
          }
          expect(yield* parkedWhy(runId)).toBe("");
        }),
      ),
  );

  scenario(
    `release on ${name}: Leave production to me plays nothing and waits, naming the job, until production carries the merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged, now } = yield* stageable(name);
          claimed.length = 0;
          const runId = `r-app-leave-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* staged(run);
              yield* run.answer("production", "Leave production to me");
              expect(
                yield* until(
                  () => parkedWhy(runId),
                  (why) => why !== "",
                ),
              ).toBe(
                `Waiting for production: play ${waiting(name)}. The claim on \`project\` is held until the forge shows production carries \`${pipe(merged, Str.slice(0, 8))}\`.`,
              );
              expect(claimed).toEqual([`claim ${runId}`]);
              yield* forge.set(yield* now({ environments: deploys(merged, merged) }));
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(yield* clearance(runId, "production")).toBe("");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a stage check failing after the merge is rolled back, gives the claim back and fails, asking no go 2`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, base, merged, model } = yield* stageable(name, {
            "e2e-stage": "failed",
          });
          claimed.length = 0;
          const runId = `r-app-rollback-${name}`;
          yield* rig.queueOutputs([
            APP_ASSESSED,
            stagedTag(name),
            {
              writes: [forge.holding({ ...model, environments: deploys(base, base) })],
              output: { verdict: "clean", stage: "v1.1.0" },
            },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Merge, tag and stage");
              const end = yield* ended(run.status);
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("production");
              return end;
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, but stage failed after the merge: \`e2e-stage\` failed on v1.2.0's pipeline at ${PIPELINE_OF[name]}. Stage is back on what production carries, nothing went to production, and the merge stands: the fix is a new merge request`,
          );
          expect(yield* asked(runId, "rollback")).toContain("`e2e-stage` failed");
          expect(yield* clearance(runId, "rollback")).toBe(
            `Cleared for this step: rolling ${url}'s stage back to the newest release production carries, never a production job.`,
          );
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a stage agent reporting findings with no tag fails with its findings and sends nothing to production`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, merged } = yield* stageable(name);
          claimed.length = 0;
          const runId = `r-app-findings-${name}`;
          yield* rig.queueOutputs([
            APP_ASSESSED,
            {
              verdict: "findings",
              tag: " ",
              findings: [{ severity: "blocker", title: "the tag pipeline would not start" }],
            },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Merge, tag and stage");
              const end = yield* ended(run.status);
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("production");
              return end;
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, but nothing was released: - [blocker] the tag pipeline would not start`,
          );
          expect(yield* clearance(runId, "production")).toBe("");
          expect(yield* clearance(runId, "rollback")).toBe("");
        }),
      ),
  );

  scenario(
    `release on ${name}: a stage agent that pushed its tag and reports findings is still read, rolled back and gives the claim back`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, base, merged, model } = yield* stageable(name, {
            "e2e-stage": "failed",
          });
          claimed.length = 0;
          const runId = `r-app-tagged-findings-${name}`;
          yield* rig.queueOutputs([
            APP_ASSESSED,
            {
              ...stagedTag(name),
              verdict: "findings",
              findings: [{ severity: "blocker", title: "e2e-stage failed on stage" }],
            },
            {
              writes: [forge.holding({ ...model, environments: deploys(base, base) })],
              output: { verdict: "clean", stage: "v1.1.0" },
            },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Merge, tag and stage");
              const end = yield* ended(run.status);
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("production");
              return end;
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, but stage failed after the merge: \`e2e-stage\` failed on v1.2.0's pipeline at ${PIPELINE_OF[name]}. Stage is back on what production carries, nothing went to production, and the merge stands: the fix is a new merge request`,
          );
          expect(yield* asked(runId, "rollback")).toContain("`e2e-stage` failed");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: a rollback the forge cannot show fails the Run, keeps the claim and offers Release again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, merged } = yield* stageable(name, { "e2e-stage": "failed" });
          claimed.length = 0;
          const runId = `r-app-unshown-${name}`;
          yield* rig.queueOutputs([
            APP_ASSESSED,
            stagedTag(name),
            { verdict: "clean", stage: "v1.1.0" },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Merge, tag and stage");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, but stage failed after the merge: \`e2e-stage\` failed on v1.2.0's pipeline at ${PIPELINE_OF[name]}. Its rollback is not shown: stage still carries ${pipe(merged, Str.slice(0, 8))}`,
          );
          expect(claimed).toEqual([`claim ${runId}`]);
          expect(yield* releaseAgainOffered(target)).toBe(true);
        }),
      ),
  );

  scenario(
    `release on ${name}: a failed job of the tag's pipeline fails the read-back, keeps the claim and asks no go 2`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, merged } = yield* stageable(name, { build: "failed" });
          claimed.length = 0;
          const runId = `r-app-failed-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Merge, tag and stage");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, but v1.2.0 is not ready for production: \`build\` failed on v1.2.0's pipeline at ${PIPELINE_OF[name]}`,
          );
          expect(yield* clearance(runId, "rollback")).toBe("");
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: Send to production after somebody already played the job plays nothing twice, and waits`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged, now, model } = yield* stageable(name);
          claimed.length = 0;
          const runId = `r-app-played-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* staged(run);
              const started = Arr.map(model.runs!["7"]!.jobs!, (job) =>
                job.name === "deploy-production" ? { ...job, state: "running" as const } : job,
              );
              yield* forge.set(
                yield* now({
                  runs: { "7": { ...tagRun(merged), status: "running", jobs: started } },
                }),
              );
              yield* run.answer("production", "Send to production");
              yield* until(
                () => awaitingOn(runId),
                (on) => on !== "",
              );
              yield* forge.set(yield* now({ environments: deploys(merged, merged) }));
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(yield* clearance(runId, "production")).toBe("");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: Send to production after the tag moved plays nothing, fails and keeps the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, base, merged } = yield* stageable(name);
          claimed.length = 0;
          const runId = `r-app-moved-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* staged(run);
              yield* exec(["git", "tag", "-fa", "v1.2.0", "-m", "moved", base], {
                cwd: rig.projectDir,
              });
              yield* exec(["git", "push", "-qf", "origin", "v1.2.0"], { cwd: rig.projectDir });
              yield* run.answer("production", "Send to production");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged} and tagged v1.2.0, but nothing was sent to production: v1.2.0 on origin does not carry the merged commit ${pipe(merged, Str.slice(0, 8))}`,
          );
          expect(yield* clearance(runId, "production")).toBe("");
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: Release again after a failure past the merge asks go 2 afresh, and succeeds once production carries the merge`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged, now } = yield* stageable(name, { build: "failed" });
          claimed.length = 0;
          const first = `r-app-first-${name}`;
          const again = `r-app-again-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name), APP_ASSESSED, stagedTag(name)]);
          const failure = outcomeText(
            yield* driven(options(first), (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                return yield* ended(run.status);
              }),
            ),
          );
          expect(claimed).toEqual([`claim ${first}`]);
          const fixed = Arr.map(TAG_JOBS, (job) => ({
            name: job,
            state: job === "deploy-production" ? ("manual" as const) : ("passed" as const),
          }));
          yield* forge.set(
            yield* now({ runs: { "7": { ...tagRun(merged), status: "manual", jobs: fixed } } }),
          );
          const status = yield* driven(
            options(again, { [first]: { succeeded: false, failure } }),
            (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "production");
                expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("go-1");
                yield* run.answer("production", "Leave production to me");
                yield* until(
                  () => parkedWhy(again),
                  (why) => why !== "",
                );
                yield* forge.set(yield* now({ environments: deploys(merged, merged) }));
                return yield* ended(run.status);
              }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(model.merges ?? []).toHaveLength(1);
          expect(claimed).toEqual([`claim ${first}`, `claim ${again}`, `release ${again}`]);
          expect(yield* asked(again, "tag")).toContain(
            `recovers the release of ${mr} that ${first} merged`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: Release again where production already carries the merge asks nothing and ends at once`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, merged, now } = yield* stageable(name, { build: "failed" });
          claimed.length = 0;
          const first = `r-app-live-first-${name}`;
          const again = `r-app-live-again-${name}`;
          yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name), APP_ASSESSED, stagedTag(name)]);
          const failure = outcomeText(
            yield* driven(options(first), (run) =>
              Effect.gen(function* () {
                yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Merge, tag and stage");
                return yield* ended(run.status);
              }),
            ),
          );
          yield* forge.set(yield* now({ environments: deploys(merged, merged) }));
          const result = yield* ran(options(again, { [first]: { succeeded: false, failure } }));
          yield* bin.restore();
          expect(said(result)).toBe(`${mr} merged at ${merged}, released as v1.2.0, in production`);
          expect(claimed).toEqual([`claim ${first}`, `claim ${again}`, `release ${again}`]);
        }),
      ),
  );

  scenario(`release on ${name}: a Hold during the production wait suspends the Run`, () =>
    runEffect(
      Effect.gen(function* () {
        const { bin } = yield* stageable(name);
        claimed.length = 0;
        const runId = `r-app-held-${name}`;
        yield* rig.queueOutputs([APP_ASSESSED, stagedTag(name)]);
        const status = yield* driven(options(runId), (run) =>
          Effect.gen(function* () {
            yield* staged(run);
            yield* run.answer("production", "Leave production to me");
            yield* until(
              () => parkedWhy(runId),
              (why) => why !== "",
            );
            yield* setControl(HOLD, runId);
            return yield* until(
              () => Effect.map(run.status, (got) => got.status),
              (got) => got === "suspended",
            );
          }),
        );
        yield* bin.restore();
        expect(status).toBe("suspended");
        expect(yield* parkedWhy(runId)).toBe("");
        expect(claimed).toEqual([`claim ${runId}`]);
      }),
    ),
  );
}

const assessedWith = (mergeRequest: ReadonlyArray<string>, tag: ReadonlyArray<string>) => ({
  ...APP_ASSESSED,
  stage_jobs: { merge_request: [...mergeRequest], tag: [...tag] },
});
const MR_STAGED = assessedWith(["deploy-stage"], []);

const MR_JOBS = ["build", "deploy-stage", "e2e-stage"] as const;
type MrJob = (typeof MR_JOBS)[number];

const mrJob = (name: MrForge, job: MrJob) => {
  const id = MR_JOBS.indexOf(job) + 1;
  return name === "gitlab"
    ? `https://${PROJECT.gitlab}/-/jobs/${id}`
    : `https://github.com/owner/repo/actions/runs/4030/job/${id}`;
};

const STAGED_MR = { verdict: "clean", stage_jobs: ["deploy-stage", "e2e-stage"] };

const testedTag = (name: MrForge) => ({
  ...TAGGED,
  pipeline_url: PIPELINE_OF[name],
  production_jobs: [{ name: "deploy-production", url: `${RELEASING[name].url}/said-by-the-agent` }],
});

const UNSTAGED = { verdict: "clean", stage: "v1.1.0" };
const DISPUTED_FIX = { verdict: "clean", fixed: [], disputed: [] };

for (const name of ["gitlab", "github"] as const) {
  const { mr, url, target } = RELEASING[name];
  const options = (runId: string, ends: Ends = {}) => ({
    entry: shipped("release"),
    runId,
    input: { mr: target },
    host: releaseHost(ends),
  });

  const testable = (states: Partial<Record<MrJob, "passed" | "failed" | "skipped">> = {}) =>
    Effect.gen(function* () {
      const made = yield* stageable(name);
      const jobs = {
        build: "passed",
        "deploy-stage": "passed",
        "e2e-stage": "passed",
        ...states,
      } as const;
      const model: ForgeModel = {
        ...made.model,
        environments: deploys(made.base, made.base),
        mrs: Arr.map(made.model.mrs, (one) => ({
          ...one,
          jobs: Arr.map(MR_JOBS, (job) => ({ name: job, state: jobs[job] })),
        })),
      };
      yield* made.forge.set(model);
      const onStage = { ...model, environments: deploys(made.head, made.base) };
      const staging = { writes: [made.forge.holding(onStage)], output: STAGED_MR };
      const unstaging = { writes: [made.forge.holding(model)], output: UNSTAGED };
      return { ...made, model, onStage, staging, unstaging };
    });

  const tested = (run: {
    readonly asked: Parameters<typeof goAsked>[0];
    readonly answer: (decision: string, value: string) => Effect.Effect<void>;
  }) =>
    Effect.gen(function* () {
      yield* goAsked(run.asked, "go-1");
      yield* run.answer("go-1", "Stage the merge request");
      return yield* goAsked(run.asked, "production");
    });

  const stageJobs = `\`deploy-stage\` at ${mrJob(name, "deploy-stage")}, \`e2e-stage\` at ${mrJob(name, "e2e-stage")}`;

  scenario(
    `release on ${name}: an application staged from its merge request is merged at the tested head, tagged and sent to production on one go, under the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, now, staging } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-prod-${name}`;
          yield* rig.queueOutputs([
            MR_STAGED,
            staging,
            testedTag(name),
            { verdict: "clean", played: ["deploy-production"] },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              const go = yield* goAsked(run.asked, "go-1");
              expect(go.shipping).toEqual({ action: "stage", head, target: "main" });
              expect(optionsOf([go], "go-1")).toEqual(["Stage the merge request", "Finish"]);
              expect(recommendedOf([go], "go-1")).toEqual({
                recommended: "Stage the merge request",
                shortfall: null,
              });
              expect(go.prompt).toContain("deploys that head to stage for you to test, unmerged");
              yield* run.answer("go-1", "Stage the merge request");
              const production = yield* goAsked(run.asked, "production");
              expect(production.shipping).toEqual({ action: "deploy", head });
              expect(yield* readStageProof(runDir(dir, runId))).toEqual({
                head,
                tag: null,
                proved: true,
                why: null,
              });
              expect(optionsOf([production], "production")).toEqual([
                "Send to production",
                "Leave production to me",
                "Finish",
              ]);
              expect(recommendedOf([production], "production")).toEqual({
                recommended: "Send to production",
                shortfall: null,
              });
              expect(production.prompt).toContain(mr);
              expect(production.prompt).toContain(pipe(head, Str.slice(0, 8)));
              expect(production.prompt).toContain(stageJobs);
              expect(production.prompt).toContain("for testing, unmerged");
              expect(production.prompt).toContain(
                "Send to production merges it at that head, tags it and plays production with no further question",
              );
              expect((yield* forge.model()).merges ?? []).toEqual([]);
              expect(claimed).toEqual([`claim ${runId}`]);
              yield* run.answer("production", "Send to production");
              yield* until(
                () => awaitingOn(runId),
                (on) => on !== "",
              );
              yield* forge.set(yield* now({ environments: deploys(head, merged) }));
              const end = yield* ended(run.status);
              expect(
                Arr.filter(yield* run.asked, (row) =>
                  pipe(row.decision, Str.startsWith("production")),
                ),
              ).toHaveLength(1);
              return end;
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present________) =>
                Arr.map(present________, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* clearance(runId, "stage")).toBe(
            `Cleared for this step: playing, retrying and watching ${url}'s stage deploy job and stage check jobs (e2e-stage, smoke or the like) of the merge request's pipeline; rolling stage back to the newest release production carries; never a production job.`,
          );
          expect(yield* asked(runId, "stage")).toContain("`deploy-stage`");
          expect(yield* clearance(runId, "production")).toBe(
            `Cleared for this step: playing ${clearedJob(name)} on ${url}, and no other job.`,
          );
          const other = new RegExp(`\\b${name === "gitlab" ? "gh" : "glab"}\\b`);
          for (const step of ["stage", "tag"]) {
            expect(yield* asked(runId, step)).not.toMatch(other);
          }
          expect(yield* asked(runId, "tag")).toContain(`merged commit is \`${merged}\``);
        }),
      ),
  );

  scenario(
    `release on ${name}: Leave production to me after staging the merge request merges and tags, plays nothing and waits`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, now, staging } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-leave-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging, testedTag(name)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* run.answer("production", "Leave production to me");
              expect(
                yield* until(
                  () => parkedWhy(runId),
                  (why) => why !== "",
                ),
              ).toContain(`play ${waiting(name)}`);
              expect(claimed).toEqual([`claim ${runId}`]);
              yield* forge.set(yield* now({ environments: deploys(head, merged) }));
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present_________) =>
                Arr.map(present_________, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(yield* clearance(runId, "production")).toBe("");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: Finish after staging the merge request merges nothing, rolls stage back and gives the claim back`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, staging, unstaging } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-finish-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging, unstaging]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* run.answer("production", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open, and stage rolled back`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* clearance(runId, "unstage")).toBe(
            `Cleared for this step: rolling ${url}'s stage back to the newest release production carries, never a production job.`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a comment while the human tests merges nothing on the go, rolls stage back, gives the claim back and runs its round`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, model: ready, staging } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-comment-${name}`;
          const late = { id: 95, author: "bob", at: "2026-10-20T11:00:00Z", body: "wait" };
          const commented = (on: ForgeModel) => ({
            ...on,
            mrs: Arr.map(on.mrs, (one) => ({ ...one, comments: [late] })),
          });
          yield* rig.queueOutputs([
            MR_STAGED,
            staging,
            { writes: [forge.holding(commented(ready))], output: UNSTAGED },
            { verdict: "clean", answers: [{ id: "95", answer: "disputed", note: "as meant" }] },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* forge.set(commented(yield* forge.model()));
              yield* run.answer("production", "Send to production");
              yield* goAsked(run.asked, "go-2");
              yield* run.answer("go-2", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(repliesOf(model)).toHaveLength(1);
          expect(yield* runLog(runId)).toContain(
            `the production go no longer holds for ${pipe(head, Str.slice(0, 8))}: 1 unanswered comment(s)`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a production go given while the head's pipeline still runs waits it out, then merges and sends to production`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, merged, now, staging } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-ci-${name}`;
          yield* rig.queueOutputs([
            MR_STAGED,
            staging,
            testedTag(name),
            { verdict: "clean", played: ["deploy-production"] },
          ]);
          const pipeline = (over: Partial<FakeMr>) =>
            Effect.flatMap(forge.model(), (current) =>
              forge.set({ ...current, mrs: Arr.map(current.mrs, (one) => ({ ...one, ...over })) }),
            );
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* pipeline(STILL_RUNNING);
              yield* run.answer("production", "Send to production");
              const [, unstaged] = yield* until(
                () => Effect.all([awaitingOn(runId), wasAsked(runId, "unstage")]),
                ([on, unstaged]) => pipe(on, Str.startsWith("CI")) || unstaged,
              );
              expect(unstaged).toBe(false);
              yield* pipeline(PIPELINE_PASSED);
              yield* until(
                () => awaitingOn(runId),
                (on) => on !== "" && !pipe(on, Str.startsWith("CI")),
              );
              yield* forge.set(yield* now({ environments: deploys(head, merged) }));
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} merged at ${merged}, released as v1.2.0, in production`,
          );
          expect(
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.merges), (present__________) =>
                Arr.map(present__________, (one) => one.sha),
              ),
            ),
          ).toEqual([head]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  if (name === "gitlab") {
    for (const late of [true, false]) {
      scenario(
        `release retargeted ${late ? "after staging rolls back" : "while claiming skips staging"} before another go`,
        () =>
          runEffect(
            Effect.gen(function* () {
              const { bin, forge, base, model, changed, staging } = yield* testable();
              claimed.length = 0;
              const runId = "r-retarget-stage";
              const move = changed({ targetBranch: "other" });
              const rollback = {
                ...model,
                mrs: Arr.map(model.mrs, (one) => ({ ...one, targetBranch: "other" })),
              };
              yield* rig.queueOutputs([
                MR_STAGED,
                staging,
                { writes: [forge.holding(rollback)], output: UNSTAGED },
              ]);
              yield* driven(
                {
                  ...options(runId),
                  host: late
                    ? Layer.provide(mergingAfter(move), releaseHost())
                    : releaseHost({}, move),
                },
                (run) =>
                  Effect.gen(function* () {
                    yield* goAsked(run.asked, "go-1");
                    yield* run.answer("go-1", "Stage the merge request");
                    const next = yield* until(
                      () => run.asked,
                      (rows) =>
                        Arr.some(rows, (row) => row.decision !== "go-1" && row.answer === null),
                    );
                    expect(next.at(-1)?.decision).toBe(late ? "production" : "go-2");
                    if (late) {
                      yield* run.answer("production", "Send to production");
                      const seen = yield* until(
                        () =>
                          Effect.all({
                            asked: run.asked,
                            status: run.status,
                            why: parkedWhy(runId),
                          }),
                        ({ asked, status, why }) =>
                          Arr.some(asked, (one) => one.decision === "go-2") ||
                          status.status === "failed" ||
                          why !== "",
                      );
                      expect(yield* wasAsked(runId, "unstage"), stringifyJson(seen)).toBe(true);
                    }
                    yield* run.answer("go-2", "Finish");
                    yield* ended(run.status);
                  }),
              );
              const current = yield* forge.model();
              yield* bin.restore();
              expect(current.environments).toEqual(deploys(base, base));
              expect(current.merges ?? []).toEqual([]);
              expect(yield* wasAsked(runId, "unstage")).toBe(late);
              expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
            }),
          ),
      );
    }
  }
  scenario(
    `release on ${name}: failed CI after the production go rolls stage back and returns its claim before repair and a fresh go`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, base, model, onStage, staging } = yield* testable();
          claimed.length = 0;
          const runId = `r-ci-unstage-${name}`;
          const failed = {
            ...model,
            mrs: Arr.map(model.mrs, (one) => ({
              ...one,
              checks: [{ name: "build", state: "failed" as const }],
            })),
          };
          yield* checkedBy(runId, "unit");
          yield* rig.queueOutputs([
            MR_STAGED,
            staging,
            { writes: [forge.holding(failed)], output: UNSTAGED },
            ciRepair(forge, failed, `${rig.root}/reviewed`),
          ]);
          yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* forge.set({ ...onStage, mrs: failed.mrs });
              yield* run.answer("production", "Send to production");
              yield* until(
                () => Effect.all({ model: forge.model(), on: awaitingOn(runId) }),
                ({ model, on }) => model.mrs[0]?.head !== head && on !== "",
              );
              expect(yield* wasAsked(runId, "unstage")).toBe(true);
              expect(yield* wasAsked(runId, "fix-1")).toBe(true);
              expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
              const current = yield* forge.model();
              expect(current.environments).toEqual(deploys(base, base));
              expect(current.merges ?? []).toEqual([]);
              expect(current.tags ?? []).toEqual([]);
              expect(yield* asked(runId, "unstage")).toContain("production go no longer holds");
              yield* forge.set({
                ...current,
                mrs: Arr.map(current.mrs, (one) => ({ ...one, ...PIPELINE_PASSED })),
              });
              const go = yield* goAsked(run.asked, "go-2");
              expect(go.prompt).toContain(pipe(current.mrs[0]!.head!, Str.slice(0, 8)));
              yield* run.answer("go-2", "Finish");
              expect(outcomeText(yield* ended(run.status))).toBe(`${mr} was left open`);
            }),
          );
          yield* bin.restore();
        }),
      ),
  );

  scenario(
    `release on ${name}: a stage job that did not pass at the go's head merges nothing, is rolled back, gives the claim back, runs a fix round and asks go 1 again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staging, unstaging } = yield* testable({
            "e2e-stage": "failed",
          });
          claimed.length = 0;
          const runId = `r-tested-failed-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging, unstaging, DISPUTED_FIX]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Stage the merge request");
              yield* goAsked(run.asked, "go-2");
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("production");
              yield* run.answer("go-2", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          const why = `\`e2e-stage\` has not passed on the merge request's pipeline at ${pipe(head, Str.slice(0, 8))}: it is failed`;
          expect(yield* asked(runId, "unstage")).toContain(why);
          expect(yield* asked(runId, "fix-1")).toContain(why);
        }),
      ),
  );

  scenario(
    `release on ${name}: a stage that does not carry the go's head merges nothing, and the fix round is asked about it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head } = yield* testable();
          claimed.length = 0;
          const runId = `r-tested-uncarried-${name}`;
          yield* rig.queueOutputs([MR_STAGED, STAGED_MR, UNSTAGED, DISPUTED_FIX]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Stage the merge request");
              yield* goAsked(run.asked, "go-2");
              yield* run.answer("go-2", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* asked(runId, "fix-1")).toContain(
            `stage does not carry ${pipe(head, Str.slice(0, 8))}`,
          );
        }),
      ),
  );

  scenario(
    `release on ${name}: a staged merge request's rollback the forge cannot show fails the Run, keeps the claim and offers Release again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staging } = yield* testable({ "e2e-stage": "failed" });
          claimed.length = 0;
          const runId = `r-tested-unshown-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging, UNSTAGED]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Stage the merge request");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `stage of ${mr} at ${pipe(head, Str.slice(0, 8))} failed: \`e2e-stage\` has not passed on the merge request's pipeline at ${pipe(head, Str.slice(0, 8))}: it is failed. Its rollback is not shown: stage still carries ${pipe(head, Str.slice(0, 8))} in \`stage\``,
          );
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`]);
          expect(yield* releaseAgainOffered(target)).toBe(true);
        }),
      ),
  );

  const MONOREPO_JOBS = ["build", "deploy-stage-spilnu", "deploy-stage-happytiger"] as const;
  const monorepoJob = (job: (typeof MONOREPO_JOBS)[number]) => {
    const id = MONOREPO_JOBS.indexOf(job) + 1;
    return name === "gitlab"
      ? `https://${PROJECT.gitlab}/-/jobs/${id}`
      : `https://github.com/owner/repo/actions/runs/4030/job/${id}`;
  };
  const MONOREPO_STAGED = {
    ...MONOREPO_ASSESSED,
    stage_jobs: { merge_request: ["deploy-stage-spilnu", "deploy-stage-happytiger"], tag: [] },
  };
  const live = (sha: string) => ({ sha, status: "success" as const });

  const perEnvironment = Effect.gen(function* () {
    const made = yield* stageable(name);
    type Deployments = ReadonlyArray<{
      readonly sha: string;
      readonly status: "success" | "failed";
    }>;
    const environments = (spilnu: Deployments, happytiger: Deployments) => [
      { name: "stage-web", tier: "staging", deployments: [live("web-only")] },
      { name: "stage-spilnu", tier: "staging", job: "deploy-stage-spilnu", deployments: spilnu },
      {
        name: "stage-happytiger",
        tier: "staging",
        job: "deploy-stage-happytiger",
        deployments: happytiger,
      },
      { name: "production", tier: "production", deployments: [live(made.base)] },
    ];
    const model: ForgeModel = {
      ...made.model,
      environments: environments([live(made.base)], [live(made.base)]),
      mrs: Arr.map(made.model.mrs, (one) => ({
        ...one,
        jobs: Arr.map(MONOREPO_JOBS, (job) => ({ name: job, state: "passed" as const })),
      })),
    };
    yield* made.forge.set(model);
    const staged = [live(made.head), live(made.base)];
    const onStage: (happytiger: Deployments) => ForgeModel = (happytiger) => ({
      ...model,
      environments: environments(staged, happytiger),
    });
    const rolledBack: (happytiger: Deployments) => ForgeModel = (happytiger) => ({
      ...model,
      environments: environments([live(made.base), ...staged], happytiger),
    });
    return { ...made, model, staged, onStage, rolledBack };
  });
  const MONOREPO_STAGE = { verdict: "clean", stage_jobs: [] };
  const monorepoJobs = `\`deploy-stage-spilnu\` at ${monorepoJob("deploy-stage-spilnu")}, \`deploy-stage-happytiger\` at ${monorepoJob("deploy-stage-happytiger")}`;

  scenario(
    `release on ${name}: per environment, a merge request staged on only one of its two stage environments merges nothing, and the fix round names the other`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, base, onStage, rolledBack } = yield* perEnvironment;
          claimed.length = 0;
          const runId = `r-env-one-${name}`;
          const happytiger = [{ sha: head, status: "failed" as const }, live(base)];
          yield* rig.queueOutputs([
            MONOREPO_STAGED,
            { writes: [forge.holding(onStage(happytiger))], output: MONOREPO_STAGE },
            { writes: [forge.holding(rolledBack(happytiger))], output: UNSTAGED },
            DISPUTED_FIX,
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Stage the merge request");
              yield* goAsked(run.asked, "go-2");
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("production");
              yield* run.answer("go-2", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open`);
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          const finding = yield* asked(runId, "fix-1");
          expect(finding).toContain(
            `stage does not carry ${pipe(head, Str.slice(0, 8))} in \`stage-happytiger\``,
          );
          expect(finding).not.toContain("`stage-spilnu`");
        }),
      ),
  );

  scenario(
    `release on ${name}: per environment, a merge request on both its stage environments asks the production go naming both stage jobs, whatever another environment carries`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, base, staged, onStage, rolledBack } = yield* perEnvironment;
          claimed.length = 0;
          const runId = `r-env-both-${name}`;
          yield* rig.queueOutputs([
            MONOREPO_STAGED,
            { writes: [forge.holding(onStage(staged))], output: MONOREPO_STAGE },
            { writes: [forge.holding(rolledBack([live(base), ...staged]))], output: UNSTAGED },
          ]);
          const prompt = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              const production = yield* tested(run);
              yield* run.answer("production", "Finish");
              yield* ended(run.status);
              return production.prompt;
            }),
          );
          yield* bin.restore();
          expect(prompt).toContain(pipe(head, Str.slice(0, 8)));
          expect(prompt).toContain(monorepoJobs);
        }),
      ),
  );

  scenario(
    `release on ${name}: per environment, Finish rolls back only the stage environments the head reached, whatever another environment carries`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, staged, onStage, rolledBack, base } = yield* perEnvironment;
          claimed.length = 0;
          const runId = `r-env-finish-${name}`;
          yield* rig.queueOutputs([
            MONOREPO_STAGED,
            { writes: [forge.holding(onStage(staged))], output: MONOREPO_STAGE },
            { writes: [forge.holding(rolledBack([live(base), ...staged]))], output: UNSTAGED },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* run.answer("production", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was left open, and stage rolled back`);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: per environment, a rollback that leaves one stage environment on the head fails the Run naming it, keeps the claim and offers Release again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staged, onStage, rolledBack } = yield* perEnvironment;
          claimed.length = 0;
          const runId = `r-env-partial-${name}`;
          yield* rig.queueOutputs([
            MONOREPO_STAGED,
            { writes: [forge.holding(onStage(staged))], output: MONOREPO_STAGE },
            { writes: [forge.holding(rolledBack(staged))], output: UNSTAGED },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* tested(run);
              yield* run.answer("production", "Finish");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was left open, but stage was not rolled back. Its rollback is not shown: stage still carries ${pipe(head, Str.slice(0, 8))} in \`stage-happytiger\``,
          );
          expect(model.merges ?? []).toEqual([]);
          expect(claimed).toEqual([`claim ${runId}`]);
          expect(yield* releaseAgainOffered(target)).toBe(true);
        }),
      ),
  );

  scenario(
    `release on ${name}: attribution proves every old-head environment off before returning a claim after a move during staging`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staged, onStage, rolledBack } = yield* perEnvironment;
          claimed.length = 0;
          const runId = `r-release-moved-env-${name}`;
          const later = yield* pushedBySomebody(head);
          const changed: (model: ForgeModel) => ForgeModel = (model) => ({
            ...model,
            mrs: Arr.map(model.mrs, (mr) => ({ ...mr, head: later })),
            checksAt: { [head]: model.mrs[0]?.jobs ?? [] },
            environments: Option.getOrUndefined(
              Option.map(Option.fromNullishOr(model.environments), (present___________) =>
                Arr.filter(present___________, (env) => env.name !== "stage-web"),
              ),
            ),
          });
          yield* rig.queueOutputs([
            MONOREPO_STAGED,
            { writes: [forge.holding(changed(onStage(staged)))], output: MONOREPO_STAGE },
            { writes: [forge.holding(changed(rolledBack(staged)))], output: UNSTAGED },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "go-1");
              yield* run.answer("go-1", "Stage the merge request");
              const status = yield* until(
                () => Effect.all([run.status, run.asked]),
                ([status, asked]) =>
                  status.status === "failed" || Arr.some(asked, (q) => q.decision === "go-2"),
              );
              expect(status[0].status).toBe("failed");
              return status[0];
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain(
            `stage still carries ${pipe(head, Str.slice(0, 8))} in \`stage-happytiger\``,
          );
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `release on ${name}: go 1 offers only the staging the assessment found, and an application with neither fails before any wait`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* testable();
          claimed.length = 0;
          yield* rig.queueOutputs([
            assessedWith(["deploy-stage"], ["deploy-stage"]),
            assessedWith([], ["deploy-stage"]),
            assessedWith(["deploy-stage"], []),
            assessedWith([], []),
          ]);
          const offered = (runId: string) =>
            driven(options(runId), (run) =>
              Effect.gen(function* () {
                const go = yield* goAsked(run.asked, "go-1");
                yield* run.answer("go-1", "Finish");
                yield* ended(run.status);
                return optionsOf([go], "go-1");
              }),
            );
          expect(yield* offered(`r-offer-both-${name}`)).toEqual([
            "Stage the merge request",
            "Merge, tag and stage",
            "Finish",
          ]);
          expect(yield* offered(`r-offer-tag-${name}`)).toEqual(["Merge, tag and stage", "Finish"]);
          expect(yield* offered(`r-offer-mr-${name}`)).toEqual([
            "Stage the merge request",
            "Finish",
          ]);
          const neither = yield* ran(options(`r-offer-none-${name}`));
          yield* bin.restore();
          expect(reasonOf(neither)).toBe(
            `${mr} is an application with no stage deploy that Collie can prove, on its merge request's pipeline or its tags', so nothing was released: a stage and a production environment`,
          );
          expect(claimed).toEqual([]);
        }),
      ),
  );
}

const originTags = () =>
  exec(["git", "ls-remote", "--tags", "origin"], { cwd: rig.projectDir }).pipe(
    Effect.map((ran) => Str.trim(ran.stdout)),
  );

for (const name of ["gitlab", "github"] as const) {
  const { mr, url, target } = RELEASING[name];
  const options = (runId: string, host = releaseHost()) => ({
    entry: shipped("stage"),
    runId,
    input: { mr: target },
    host,
  });
  const stageJobs = `\`deploy-stage\` at ${mrJob(name, "deploy-stage")}, \`e2e-stage\` at ${mrJob(name, "e2e-stage")}`;
  const unresolved = {
    id: 90,
    author: "bob",
    at: "2026-10-20T11:00:00Z",
    body: "why this?",
    thread: name === "gitlab" ? "t-90" : "90",
    file: "src/app.ts",
    line: 3,
  };

  const stageOn = (e2e: "running" | "failed" = "running", over: Partial<FakeMr> = {}) =>
    Effect.gen(function* () {
      const made = yield* releasable(
        name,
        { ...UNAPPROVED[name], comments: [unresolved], ...over },
        false,
      );
      const withJobs: (
        on: ForgeModel,
        head: string,
        e2eNow: "running" | "failed" | "passed",
      ) => ForgeModel = (on, head, e2eNow) => ({
        ...on,
        mrs: Arr.map(on.mrs, (one) => ({
          ...one,
          head,
          jobs: Arr.map(MR_JOBS, (job) => ({
            name: job,
            state: job === "e2e-stage" ? e2eNow : ("passed" as const),
          })),
        })),
      });
      const model: ForgeModel = {
        ...withJobs(yield* made.forge.model(), made.head, e2e),
        environments: deploys(made.base, made.base),
      };
      yield* made.forge.set(model);
      const onStage = (head = made.head, e2eNow: "failed" | "passed" = "passed") => ({
        ...withJobs(model, head, e2eNow),
        environments: deploys(head, made.base),
      });
      const staging = (head = made.head, e2eNow: "failed" | "passed" = "passed") => ({
        writes: [made.forge.holding(onStage(head, e2eNow))],
        output: STAGED_MR,
      });
      const moving = (head: string, later: string) => ({
        writes: [made.forge.holding({ ...onStage(head), mrs: onStage(later).mrs })],
        output: STAGED_MR,
      });
      const unstaging = (head = made.head) => ({
        writes: [
          made.forge.holding({ ...onStage(head), environments: deploys(made.base, made.base) }),
        ],
        output: UNSTAGED,
      });
      return { ...made, model, onStage, staging, moving, unstaging };
    });

  const touchedNothing = (model: ForgeModel) =>
    Effect.gen(function* () {
      expect(model.merges ?? []).toEqual([]);
      expect(model.notes ?? {}).toEqual({});
      expect(repliesOf(model)).toEqual([]);
      expect(model.approved ?? []).toEqual([]);
      expect(yield* originTags()).toBe("");
    });

  scenario(
    `stage on ${name}: an open merge request with no approval, an unresolved thread and its stage check running is staged, asked about and rolled back on Done, under the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staging, unstaging } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(), unstaging()]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              const question = yield* goAsked(run.asked, "staged-1");
              expect(optionsOf([question], "staged-1")).toEqual([
                "Done",
                "Stage again",
                "Leave it on stage",
              ]);
              expect(recommendedOf([question], "staged-1")).toEqual({
                recommended: "Done",
                shortfall: null,
              });
              expect(question.prompt).toContain(mr);
              expect(question.prompt).toContain(pipe(head, Str.slice(0, 8)));
              expect(question.prompt).toContain(stageJobs);
              expect(question.prompt).toContain("project");
              expect(question.prompt).toContain("for testing, unmerged");
              const card = `${yield* awaitingOn(runId)} ${yield* parkedWhy(runId)}`;
              expect(card).not.toMatch(/approv|thread/i);
              expect(claimed).toEqual([`claim ${runId}`]);
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* touchedNothing(model);
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was staged at ${pipe(head, Str.slice(0, 8))} for testing; stage is rolled back`,
          );
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* clearance(runId, "stage")).toContain("never a production job");
          expect(yield* clearance(runId, "stage")).toContain(
            `\`deploy-stage\` of ${url}'s merge request pipeline`,
          );
          expect(yield* wasAsked(runId, "production")).toBe(false);
          const log = yield* runLog(runId);
          expect(log).not.toMatch(/\b(release[sd]?|approv\w*|go \d)\b/i);
          const lane = yield* laneNow(runId, "succeeded");
          expect(Arr.map(lane.nodes, (node) => [node.title, node.state])).toEqual([
            ["Checkout", "done"],
            ["Assess", "done"],
            ["Helle claim", "done"],
            ["Stage", "done"],
            ["Test on stage", "done"],
            ["Roll stage back", "done"],
          ]);
          yield* checkedOutThenAssessed(runId);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a path held at the merge request's branch is passed over, and the Run's log says whose it is`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { bin, forge, model } = yield* stageOn();
          yield* exec(["git", "worktree", "remove", "--force", `${rig.root}/reviewed`], {
            cwd: rig.projectDir,
          });
          const held = `${rig.root}/.collie/worktrees/project/feature`;
          yield* fs.makeDirectory(held, { recursive: true });
          yield* fs.writeFileString(`${held}/notes.txt`, "mine\n");
          yield* forge.set({
            ...model,
            mrs: Arr.map(model.mrs, (one) => ({ ...one, state: "closed" })),
          });
          const runId = `r-stage-held-${name}`;

          yield* ran(options(runId));
          yield* bin.restore();

          expect(yield* runLog(runId)).toContain(
            `passing over ${held} is a checkout that does not say which repository it belongs to`,
          );
          expect(yield* fs.readFileString(`${held}/notes.txt`)).toBe("mine\n");
        }),
      ),
  );

  scenario(
    `stage on ${name}: a merged, closed, package or stage-less merge request fails before any claim or stage step`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, model } = yield* stageOn();
          claimed.length = 0;
          const refused = (runId: string, state: FakeMr["state"]) =>
            Effect.gen(function* () {
              yield* forge.set({
                ...model,
                mrs: Arr.map(model.mrs, (one) => ({ ...one, state })),
              });
              const result = yield* ran(options(runId));
              expect(yield* wasAsked(runId, "stage")).toBe(false);
              return reasonOf(result);
            });
          expect(yield* refused(`r-stage-merged-${name}`, "merged")).toBe(
            `${mr} is merged, so its stage is its release's: nothing was staged`,
          );
          expect(yield* refused(`r-stage-closed-${name}`, "closed")).toBe(
            `${mr} is closed, so nothing was staged`,
          );
          yield* rig.queueOutputs([PACKAGED, APP_ASSESSED]);
          expect(yield* refused(`r-stage-package-${name}`, "open")).toBe(
            `${mr} is a package, so there is nothing to stage: a publish job on tags, and no deploy`,
          );
          expect(yield* refused(`r-stage-stageless-${name}`, "open")).toBe(
            `${mr} is an application with no stage deploy job on its merge request's pipeline, so nothing was staged: a stage and a production environment`,
          );
          yield* bin.restore();
          expect(claimed).toEqual([]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a head that moves before stage is proved is staged in its turn, and the question names it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, staging, moving, unstaging } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-moved-${name}`;
          const later = yield* pushedBySomebody(head);
          yield* rig.queueOutputs([
            MR_STAGED,
            moving(head, later),
            staging(later),
            unstaging(later),
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              const question = yield* goAsked(run.asked, "staged-1");
              expect(question.prompt).toContain(pipe(later, Str.slice(0, 8)));
              expect(question.prompt).not.toContain(pipe(head, Str.slice(0, 8)));
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was staged at ${pipe(later, Str.slice(0, 8))} for testing; stage is rolled back`,
          );
          expect(yield* asked(runId, "stage-2")).toContain(later);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: attribution retains the earlier head's environment after a move and refuses Done while it still carries that head`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, base, onStage } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-moved-env-${name}`;
          const later = yield* pushedBySomebody(head);
          const model = onStage(later);
          const at: (newLive: string) => ForgeModel = (newLive) => ({
            ...model,
            checksAt: { [head]: model.mrs[0]?.jobs ?? [] },
            environments: [
              {
                name: "stage-new",
                tier: "staging",
                job: "deploy-stage",
                deployments: [
                  { sha: newLive, status: "success" },
                  { sha: later, status: "success" },
                ],
              },
              { name: "stage-old", tier: "staging", job: "deploy-stage", deployed: head },
              { name: "production", tier: "production", deployed: base },
            ],
          });
          yield* rig.queueOutputs([
            MR_STAGED,
            {
              writes: [
                forge.holding({
                  ...at(base),
                  environments: Option.getOrUndefined(
                    Option.map(Option.fromNullishOr(at(base).environments), (present____________) =>
                      Arr.filter(present____________, (env) => env.name !== "stage-new"),
                    ),
                  ),
                }),
              ],
              output: STAGED_MR,
            },
            { writes: [forge.holding(at(later))], output: STAGED_MR },
            { writes: [forge.holding(at(base))], output: UNSTAGED },
          ]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain(
            `stage still carries ${pipe(head, Str.slice(0, 8))} in \`stage-old\``,
          );
          expect(status.status).toBe("failed");
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a failed stage check is rolled back, its claim given back, and the Run fails naming the job and offers Stage again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, staging, unstaging } = yield* stageOn("failed");
          claimed.length = 0;
          const runId = `r-stage-failed-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(head, "failed"), unstaging()]);
          const status = yield* driven(options(runId), (run) => ended(run.status));
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `stage of ${mr} at ${pipe(head, Str.slice(0, 8))} failed: \`e2e-stage\` has not passed on the merge request's pipeline at ${pipe(head, Str.slice(0, 8))}: it is failed; stage is back on what production carries`,
          );
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
          expect(yield* asked(runId, "unstage")).toContain("`e2e-stage`");
          expect(yield* followUpOffered("stage", "stage-again", target)).toBe(true);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a rollback the forge cannot show fails the Run and keeps the claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, staging } = yield* stageOn("failed");
          claimed.length = 0;
          const runId = `r-stage-unshown-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(head, "failed"), UNSTAGED]);
          const status = yield* driven(options(runId), (run) => ended(run.status));
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `stage of ${mr} at ${pipe(head, Str.slice(0, 8))} failed: \`e2e-stage\` has not passed on the merge request's pipeline at ${pipe(head, Str.slice(0, 8))}: it is failed. Its rollback is not shown: stage still carries ${pipe(head, Str.slice(0, 8))} in \`stage\``,
          );
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: Leave it on stage gives the claim back without unstaging, though the Run's Check fails`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, onStage, staging } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-leave-${name}`;
          yield* checkedBy(runId, "test", "false");
          yield* rig.queueOutputs([MR_STAGED, staging()]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* run.answer("staged-1", "Leave it on stage");
              return yield* ended(run.status);
            }),
          );
          const model = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `stage carries ${mr} at ${pipe(head, Str.slice(0, 8))}, unmerged`,
          );
          expect(model.environments).toEqual(onStage().environments);
          expect(yield* wasAsked(runId, "unstage")).toBe(false);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: Stage again stages the head as it is now, keeping the claim, and asks again naming it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, head, staging, onStage, unstaging } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-again-${name}`;
          const later = yield* pushedBySomebody(head);
          yield* rig.queueOutputs([MR_STAGED, staging(), staging(later), unstaging(later)]);
          const status = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* forge.set({ ...(yield* forge.model()), mrs: onStage(later).mrs });
              yield* run.answer("staged-1", "Stage again");
              const again = yield* goAsked(run.asked, "staged-2");
              expect(again.prompt).toContain(pipe(later, Str.slice(0, 8)));
              expect(claimed).toEqual([`claim ${runId}`]);
              yield* run.answer("staged-2", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was staged at ${pipe(later, Str.slice(0, 8))} for testing; stage is rolled back`,
          );
          expect(yield* asked(runId, "stage-2")).toContain(later);
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  const stageLinks = (runId: string) =>
    Effect.map(
      Artefacts.use((artefacts) => artefacts.list(runId)),
      (items) =>
        Arr.map(
          Arr.filter(items, (one) => one.role === "stage"),
          (one) => ({ kind: one.kind, title: one.title, url: one.url ?? null }),
        ),
    );
  const addressed = (model: ForgeModel, address?: string) => ({
    ...model,
    environments: Arr.map(model.environments ?? [], (env) =>
      env.tier === "staging" && address !== undefined ? { ...env, url: address } : env,
    ),
  });

  scenario(
    `stage on ${name}: each environment stage carries is left as a stage link at the forge's address, kept after the rollback`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, onStage, unstaging } = yield* stageOn();
          const runId = `r-stage-link-${name}`;
          const address = "https://app.stage.example.com/";
          yield* rig.queueOutputs([
            MR_STAGED,
            { writes: [forge.holding(addressed(onStage(), address))], output: STAGED_MR },
            unstaging(),
          ]);
          const links = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* run.answer("staged-1", "Done");
              yield* ended(run.status);
              return yield* stageLinks(runId);
            }),
          );
          yield* bin.restore();
          expect(links).toEqual([{ kind: "link", title: "stage", url: address }]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: staging again at an address seen before moves the one link back to it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, onStage, unstaging } = yield* stageOn();
          const runId = `r-stage-readdressed-${name}`;
          const first = "https://a.stage.example.com/";
          const at = (address: string) => ({
            writes: [forge.holding(addressed(onStage(), address))],
            output: STAGED_MR,
          });
          yield* rig.queueOutputs([
            MR_STAGED,
            at(first),
            at("https://b.stage.example.com/"),
            at(first),
            unstaging(),
          ]);
          const links = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* run.answer("staged-1", "Stage again");
              yield* goAsked(run.asked, "staged-2");
              yield* run.answer("staged-2", "Stage again");
              yield* goAsked(run.asked, "staged-3");
              yield* run.answer("staged-3", "Done");
              yield* ended(run.status);
              return yield* stageLinks(runId);
            }),
          );
          yield* bin.restore();
          expect(links).toEqual([{ kind: "link", title: "stage", url: first }]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: an environment with no address is linked without one, and staging it again keeps one link`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staging, unstaging } = yield* stageOn();
          const runId = `r-stage-unaddressed-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(), staging(), unstaging()]);
          const links = yield* driven(options(runId), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "staged-1");
              yield* run.answer("staged-1", "Stage again");
              yield* goAsked(run.asked, "staged-2");
              yield* run.answer("staged-2", "Done");
              yield* ended(run.status);
              return yield* stageLinks(runId);
            }),
          );
          yield* bin.restore();
          expect(links).toEqual([{ kind: "link", title: "stage", url: null }]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a checkout holding a commit the forge never had parks branch-force-pushed before any claim`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, base, reviewed, onStage } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-forced-${name}`;
          yield* exec(["git", "commit", "-qm", "a local fix", "--allow-empty"], { cwd: reviewed });
          const local = yield* revParse("HEAD", reviewed);
          const forced = yield* pushedBySomebody(base, true);
          yield* forge.set({ ...(yield* forge.model()), mrs: onStage(forced).mrs });
          const healed = healStarted(runId);
          yield* rig.queueOutputs([MR_STAGED]);
          const why = yield* driven(options(runId), () =>
            until(
              () => parkedWhy(runId),
              (said) => said !== "",
            ),
          );
          yield* bin.restore();
          expect(yield* parkedCause(runId)).toBe("branch-force-pushed");
          expect(why).toContain(pipe(local, Str.slice(0, 8)));
          expect(yield* healed).toEqual([]);
          expect(claimed).toEqual([]);
          expect(yield* wasAsked(runId, "stage")).toBe(false);
        }),
      ),
  );

  scenario(
    `stage on ${name}: Helle projects that cannot be resolved are asked about in staging words, and Finish stages nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-unclaimed-${name}`;
          yield* rig.queueOutputs([MR_STAGED]);
          const why = "no Helle project in group's group for the application newapp";
          const status = yield* driven(
            options(
              runId,
              releaseHost({}, Effect.void, Infinity, () => ({ held: { unresolved: why } })),
            ),
            (run) =>
              Effect.gen(function* () {
                const unclaimed = yield* goAsked(run.asked, "claim.unclaimed");
                expect(unclaimed.prompt).toContain(why);
                expect(unclaimed.prompt).not.toMatch(/\b(release[sd]?|merged?)\b/i);
                expect(optionsOf([unclaimed], "claim.unclaimed")).toEqual([
                  "Try again",
                  "Stage without a Helle claim",
                  "Finish",
                ]);
                expect(recommendedOf([unclaimed], "claim.unclaimed")).toEqual({
                  recommended: "Try again",
                  shortfall: null,
                });
                yield* run.answer("claim.unclaimed", "Finish");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was not staged`);
          expect(yield* wasAsked(runId, "stage")).toBe(false);
          expect(claimed).toEqual([`release ${runId}`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: a repository with no Helle project stages without asking about the claim, and says so once`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, head, staging, unstaging } = yield* stageOn();
          claimed.length = 0;
          const runId = `r-stage-no-helle-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(), unstaging()]);
          const why = "no Helle project for app";
          const status = yield* driven(
            options(
              runId,
              releaseHost({}, Effect.void, Infinity, () => ({ held: { none: why } })),
            ),
            (run) =>
              Effect.gen(function* () {
                expect(yield* openAfter(run.asked)).toEqual(["staged-1"]);
                yield* run.answer("staged-1", "Done");
                return yield* ended(run.status);
              }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(
            `${mr} was staged at ${pipe(head, Str.slice(0, 8))} for testing; stage is rolled back`,
          );
          expect(claimed).toEqual([]);
          const log = yield* runLog(runId);
          expect(occurrences(log, `no Helle claim to take: ${why}`)).toBe(1);
          expect(log).not.toMatch(/\b(release[sd]?|merged?)\b/i);
        }),
      ),
  );

  scenario(
    `stage on ${name}: attribution with no environment belonging to a selected job leaves stage unproved and names the jobs`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, onStage, unstaging } = yield* stageOn();
          const runId = `r-stage-unowned-${name}`;
          const model = onStage();
          yield* rig.queueOutputs([
            MR_STAGED,
            {
              writes: [
                forge.holding({
                  ...model,
                  environments: Arr.map(model.environments, (env) => ({
                    ...env,
                    job: "teammate-job",
                  })),
                }),
              ],
              output: STAGED_MR,
            },
            unstaging(),
          ]);
          const result = yield* ran(options(runId));
          yield* bin.restore();
          expect(reasonOf(result)).toContain("no stage environment");
          expect(reasonOf(result)).toContain("by `deploy-stage`, `e2e-stage`");
          expect(yield* wasAsked(runId, "staged-1")).toBe(false);
        }),
      ),
  );

  scenario(
    `stage on ${name}: attribution cannot give back claims when a refused environment read left the deployed environments unknown`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, onStage, unstaging } = yield* stageOn();
          const runId = `r-stage-unknown-env-${name}`;
          claimed.length = 0;
          yield* rig.queueOutputs([
            MR_STAGED,
            { writes: [forge.holding({ ...onStage(), deploysDown: true })], output: STAGED_MR },
            unstaging(),
          ]);
          const status = yield* driven(options(runId), (run) => ended(run.status));
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage environments could not be discovered");
          expect(status.status).toBe("failed");
          expect(claimed).toEqual([`claim ${runId}`]);
        }),
      ),
  );

  for (const ending of ["Done", "Leave it on stage", "failed stage"]) {
    scenario(
      `stage on ${name}: a refused claim give-back parks on ${ending} and retries it on resume`,
      () =>
        runEffect(
          Effect.gen(function* () {
            const { bin, staging, unstaging } = yield* stageOn();
            claimed.length = 0;
            refusedBack.length = 0;
            refusedBack.push(["project"]);
            const failed = ending === "failed stage";
            const runId = `r-stage-retained-${name}-${failed ? "failed" : ending === "Done" ? "done" : "leave"}`;
            yield* rig.queueOutputs([
              MR_STAGED,
              staging(undefined, failed ? "failed" : "passed"),
              ...(ending === "Leave it on stage" ? [] : [unstaging()]),
            ]);
            const status = yield* driven(options(runId), (run) =>
              Effect.gen(function* () {
                if (!failed) {
                  yield* goAsked(run.asked, "staged-1");
                  yield* run.answer("staged-1", ending);
                }
                const [status, why] = yield* until(
                  () => Effect.all([run.status, parkedWhy(runId)]),
                  ([status, why]) =>
                    status.status === "complete" ||
                    status.status === "failed" ||
                    (status.status === "suspended" && why !== ""),
                );
                expect(why).toContain("project");
                expect(status.status).toBe("suspended");
                expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
                yield* run.resume;
                return yield* ended(run.status);
              }),
            );
            yield* bin.restore();
            expect(status.status).toBe(failed ? "failed" : "complete");
            expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`, `release ${runId}`]);
          }),
        ),
    );
  }

  scenario(
    `stage on ${name}: a refused claim give-back parks on a Done that reached the engine before the Run awaited it`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staging, unstaging } = yield* stageOn();
          claimed.length = 0;
          refusedBack.length = 0;
          refusedBack.push(["project"]);
          const runId = `r-stage-retained-early-${name}`;
          yield* rig.queueOutputs([MR_STAGED, staging(undefined, "passed"), unstaging()]);
          const early = answeredEarly("staged-1", releaseHost());
          const status = yield* driven(
            { ...options(runId, early.host), reached: early.reached },
            (run) =>
              Effect.gen(function* () {
                yield* Deferred.await(early.held);
                yield* run.answer("staged-1", "Done");
                yield* until(() => run.taken("staged-1"), Boolean);
                return yield* until(
                  () => run.status,
                  (status) => status.status !== "pending",
                );
              }),
          );
          yield* bin.restore();
          expect(status.status).toBe("suspended");
          expect(yield* parkedWhy(runId)).toContain("project");
          expect(claimed).toEqual([`claim ${runId}`, `release ${runId}`]);
        }),
      ),
  );

  const APPS = ["bingo", "casino", "happytiger", "lobby", "playground", "poker", "spilnu"] as const;
  const appJob = (app: string) => `stage:${app}`;
  const BUSY_ASSESSED = {
    ...APP_ASSESSED,
    applications: [...APPS],
    stage_jobs: { merge_request: Arr.map(APPS, appJob), tag: [] },
  };
  const TEAMMATE = pipe("7ea3a7e0", Str.repeat(5));

  interface BusyHelle {
    readonly holders: Record<string, string | null>;
    readonly racing?: Record<string, string>;
    readonly handedOver?: Deferred.Deferred<void>;
    readonly declared?: ReadonlyArray<string>;
    readonly events?: Array<string>;
    unresolved?: string;
  }
  const busyHost: (helle: BusyHelle) => HostOverride = (helle) =>
    Layer.effect(Host)(
      Effect.gen(function* () {
        const host = yield* Host;
        const held = new Set<string>();
        const needsOf = (app: string) => [...(helle.declared ?? [app])];
        const neededFor = (deploys?: { readonly applications: ReadonlyArray<string> }) =>
          [...new Set(Arr.flatMap(deploys?.applications ?? [], needsOf))].sort();
        const holderOf = (slug: string) => (held.has(slug) ? null : (helle.holders[slug] ?? null));
        return Host.of({
          ...host,
          readRollback: (options) =>
            Effect.gen(function* () {
              helle.events?.push("rollback-started");
              const back = yield* host.readRollback(options);
              if (back._tag === "Shown") {
                helle.events?.push("rollback-proved");
              }
              return back;
            }),
          holders: (asked) =>
            Effect.succeed({
              _tag: "Read" as const,
              projects: Arr.map(neededFor(asked.deploys), (slug) => ({
                slug,
                holder: holderOf(slug),
              })),
              applications: Arr.map(asked.deploys?.applications ?? [], (app) => ({
                name: app,
                needs: needsOf(app),
              })),
              jobs: Arr.map(asked.deploys?.jobs ?? [], (job) => ({
                name: job,
                applications: Arr.filter(APPS, (app) => job === appJob(app)),
              })),
            }),
          claim: (options) =>
            Effect.gen(function* () {
              const needed = neededFor(options.deploys);
              const take = (slug: string) => {
                if (!held.has(slug)) {
                  claimed.push(`claim ${options.runId} ${slug}`);
                }
                held.add(slug);
              };
              if (options.free !== true) {
                claimed.push(`wait ${options.runId}`);
                if (helle.handedOver !== undefined) {
                  yield* Deferred.await(helle.handedOver);
                }
                Arr.forEach(needed, take);
                return { slugs: needed };
              }
              if (helle.unresolved !== undefined) {
                return { unresolved: helle.unresolved };
              }
              const left: Array<{ slug: string; holder: string }> = [];
              for (const slug of needed) {
                const holder = holderOf(slug) ?? helle.racing?.[slug] ?? null;
                if (holder === null) {
                  take(slug);
                } else {
                  left.push({ slug, holder });
                }
              }
              return { slugs: [...held].sort(), left };
            }),
          release: (runId) =>
            Effect.sync(() => {
              helle.events?.push("claims-released");
              for (const slug of [...held].sort()) {
                claimed.push(`release ${runId} ${slug}`);
              }
              held.clear();
              return [];
            }),
        });
      }),
    );

  const busyStage = (busy: ReadonlyArray<string>, sameHead = false) =>
    Effect.gen(function* () {
      const made = yield* releasable(name, UNAPPROVED[name], false);
      const success = (sha: string) => ({ sha, status: "success" as const });
      const start = (app: string) =>
        busy.includes(app) ? [sameHead ? made.head : TEAMMATE] : [made.base];
      const before = yield* made.forge.model();
      const at: (deployed: Partial<Record<string, ReadonlyArray<string>>>) => ForgeModel = (
        deployed,
      ) => ({
        ...before,
        mrs: Arr.map(before.mrs, (one) => ({
          ...one,
          head: made.head,
          jobs: Arr.map(APPS, (app) => ({ name: appJob(app), state: "passed" as const })),
        })),
        environments: [
          ...Arr.map(APPS, (app) => ({
            name: `stage-${app}`,
            tier: "staging",
            job: appJob(app),
            deployments: Arr.map(deployed[app] ?? start(app), success),
          })),
          { name: "production", tier: "production", deployments: [success(made.base)] },
        ],
      });
      const model = at({});
      yield* made.forge.set(model);
      const onEach = (apps: ReadonlyArray<string>, shas: (app: string) => ReadonlyArray<string>) =>
        Rec.fromEntries(Arr.map(apps, (app) => [app, shas(app)] as const));
      const staged = (apps: ReadonlyArray<string>) => ({
        writes: [made.forge.holding(at(onEach(apps, (app) => [made.head, ...start(app)])))],
        output: { verdict: "clean", stage_jobs: Arr.map(apps, appJob) },
      });
      const unstaged = (apps: ReadonlyArray<string>) => ({
        writes: [
          made.forge.holding(at(onEach(apps, (app) => [made.base, made.head, ...start(app)]))),
        ],
        output: UNSTAGED,
      });
      return { ...made, model, staged, unstaged };
    });

  const leftOff = (prompt: string) => /Left off stage[^:]*: ([^.]*)\./.exec(prompt)?.[1] ?? "";

  scenario(
    `stage on ${name}: busy claims: where every project is free, no claims question is asked and every application is staged`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staged, unstaged } = yield* busyStage([]);
          claimed.length = 0;
          const runId = `r-busy-free-${name}`;
          const helle = { holders: {} };
          yield* rig.queueOutputs([BUSY_ASSESSED, staged(APPS), unstaged(APPS)]);
          const status = yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              const question = yield* goAsked(run.asked, "staged-1");
              expect(Arr.map(yield* run.asked, (row) => row.decision)).not.toContain("claims-1");
              expect(leftOff(question.prompt)).toBe("");
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage is rolled back");
          for (const app of APPS) {
            expect(yield* asked(runId, "stage")).toContain(`\`${appJob(app)}\``);
          }
          expect(claimed).toEqual([
            `wait ${runId}`,
            ...Arr.map(APPS, (app) => `claim ${runId} ${app}`),
            ...Arr.map(APPS, (app) => `release ${runId} ${app}`),
          ]);
        }),
      ),
  );

  const DANNS = Arr.filter(APPS, (app) => app !== "playground");
  const dann: () => BusyHelle & { holders: Record<string, string | null> } = () => ({
    holders: Rec.fromEntries(
      Arr.map(DANNS, (app) => {
        const returned: [string, string | null] = [app, "Dann"] as const;
        return returned;
      }),
    ),
  });

  scenario(
    `stage on ${name}: busy claims: attribution leaves Dann's six deployments of the same head untouched, stages only the free application, names the six left off, rolls back only its environment and gives back only its project`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, forge, model, staged, unstaged } = yield* busyStage(DANNS, true);
          claimed.length = 0;
          const runId = `r-busy-355-${name}`;
          yield* rig.queueOutputs([
            BUSY_ASSESSED,
            staged(["playground"]),
            unstaged(["playground"]),
          ]);
          const status = yield* driven(options(runId, busyHost(dann())), (run) =>
            Effect.gen(function* () {
              const claims = yield* goAsked(run.asked, "claims-1");
              expect(optionsOf([claims], "claims-1")).toEqual([
                "Wait for all",
                "Stage what is free",
                "Finish",
              ]);
              expect(recommendedOf([claims], "claims-1")).toEqual({
                recommended: "Stage what is free",
                shortfall: null,
              });
              for (const app of DANNS) {
                expect(claims.prompt).toContain(`${app} (Dann)`);
              }
              expect(claims.prompt).not.toContain("playground (");
              expect(yield* wasAsked(runId, "stage")).toBe(false);
              yield* run.answer("claims-1", "Stage what is free");
              const question = yield* goAsked(run.asked, "staged-1");
              expect(
                Arr.sort(Arr.fromIterable(Str.split(leftOff(question.prompt), ", ")), Order.String),
              ).toEqual([...DANNS]);
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          const after = yield* forge.model();
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage is rolled back");
          const stage = yield* clearance(runId, "stage");
          const unstage = yield* clearance(runId, "unstage");
          expect(stage).toContain("`stage:playground`");
          expect(unstage).toContain("`stage:playground`");
          for (const app of DANNS) {
            expect(stage).not.toContain(appJob(app));
            expect(unstage).not.toContain(appJob(app));
          }
          const others = (environments: ForgeModel["environments"]) =>
            Arr.filter(environments ?? [], (env) =>
              Arr.some(DANNS, (app) => env.name === `stage-${app}`),
            );
          expect(others(after.environments)).toEqual(others(model.environments));
          expect(claimed).toEqual([`claim ${runId} playground`, `release ${runId} playground`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: Wait for all stages nothing until every project is handed over, then stages every application`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staged, unstaged } = yield* busyStage(DANNS);
          claimed.length = 0;
          const runId = `r-busy-wait-${name}`;
          const helle = { ...dann(), handedOver: yield* Deferred.make<void>() };
          yield* rig.queueOutputs([BUSY_ASSESSED, staged(APPS), unstaged(APPS)]);
          const status = yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claims-1");
              yield* run.answer("claims-1", "Wait for all");
              yield* until(
                () => Effect.succeed(claimed),
                (now) => Arr.contains(now, `wait ${runId}`),
              );
              expect(yield* wasAsked(runId, "stage")).toBe(false);
              yield* Deferred.succeed(helle.handedOver, undefined);
              const question = yield* goAsked(run.asked, "staged-1");
              expect(leftOff(question.prompt)).toBe("");
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage is rolled back");
          for (const app of APPS) {
            expect(yield* asked(runId, "stage")).toContain(`\`${appJob(app)}\``);
          }
          expect(claimed).toContain(`claim ${runId} spilnu`);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: Finish at the claims question claims nothing and stages nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* busyStage(DANNS);
          claimed.length = 0;
          const runId = `r-busy-finish-${name}`;
          yield* rig.queueOutputs([BUSY_ASSESSED]);
          const status = yield* driven(options(runId, busyHost(dann())), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claims-1");
              yield* run.answer("claims-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toBe(`${mr} was not staged`);
          expect(yield* wasAsked(runId, "stage")).toBe(false);
          expect(claimed).toEqual([]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: a project someone takes between the read and the take is left off and named`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const busy = Arr.filter(DANNS, (app) => app !== "poker");
          const { bin, staged, unstaged } = yield* busyStage(busy);
          claimed.length = 0;
          const runId = `r-busy-race-${name}`;
          const helle = {
            holders: Rec.fromEntries(Arr.map(busy, (app) => [app, "Dann"] as const)),
            racing: { poker: "Mona" },
          };
          yield* rig.queueOutputs([
            BUSY_ASSESSED,
            staged(["playground"]),
            unstaged(["playground"]),
          ]);
          yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              const claims = yield* goAsked(run.asked, "claims-1");
              expect(claims.prompt).not.toContain("poker (");
              yield* run.answer("claims-1", "Stage what is free");
              const question = yield* goAsked(run.asked, "staged-1");
              expect(
                Arr.sort(Arr.fromIterable(Str.split(leftOff(question.prompt), ", ")), Order.String),
              ).toEqual([...busy, "poker"].sort());
              expect(question.prompt).toContain("poker (Mona)");
              yield* run.answer("staged-1", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(yield* clearance(runId, "stage")).not.toContain("stage:poker");
          expect(claimed).toEqual([`claim ${runId} playground`, `release ${runId} playground`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: Stage again takes a left-off project that became free, stages that application too, and no longer names it left off`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staged, unstaged } = yield* busyStage(DANNS);
          claimed.length = 0;
          const runId = `r-busy-again-${name}`;
          const helle = dann();
          const both = ["playground", "spilnu"];
          yield* rig.queueOutputs([
            BUSY_ASSESSED,
            staged(["playground"]),
            staged(both),
            unstaged(both),
          ]);
          yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claims-1");
              yield* run.answer("claims-1", "Stage what is free");
              yield* goAsked(run.asked, "staged-1");
              helle.holders.spilnu = null;
              yield* run.answer("staged-1", "Stage again");
              const again = yield* goAsked(run.asked, "staged-2");
              expect(
                Arr.sort(Arr.fromIterable(Str.split(leftOff(again.prompt), ", ")), Order.String),
              ).toEqual(Arr.filter(DANNS, (app) => app !== "spilnu"));
              expect(claimed).toEqual([`claim ${runId} playground`, `claim ${runId} spilnu`]);
              yield* run.answer("staged-2", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          const again = yield* clearance(runId, "stage-2");
          expect(again).toContain("`stage:playground`");
          expect(again).toContain("`stage:spilnu`");
          expect(again).not.toContain("stage:poker");
          expect(yield* clearance(runId, "unstage-2")).toContain("`stage:spilnu`");
          expect(claimed.slice(2)).toEqual([
            `release ${runId} playground`,
            `release ${runId} spilnu`,
          ]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: Finish where Stage again cannot settle the left-off claims rolls stage back and gives back what it holds`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staged, unstaged } = yield* busyStage(DANNS);
          claimed.length = 0;
          const runId = `r-busy-again-finish-${name}`;
          const events: Array<string> = [];
          const helle: BusyHelle = { ...dann(), events };
          yield* rig.queueOutputs([
            BUSY_ASSESSED,
            staged(["playground"]),
            unstaged(["playground"]),
          ]);
          const status = yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claims-1");
              yield* run.answer("claims-1", "Stage what is free");
              yield* goAsked(run.asked, "staged-1");
              helle.unresolved = "Helle is down";
              yield* run.answer("staged-1", "Stage again");
              yield* goAsked(run.asked, "staged-1.claim.unclaimed");
              yield* run.answer("staged-1.claim.unclaimed", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage is rolled back");
          expect(yield* clearance(runId, "unstage")).toContain("`stage:playground`");
          expect(claimed).toEqual([`claim ${runId} playground`, `release ${runId} playground`]);
          expect(events).toEqual(["rollback-started", "rollback-proved", "claims-released"]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: a failed refresh waived by the human retains the live application's claim through restaging and rollback`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin, staged, unstaged } = yield* busyStage(DANNS);
          claimed.length = 0;
          const runId = `r-busy-refresh-without-${name}`;
          const events: Array<string> = [];
          const helle: BusyHelle = { ...dann(), events };
          yield* rig.queueOutputs([
            BUSY_ASSESSED,
            staged(["playground"]),
            staged(["playground"]),
            unstaged(["playground"]),
          ]);
          const status = yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              yield* goAsked(run.asked, "claims-1");
              yield* run.answer("claims-1", "Stage what is free");
              yield* goAsked(run.asked, "staged-1");
              helle.unresolved = "Helle is down";
              yield* run.answer("staged-1", "Stage again");
              yield* goAsked(run.asked, "staged-1.claim.unclaimed");
              yield* run.answer("staged-1.claim.unclaimed", "Stage without a Helle claim");
              const again = yield* goAsked(run.asked, "staged-2");
              expect(again.prompt).toContain("holds the Helle claims of playground");
              expect(events).toEqual([]);
              yield* run.answer("staged-2", "Done");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(outcomeText(status)).toContain("stage is rolled back");
          expect(events).toEqual(["rollback-started", "rollback-proved", "claims-released"]);
          expect(claimed).toEqual([`claim ${runId} playground`, `release ${runId} playground`]);
        }),
      ),
  );

  scenario(
    `stage on ${name}: busy claims: a repository whose .collie/helle.json declares its projects, one of them busy, is not offered Stage what is free`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { bin } = yield* busyStage(["spilnu"]);
          claimed.length = 0;
          const runId = `r-busy-declared-${name}`;
          const helle = { holders: { spilnu: "Dann" }, declared: ["playground", "spilnu"] };
          yield* rig.queueOutputs([BUSY_ASSESSED]);
          yield* driven(options(runId, busyHost(helle)), (run) =>
            Effect.gen(function* () {
              const claims = yield* goAsked(run.asked, "claims-1");
              expect(optionsOf([claims], "claims-1")).toEqual(["Wait for all", "Finish"]);
              expect(recommendedOf([claims], "claims-1")).toEqual({
                recommended: "Wait for all",
                shortfall: null,
              });
              yield* run.answer("claims-1", "Finish");
              return yield* ended(run.status);
            }),
          );
          yield* bin.restore();
          expect(claimed).toEqual([]);
        }),
      ),
  );
}

const CHORE = "upgrade the VM's install to 0.45.1";
const DONE = { summary: "Upgraded the VM's install to 0.45.1 and restarted the host." };

scenario("Flow: review's reviewer runs before its expected menu", () =>
  runEffect(
    Effect.gen(function* () {
      const lane = yield* laneWhen({
        entry: shipped("review"),
        runId: "r-review-flow",
        input: { target: "worktree" },
        ready: (one) => Arr.some(one.nodes, (node) => node.ranOn !== null),
        outputs: [],
        working: { operation: "review-1", output: CLEAN_SYNTHESIS },
        rest: [],
        finish: { decision: "post-1", value: "Don't post" },
      });
      expect(Arr.map(lane.nodes, (node) => [node.title, node.state, node.declared])).toEqual([
        ["Review", "running", true],
        ["What next", "expected", true],
      ]);
      expect(nodeIn(lane, "review")?.ranOn).toBe("claude/opus high");
    }),
  ),
);

scenario("Flow: general's Task runs while its agent works", () =>
  runEffect(
    Effect.gen(function* () {
      const lane = yield* laneWhen({
        entry: shipped("general"),
        runId: "r-general-flow",
        input: { goal: CHORE },
        ready: (one) => Arr.some(one.nodes, (node) => node.ranOn !== null),
        outputs: [],
        working: { operation: "task", output: DONE },
        rest: [],
      });
      expect(Arr.map(lane.nodes, (node) => [node.title, node.state, node.declared])).toEqual([
        ["Task", "running", true],
      ]);
    }),
  ),
);

scenario("a general Run launches one generalist on the goal and ends with its summary", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([DONE]);
      const result = yield* ran({
        entry: shipped("general"),
        runId: "r-general",
        input: { goal: CHORE },
      });

      expect(said(result)).toBe(DONE.summary);
      const agents = yield* launched();
      expect(agents).toHaveLength(1);
      expect(agents[0]?.args).toContain("--model opus --effort medium");
      const work = yield* asked("r-general", "task");
      expect(work).toContain(CHORE);
      expect(work).toContain(`Project root: ${rig.projectDir}`);
      expect(work).toContain("collie run intent verification r-general --name");
      expect(yield* persona("r-general", "task")).toContain("You are a generalist");
    }),
  ),
);

const APPROVAL = "restarting the VM's host needs the operator's approval";
const WAITING = { summary: "The upgrade is staged.", blocked: APPROVAL };

scenario(
  "a blocked general Run asks Resume or Finish instead of failing, and Resume sends the same generalist back with its blocker",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([WAITING, DONE]);
        const status = yield* driven(
          { entry: shipped("general"), runId: "r-general-blocked", input: { goal: CHORE } },
          (run) =>
            Effect.gen(function* () {
              const first = yield* goAsked(run.asked, "blocked");
              expect((yield* run.status).status).not.toBe("failed");
              expect(optionsOf([first], "blocked")).toEqual(["Resume", "Finish"]);
              expect(recommendedOf([first], "blocked")).toEqual({
                recommended: "Resume",
                shortfall: null,
              });
              expect(first.prompt).toContain(APPROVAL);
              yield* run.answer("blocked", "Resume");
              return yield* ended(run.status);
            }),
        );

        expect(status).toMatchObject({ status: "complete", value: DONE.summary });
        expect(yield* asked("r-general-blocked", "task-2")).toContain(APPROVAL);
        expect(yield* launched()).toHaveLength(1);
      }),
    ),
);

scenario("a general Run blocked again after Resume asks a second time under a new name", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([WAITING, WAITING, DONE]);
      const status = yield* driven(
        { entry: shipped("general"), runId: "r-general-blocked-2", input: { goal: CHORE } },
        (run) =>
          Effect.gen(function* () {
            yield* goAsked(run.asked, "blocked");
            yield* run.answer("blocked", "Resume");
            yield* goAsked(run.asked, "blocked-2");
            yield* run.answer("blocked-2", "Resume");
            return yield* ended(run.status);
          }),
      );

      expect(status).toMatchObject({ status: "complete", value: DONE.summary });
    }),
  ),
);

scenario("finishing a blocked general Run completes it with the blocker in its result", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([WAITING]);
      const status = yield* driven(
        { entry: shipped("general"), runId: "r-general-finish", input: { goal: CHORE } },
        (run) =>
          Effect.gen(function* () {
            yield* goAsked(run.asked, "blocked");
            yield* run.answer("blocked", "Finish");
            return yield* ended(run.status);
          }),
      );

      expect(status.status).toBe("complete");
      expect(outcomeText(status)).toContain(WAITING.summary);
      expect(outcomeText(status)).toContain(APPROVAL);
    }),
  ),
);

for (const [named, output] of [
  ["failed", { summary: "Nothing upgraded.", failed: "the VM is down" }],
  [
    "both blocked and failed",
    { summary: "Nothing upgraded.", blocked: APPROVAL, failed: "the VM is down" },
  ],
] as const) {
  scenario(
    `a general Run whose agent reported ${named} fails with the failed reason and asks nothing`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = `r-general-failed-${named.length}`;
          yield* rig.queueOutputs([output]);
          const result = yield* ran({ entry: shipped("general"), runId, input: { goal: CHORE } });

          expect(result._tag === "Failure" && result.failure).toBeInstanceOf(WorkflowError);
          expect(reasonOf(result)).toBe("the VM is down");
          expect(yield* wasAsked(runId, "task-2")).toBe(false);
          expect(yield* questions(runId)).toEqual([]);
        }),
      ),
  );
}

scenario(
  "a general Run at the Projects root is told the root is not a repository, and elsewhere is not",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([DONE, DONE]);
        yield* ran({
          entry: shipped("general"),
          runId: "r-general-root",
          input: { goal: CHORE },
          options: { workspace: "projects-root" },
        });
        yield* ran({ entry: shipped("general"), runId: "r-general-here", input: { goal: CHORE } });

        expect(yield* asked("r-general-root", "task")).toContain(
          "it is not a repository: find the\nrepository",
        );
        expect(yield* asked("r-general-root", "task")).toContain(
          "--cwd <its directory, relative to the project root>",
        );
        expect(yield* asked("r-general-here", "task")).not.toContain("it is not a repository");
      }),
    ),
);

scenario("a general Run declares no checkout, no gate, no outcome and offers nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const described = yield* loadEntry(shipped("general")).pipe(Effect.orDie);
      expect(described.metadata?.checkout).toBeUndefined();
      expect(described.metadata?.outcome).toBeUndefined();
      expect(described.metadata?.hints).toEqual({ goal: "goal" });
      expect(declaredByModule(described.metadata)).toEqual([]);
    }),
  ),
);

let windowRuns: Array<{
  runId: string;
  parent: string | null;
  project?: string;
  workflow?: string;
  created?: string;
  closes?: ReadonlyArray<number>;
  status?: "complete" | "failed";
  mr?: string;
  merged?: boolean;
  questions?: ReadonlyArray<{ name: string; answer: string | null }>;
}> = [];
let openIssues: Array<Issue> = [];
let closedIssues: Array<Issue> = [];
let openRequests: Array<Issue> = [];
let tags: Array<{ tag: string; at: string }> = [];
let filed: Array<{ title: string; body: string }> = [];
let commented: Array<{ number: number; body: string }> = [];
let refusing = new Set<string>();
let unlisted = false;
let lagging = false;
let forgeUnavailable = false;

const improving: HostOverride = Layer.effect(Host)(
  Effect.gen(function* () {
    const host = yield* Host;
    return Host.of({
      ...host,
      build: "0.103.0",
      report: (since) =>
        Effect.gen(function* () {
          const own = Option.getOrUndefined(yield* Effect.serviceOption(Run))?.id ?? "";
          const runs = Arr.filter(
            Arr.map(
              [{ runId: own, parent: null, workflow: idOf("self-improve") }, ...windowRuns],
              ({ runId, parent, ...rest }) => ({
                runId,
                workflow: "workflow" in rest && rest.workflow ? rest.workflow : "implement",
                parent,
                project: "project" in rest && rest.project ? rest.project : rig.projectDir,
                created: "created" in rest && rest.created ? rest.created : since,
                status: "status" in rest && rest.status ? rest.status : ("failed" as const),
                closes: "closes" in rest && rest.closes ? rest.closes : [],
                mr: "mr" in rest && rest.mr ? rest.mr : null,
                merged: "merged" in rest && rest.merged === true,
                questions: "questions" in rest && rest.questions ? rest.questions : [],
              }),
            ),
            ({ created }) => epochOf(created) >= epochOf(since),
          );
          return {
            since,
            total: runs.length,
            runs,
            workflows: [],
            failed: Arr.map(runs, ({ runId }) => ({
              runId,
              workflow: "implement",
              reason: `${runId} broke`,
            })),
            completed: [],
            stopped: [],
            measures: measuresOf([]),
          };
        }),
      issues: (_, which) => {
        if (forgeUnavailable) {
          return Effect.fail(new WorkflowError({ reason: "no forge login on this Machine" }));
        }
        if (unlisted && filed.length > 0) {
          return Effect.fail(new WorkflowError({ reason: "the forge did not answer" }));
        }
        const filedIssues = Arr.map(filed, ({ title, body }, at) => ({
          number: 101 + at,
          title,
          body,
          url: `https://forge.example/project/issues/${101 + at}`,
        }));
        const all = [...openIssues, ...filedIssues];
        if (which !== undefined && "closedSince" in which) {
          return Effect.succeed(
            Arr.filter(closedIssues, ({ closedAt }) => (closedAt ?? "") >= which.closedSince),
          );
        }
        if (which !== undefined) {
          return Effect.succeed(Arr.filter(all, ({ number }) => which.includes(number)));
        }
        return Effect.succeed(lagging ? openIssues : all);
      },
      requests: () => Effect.succeed(openRequests),
      releases: () => Effect.succeed(tags),
      fileIssue: ({ title, body }) =>
        refusing.has(title)
          ? Effect.fail(new WorkflowError({ reason: "it names another checkout" }))
          : Effect.sync(() => {
              filed.push({ title: redact(title), body: redact(body) });
              const number = 100 + filed.length;
              return { number, url: `https://forge.example/project/issues/${number}` };
            }),
      commentIssue: ({ number, body }) => Effect.sync(() => void commented.push({ number, body })),
    });
  }),
);

const improved = (
  runId: string,
  input: Readonly<Record<string, Schema.Json>>,
  host: HostOverride = improving,
) =>
  session(
    Effect.gen(function* () {
      const made = yield* loaded(shipped("self-improve"), runId);
      yield* admit({ runId, workflow: made.workflow.name, input });
      const payload = { runId, input };
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Authored modules expose Schema.Unknown failures; this test records their actual result.
      return yield* made.workflow.execute(payload).pipe(Effect.result, Effect.provide(made.layer));
    }),
    host,
  );

const freshDay = () => {
  windowRuns = [
    { runId: "r-a", parent: null },
    { runId: "r-b", parent: null },
  ];
  openIssues = [];
  closedIssues = [];
  openRequests = [];
  tags = [];
  filed = [];
  commented = [];
  refusing = new Set();
  unlisted = false;
  lagging = false;
  forgeUnavailable = false;
};

const readText = (file: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readFileString(file)));

const LEAKED = `ghp_${pipe("x", Str.repeat(24))}`;
const saidBy = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? String(result.success) : "";
const refusedWith = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) && Schema.is(WorkflowError)(result.failure) ? result.failure.reason : "";

const finding: (over: Partial<Finding> & Pick<Finding, "key">) => Finding = (over) => ({
  category: "navigation",
  title: `Project ${over.key}`,
  body: `What the Runs did: ${over.key}.`,
  severity: "high",
  runs: ["r-a", "r-b"],
  records: ["runs/r-a/audit.jsonl"],
  issue: null,
  ...over,
});

const triaged = (
  findings: ReadonlyArray<Finding>,
  improvements: ReadonlyArray<Improvement> = [],
) => ({
  findings,
  improvements,
  left_out: [{ what: "an outage of the package registry", why: "a service nobody here runs" }],
});

scenario("self-improve without its forge keeps the retrospective and files or starts nothing", () =>
  runEffect(
    Effect.gen(function* () {
      freshDay();
      forgeUnavailable = true;
      yield* rig.queueOutputs([
        triaged(
          [finding({ key: "lost-docs" })],
          [{ name: "repair-docs", keys: ["lost-docs"], why: "one missing guide" }],
        ),
      ]);
      const result = yield* improved("r-no-forge", { runs: "checkout", improvements: 2 });
      expect(saidBy(result)).toContain("no issues filed: no forge login on this Machine");
      const summary = yield* readText(`${runDir(dir, "r-no-forge")}/summary.md`);
      expect(summary).toContain("Project lost-docs");
      expect(summary).toContain("What the Runs did: lost-docs.");
      expect(summary).toContain("runs/r-a/audit.jsonl");
      expect(summary).toContain("no forge login on this Machine");
      expect(filed).toEqual([]);
      expect(commented).toEqual([]);
      expect(started).toEqual([]);
    }),
  ),
);

scenario("Flow: self-improve starts one Improvements run per named improvement", () =>
  runEffect(
    Effect.gen(function* () {
      freshDay();
      yield* rig.queueOutputs([
        triaged(
          [finding({ key: "one" }), finding({ key: "two" })],
          [
            { name: "first", keys: ["one"], why: "Fix the first defect" },
            { name: "second", keys: ["two"], why: "Fix the second defect" },
          ],
        ),
      ]);
      yield* improved("r-improvements-flow", { runs: "machine", improvements: 2 });
      const lane = yield* laneNow("r-improvements-flow", "succeeded");
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(nodeIn(lane, "improvements")), (present_____________) =>
            Arr.map(present_____________.runs, (one) => [one.place, one.state]),
          ),
        ),
      ).toEqual([
        ["first", "done"],
        ["second", "done"],
      ]);
    }),
  ),
);

const DefaultOf = Schema.Struct({ default: Schema.Json });
const schemaDefault = (drawn: Schema.Json | null) =>
  Option.getOrNull(Schema.decodeUnknownOption(DefaultOf)(drawn))?.default ?? null;

function agentPrompts() {
  return rig
    .calls()
    .pipe(
      Effect.map((calls) =>
        Arr.filter(calls, (call) => call.cmd === "terminal.send" && isString(call.params?.text)),
      ),
    );
}

once("self-improve takes improvements as a whole number and runs as checkout or machine", () => {
  const decode = flow(
    Schema.decodeUnknownResult(selfImprove.input ?? Schema.Never),
    Result.getOrThrow,
  );
  expect(decode({ runs: "checkout", improvements: "3" })).toEqual({
    runs: "checkout",
    improvements: 3,
  });
  expect(decode({ runs: "machine", improvements: 0 })).toEqual({
    runs: "machine",
    improvements: 0,
  });
  for (const wrong of ["-1", "x", 1.5]) {
    expect(() => decode({ runs: "checkout", improvements: wrong })).toThrow();
  }
  expect(() => decode({ improvements: 2 })).toThrow();
  expect(() => decode({ runs: "everything", improvements: 2 })).toThrow();
  return Promise.resolve();
});

once(
  "a finding recurs in two of the window's Runs or on an open issue, and a defect in one",
  () => {
    const window = new Set(["r-a", "r-b"]);
    const issues = [{ number: 8, title: "", url: "", keys: keysIn(`x\n${markerOf("known")}`) }];
    const findings = [
      finding({ key: "crash", category: "defect", runs: ["r-a"] }),
      finding({ key: "once", runs: ["r-a"] }),
      finding({ key: "twice" }),
      finding({ key: "known", runs: ["r-a"] }),
      finding({ key: "elsewhere", runs: ["r-z"] }),
    ];
    const machine = sortOut(findings, window, issues, true);
    expect(Arr.map(machine.kept, ({ key }) => key)).toEqual(["crash", "twice", "known"]);
    expect(Arr.map(machine.leftOut, ({ why }) => why)).toEqual([
      "seen once",
      "no Run of the window",
    ]);
    const checkout = sortOut(findings, window, issues, false);
    expect(Arr.map(checkout.kept, ({ key }) => key)).toEqual(["twice", "known"]);
    expect(Arr.map(checkout.leftOut, ({ why }) => why)).toEqual([
      "about Collie",
      "seen once",
      "no Run of the window",
    ]);
    return Promise.resolve();
  },
);

scenario("with no Runs in the window, self-improve says so and starts no agent", () =>
  runEffect(
    Effect.gen(function* () {
      freshDay();
      windowRuns = [
        { runId: "r-none-improvement-x", parent: "r-none" },
        { runId: "r-other", parent: null, project: "/elsewhere/other" },
      ];
      const result = yield* improved("r-none", { runs: "checkout" });
      expect(saidBy(result)).toStartWith("No Runs since ");
      expect(yield* agentPrompts()).toEqual([]);
    }),
  ),
);

scenario(
  "a Machine without the retro skill fails self-improve, naming the repair, before any agent or issue",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(`${rig.root}/.agents/skills/retro`, { recursive: true });
        const result = yield* improved("r-unskilled", { runs: "machine" });
        expect(refusedWith(result)).toContain("retro");
        expect(refusedWith(result)).toContain("prepare.sh");
        expect(yield* agentPrompts()).toEqual([]);
        expect([filed, commented]).toEqual([[], []]);
      }),
    ),
);

scenario(
  "self-improve over a checkout reads only that project's Runs and leaves Collie's defects out",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        windowRuns = [
          ...windowRuns,
          { runId: "r-other", parent: null, project: "/elsewhere/other" },
        ];
        yield* rig.queueOutputs([
          triaged([
            finding({ key: "host-crash", category: "defect", runs: ["r-a"] }),
            finding({ key: "lost-docs" }),
          ]),
        ]);

        const result = yield* improved("r-checkout", { runs: "checkout", improvements: 0 });

        expect(saidBy(result)).toContain("Filed 1, commented 0, refused 0");
        const prompt = yield* readText(`${dir}/agents/r-checkout/triage.prompt.md`);
        expect(prompt).toContain("r-a");
        expect(prompt).not.toContain("r-other");
        expect(prompt).not.toContain("/elsewhere/other");
        expect(prompt).toContain('"about Collie"');
        expect(Arr.map(filed, ({ title }) => title)).toEqual(["Project lost-docs"]);
        expect(yield* readText(`${runDir(dir, "r-checkout")}/summary.md`)).toContain(
          "Project host-crash: about Collie",
        );
      }),
    ),
);

scenario("self-improve over a Machine reads every Run and files a defect seen once", () =>
  runEffect(
    Effect.gen(function* () {
      freshDay();
      windowRuns = [...windowRuns, { runId: "r-other", parent: null, project: "/elsewhere/other" }];
      yield* rig.queueOutputs([
        triaged([finding({ key: "host-crash", category: "defect", runs: ["r-other"] })]),
      ]);

      const result = yield* improved("r-machine", { runs: "machine", improvements: 0 });

      expect(saidBy(result)).toContain("Filed 1, commented 0, refused 0");
      const prompt = yield* readText(`${dir}/agents/r-machine/triage.prompt.md`);
      expect(prompt).toContain("r-other");
      expect(prompt).toContain("`defect` is one more");
      expect(Arr.map(filed, ({ title }) => title)).toEqual(["Project host-crash"]);
    }),
  ),
);

scenario(
  "self-improve comments a released fix's before and after on its closed issue, and leaves out an unreleased fix and one an open merge request carries",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        windowRuns = [
          { runId: "r-a", parent: null, created: hoursAgo(20) },
          { runId: "r-b", parent: null, created: hoursAgo(2) },
        ];
        tags = [
          { tag: "1.0.21", at: hoursAgo(10) },
          { tag: "1.0.20", at: hoursAgo(24 * 30) },
        ];
        const closed = (number: number, key: string, closedAt: string) => ({
          ...issueNumbered(number),
          body: markerOf(key),
          closedAt,
        });
        closedIssues = [closed(7, "slow-boot", hoursAgo(12)), closed(8, "lost-log", hoursAgo(5))];
        openRequests = [
          {
            number: 3,
            title: "Fix flaky CI",
            body: markerOf("flaky-ci"),
            url: "https://forge.example/project/merge_requests/3",
          },
        ];
        yield* rig.queueOutputs([
          triaged([
            finding({ key: "slow-boot" }),
            finding({ key: "lost-log" }),
            finding({ key: "flaky-ci" }),
          ]),
        ]);

        yield* improved("r-fixed", { runs: "checkout", improvements: 0 });

        expect(filed).toEqual([]);
        const line = "slow-boot: 1/1 Runs before 1.0.21, 1/1 after";
        expect(Arr.map(commented, ({ number }) => number)).toEqual([7]);
        expect(commented[0]?.body).toContain(line);
        const summary = yield* readText(`${runDir(dir, "r-fixed")}/summary.md`);
        expect(summary).toContain(`- ${line}`);
        expect(summary).toContain(
          "- Project lost-log: fixed on master since 1.0.21, not yet released",
        );
        expect(summary).toContain(
          "- Project flaky-ci: being fixed by https://forge.example/project/merge_requests/3",
        );
      }),
    ),
);

scenario(
  "self-improve states the questions per landed merge request and files a question nine in ten answered alike",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        windowRuns = Arr.map(Arr.range(0, 9), (at) => {
          const asked = {
            runId: `r-asked-${at}`,
            parent: null,
            questions: [{ name: "next", answer: at === 9 ? "Finish" : "Release" }],
          };
          return at < 2
            ? { ...asked, status: "complete" as const, mr: `https://mr/${at}`, merged: true }
            : asked;
        });
        yield* rig.queueOutputs([triaged([])]);

        yield* improved("r-questions", { runs: "machine", improvements: 0 });

        expect(Arr.map(filed, ({ title }) => title)).toEqual([
          'implement asks "next" and is answered "Release" 90% of the time',
        ]);
        const summary = yield* readText(`${runDir(dir, "r-questions")}/summary.md`);
        expect(summary).toContain(
          "10 questions asked over 2 merge requests landed: 5.0 per landed merge request.",
        );
        expect(summary).toContain(
          "implement Runs that reached a merge request without failing: 2 of 10 (20%).",
        );
      }),
    ),
);

scenario(
  "self-improve replays a window recorded before question measures without repeating its work",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        const runId = "r-retrospective-upgraded";
        const input = { runs: "machine", improvements: 3 };
        const improvements = Arr.map(["first", "second", "third"], (name) => ({
          name,
          keys: [name],
          why: `Fix ${name}`,
        }));
        yield* rig.queueOutputs([
          triaged(
            Arr.map(improvements, ({ name }) => finding({ key: name })),
            improvements,
          ),
        ]);
        for (const { name } of improvements) {
          childWaits.set(`improvement-${name}`, Deferred.makeUnsafe<void>());
        }
        yield* running({ entry: shipped("self-improve"), runId, input, host: improving }, () =>
          until(
            () => Effect.sync(() => started.length),
            (count) => count === 3,
          ),
        );
        const before = { filed: [...filed], children: [...started] };
        const promptsBefore = yield* agentPrompts();
        expect(before.filed).toHaveLength(3);
        expect(promptsBefore).toHaveLength(1);

        const saved = yield* session(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE cluster_replies SET payload = json_set(
              json_remove(payload, '$.value.exit.value.questions', '$.value.exit.value.repeated'),
              '$.value.exit.value.report.runs',
              json((SELECT json_group_array(json_remove(value, '$.questions', '$.mr', '$.merged'))
                FROM json_each(json_extract(cluster_replies.payload, '$.value.exit.value.report.runs')))))
              WHERE request_id IN (SELECT id FROM cluster_messages
                WHERE tag = 'activity' AND json_extract(payload, '$.name') = 'window')`;
            return yield* sql<{
              since: string;
              questions: string | null;
              repeated: string | null;
              runs: string;
            }>`SELECT json_extract(payload, '$.value.exit.value.since') AS since,
              json_type(payload, '$.value.exit.value.questions') AS questions,
              json_type(payload, '$.value.exit.value.repeated') AS repeated,
              json_extract(payload, '$.value.exit.value.report.runs') AS runs
              FROM cluster_replies WHERE request_id IN (SELECT id FROM cluster_messages
                WHERE tag = 'activity' AND json_extract(payload, '$.name') = 'window')`;
          }).pipe(Effect.orDie),
        );
        expect(saved).toHaveLength(1);
        expect(saved[0]!.questions).toBe(null);
        expect(saved[0]!.repeated).toBe(null);
        expect(saved[0]!.runs).not.toContain('"questions"');
        expect(saved[0]!.runs).not.toContain('"mr"');
        expect(saved[0]!.runs).not.toContain('"merged"');
        childWaits.clear();
        const frozen: HostOverride = Layer.effect(Host)(
          Effect.gen(function* () {
            const host = yield* Host;
            return Host.of({
              ...host,
              report: () =>
                Effect.fail(new WorkflowError({ reason: "the saved window must not be reread" })),
            });
          }),
        ).pipe(Layer.provide(improving));
        const result = yield* improved(runId, input, frozen);
        expect(saidBy(result)).toContain(
          "Filed 3, commented 0, refused 0; 3 Improvements, 0 failed",
        );
        expect(filed).toEqual(before.filed);
        expect(commented).toEqual([]);
        expect(started).toEqual(before.children);
        expect(yield* agentPrompts()).toEqual(promptsBefore);
        const summary = yield* readText(`${runDir(dir, runId)}/summary.md`);
        expect(summary).toContain(saved[0]!.since);
        expect(summary).toContain(
          "Question measures were not recorded for this retrospective window.",
        );
        expect(summary).not.toContain("0 questions asked");
      }),
    ),
);

scenario(
  "a self-improve triage counts a Collie fix as already fixed only where the release its Machine runs carries it",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        yield* rig.queueOutputs([triaged([])]);
        yield* improved("r-release", { runs: "machine", improvements: 0 });
        const prompt = yield* readText(`${dir}/agents/r-release/triage.prompt.md`);
        expect(prompt).toContain("git merge-base --is-ancestor <commit> 0.103.0");
        expect(prompt).toContain("git fetch origin tag 0.103.0");
      }),
    ),
);

const earlier = (
  runId: string,
  created: string,
  kept: ReadonlyArray<{
    name: string;
    issues: ReadonlyArray<number>;
    runId: string | null;
    ended: string;
  }>,
) =>
  Effect.gen(function* () {
    windowRuns.push({ runId, parent: null, workflow: idOf("self-improve"), created });
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(runDir(dir, runId), { recursive: true });
    yield* fs.writeFileString(`${runDir(dir, runId)}/improvements.json`, asJson(kept));
  });

const epochOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
const hoursAgo = (hours: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.nowUnsafe(), { hours }));

const unstarted = (name: string, issues: ReadonlyArray<number>) => ({
  name,
  issues,
  runId: null,
  ended: "failed to start: an issue it fixes could not be read back from the forge",
});

const issueNumbered = (number: number) => ({
  number,
  title: `Issue ${number}`,
  body: `Body ${number}.\n\n${markerOf(`key-${number}`)}`,
  url: `https://forge.example/project/issues/${number}`,
});

scenario(
  "the next self-improve Run starts an Improvement an earlier one failed to start, while its issue is open",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        openIssues = [issueNumbered(7)];
        yield* earlier("r-yesterday", hoursAgo(26), [unstarted("docs", [7])]);
        yield* rig.queueOutputs([triaged([])]);
        yield* improved("r-again", { runs: "checkout", improvements: 1 });
        expect(
          Arr.map(started, ({ invocation, workflow, ownTask }) => [invocation, workflow, ownTask]),
        ).toEqual([["improvement-docs", "plan", true]]);
        expect(started[0]?.input.then).toBe("implement");
        expect(started[0]?.input.goal).toContain("`Closes #7`");
        expect(started[0]?.input.goal).toContain("Body 7.");
        expect(yield* readText(`${runDir(dir, "r-again")}/summary.md`)).toContain(
          "- docs: r-again-improvement-docs, succeeded",
        );
      }),
    ),
);

scenario(
  "a self-improve Run with no Runs in its window still starts an Improvement an earlier one failed to start",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        windowRuns = [];
        openIssues = [issueNumbered(7)];
        yield* earlier("r-yesterday", hoursAgo(25), [unstarted("docs", [7])]);
        yield* improved("r-quiet", { runs: "checkout", improvements: 1 });
        expect(Arr.map(started, ({ invocation }) => invocation)).toEqual(["improvement-docs"]);
        expect(yield* readText(`${runDir(dir, "r-quiet")}/summary.md`)).toContain(
          "- docs: r-quiet-improvement-docs, succeeded",
        );
      }),
    ),
);

scenario(
  "an earlier failed start is not restarted once its issue is closed, or once a Run since closes it",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        openIssues = [issueNumbered(8)];
        yield* earlier("r-yesterday", hoursAgo(26), [
          unstarted("closed", [7]),
          unstarted("taken", [8]),
        ]);
        windowRuns.push({
          runId: "r-person",
          parent: null,
          workflow: "implement",
          created: hoursAgo(20),
          closes: [8],
        });
        yield* rig.queueOutputs([triaged([])]);
        const result = yield* improved("r-again", { runs: "checkout", improvements: 3 });
        expect(started).toEqual([]);
        expect(saidBy(result)).toContain("0 Improvements");
      }),
    ),
);

scenario(
  "a failed start two earlier Runs record is not restarted again once the first restart's child exists",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        openIssues = [issueNumbered(7)];
        yield* earlier("r-first", hoursAgo(74), [unstarted("docs", [7])]);
        windowRuns.push({
          runId: "r-second-improvement-docs",
          parent: "r-second",
          workflow: "plan",
          created: hoursAgo(50),
          closes: [7],
        });
        yield* earlier("r-third", hoursAgo(26), [unstarted("docs", [7])]);
        yield* rig.queueOutputs([triaged([])]);
        yield* improved("r-again", { runs: "checkout", improvements: 3 });
        expect(started).toEqual([]);
      }),
    ),
);

scenario(
  "a failed start sharing its name with an earlier one for a closed issue is still restarted, one per name",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        openIssues = [issueNumbered(7), issueNumbered(8)];
        yield* earlier("r-first", hoursAgo(74), [unstarted("docs", [6])]);
        yield* earlier("r-second", hoursAgo(50), [unstarted("docs", [7])]);
        yield* earlier("r-third", hoursAgo(26), [unstarted("docs", [8])]);
        yield* rig.queueOutputs([triaged([])]);
        yield* improved("r-again", { runs: "checkout", improvements: 3 });
        expect(Arr.map(started, ({ invocation }) => invocation)).toEqual(["improvement-docs"]);
        expect(started[0]?.input.goal).toContain("`Closes #7`");
      }),
    ),
);

scenario(
  "restarted and new self-improve Improvements together stay within its bound, restarts first",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        openIssues = [issueNumbered(7), issueNumbered(8)];
        yield* earlier("r-yesterday", hoursAgo(26), [
          unstarted("seven", [7]),
          unstarted("eight", [8]),
        ]);
        yield* rig.queueOutputs([
          triaged(
            [finding({ key: "lost-docs" })],
            [{ name: "fresh", keys: ["lost-docs"], why: "one gap" }],
          ),
        ]);
        yield* improved("r-again", { runs: "checkout", improvements: 2 });
        expect(new Set(Arr.map(started, ({ invocation }) => invocation))).toEqual(
          new Set(["improvement-seven", "improvement-eight"]),
        );
        expect(filed).toHaveLength(1);
      }),
    ),
);

const aDay = () =>
  runEffect(
    Effect.gen(function* () {
      freshDay();
      openIssues = [
        { number: 7, title: "Reads are slow", body: "Slow.", url: "https://x/issues/7" },
        {
          number: 8,
          title: "Checks unwired",
          body: `Unwired.\n\n${markerOf("unwired-checks")}`,
          url: "https://x/issues/8",
        },
      ];
      refusing = new Set(["Project refused-text"]);
      failing = new Set(["improvement-second"]);
      yield* rig.queueOutputs([
        triaged(
          [
            finding({
              key: "host-crash",
              category: "defect",
              runs: ["r-a"],
              body: `Leaked ${LEAKED} in its log.`,
            }),
            finding({ key: "once", runs: ["r-a"] }),
            finding({ key: "costly-reads", category: "tool-economy" }),
            finding({ key: "slow-reads", runs: ["r-a"], issue: 7 }),
            finding({ key: "unwired-checks", category: "automated-checks", runs: ["r-a"] }),
            finding({ key: "refused-text" }),
            finding({ key: "third", severity: "low" }),
          ],
          [
            { name: "first", keys: ["host-crash"], why: "one crash" },
            { name: "with-open", keys: ["third", "slow-reads"], why: "related" },
            { name: "second", keys: ["costly-reads"], why: "one read" },
            { name: "beyond", keys: ["third"], why: "over the bound" },
          ],
        ),
      ]);

      const result = yield* improved("r-day", { runs: "machine", improvements: 2 });

      expect(saidBy(result)).toContain("Filed 3, commented 2, refused 1; 2 Improvements, 1 failed");
      const retro = `${rig.root}/.agents/skills/retro/SKILL.md`;
      const prompt = yield* readText(`${dir}/agents/r-day/triage.prompt.md`);
      expect(prompt).toContain(`read \`${retro}\` and follow it`);
      expect(prompt).toContain("this page wins");
      const persona = yield* readText(`${dir}/agents/r-day/triage.persona.md`);
      expect(persona).toContain("retrospective");
      expect(persona).toContain(`read \`${retro}\` and follow it`);

      expect(Arr.map(filed, ({ title }) => title)).toEqual([
        "Project host-crash",
        "Project costly-reads",
        "Project third",
      ]);
      expect(filed[0]?.body).toEndWith(
        `${markerOf("host-crash")}\n\nFiled by Collie's self-improve Run r-day on ${hostname()}.`,
      );
      expect(Arr.map(commented, ({ number }) => number)).toEqual([7, 8]);
      expect(commented[0]?.body).toStartWith("Seen again in r-a ");

      expect(started).toHaveLength(2);
      expect(
        new Set(
          Arr.map(started, ({ invocation, workflow, ownTask }) => [invocation, workflow, ownTask]),
        ),
      ).toEqual(
        new Set([
          ["improvement-first", "plan", true],
          ["improvement-second", "plan", true],
        ]),
      );
      const first = Option.getOrUndefined(
        Arr.findFirst(started, ({ invocation }) => invocation === "improvement-first"),
      );
      const second = Option.getOrUndefined(
        Arr.findFirst(started, ({ invocation }) => invocation === "improvement-second"),
      );
      expect(first?.input.then).toBe("implement");
      expect(first?.input.goal).toContain("`Closes #101`");
      expect(first?.input.goal).toContain("Leaked <github token> in its log.");
      expect(asJson(started)).not.toContain(LEAKED);
      expect(second?.input.goal).toContain("`Closes #102`");

      const summary = yield* readText(`${runDir(dir, "r-day")}/summary.md`);
      expect(Option.getOrElse(pipe(summary, Str.indexOf("### defect")), () => -1)).toBeLessThan(
        Option.getOrElse(pipe(summary, Str.indexOf("### tool-economy")), () => -1),
      );
      expect(summary).toContain("refused, it names another checkout");
      expect(summary).toContain("commented #7");
      expect(summary).toContain("r-day-improvement-second, failed: improvement-second failed");
      expect(summary).toContain("Project once: seen once");
      expect(summary).toContain("a service nobody here runs");

      yield* improved("r-day", { runs: "machine", improvements: 2 });
      expect([filed.length, commented.length, started.length]).toEqual([3, 2, 2]);
    }),
  );

scenario(
  "a day's findings are filed or commented, all-new Improvements start, and the summary says so",
  aDay,
);

scenario("a day's Improvements are each read by name, whichever starts first", () => {
  startsAfter = new Map([["improvement-first", "improvement-second"]]);
  return aDay();
});

scenario(
  "a self-improve Improvement whose issues cannot be read back fails to start, and the day still ends with its summary",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        unlisted = true;
        yield* rig.queueOutputs([
          triaged(
            [finding({ key: "lost-docs" })],
            [{ name: "first", keys: ["lost-docs"], why: "one gap" }],
          ),
        ]);
        const result = yield* improved("r-unlisted", { runs: "checkout", improvements: 1 });
        expect(saidBy(result)).toContain(
          "Filed 1, commented 0, refused 0; 1 Improvements, 1 failed",
        );
        expect(started).toEqual([]);
        expect(yield* readText(`${runDir(dir, "r-unlisted")}/summary.md`)).toContain(
          "the forge did not answer",
        );
      }),
    ),
);

scenario(
  "a self-improve Improvement keyed to issues the Run just filed starts, though the forge's open listing has not caught up",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        lagging = true;
        yield* rig.queueOutputs([
          triaged(
            [finding({ key: "lost-docs" }), finding({ key: "stale-docs" })],
            [{ name: "docs", keys: ["lost-docs", "stale-docs"], why: "both docs" }],
          ),
        ]);
        const result = yield* improved("r-lagging", { runs: "checkout", improvements: 1 });
        const summary = yield* readText(`${runDir(dir, "r-lagging")}/summary.md`);
        expect(summary).not.toContain("failed to start");
        expect(saidBy(result)).toContain(
          "Filed 2, commented 0, refused 0; 1 Improvements, 0 failed",
        );
        expect(
          Arr.map(started, ({ invocation, workflow, ownTask }) => [invocation, workflow, ownTask]),
        ).toEqual([["improvement-docs", "plan", true]]);
        expect(started[0]?.input.then).toBe("implement");
        expect(started[0]?.input.goal).toContain("`Closes #101`, `Closes #102`");
      }),
    ),
);

scenario(
  "a self-improve triage with an unknown category, or more than ten findings, gets its one repair",
  () =>
    runEffect(
      Effect.gen(function* () {
        freshDay();
        yield* rig.queueOutputs([
          { ...triaged([]), findings: [{ ...finding({ key: "odd" }), category: "vibes" }] },
          triaged([finding({ key: "fixed" })]),
          triaged(Array.from({ length: 11 }, (_, at) => finding({ key: `many-${at}` }))),
          triaged([finding({ key: "fewer" })]),
        ]);
        expect(saidBy(yield* improved("r-odd", { runs: "checkout", improvements: 0 }))).toContain(
          "Filed 1",
        );
        expect(saidBy(yield* improved("r-many", { runs: "checkout", improvements: 0 }))).toContain(
          "Filed 1",
        );
        expect(Arr.map(filed, ({ title }) => title)).toEqual(["Project fixed", "Project fewer"]);
        expect((yield* agentPrompts()).length).toBe(4);
        expect(started).toEqual([]);
      }),
    ),
);

const harnessCommit = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    yield* levelRepository();
    const fs = yield* FileSystem.FileSystem;
    for (const [name, text] of Rec.toEntries(files)) {
      const at = `${rig.projectDir}/${name}`;
      yield* fs.makeDirectory(
        pipe(
          at,
          Str.slice(
            0,
            Option.getOrElse(pipe(at, Str.lastIndexOf("/")), () => -1),
          ),
        ),
        { recursive: true },
      );
      yield* fs.writeFileString(at, text);
    }
    yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
    yield* exec(["git", "commit", "-qm", "harness"], { cwd: rig.projectDir });
    return yield* headOf();
  }).pipe(Effect.orDie);

const NOISY_BENCH = Arr.join(
  [
    'echo x >> "$1"',
    'if [ $(($(wc -l < "$1") % 2)) -eq 1 ]; then v=5; else v=15; fi',
    String.raw`printf '{"value": %s, "count": 7}\n' "$v"`,
    "",
  ],
  "\n",
);

const TUNE_DISCOVERED = {
  stack: ["bun", "sqlite"],
  skills: ["performance-optimization"],
  journeys: [
    { name: "search", objectives: [{ metric: "p95 latency", why: "people wait on every search" }] },
  ],
  telemetry: [
    { source: "APM", status: "unavailable", reason: "no APM access from this Machine" },
    { source: "Kibana logs", status: "unavailable", reason: "no Kibana credentials here" },
  ],
  research: [
    {
      kind: "documentation",
      title: "bun:sqlite",
      link: "https://bun.sh/docs/api/sqlite",
      opportunity: "prepared statements",
      effect: "raised",
    },
    {
      kind: "prior-work",
      title: "Slow search",
      link: "https://gitlab.example.com/group/project/-/issues/7",
      opportunity: "an index on name",
      effect: "ruled out",
    },
  ],
  opportunities: [
    {
      title: "prepared statements",
      evidence: "hypothesis",
      cites: ["https://bun.sh/docs/api/sqlite"],
    },
  ],
  external: [],
};

const tunePlan = (
  commit: string,
  metrics: ReadonlyArray<Schema.Json>,
  prepare: Schema.Json = null,
  argv: ReadonlyArray<string> = [],
) => ({
  journeys: ["search"],
  cases: ["warm"],
  commands: [
    {
      name: "bench",
      executable: "sh",
      argv: ["bench/bench.sh", `${rig.root}/bench-runs`, ...argv],
    },
  ],
  prepare,
  metrics,
  warmup: 1,
  harness: { commits: [commit], paths: ["bench"] },
});

const NOISY_PRIMARY = { name: "bench.value", direction: "lower", role: "primary" } as const;
const STEADY_PRIMARY = { name: "bench.count", direction: "lower", role: "primary" } as const;

const repaired = (plan: Readonly<Record<string, Schema.Json>>, reason: string) => ({
  ...plan,
  reason,
});

type Driving = Parameters<Parameters<typeof driven>[1]>[0];

const answeringProgress = (run: Driving, answers: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const given: Array<string> = [];
    for (;;) {
      const [status, open] = yield* Effect.all([
        run.status,
        Effect.map(run.asked, (rows) =>
          Arr.findFirst(
            rows,
            (row) =>
              row.answer === null &&
              pipe(row.decision, Str.startsWith("progress-")) &&
              !given.includes(row.decision),
          ),
        ),
      ]).pipe(
        Effect.filterOrFail(
          ([status, open]) =>
            status.status === "complete" || status.status === "failed" || Option.isSome(open),
        ),
        Effect.retry({ schedule: Schedule.spaced("20 millis") }),
      );
      if (Option.isSome(open)) {
        yield* run.answer(open.value.decision, answers[given.length] ?? "Yes");
        given.push(open.value.decision);
        continue;
      }
      return status.status === "complete"
        ? { _tag: "Success" as const, success: status.value }
        : {
            _tag: "Failure" as const,
            failure: { reason: status.status === "failed" ? status.reason : "" },
          };
    }
  });

const tunedUp = (
  runId: string,
  input: Readonly<Record<string, Schema.Json>> = {},
  answers: ReadonlyArray<string> = [],
) => driven({ entry: shipped("tune-up"), runId, input }, (run) => answeringProgress(run, answers));

const calibrations = (runId: string) =>
  Effect.map(readMeasurements(evidenceDir(dir, runId)), (all) =>
    Arr.filter(all, (one) => one.pass === "calibration"),
  );

const refusedAtStart = (id: Shipped, text: Readonly<Record<string, string>>) =>
  session(
    Effect.gen(function* () {
      const registry = yield* Registry;
      const generation = yield* registry.load(shipped(id));
      return yield* registry
        .check({ generation, request: `r-${id}-checked`, project: rig.projectDir, input: {}, text })
        .pipe(Effect.match({ onFailure: (refused) => refused.reason, onSuccess: () => "started" }));
    }).pipe(
      Effect.provide(
        registryLayer(dir, {
          placing: foundation().placing,
          userDir: rig.userDir,
        }).pipe(Layer.provideMerge(forgeHttpLayer), Layer.provideMerge(platformLayer)),
      ),
    ),
  );

scenario("tune-up refuses cycles of 0, 21 and 2.5 at the front door, before any Run starts", () =>
  runEffect(
    Effect.gen(function* () {
      yield* repository();
      for (const cycles of ["0", "21", "2.5"]) {
        const reason = yield* refusedAtStart("tune-up", { cycles });
        expect([cycles, pipe(reason, Str.startsWith("invalid_input:")), reason]).toEqual([
          cycles,
          true,
          expect.stringContaining("cycles"),
        ]);
      }
      expect(yield* refusedAtStart("tune-up", { cycles: "20" })).toBe("started");
      expect(yield* session(Effect.flatMap(Store, (store) => store.runs))).toEqual([]);
    }),
  ),
);

scenario(
  "tune-up refuses a repository other than the checkout it is started in, and never clones one",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repository();
        const elsewhere = `${rig.root}/elsewhere`;
        yield* exec(["git", "init", "-q", elsewhere], { cwd: rig.root });
        for (const named of [elsewhere, "https://gitlab.example.com/group/other.git"]) {
          const reason = yield* refusedAtStart("tune-up", { repository: named });
          expect(reason).toStartWith("invalid_input:");
          expect(reason).toContain(named);
          expect(reason).toContain("from Home");
        }
        expect(yield* refusedAtStart("tune-up", { repository: rig.projectDir })).toBe("started");
      }),
    ),
);

scenario(
  "a tune-up whose base stays too noisy against itself through its repairs fails as proof unavailable, keeping every calibration and plan",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-noisy";
        const noisy = tunePlan(commit, [NOISY_PRIMARY]);
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          noisy,
          repaired({ ...noisy, samples: 12 }, "more samples to narrow the interval"),
          repaired({ ...noisy, samples: 14 }, "more samples again"),
        ]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain("proof unavailable: bench.value is inconclusive");
        expect(reasonOf(result)).toContain("2 repairs spent");
        expect(yield* persona(runId, "discover")).toContain("tuner");
        const log = yield* runLog(runId);
        expect(log).toContain("cycles 5");
        expect(log).toContain("proof unavailable: bench.value is inconclusive");
        expect(log).toContain("repair 1 of 2");
        expect(log).toContain("benchmark plan 3: repair 2: more samples again");
        expect(log).toContain("telemetry APM: unavailable: no APM access from this Machine");
        expect(log).toContain("telemetry Kibana logs: unavailable: no Kibana credentials here");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        const measured = yield* calibrations(runId);
        expect(measured[0]!.candidate.content).toBe(measured[0]!.base.content);
        expect(measured[0]!.base.commit).toBe(yield* revParse(`${commit}~1`));
        expect(Arr.map(measured, (one) => one.plan.samples)).toEqual([10, 12, 14]);
        const report = yield* readText(Str.split(reasonOf(result), ": ")[0]);
        expect(report).toContain("no APM access from this Machine");
      }),
    ),
);

scenario(
  "a tune-up whose primary is too noisy but declared a counter for it calibrates again on the counter, and records the switch",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-counter";
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          tunePlan(commit, [
            { ...NOISY_PRIMARY, counter: { name: "bench.count", direction: "lower" } },
          ]),
          EXHAUSTED,
        ]);
        const result = yield* tunedUp(runId, { samples: 4 });
        expect(result._tag).toBe("Success");
        expect(said(result)).not.toContain("proof unavailable");
        expect(yield* runLog(runId)).toContain("calibrated on bench.count");
        expect(yield* runLog(runId)).toContain(
          "switched bench.value to its counter bench.count: bench.value is inconclusive",
        );
        const [first, second] = yield* calibrations(runId);
        expect(Arr.map(first!.plan.metrics, (one) => one.name)).toEqual(["bench.value"]);
        expect(second!.plan.metrics).toEqual([STEADY_PRIMARY]);
        expect(second!.plan.samples).toBe(4);
      }),
    ),
);

const NOISY_GUARDRAIL = { ...NOISY_PRIMARY, role: "guardrail" } as const;

scenario(
  "a tune-up whose guardrail is not held against itself repairs its plan with a justified absolute slack, calibrates on it and ends with no gain",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-guardrail";
        const written = tunePlan(commit, [STEADY_PRIMARY, NOISY_GUARDRAIL]);
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          written,
          repaired(
            tunePlan(commit, [
              STEADY_PRIMARY,
              { ...NOISY_GUARDRAIL, absolute: 10, why: "a value read in steps of 10" },
            ]),
            "bench.value moves in steps of 10, so a step is its resolution",
          ),
          EXHAUSTED,
        ]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("no gain: no measured opportunity is left");
        const log = yield* runLog(runId);
        expect(log).toContain(
          "proof unavailable: guardrail bench.value is not held against itself",
        );
        expect(log).toContain("calibrated on bench.count");
        const [first, second] = yield* calibrations(runId);
        expect(first!.result._tag === "Judged" && first!.result.verdicts[1]!.held).toBe(false);
        expect(second!.plan.metrics[1]).toMatchObject({ absolute: 10 });
        expect(second!.result._tag === "Judged" && second!.result.verdicts[1]!.held).toBe(true);
      }),
    ),
);

scenario(
  "a tune-up repair that leaves the plan as it was is not calibrated again, and the Run fails naming the guardrail",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-unrepaired";
        const written = tunePlan(commit, [STEADY_PRIMARY, NOISY_GUARDRAIL]);
        yield* rig.queueOutputs([TUNE_DISCOVERED, written, repaired(written, "try it again")]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain(
          "proof unavailable: guardrail bench.value is not held against itself",
        );
        expect(reasonOf(result)).toContain("repair 1 left the plan as it was");
        expect(reasonOf(result)).not.toContain("guardrail bench.count");
        expect(yield* calibrations(runId)).toHaveLength(1);
        expect(yield* wasAsked(runId, "mr")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up repair that changes only a metric's why is the same plan, and is not calibrated again",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-reworded";
        const guardrail = (why: string) => ({ ...NOISY_GUARDRAIL, tolerance: 2, why });
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          tunePlan(commit, [STEADY_PRIMARY, guardrail("a guess")]),
          repaired(
            tunePlan(commit, [STEADY_PRIMARY, guardrail("a better-worded guess")]),
            "explained it better",
          ),
        ]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain("repair 1 left the plan as it was");
        expect(yield* calibrations(runId)).toHaveLength(1);
      }),
    ),
);

for (const [what, id, declared] of [
  ["the plan's threshold", "threshold", { threshold: 5 }],
  ["the plan's tolerance", "tolerance", { tolerance: 2 }],
  ["no absolute slack", "absolute", { absolute: 0 }],
  ["it is not exact", "exact", { exact: false }],
] as const) {
  scenario(
    `a tune-up repair that declares ${what} for a metric is the same plan, and is not calibrated again`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
          const runId = `r-tune-redeclared-${id}`;
          const guardrail = { ...NOISY_GUARDRAIL, why: "the plan's limits are what matter here" };
          yield* rig.queueOutputs([
            TUNE_DISCOVERED,
            tunePlan(commit, [STEADY_PRIMARY, guardrail]),
            repaired(
              tunePlan(commit, [STEADY_PRIMARY, { ...guardrail, ...declared }]),
              "declared it",
            ),
          ]);
          const result = yield* tunedUp(runId);
          expect(result._tag).toBe("Failure");
          expect(reasonOf(result)).toContain("repair 1 left the plan as it was");
          expect(yield* calibrations(runId)).toHaveLength(1);
        }),
      ),
  );
}

scenario(
  "a tune-up whose noisy primary names itself as its counter is repaired, never switched to the same plan",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-self-counter";
        const written = tunePlan(commit, [
          { ...NOISY_PRIMARY, counter: { name: "bench.value", direction: "lower" } },
        ]);
        yield* rig.queueOutputs([TUNE_DISCOVERED, written, repaired(written, "again")]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain("proof unavailable: bench.value is inconclusive");
        expect(reasonOf(result)).toContain("repair 1 left the plan as it was");
        expect(yield* runLog(runId)).not.toContain("switched bench.value");
        expect(yield* calibrations(runId)).toHaveLength(1);
      }),
    ),
);

for (const [what, unusable] of [
  ["no research", { ...TUNE_DISCOVERED, research: [] }],
  [
    "an opportunity citing nothing",
    {
      ...TUNE_DISCOVERED,
      opportunities: [{ ...TUNE_DISCOVERED.opportunities[0]!, cites: [] }],
    },
  ],
] as const) {
  scenario(
    `a tune-up Discover Output with ${what} is refused and repaired, and its research is recorded under the opportunity it changed`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
          const runId = "r-tune-research";
          const noisy = tunePlan(commit, [NOISY_PRIMARY]);
          yield* rig.queueOutputs([unusable, TUNE_DISCOVERED, noisy, repaired(noisy, "again")]);
          const result = yield* tunedUp(runId);
          expect(result._tag).toBe("Failure");
          expect(yield* agentPrompts()).toHaveLength(4);
          const log = yield* runLog(runId);
          expect(log).toContain(
            "research https://bun.sh/docs/api/sqlite raised prepared statements",
          );
          expect(log).toContain(
            "research https://gitlab.example.com/group/project/-/issues/7 ruled out an index on name",
          );
          const report = yield* readText(Str.split(reasonOf(result), ": ")[0]);
          const lines = Str.split(report, "\n");
          const under = (opportunity: string) =>
            lines[
              Option.getOrElse(
                Arr.findFirstIndex(lines, (line) => pipe(line, Str.includes(opportunity))),
                () => -1,
              ) + 1
            ];
          expect(under("prepared statements")).toContain("raised by");
          expect(under("prepared statements")).toContain("https://bun.sh/docs/api/sqlite");
          expect(under("an index on name")).toContain("ruled out by");
          expect(under("an index on name")).toContain(
            "https://gitlab.example.com/group/project/-/issues/7",
          );
        }),
      ),
  );
}

scenario(
  "a tune-up harness commit touching a path outside the harness parks after bounded repairs, naming it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH, README: "faster\n" });
        const runId = "r-tune-stray";
        const plan = tunePlan(commit, [STEADY_PRIMARY]);
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          plan,
          repaired(plan, "still includes the stray path"),
          repaired(plan, "the stray path is still there"),
        ]);
        const why = yield* driven({ entry: shipped("tune-up"), runId, input: {} }, (run) =>
          stepPark(run, runId, "README"),
        );
        expect(why).not.toContain("bench/bench.sh");
        expect(yield* wasAsked(runId, "repair-2")).toBe(true);
        expect(yield* wasAsked(runId, "repair-3")).toBe(false);
        expect(yield* calibrations(runId)).toEqual([]);
      }),
    ),
);

scenario(
  "a tune-up plan with a warmup below 0 parks at Calibrate, then resumes with a repaired plan",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-cold";
        const invalid = { ...tunePlan(commit, [STEADY_PRIMARY]), warmup: -1 };
        const stopped = [
          TUNE_DISCOVERED,
          invalid,
          repaired(invalid, "still invalid"),
          repaired(invalid, "still invalid again"),
        ];
        yield* rig.queueOutputs(stopped);
        yield* driven({ entry: shipped("tune-up"), runId, input: {} }, (run) =>
          Effect.gen(function* () {
            yield* stepPark(run, runId, "the plan is not one: ");
            expect(yield* calibrations(runId)).toEqual([]);
            expect(yield* wasAsked(runId, "repair-3")).toBe(false);
            yield* rig.queueOutputs([
              ...stopped,
              repaired(tunePlan(commit, [STEADY_PRIMARY]), "correct the warmup"),
              EXHAUSTED,
            ]);
            yield* run.resume;
            const result = yield* answeringProgress(run);
            expect(result._tag).toBe("Success");
            expect(yield* wasAsked(runId, "repair-3")).toBe(true);
            expect(yield* wasAsked(runId, "cycle-1")).toBe(true);
            expect(yield* calibrations(runId)).toHaveLength(1);
            expect(yield* parkedWhy(runId)).toBe("");
          }),
        );
      }),
    ),
);

const stepPark = (run: Driving, runId: string, reason: string) =>
  Effect.gen(function* () {
    const [status, why] = yield* until(
      () => Effect.zip(run.status, parkedWhy(runId)),
      ([got, why]) =>
        got.status === "failed" ||
        got.status === "complete" ||
        (got.status === "suspended" && why !== ""),
    );
    expect(status.status).toBe("suspended");
    expect(why).toContain(reason);
    expect(
      Arr.some(
        yield* readStepLines(runDir(dir, runId)),
        (line) => line.kind === "fail" && pipe(line.why, Str.includes(reason)),
      ),
    ).toBe(true);
    return why;
  });

scenario(
  "a tune-up plan with an empty harness parks at Harness, saying what to correct, and nothing is measured",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-unharnessed";
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          { ...tunePlan(commit, [STEADY_PRIMARY]), harness: { commits: [], paths: [] } },
        ]);
        const why = yield* parkedOn({ entry: shipped("tune-up"), runId, input: {} });
        expect(why).toContain("harness.json again: Missing key");
        expect(why).toContain(`at ["harness"]["commits"][0]`);
        expect(why).toContain(`Correct it, then resume ${runId}.`);
        expect(yield* parkedCause(runId)).toBe("step-failed");
        expect(yield* runLog(runId)).not.toContain("benchmark plan 1");
        expect(yield* calibrations(runId)).toEqual([]);
      }),
    ),
);

scenario(
  "a tune-up started from an earlier one carries its Discover and plan, launches neither, cherry-picks its harness, and can be carried on in turn",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          tunePlan(commit, [STEADY_PRIMARY]),
          EXHAUSTED,
          EXHAUSTED,
          EXHAUSTED,
        ]);
        expect((yield* tunedUp("r-tune-first"))._tag).toBe("Success");
        yield* exec(["git", "reset", "-q", "--hard", `${commit}~1`], { cwd: rig.projectDir });
        const runId = "r-tune-carried";
        const result = yield* tunedUp(runId, { from: "r-tune-first" });
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("no gain:");
        expect(yield* wasAsked(runId, "discover")).toBe(false);
        expect(yield* wasAsked(runId, "harness")).toBe(false);
        const log = yield* runLog(runId);
        expect(log).toContain("discover carried from r-tune-first");
        expect(log).toContain("harness carried from r-tune-first");
        expect(log).toContain(`harness commits ${commit} carried onto`);
        expect(log).toContain("telemetry APM: unavailable: no APM access from this Machine");
        expect(log).toContain("calibrated on bench.count");
        const [calibration] = yield* calibrations(runId);
        expect(calibration!.candidate.harness_applied).toBeUndefined();
        const onBranch = yield* exec(
          ["git", "show", `${calibration!.candidate.head_sha}:bench/bench.sh`],
          { cwd: rig.projectDir },
        );
        expect(onBranch.stdout).toBe(NOISY_BENCH);

        yield* exec(["git", "reset", "-q", "--hard", commit], { cwd: rig.projectDir });
        yield* exec(["git", "rm", "-rq", "bench"], { cwd: rig.projectDir });
        yield* exec(["git", "commit", "-qm", "cleanup"], { cwd: rig.projectDir });
        const again = yield* tunedUp("r-tune-recarried", { from: runId });
        expect(again._tag).toBe("Success");
        expect(yield* wasAsked("r-tune-recarried", "discover")).toBe(false);
        expect(yield* runLog("r-tune-recarried")).toContain("harness carried from r-tune-carried");
        const [recalibration] = yield* calibrations("r-tune-recarried");
        const held = yield* exec(
          ["git", "show", `${recalibration!.candidate.head_sha}:bench/bench.sh`],
          { cwd: rig.projectDir },
        );
        expect(held.stdout).toBe(NOISY_BENCH);
      }),
    ),
);

scenario(
  "a tune-up started from a Run with no Discover Output fails, naming what it could not read",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const result = yield* tunedUp("r-tune-orphan", { from: "r-tune-nowhere" });
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain("r-tune-nowhere");
        expect(reasonOf(result)).toContain("discover.json");
        expect(yield* wasAsked("r-tune-orphan", "discover")).toBe(false);
      }),
    ),
);

const UNBUILDABLE = (code: number) => ({ executable: "sh", argv: ["-c", `exit ${code}`] });

for (const fixed of [true, false]) {
  scenario(
    fixed
      ? "a tune-up whose base cannot be built through its repairs parks at Calibrate, naming the tree, and resumes the unchanged plan"
      : "a tune-up whose exhausted calibration stays broken parks again after one attempt per resume",
    () =>
      runEffect(
        Effect.gen(function* () {
          const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
          const runId = "r-tune-unbuildable";
          const gate = `${rig.root}/prepare-fixed`;
          const plan = (code: number) =>
            tunePlan(commit, [STEADY_PRIMARY], {
              executable: "sh",
              argv: ["-c", `test -e '${gate}' || exit ${code}`],
            });
          const stopped = [
            TUNE_DISCOVERED,
            plan(3),
            repaired(plan(4), "a different prepare"),
            repaired(plan(5), "another prepare"),
          ];
          yield* rig.queueOutputs(stopped);
          yield* driven({ entry: shipped("tune-up"), runId, input: { samples: 4 } }, (run) =>
            Effect.gen(function* () {
              const why = `harness broken: the base tree at ${yield* revParse(`${commit}~1`)} could not be built`;
              expect(yield* stepPark(run, runId, why)).toContain("exited 5");
              const before = yield* calibrations(runId);
              expect(before).toHaveLength(3);
              const branch = yield* exec(["git", "branch", "--show-current"], {
                cwd: rig.projectDir,
              });
              expect(yield* wasAsked(runId, "repair-3")).toBe(false);
              if (fixed) {
                yield* FileSystem.FileSystem.pipe(
                  Effect.flatMap((fs) => fs.writeFileString(gate, "fixed")),
                  Effect.orDie,
                );
              }
              const turns = [
                ...stopped,
                repaired(plan(5), "retry after the prepare environment was checked"),
              ];
              yield* rig.queueOutputs([...turns, ...(fixed ? [EXHAUSTED] : [])]);
              yield* run.resume;
              if (fixed) {
                expect((yield* answeringProgress(run))._tag).toBe("Success");
                expect(yield* wasAsked(runId, "cycle-1")).toBe(true);
              } else {
                yield* until(
                  () => calibrations(runId),
                  (all) => all.length >= 4,
                );
                const measurements = yield* calibrations(runId);
                yield* stepPark(run, runId, `calibration ${measurements[3]!.id}`);
                expect(yield* wasAsked(runId, "repair-4")).toBe(false);
              }
              const after = yield* calibrations(runId);
              expect(after).toHaveLength(4);
              expect(after.slice(0, 3)).toEqual(before);
              expect(after[3]!.plan).toEqual(before[2]!.plan);
              expect(after[3]!.candidate).toEqual(before[2]!.candidate);
              expect(after[3]!.base).toEqual(before[2]!.base);
              expect(yield* wasAsked(runId, "repair-3")).toBe(true);
              expect(yield* wasAsked(runId, "repair-4")).toBe(false);
              expect(
                yield* exec(["git", "branch", "--show-current"], { cwd: rig.projectDir }),
              ).toEqual(branch);
              if (!fixed) {
                yield* rig.queueOutputs([...turns, repaired(plan(5), "check it once more")]);
                yield* run.resume;
                yield* until(
                  () => calibrations(runId),
                  (all) => all.length >= 5,
                );
                const measurements = yield* calibrations(runId);
                expect(yield* stepPark(run, runId, `calibration ${measurements[4]!.id}`)).toContain(
                  "exited 5",
                );
                expect(yield* wasAsked(runId, "repair-4")).toBe(true);
                expect(yield* wasAsked(runId, "repair-5")).toBe(false);
                expect(yield* calibrations(runId)).toHaveLength(5);
                expect(yield* wasAsked(runId, "cycle-1")).toBe(false);
              }
            }),
          );
        }),
      ),
  );
}

scenario("a tune-up keeps its harness sample deadline through calibration and repair", () =>
  runEffect(
    Effect.gen(function* () {
      const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
      const runId = "r-tune-deadline";
      yield* rig.queueOutputs([
        TUNE_DISCOVERED,
        { ...tunePlan(commit, [STEADY_PRIMARY], UNBUILDABLE(3)), limit: 7200 },
        repaired(
          { ...tunePlan(commit, [STEADY_PRIMARY]), limit: 10_800 },
          "bound the complete gate",
        ),
        EXHAUSTED,
      ]);
      expect((yield* tunedUp(runId, { samples: 4 }))._tag).toBe("Success");
      const measured = yield* calibrations(runId);
      expect(Arr.map(measured, (one) => one.result._tag)).toEqual(["Failed", "Judged"]);
      expect(Arr.map(measured, (one) => one.plan.limit)).toEqual([7200, 10_800]);
    }),
  ),
);

scenario(
  "a tune-up whose harness is broken is repaired by the tuner, calibrates and goes on to its Cycles",
  () =>
    runEffect(
      Effect.gen(function* () {
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        const runId = "r-tune-mended";
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          tunePlan(commit, [STEADY_PRIMARY], UNBUILDABLE(3)),
          repaired(tunePlan(commit, [STEADY_PRIMARY]), "the prepare needs nothing built"),
          EXHAUSTED,
        ]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("no gain:");
        const log = yield* runLog(runId);
        expect(log).toContain("harness broken: the base tree at");
        expect(log).toContain("benchmark plan 2: repair 1: the prepare needs nothing built");
        expect(log).toContain("calibrated on bench.count");
        expect(Arr.map(yield* calibrations(runId), (one) => one.result._tag)).toEqual([
          "Failed",
          "Judged",
        ]);
        expect(Arr.map(yield* calibrations(runId), (one) => one.plan.limit)).toEqual([600, 600]);
      }),
    ),
);

const CYCLE_BENCH = Arr.join(
  [
    "count=7; [ -f count ] && count=$(cat count)",
    "[ -f fixed ] && count=3",
    "size=100; [ -f size ] && size=$(cat size)",
    'if [ -e jitter ]; then echo x >> "$1"; if [ $(($(wc -l < "$1") % 2)) -eq 1 ]; then size=60; else size=140; fi; fi',
    String.raw`printf '{"count": %s, "size": %s}\n' "$count" "$size"`,
    "",
  ],
  "\n",
);

const SIZE_GUARDRAIL = { name: "bench.size", direction: "lower", role: "guardrail" } as const;

const inCheckout = (script: string) => `cd '${rig.projectDir}' && ${script}`;

const tried = (script: string) => ({
  writes: [],
  sh: inCheckout(`${script} && git commit -qm cycle`),
  output: {
    result: "changed",
    opportunity: "prepared statements",
    change: "search prepares its statement once",
    commits: ["HEAD"],
  },
});
const NO_CHANGE = () => tried("echo note > notes && git add notes");
const FASTER = () => tried("echo 3 > count && git add count");
const FASTER_BUT_LARGER = () => tried("echo 3 > count && echo 200 > size && git add count size");
const FASTER_BUT_JITTERY = () => tried("echo 3 > count && touch jitter && git add count jitter");
const FASTER_BUT_BROKEN = () => tried("echo 3 > count && touch broken && git add count broken");
const RESET = () => asTold("true", "reset");
const EXHAUSTED = { result: "exhausted", why: "every ranked opportunity has been tried" };

const cycling = (
  runId: string,
  turns: ReadonlyArray<Schema.Json>,
  argv: ReadonlyArray<string> = [],
  discovered: Schema.Json = TUNE_DISCOVERED,
) =>
  Effect.gen(function* () {
    const commit = yield* harnessCommit({ "bench/bench.sh": CYCLE_BENCH });
    yield* checkedBy(runId, "unit", "sh", ["-c", "test ! -e broken"]);
    yield* exec(["git", "remote", "set-url", "upstream", DELIVERY.gitlab.origin], {
      cwd: rig.projectDir,
    }).pipe(Effect.orDie);
    yield* rig.queueOutputs([
      discovered,
      tunePlan(commit, [STEADY_PRIMARY, SIZE_GUARDRAIL], null, argv),
      ...turns,
    ]);
    return commit;
  });

const cycleTrees = (runId: string) =>
  Effect.map(runLog(runId), (log) => {
    const trees = (said: string) =>
      Rec.fromEntries(
        Arr.map(
          [
            ...pipe(
              log,
              Str.matchAll(new RegExp(`cycle (\\d+) ${said} (\\S+) (\\S+?):?(?:\\s|$)`, "g")),
            ),
          ],
          (one) => [one[1]!, { head: one[2]!, fingerprint: one[3]! }] as const,
        ),
      );
    return { started: trees("started on"), reverted: trees("reverted to") };
  });

const cyclesMeasured = (runId: string) =>
  Effect.map(readMeasurements(evidenceDir(dir, runId)), (all) =>
    Arr.filter(all, (one) => pipe(one.pass, Str.startsWith("cycle "))),
  );

const checkoutNow = (runId: string) =>
  Effect.gen(function* () {
    const [first] = yield* cyclesMeasured(runId);
    const now = yield* fingerprint(first!.candidate.cwd);
    return { head: now.head_sha, fingerprint: now.fingerprint };
  });

const cyclePrompts = (runId: string) =>
  Effect.map(prompts(), (all) =>
    Arr.flatMap(all, (one) => {
      const named = new RegExp(`/${runId}/(cycle-\\d+(?:-revert)?)\\.prompt\\.md`).exec(one);
      return named === null ? [] : [named[1]!];
    }),
  );

scenario(
  "a tune-up Cycle with no change and one whose guardrail regresses are each reverted to the tree it started on, and two in a row stop the Run with its findings",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-reverted";
        const commit = yield* cycling(runId, [NO_CHANGE(), RESET(), FASTER_BUT_LARGER(), RESET()]);
        const result = yield* tunedUp(runId, { samples: 4 });
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("two consecutive Cycles were not kept");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* cyclePrompts(runId)).toEqual([
          "cycle-1",
          "cycle-1-revert",
          "cycle-2",
          "cycle-2-revert",
        ]);
        const verdicts = Arr.map(yield* cyclesMeasured(runId), (one) =>
          one.result._tag === "Judged"
            ? Arr.map(one.result.verdicts, (judged) => `${judged.metric} ${judged.verdict}`)
            : [],
        );
        expect(verdicts).toEqual([
          ["bench.count no-change", "bench.size no-change"],
          ["bench.count gain", "bench.size regression"],
        ]);
        const { started, reverted } = yield* cycleTrees(runId);
        expect(started["1"]?.head).toBe(commit);
        expect(reverted).toEqual(started);
        expect(yield* checkoutNow(runId)).toEqual(started["1"]!);
        const log = yield* runLog(runId);
        expect(log).toContain("cycle 1 reverted to");
        expect(log).toContain("bench.count no-change");
        expect(log).toContain("guardrail bench.size regression");
        const report = yield* readText(Str.split(said(result), ": ")[0]);
        expect(report).toContain("## Cycles");
        expect(report).toContain("two consecutive Cycles were not kept");
      }),
    ),
);

scenario(
  "a tune-up Cycle whose primary gains but whose guardrail is inconclusive is reverted",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-jittery";
        yield* cycling(runId, [FASTER_BUT_JITTERY(), RESET()]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(result._tag).toBe("Success");
        const [measured] = yield* cyclesMeasured(runId);
        expect(measured?.result._tag === "Judged" && measured.result.verdicts).toEqual([
          expect.objectContaining({ metric: "bench.count", verdict: "gain" }),
          expect.objectContaining({ metric: "bench.size", verdict: "inconclusive" }),
        ]);
        const { started, reverted } = yield* cycleTrees(runId);
        expect(reverted["1"]).toEqual(started["1"]);
        expect(yield* runLog(runId)).toContain("guardrail bench.size inconclusive");
        expect(said(result)).toContain("cycles spent: 1 of 1");
      }),
    ),
);

scenario(
  "a tune-up whose harness was repaired after it was written reaches its Cycle's verdict",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-harness-repaired";
        const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        yield* checkedBy(runId, "unit", "sh", ["-c", "test ! -e broken"]);
        const fixed = repaired(
          {
            ...tunePlan(commit, [STEADY_PRIMARY, SIZE_GUARDRAIL]),
            harness: { commits: [commit, "REPAIR_SHA"], paths: ["bench"] },
          },
          "bench.sh reads a steady count",
        );
        yield* rig.queueOutputs([
          TUNE_DISCOVERED,
          tunePlan(commit, [NOISY_PRIMARY]),
          {
            writes: [
              { path: `${rig.root}/repaired.sh`, text: CYCLE_BENCH },
              { path: `${rig.root}/repaired.json`, text: asJson(fixed) },
            ],
            sh: inCheckout(
              `cp '${rig.root}/repaired.sh' bench/bench.sh && git commit -qam repair && sed "s/REPAIR_SHA/$(git rev-parse HEAD)/" '${rig.root}/repaired.json' > "$OUTPUT_PATH"`,
            ),
            output: null,
          },
          NO_CHANGE(),
          RESET(),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(result._tag).toBe("Success");
        expect(yield* runLog(runId)).toContain("benchmark plan 2: repair 1");
        const [measured] = yield* cyclesMeasured(runId);
        expect(measured?.pass).toBe("cycle 1");
        expect(measured?.result._tag).toBe("Judged");
        expect(yield* runLog(runId)).toContain("cycle 1 reverted to");
      }),
    ),
);

scenario(
  "a tune-up carried from one whose harness is several commits editing one file reaches its Cycle's verdict",
  () =>
    runEffect(
      Effect.gen(function* () {
        const first = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            fs.writeFileString(`${rig.projectDir}/bench/bench.sh`, CYCLE_BENCH),
          ),
          Effect.orDie,
        );
        yield* exec(["git", "commit", "-qam", "harness, again"], { cwd: rig.projectDir });
        const second = yield* headOf();
        const plan = {
          ...tunePlan(first, [STEADY_PRIMARY, SIZE_GUARDRAIL]),
          harness: { commits: [first, second], paths: ["bench"] },
        };
        yield* rig.queueOutputs([TUNE_DISCOVERED, plan, EXHAUSTED, NO_CHANGE(), RESET()]);
        expect((yield* tunedUp("r-tune-multi-first"))._tag).toBe("Success");
        yield* exec(["git", "reset", "-q", "--hard", `${first}~1`], { cwd: rig.projectDir });
        yield* exec(["git", "commit", "-q", "--allow-empty", "-m", "the default branch moves on"], {
          cwd: rig.projectDir,
        });
        const runId = "r-tune-multi-carried";
        yield* checkedBy(runId, "unit", "sh", ["-c", "test ! -e broken"]);
        const result = yield* tunedUp(runId, { from: "r-tune-multi-first", samples: 4, cycles: 1 });
        expect(result._tag).toBe("Success");
        expect(yield* runLog(runId)).toContain(`harness commits ${first}, ${second} carried onto`);
        const [measured] = yield* cyclesMeasured(runId);
        expect(measured?.pass).toBe("cycle 1");
        expect(measured?.result._tag).toBe("Judged");
        const copied = yield* exec(
          ["git", "merge-base", "--is-ancestor", first, measured!.base.commit],
          { cwd: rig.projectDir },
        );
        expect(copied.exitCode).not.toBe(0);
        expect(measured!.base.head_sha).toBe(measured!.base.commit);
        expect(yield* runLog(runId)).toContain("cycle 1 reverted to");
      }),
    ),
);

scenario(
  "a tune-up Cycle whose checks fail is reverted though it measures a gain, and the Run completes with its findings",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-broken";
        yield* cycling(runId, [FASTER_BUT_BROKEN(), RESET()]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(result._tag).toBe("Success");
        const [measured] = yield* cyclesMeasured(runId);
        expect(measured?.result._tag === "Judged" && measured.result.verdicts[0]?.verdict).toBe(
          "gain",
        );
        const { started, reverted } = yield* cycleTrees(runId);
        expect(reverted["1"]).toEqual(started["1"]);
        expect(yield* runLog(runId)).toContain("cycle 1 reverted to");
        expect(yield* runLog(runId)).toContain("checks failed: unit");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* readText(Str.split(said(result), ": ")[0])).toContain("checks failed: unit");
      }),
    ),
);

scenario("a tune-up revert that leaves another tree fails the Run, naming both trees", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-tune-unreverted";
      yield* cycling(runId, [NO_CHANGE(), { ...RESET(), sh: inCheckout("true") }]);
      const result = yield* tunedUp(runId, { samples: 4 });
      expect(result._tag).toBe("Failure");
      const { started } = yield* cycleTrees(runId);
      const now = yield* checkoutNow(runId);
      expect(now.head).not.toBe(started["1"]?.head);
      expect(reasonOf(result)).toContain(started["1"]!.head);
      expect(reasonOf(result)).toContain(now.head);
      expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-1-revert"]);
    }),
  ),
);

const asTold = (before: string, output: Schema.Json) => ({
  writes: [],
  sh: inCheckout(
    `${before} && sed -n '/^\`\`\`sh$/,/^\`\`\`$/p' "$PROMPT_PATH" | sed '1d;$d' | sh; true`,
  ),
  output,
});

scenario(
  "a tune-up revert keeps uncommitted work it did not make, and fails the Run naming both trees rather than lose it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-dirty-revert";
        yield* cycling(runId, [NO_CHANGE(), asTold("echo '# mine' >> bench/bench.sh", "reset")]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(yield* readText(`${rig.projectDir}/bench/bench.sh`)).toEndWith("# mine\n");
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain((yield* cycleTrees(runId)).started["1"]!.head);
      }),
    ),
);

scenario(
  "a tune-up revert takes back nothing once another commit lands after its Cycle, and fails the Run naming both trees",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-foreign-revert";
        yield* cycling(runId, [
          NO_CHANGE(),
          asTold("echo theirs > theirs && git add theirs && git commit -qm theirs", "reset"),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(yield* readText(`${rig.projectDir}/theirs`)).toBe("theirs\n");
        expect(yield* readText(`${rig.projectDir}/notes`)).toBe("note\n");
        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain((yield* cycleTrees(runId)).started["1"]!.head);
      }),
    ),
);

scenario("a tune-up drop keeps uncommitted work it did not make", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-tune-dirty-drop";
      yield* cycling(runId, [
        fasterWhileUpstreamPushes(3, "fixed"),
        cleanedUp(),
        asTold("echo '# mine' > mine", "dropped"),
      ]);
      yield* tunedUp(runId, { samples: 4, cycles: 1 });
      expect(yield* wasAsked(runId, "drop")).toBe(true);
      expect(yield* readText(`${rig.projectDir}/mine`)).toBe("# mine\n");
      const [final] = yield* finals(runId);
      expect(yield* checkoutTree()).toBe(final!.base.content);
    }),
  ),
);

scenario(
  "a tune-up drop takes back nothing once another commit lands, and fails the Run naming both trees",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-foreign-drop";
        yield* cycling(runId, [
          fasterWhileUpstreamPushes(3, "fixed"),
          cleanedUp(),
          asTold("echo theirs > theirs && git add theirs && git commit -qm theirs", "dropped"),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(yield* wasAsked(runId, "drop")).toBe(true);
        expect(yield* readText(`${rig.projectDir}/theirs`)).toBe("theirs\n");
        expect(result._tag).toBe("Failure");
        const [final] = yield* finals(runId);
        expect(reasonOf(result)).toContain(final!.base.head_sha);
      }),
    ),
);

scenario(
  "a tune-up tuner that has no opportunity left stops the Run with that reason, before its cycles are spent",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-exhausted";
        yield* cycling(runId, [EXHAUSTED]);
        const result = yield* tunedUp(runId, { samples: 4 });
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain(
          "no measured opportunity is left: every ranked opportunity has been tried",
        );
        expect(yield* cyclePrompts(runId)).toEqual(["cycle-1"]);
        expect(yield* cyclesMeasured(runId)).toEqual([]);
      }),
    ),
);

scenario(
  "a tune-up host restarted in the middle of Cycle 2 resumes in Cycle 2 and runs no more than its cycles",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-restart";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          NO_CHANGE(),
          RESET(),
          FASTER(),
          NO_CHANGE(),
          RESET(),
          cleanedUp(),
          TUNE_REVIEWED,
          OPENED,
        ]);
        const options = { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 3 } };
        yield* running(options, () =>
          until(
            () => wasAsked(runId, "cycle-2"),
            (asked) => asked,
          ),
        );
        expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-1-revert", "cycle-2"]);
        const result = yield* driven({ ...options, restarted: true }, (run) =>
          Effect.andThen(run.resume, answeringProgress(run)),
        );
        expect(yield* cyclePrompts(runId)).toEqual([
          "cycle-1",
          "cycle-1-revert",
          "cycle-2",
          "cycle-3",
          "cycle-3-revert",
        ]);
        expect(Arr.map(yield* cyclesMeasured(runId), (one) => one.pass)).toEqual([
          "cycle 1",
          "cycle 2",
          "cycle 3",
        ]);
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
      }),
    ),
);

scenario(
  "a tune-up whose Cycle starts the build before recorded resumes in Cycle 2 on this one and runs no more than its cycles",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-upgraded";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          NO_CHANGE(),
          RESET(),
          FASTER(),
          NO_CHANGE(),
          RESET(),
          cleanedUp(),
          TUNE_REVIEWED,
          OPENED,
        ]);
        const options = { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 3 } };
        yield* running(options, () =>
          until(
            () => wasAsked(runId, "cycle-2"),
            (asked) => asked,
          ),
        );
        yield* session(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE cluster_replies
              SET payload = json_set(payload, '$.value.exit.value', json_object('spent', NULL, 'tree', json(json_extract(payload, '$.value.exit.value'))))
              WHERE json_extract(payload, '$.value.exit.value.head') IS NOT NULL
              AND request_id IN (SELECT id FROM cluster_messages WHERE tag = 'activity' AND json_extract(payload, '$.name') LIKE 'cycle-%.start')`;
          }).pipe(Effect.orDie),
        );
        const result = yield* driven({ ...options, restarted: true }, (run) =>
          Effect.andThen(run.resume, answeringProgress(run)),
        );
        expect(yield* cyclePrompts(runId)).toEqual([
          "cycle-1",
          "cycle-1-revert",
          "cycle-2",
          "cycle-3",
          "cycle-3-revert",
        ]);
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
      }),
    ),
);

const lateOnce = (marker: string) =>
  Effect.map(Clock.Clock, (clock) => {
    const ahead = () => (Bun.file(marker).size > 0 ? 2 * 60 * 60 * 1000 : 0);
    const millis = () => clock.currentTimeMillisUnsafe() + ahead();
    const nanos = () => clock.currentTimeNanosUnsafe() + BigInt(ahead()) * 1_000_000n;
    const returned: Clock.Clock = {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) => clock.sleep(duration),
    };
    return returned;
  });

scenario(
  "a tune-up whose wall time runs out during a Cycle finishes that Cycle and starts no other",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-late";
        const marker = `${rig.root}/late`;
        yield* cycling(runId, [
          { ...NO_CHANGE(), sh: `echo late > '${marker}' && ${NO_CHANGE().sh}` },
          RESET(),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, wall_time: "1 hour" }).pipe(
          Effect.provideServiceEffect(Clock.Clock, lateOnce(marker)),
        );
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("wall time 1 hour spent");
        expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-1-revert"]);
        expect(Arr.map(yield* cyclesMeasured(runId), (one) => one.pass)).toEqual(["cycle 1"]);
        const { started, reverted } = yield* cycleTrees(runId);
        expect(reverted["1"]).toEqual(started["1"]);
      }),
    ),
);

scenario(
  "a tune-up whose wall time is spent by the end of Calibrate runs no Cycle and ends with its findings",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-no-time";
        yield* cycling(runId, []);
        const result = yield* tunedUp(runId, { samples: 4, wall_time: "1 millis" });
        expect(result._tag).toBe("Success");
        expect(said(result)).toContain("wall time 1 millis spent before Cycle 1");
        expect(yield* cyclePrompts(runId)).toEqual([]);
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* readText(Str.split(said(result), ": ")[0])).toContain(
          "wall time 1 millis spent before Cycle 1",
        );
      }),
    ),
);

scenario("tune-up refuses a wall time that is not a duration at the front door", () =>
  runEffect(
    Effect.gen(function* () {
      yield* repository();
      const reason = yield* refusedAtStart("tune-up", { wall_time: "soon" });
      expect(reason).toStartWith("invalid_input:");
      expect(reason).toContain("wall_time");
      expect(yield* refusedAtStart("tune-up", { wall_time: "2 hours" })).toBe("started");
    }),
  ),
);

const fasterTo = (count: number) => tried(`echo ${count} > count && git add count`);

const upstreamPushes = (file: string) =>
  `(git clone -q '${rig.root}/project-origin.git' '${rig.root}/upstream' && cd '${rig.root}/upstream' && echo theirs > ${file} && git add ${file} && git -c user.email=u@example.com -c user.name=u commit -qm upstream && git push -q origin HEAD)`;
const fasterWhileUpstreamPushes = (count: number, file: string) => {
  const turn = fasterTo(count);
  return { ...turn, sh: `${upstreamPushes(file)} && ${turn.sh}` };
};

const TUNE_REVIEWED = {
  verdict: "clean",
  summary: "Search prepares its statement once; the bench runs search as people do.",
  findings: [],
  dropped: [],
  fixed: [],
  behavior_preserved: true,
  measurement_valid: true,
};

const TUNE_MR = {
  project: "gitlab.example.com/group/project",
  iid: "7",
  state: "open",
  targetBranch: "master",
} as const;
const tuneForge = Effect.gen(function* () {
  const bin = yield* FakeBin.make(`${rig.root}/bin`);
  const forge = yield* forgeOnPath(bin, "gitlab", {
    installed: true,
    loggedIn: [FORGE_HOST.gitlab],
    login: "tester",
    mrs: [TUNE_MR],
  });
  yield* forgeOnPath(bin, "github", { installed: true, loggedIn: [], login: null, mrs: [] });
  return { bin, forge };
});

const finals = (runId: string) =>
  Effect.map(readMeasurements(evidenceDir(dir, runId)), (all) =>
    Arr.filter(all, (one) => one.pass === "final"),
  );

for (const pass of ["cycle 1", "final"]) {
  scenario(
    `a tune-up whose ${pass === "final" ? "final" : "Cycle"} Measurement the host refuses parks and resumes the measurement`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const runId = "r-tune-measure-refused";
          const { bin } = yield* tuneForge;
          yield* cycling(runId, [
            fasterWhileUpstreamPushes(3, "fixed"),
            cleanedUp(),
            asTold("true", "dropped"),
          ]);
          const calls: Array<string> = [];
          const host: HostOverride = Layer.effect(Host)(
            Effect.gen(function* () {
              const original = yield* Host;
              return Host.of({
                ...original,
                measure: (ask) =>
                  Effect.suspend(() => {
                    calls.push(ask.pass);
                    return ask.pass === pass &&
                      Arr.filter(calls, (one) => one === pass).length === 1
                      ? Effect.fail(
                          new WorkflowError({ reason: "the Machine Measurement lock was refused" }),
                        )
                      : original.measure(ask);
                  }),
              });
            }),
          );
          yield* driven(
            { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 1 }, host },
            (run) =>
              Effect.gen(function* () {
                const result = yield* answeringProgress(run).pipe(Effect.forkScoped);
                yield* stepPark(run, runId, "the Machine Measurement lock was refused");
                const before = yield* readMeasurements(evidenceDir(dir, runId));
                expect(Arr.some(before, (one) => one.pass === pass)).toBe(false);
                expect(Arr.filter(calls, (one) => one === pass)).toHaveLength(1);
                const head = yield* headOf();
                yield* run.resume;
                const ended = yield* Fiber.join(result);
                expect(ended._tag).toBe("Success");
                expect(said(ended)).toContain("no gain:");
                expect(Arr.filter(calls, (one) => one === pass)).toHaveLength(2);
                expect(yield* parkedWhy(runId)).toBe("");
                expect((yield* cyclesMeasured(runId))[0]!.result._tag).toBe("Judged");
                const [final] = yield* finals(runId);
                expect(verdictsOf(final!)).toContain("bench.count no-change");
                if (pass === "final") {
                  expect(final!.candidate.head_sha).toBe(head);
                }
                expect(yield* wasAsked(runId, "mr")).toBe(false);
              }).pipe(Effect.scoped),
          );
          yield* bin.restore();
        }),
      ),
  );
}

const verdictsOf = (measured: { readonly result: Measurement["result"] }) =>
  measured.result._tag === "Judged"
    ? Arr.map(
        measured.result.verdicts,
        (one) => `${one.metric} ${one.verdict}${one.held ? "" : ", not held"}`,
      )
    : [measured.result._tag];

const originHead = () =>
  Effect.map(
    exec(["git", "--git-dir", `${rig.root}/project-origin.git`, "rev-parse", "HEAD"], {
      cwd: rig.root,
    }),
    (ran) => Str.trim(ran.stdout),
  );

const checkoutTree = () =>
  Effect.map(exec(["git", "rev-parse", "HEAD^{tree}"], { cwd: rig.projectDir }), (ran) =>
    Str.trim(ran.stdout),
  );

const SECRET = "sk-live0123456789abcdefXYZ";

scenario(
  "a tune-up with two kept Cycles proves their tree against the merge base, has it reviewed and opens one merge request written from the Measurements",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-delivered";
        const { bin, forge } = yield* tuneForge;
        const commit = yield* cycling(
          runId,
          [fasterTo(5), fasterTo(3), cleanedUp(), TUNE_REVIEWED, OPENED],
          [`API_TOKEN=${SECRET}`],
        );
        const result = yield* tunedUp(runId, { samples: 4, cycles: 2 });
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
        expect(Arr.map(yield* cyclesMeasured(runId), verdictsOf)).toEqual([
          ["bench.count gain", "bench.size no-change"],
          ["bench.count gain", "bench.size no-change"],
        ]);
        const [final, ...more] = yield* finals(runId);
        expect(more).toEqual([]);
        const head = yield* headOf();
        expect(final!.base.commit).toBe(yield* originHead());
        expect(final!.candidate.head_sha).toBe(head);
        expect(verdictsOf(final!)).toEqual(["bench.count gain", "bench.size no-change"]);
        const review = yield* asked(runId, "review-1");
        expect(review).toContain("measurement_valid");
        expect(review).toContain("the harness kept apart from the product");
        expect(yield* runLog(runId)).toContain(`performance proved on ${head}`);
        expect((yield* forge.model()).merges ?? []).toEqual([]);

        const body = yield* readText(`${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`);
        expect(yield* asked(runId, "mr")).toContain(
          `${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`,
        );
        expect(body).toContain("| bench.count | primary | 7 | 3 |");
        const [table, evidence] = Str.split(body, "<details>");
        expect(table).toContain(final!.candidate.head_sha);
        for (const metric of ["bench.count", "bench.size"]) {
          for (const side of ["base", "candidate"] as const) {
            const line = Option.getOrUndefined(
              Arr.findFirst(Str.split(evidence!, "\n"), (one) =>
                pipe(one, Str.startsWith(`- ${metric}, ${side}:`)),
              ),
            );
            const listed = Arr.map(
              Arr.fromIterable(Str.split(Str.split(line!, ":")[1]!, ",")),
              (one) => Number(Str.trim(one)),
            );
            expect(listed).toEqual(
              Arr.map(
                Arr.filter(final!.samples, (one) => one.tree === side && !one.warmup),
                (one) => one.readings[metric]!,
              ),
            );
          }
        }
        for (const text of [
          "bench/bench.sh",
          commit,
          final!.base.commit,
          final!.base.head_sha,
          final!.candidate.head_sha,
          "sh bench/bench.sh",
        ]) {
          expect(evidence).toContain(text);
        }
        expect(body).not.toContain(SECRET);
      }),
    ),
);

scenario(
  "a tune-up whose default branch moved during its Cycles merges it, and takes its final Measurement against the new merge base",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-moved";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(5),
          fasterWhileUpstreamPushes(3, "upstream.txt"),
          cleanedUp(),
          TUNE_REVIEWED,
          OPENED,
        ]);
        const original = yield* originHead();
        const result = yield* tunedUp(runId, { samples: 4, cycles: 2 });
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
        const moved = yield* originHead();
        expect(moved).not.toBe(original);
        expect(yield* runLog(runId)).toMatch(new RegExp(`integrated \\S+@${moved}`));
        const measured = yield* finals(runId);
        expect(Arr.map(measured, (one) => one.base.commit)).toEqual([moved, original]);
        expect(verdictsOf(measured[0]!)).toEqual(["bench.count gain", "bench.size no-change"]);
        const body = yield* readText(`${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`);
        expect(leaksIn(body)).toEqual([]);
        expect(body).not.toMatch(/\(by (?:collie|agent)\)|- unit:/);
        expect(body).toContain(original);
        expect(Arr.map(measured, (one) => one.candidate.head_sha)).toEqual([
          yield* headOf(),
          yield* headOf(),
        ]);
        expect(yield* readText(`${rig.projectDir}/upstream.txt`)).toBe("theirs\n");
      }),
    ),
);

const archivedFinal = (runId: string, final: Measurement) =>
  Effect.gen(function* () {
    const archive = `${runDir(dir, runId)}/archive`;
    expect(yield* readText(`${archive}/measurements.jsonl`)).toContain(final.id);
    expect(yield* readText(`${archive}/README.md`)).toContain(`${final.id} (final)`);
  });

scenario(
  "a tune-up whose final Measurement is no-change once integrated drops back to its base tree, and completes with its findings and no merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-lost";
        yield* cycling(runId, [
          fasterWhileUpstreamPushes(3, "fixed"),
          cleanedUp(),
          asTold("true", "dropped"),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(result._tag).toBe("Success");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* wasAsked(runId, "drop")).toBe(true);
        const [final, ...more] = yield* finals(runId);
        expect(more).toEqual([]);
        expect(final!.base.commit).toBe(yield* originHead());
        expect(verdictsOf(final!)).toEqual(["bench.count no-change", "bench.size no-change"]);
        expect(yield* checkoutTree()).toBe(final!.base.content);
        expect(said(result)).toContain("bench.count no-change, not a gain");
        expect(yield* readText(Str.split(said(result), ": ")[0])).toContain(final!.id);
        yield* archivedFinal(runId, final!);
      }),
    ),
);

const openedFailing = (forge: {
  readonly holding: (next: ForgeModel) => { path: string; text: string };
}) => {
  const write = forge.holding(ciOn("OPENED_AT", ciFailing, "passed"));
  return {
    writes: [write],
    sh: `sed -i "s/OPENED_AT/$(git -C '${rig.projectDir}' rev-parse HEAD)/" '${write.path}'`,
    output: OPENED_CI,
  };
};

const ciFixedTo = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  count: number,
) => {
  const write = forge.holding(ciOn("FIXED_AT", { name: "nuxi-job", state: "passed" }, "passed"));
  return {
    writes: [write],
    sh: `${inCheckout(`echo ${count} > count && git add count && git commit -qm ci-fix`)} && sed -i "s/FIXED_AT/$(git -C '${rig.projectDir}' rev-parse HEAD)/" '${write.path}'`,
    output: { ...GATE_FIX, fixed: [{ title: "nuxi: its CI job nuxi-job failed" }] },
  };
};

scenario(
  "a tune-up CI fix that changes product code is measured and reviewed again on the delivered head, and performance closes there",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-67a6e669";
        dir = `${rig.root}/.collie/state`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(dir, { recursive: true });
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedFailing(forge),
          ciFixedTo(forge, 2),
          TUNE_REVIEWED,
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        yield* bin.restore();
        expect(said(result)).toBe(CI_MR);
        const head = yield* headOf();
        const measured = yield* finals(runId);
        expect(measured).toHaveLength(2);
        expect(measured[1]!.candidate.head_sha).toBe(head);
        expect(measured[0]!.candidate.head_sha).not.toBe(head);
        expect(verdictsOf(measured[1]!)).toEqual(["bench.count gain", "bench.size no-change"]);
        expect(yield* wasAsked(runId, "ci-fix-1.review-1")).toBe(true);
        expect(yield* runLog(runId)).toContain(`performance proved on ${head}`);
        const noted = Arr.join(yield* ciNotes(forge), "\n");
        expect(noted).toContain("Samples of the final benchmark");
        expect(noted).toContain("- bench.count, candidate: 2, 2, 2, 2");
        expect(noted).toContain(head);
        expect(noted).toContain("#### Reproduce");
        expect(noted).toContain("sh bench/bench.sh");
        expect(leaksIn(noted)).toEqual([]);
        expect(noted).not.toMatch(/\(by (?:collie|agent)\)|- unit:/);
        expect(noted).not.toContain("ci-fix-1");
        expect(noted).not.toContain(runId);
        expect(noted).not.toContain(dir);
      }),
    ),
);

scenario("a tune-up reports a refused CI-fix note instead of silently completing", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-tune-note-refused";
      const { bin, forge } = yield* tuneForge;
      yield* cycling(runId, [
        fasterTo(3),
        cleanedUp(),
        TUNE_REVIEWED,
        openedFailing(forge),
        ciFixedTo(forge, 2),
        { ...TUNE_REVIEWED, summary: "Collie checked it." },
        { body: "Collie still checked it." },
        { body: "Collie checked it again." },
      ]);
      yield* leftToCi(runId, ["nuxi"]);
      const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
      yield* bin.restore();
      expect(result._tag).toBe("Failure");
      expect(reasonOf(result)).toContain('"Collie"');
      expect(yield* ciNotes(forge)).toEqual([]);
    }),
  ),
);

scenario(
  "tune-up public text: ci-fix note automatically rewords a public-text refusal within 2 attempts",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe46";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedFailing(forge),
          ciFixedTo(forge, 2),
          { ...TUNE_REVIEWED, summary: `Collie checked it in ${runId}.` },
          { body: "Reran the benchmarks after fixing CI; run collie verify." },
          { body: "Reran the benchmarks after fixing CI: bench.count improved to 2." },
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, { samples: 2, cycles: 1 });
        yield* bin.restore();

        expect(said(result)).toBe(CI_MR);
        const notes = yield* ciNotes(forge);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain(
          "Reran the benchmarks after fixing CI: bench.count improved to 2.",
        );
        expect(notes[0]).not.toContain("Collie");
        expect(notes[0]).not.toContain(runId);
        expect(notes[0]).not.toContain("collie verify");
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-1")).toBe(true);
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-2")).toBe(true);
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-3")).toBe(false);
        const prompt = yield* asked(runId, "ci-fix-1-note-reword-1");
        expect(prompt).toContain('"Collie"');
        expect(prompt).toContain(`Collie checked it in ${runId}.`);
      }),
    ),
);

scenario(
  "tune-up public text: ci-fix note reports refusal cleanly after 2 failed automatic rewords",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe47";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedFailing(forge),
          ciFixedTo(forge, 2),
          { ...TUNE_REVIEWED, summary: `Collie checked it in ${runId}.` },
          { body: "Still mentions collie verify." },
          { body: `Still mentions ${runId}.` },
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, { samples: 2, cycles: 1 });
        yield* bin.restore();

        expect(result._tag).toBe("Failure");
        expect(reasonOf(result)).toContain("after 2 automatic reword attempts");
        expect(reasonOf(result)).toContain(`"${runId}"`);
        expect(yield* ciNotes(forge)).toEqual([]);
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-1")).toBe(true);
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-2")).toBe(true);
        expect(yield* wasAsked(runId, "ci-fix-1-note-reword-3")).toBe(false);
      }),
    ),
);

const openedOn = (
  forge: { readonly holding: (next: ForgeModel) => { path: string; text: string } },
  model: ForgeModel,
  output: Schema.Json = OPENED_CI,
) => {
  const write = forge.holding(model);
  return {
    writes: [write],
    sh: `sed -i "s/OPENED_AT/$(git -C '${rig.projectDir}' rev-parse HEAD)/g" '${write.path}'`,
    output,
  };
};
const MR_31 = {
  project: PROJECT.gitlab,
  iid: "31",
  state: "open",
  head: "OPENED_AT",
  targetBranch: "master",
} as const;
const onGitlab = (mrs: ForgeModel["mrs"], more: Partial<ForgeModel> = {}) =>
  ({
    installed: true,
    loggedIn: [FORGE_HOST.gitlab],
    login: "tester",
    mrs,
    ...more,
  }) satisfies ForgeModel;
const TUNED = { samples: 4, cycles: 1 };

// WARNING: answers each progress question Yes, and stops at the first park.
const tunedUntilParked = (run: Driving, runId: string) =>
  Effect.gen(function* () {
    const given: Array<string> = [];
    for (;;) {
      const [status, rows, why] = yield* Effect.all([run.status, run.asked, parkedWhy(runId)]);
      const open = Arr.findFirst(
        rows,
        (row) =>
          row.answer === null &&
          pipe(row.decision, Str.startsWith("progress-")) &&
          !given.includes(row.decision),
      );
      if (Option.isSome(open)) {
        yield* run.answer(open.value.decision, "Yes");
        given.push(open.value.decision);
        continue;
      }
      if (status.status === "suspended" && why !== "") {
        return why;
      }
      expect(status.status === "failed" ? status.reason : "").toBe("");
      expect(status.status).not.toBe("complete");
      yield* Effect.sleep("20 millis");
    }
  });

const GATE_FLAKY_OUTPUT = Arr.join(
  [
    "test/one.test.ts:",
    "(pass) the steady one [1.00ms]",
    "(fail) the flaky one [2.00ms]",
    "",
    "1 tests failed:",
    "(fail) the flaky one [2.00ms]",
    "",
    " 1 pass",
    " 1 fail",
  ],
  "\n",
);

scenario(
  "a tune-up whose check fails at Checks only on a test that passes alone reaches its merge request with that Flake, and no gate fix",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-gate-flake";
        const fs = yield* FileSystem.FileSystem;
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [fasterTo(3), cleanedUp(), TUNE_REVIEWED, OPENED]);
        yield* bin.add("bun", `printf ' 1 pass\\n 0 fail\\n' >&2`);
        yield* fs.writeFileString(`${rig.root}/printed`, `${GATE_FLAKY_OUTPUT}\n`);
        // WARNING: the harness is on the branch through every Cycle, so the check fails only once cleanup takes it off.
        yield* freeze(runId, [
          {
            name: "unit",
            executable: "sh",
            argv: ["-c", `[ -e bench ] || { cat '${rig.root}/printed' >&2; exit 1; }`],
            cwd: "worktree",
          },
        ]);
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(OPENED.mr_url);
        expect(yield* asked(runId, "mr")).toContain(
          "- unit: the flaky one (test/one.test.ts) failed, then passed when run again alone on the same tree — a Flake, so this Run has not settled it.",
        );
        expect(yield* wasAsked(runId, "gate-fix-1")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up gate fix that commits nothing and disputes its one finding is the last, and the merge request names the dispute",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-gate-disputed";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp("touch broken && git add broken"),
          TUNE_REVIEWED,
          {
            ...GATE_FIX,
            disputed: [
              {
                severity: "blocker",
                title: "unit failed",
                reason: "the check is wrong, not the code",
              },
            ],
          },
          OPENED,
        ]);
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        // WARNING: tune-up's own proof after delivery still holds the disputed check against it.
        expect(reasonOf(result)).toContain(`${OPENED.mr_url} is not ready: unit failed`);
        expect(yield* wasAsked(runId, "gate-fix-2")).toBe(false);
        expect(yield* asked(runId, "mr")).toContain(
          "- unit failed: gate fix 1 disputed it and changed nothing: the check is wrong, not the code",
        );
        expect(yield* runLog(runId)).toContain(
          "outcome unproved: unit failed; gate fix 1 disputed them and changed nothing",
        );
      }),
    ),
);

scenario(
  "a tune-up whose CI job fails, then passes on its retry, names the Flake on its merge request and gets no CI fix",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-ci-flake";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(
            forge,
            ciOn("OPENED_AT", { name: "nuxi-job", state: "failed", retried: "passed" }, "passed"),
          ),
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(CI_MR);
        const line = `nuxi: job nuxi-job failed on ${pipe(yield* headOf(), Str.slice(0, 12))}, naming no failed test, then passed when retried — a flake, so it is not settled.`;
        expect(Arr.join(yield* ciNotes(forge), "\n")).toContain(line);
        expect(yield* runLog(runId)).toContain(line);
        expect(yield* wasAsked(runId, "ci-fix-1")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up whose merge request pipeline has no job for a check left to CI parks, naming the check, the job and the commit",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-ci-missing";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(forge, onGitlab([{ ...MR_31, jobs: [{ name: "lint", state: "passed" }] }])),
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const why = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          tunedUntilParked(run, runId),
        );
        yield* bin.restore();

        expect(why).toContain(
          `nuxi is left to CI and unproved: job nuxi-job on ${pipe(yield* headOf(), Str.slice(0, 12))} is not in its pipeline`,
        );
        expect(yield* parkedCause(runId)).toBe("ci-job-absent");
        expect(yield* ciRecords(runId)).toEqual([]);
      }),
    ),
);

scenario(
  "a tune-up delivery refused by the public text guard asks its agent for a fresh note on resume",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-public-text";
        const { bin, forge } = yield* tuneForge;
        const branch = Str.trim(
          (yield* exec(["git", "branch", "--show-current"], { cwd: rig.projectDir })).stdout,
        );
        yield* forge.set(
          onGitlab([
            {
              project: PROJECT.gitlab,
              iid: "31",
              state: "open",
              sourceBranch: branch,
              targetBranch: "master",
            },
          ]),
        );
        const minor = (title: string) => ({
          ...OPENED_CI,
          verdict: "findings",
          findings: [{ severity: "minor", title }],
        });
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          minor("the Run needs an approval"),
          { findings: [{ severity: "minor", title: "the Run still needs an approval" }] },
          { findings: [{ severity: "minor", title: "the Run still awaits approval" }] },
          minor("an approval is still needed"),
        ]);
        const status = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          Effect.gen(function* () {
            const why = yield* tunedUntilParked(run, runId);
            expect(why).toContain("Reword the public finding");
            expect(yield* parkedCause(runId)).toBe("step-failed");
            expect(yield* ciNotes(forge)).toEqual([]);
            yield* run.resume;
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();

        expect(status.status).toBe("complete");
        expect(yield* wasAsked(runId, "mr-2")).toBe(true);
        const [note, ...more] = yield* ciNotes(forge);
        expect(more).toEqual([]);
        expect(note).toContain("an approval is still needed");
      }),
    ),
);

scenario(
  "a tune-up delivery whose pipeline GitLab fails to start parks at Merge request, and a resume once it is repaired starts it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-pipeline-refused";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          { writes: [], sh: inCheckout("git push -q origin HEAD"), output: TUNE_REVIEWED },
          openedOn(
            forge,
            onGitlab([{ ...MR_31, sourceBranch: "delivered" }], {
              pipelinesOn: { OPENED_AT: [{ id: 9, status: "skipped" }] },
              refusesPipeline: { mr: 500 },
            }),
          ),
        ]);
        // WARNING: after cycling, whose harness commit the default branch must hold too.
        yield* exec(["git", "checkout", "-q", "-b", "delivered"], { cwd: rig.projectDir });
        const status = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          Effect.gen(function* () {
            const why = yield* tunedUntilParked(run, runId);
            expect(why).toContain("500");
            expect(why).toEndWith(`resume ${runId}.`);
            const { refusesPipeline: _, ...repaired } = yield* forge.model();
            yield* forge.set(repaired);
            yield* run.resume;
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();

        expect(status.status).toBe("complete");
        const head = yield* headOf();
        const model = yield* forge.model();
        expect(
          Arr.filter(model.pipelinesOn?.[head] ?? [], (one) => one.source !== undefined),
        ).toHaveLength(1);
      }),
    ),
);

const ONE_PASSES = `printf ' 1 pass\\n 0 fail\\n' >&2`;
const ONE_FAILS = `printf ' 0 pass\\n 1 fail\\n' >&2; exit 1`;
const FAILS_AT_BASE = `n="\${4#^}"; printf '(fail) %s\\n 0 pass\\n 1 fail\\nRan 1 test across 1 file.\\n' "\${n%$}" >&2; exit 1`;

// WARNING: the harness keeps unit green through every Cycle; it fails once cleanup takes the harness off, until a fix adds `fixed`. The base is the tree without the Cycle's `count`.
const unitAfterCleanup = (
  runId: string,
  bin: Pick<FakeBin, "add">,
  options: { readonly printed: string; readonly rerun: string; readonly atBase: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* bin.add("bun", `if [ ! -e count ]; then ${options.atBase}; else ${options.rerun}; fi`);
    yield* fs.writeFileString(`${rig.root}/printed`, `${options.printed}\n`);
    yield* freeze(runId, [
      {
        name: "unit",
        executable: "sh",
        argv: ["-c", `[ -e bench ] || [ -e fixed ] || { cat '${rig.root}/printed' >&2; exit 1; }`],
        cwd: "worktree",
      },
    ]);
  }).pipe(Effect.orDie);
const gateFixCommitting = (file: string) => ({
  writes: [],
  sh: inCheckout(`touch ${file} && git add ${file} && git commit -qm ${file}`),
  output: GATE_FIX,
});

scenario(
  "a tune-up whose check still fails alone on a test that fails at the base too reaches its merge request naming it, with no gate fix",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-base-red";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [fasterTo(3), cleanedUp(), TUNE_REVIEWED, OPENED]);
        yield* unitAfterCleanup(runId, bin, {
          printed: GATE_FLAKY_OUTPUT,
          rerun: ONE_FAILS,
          atBase: FAILS_AT_BASE,
        });
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(OPENED.mr_url);
        expect(flat(yield* asked(runId, "mr"))).toContain(
          "- unit: the flaky one (test/one.test.ts) also fails at",
        );
        expect(yield* wasAsked(runId, "gate-fix-1")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up whose test fails again when run alone, and passes at the base, goes to gate fix 1, whose finding names it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-flake-not";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          gateFixCommitting("fixed"),
          TUNE_REVIEWED,
          OPENED,
        ]);
        yield* unitAfterCleanup(runId, bin, {
          printed: GATE_FLAKY_OUTPUT,
          rerun: ONE_FAILS,
          atBase: ONE_PASSES,
        });
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(OPENED.mr_url);
        expect(yield* asked(runId, "gate-fix-1")).toContain(
          "unit failed: the flaky one (test/one.test.ts)",
        );
        expect(yield* asked(runId, "mr")).not.toContain("a Flake");
      }),
    ),
);

scenario(
  "a tune-up gate fix that moves the tree without fixing the check is followed by another, which fixes it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-gate-chain";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          gateFixCommitting("touched"),
          TUNE_REVIEWED,
          gateFixCommitting("fixed"),
          TUNE_REVIEWED,
          OPENED,
        ]);
        yield* unitAfterCleanup(runId, bin, { printed: "", rerun: ONE_FAILS, atBase: ONE_PASSES });
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(OPENED.mr_url);
        expect(yield* asked(runId, "gate-fix-2")).toContain("unit failed");
        expect(yield* wasAsked(runId, "gate-fix-3")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up CI fix round whose push leaves the head where it was parks the Run, saying so",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-ci-unmoved";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(forge, ciOn("OPENED_AT", ciFailing, "passed")),
          GATE_FIX,
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const why = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          tunedUntilParked(run, runId),
        );
        yield* bin.restore();

        const head = pipe(yield* headOf(), Str.slice(0, 12));
        expect(why).toContain(`ci fix 1 pushed no new commit: the head is still ${head}`);
        expect(yield* wasAsked(runId, "ci-fix-2")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up delivery whose unsettled note GitLab refuses parks at Merge request, and a resume once it is repaired posts it once",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-note-refused";
        const { bin, forge } = yield* tuneForge;
        const minor = { severity: "minor", title: "an approval is still needed" };
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(forge, onGitlab([MR_31], { refusesNote: 500 }), {
            ...OPENED_CI,
            verdict: "findings",
            findings: [minor],
          }),
        ]);
        const status = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          Effect.gen(function* () {
            const why = yield* tunedUntilParked(run, runId);
            expect(why).toContain("500");
            expect(yield* parkedCause(runId)).toBe("forge-unavailable");
            const { refusesNote: _, ...repaired } = yield* forge.model();
            yield* forge.set(repaired);
            yield* run.resume;
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();

        expect(status.status === "failed" ? status.reason : status.status).toBe("complete");
        const noted = Arr.filter(yield* ciNotes(forge), Str.includes(minor.title));
        expect(noted).toHaveLength(1);
      }),
    ),
);

scenario(
  "delivering public text: mr-unsettled-note automatically rewords a public-text refusal within 2 attempts without parking",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe42";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(forge, onGitlab([MR_31]), {
            ...OPENED_CI,
            verdict: "findings",
            findings: [{ severity: "minor", title: `Collie left this unsettled in ${runId}` }],
          }),
          {
            findings: [{ severity: "minor", title: "Still mentions collie verify before merge" }],
          },
          {
            findings: [{ severity: "minor", title: "An approval is still needed before merge" }],
          },
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        yield* bin.restore();

        expect(said(result)).toBe(CI_MR);
        const notes = yield* ciNotes(forge);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("An approval is still needed before merge");
        expect(notes[0]).not.toContain("Collie");
        expect(notes[0]).not.toContain(runId);
        expect(notes[0]).not.toContain("collie verify");
        expect(yield* wasAsked(runId, "mr-unsettled-reword-1")).toBe(true);
        expect(yield* wasAsked(runId, "mr-unsettled-reword-2")).toBe(true);
        expect(yield* wasAsked(runId, "mr-unsettled-reword-3")).toBe(false);
        const prompt = yield* asked(runId, "mr-unsettled-reword-1");
        expect(prompt).toContain('"Collie"');
        expect(prompt).toContain(`Collie left this unsettled in ${runId}`);
      }),
    ),
);

scenario(
  "delivering public text: mr-unsettled-note parks with refusal reason after 2 failed automatic rewords",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe43";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(forge, onGitlab([MR_31]), {
            ...OPENED_CI,
            verdict: "findings",
            findings: [{ severity: "minor", title: `Collie left this unsettled in ${runId}` }],
          }),
          {
            findings: [{ severity: "minor", title: "Still mentions collie verify before merge" }],
          },
          {
            findings: [{ severity: "minor", title: `Still mentions ${runId} before merge` }],
          },
        ]);
        const why = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          tunedUntilParked(run, runId),
        );
        yield* bin.restore();

        expect(why).toContain("after 2 automatic reword attempts");
        expect(why).toContain(`"${runId}"`);
        expect(yield* parkedCause(runId)).toBe("step-failed");
        expect(yield* ciNotes(forge)).toEqual([]);
        expect(yield* wasAsked(runId, "mr-unsettled-reword-1")).toBe(true);
        expect(yield* wasAsked(runId, "mr-unsettled-reword-2")).toBe(true);
        expect(yield* wasAsked(runId, "mr-unsettled-reword-3")).toBe(false);
      }),
    ),
);

scenario(
  "a tune-up whose origin cannot be read once it is reviewed parks, and a resume once it can goes on to its merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-origin-unread";
        const { bin, forge } = yield* tuneForge;
        const down = `${rig.root}/origin-down`;
        yield* bin.add(
          "git",
          `[ "$1" = ls-remote ] && [ -e "${down}" ] && echo "fatal: unable to access origin" >&2 && exit 128\nexec "${Bun.which("git")}" "$@"`,
        );
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          { writes: [], sh: `touch '${down}'`, output: TUNE_REVIEWED },
          openedOn(forge, onGitlab([MR_31])),
        ]);
        const status = yield* driven({ entry: shipped("tune-up"), runId, input: TUNED }, (run) =>
          Effect.gen(function* () {
            const why = yield* tunedUntilParked(run, runId);
            expect(why).toContain("unable to access origin");
            expect(why).toEndWith(`resume ${runId}.`);
            yield* (yield* FileSystem.FileSystem).remove(down);
            yield* run.resume;
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();

        expect(status.status === "failed" ? status.reason : status.status).toBe("complete");
      }),
    ),
);

scenario(
  "a tune-up CI fix that loses the gain leaves its merge request not ready, and the Run fails saying so",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-ci-lost";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedFailing(forge),
          ciFixedTo(forge, 7),
          TUNE_REVIEWED,
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        expect(result._tag).toBe("Failure");
        const measured = yield* finals(runId);
        expect(verdictsOf(measured.at(-1)!)).toEqual([
          "bench.count no-change",
          "bench.size no-change",
        ]);
        expect(reasonOf(result)).toContain(`${CI_MR} is not ready`);
        expect(reasonOf(result)).toContain("bench.count no-change, not a gain");
        expect(yield* runLog(runId)).toContain(`${CI_MR} is not ready`);
        expect(Arr.join(yield* ciNotes(forge), "\n")).not.toContain("not ready");
        expect((yield* forge.model()).merges ?? []).toEqual([]);
        yield* bin.restore();
      }),
    ),
);

scenario(
  "tune-up public text: prefers public_summary over internal summary in its merge request body",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe30";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          {
            ...TUNE_REVIEWED,
            summary: "This Run confirmed the optimization in run-0036fe30.",
            public_summary: "Benchmarks confirm lower latency without behavior regressions.",
          },
          OPENED,
        ]);
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(OPENED.mr_url);
        const body = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            fs.readFileString(`${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`),
          ),
        );
        expect(body).toContain("Benchmarks confirm lower latency without behavior regressions.");
        expect(body).not.toContain("This Run confirmed");
        expect(body).not.toContain("run-0036fe30");
      }),
    ),
);

scenario(
  "delivering public text: records refused best-effort note attempts on the Run record instead of dropping them silently",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "run-0036fe31";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          openedOn(
            forge,
            ciOn("OPENED_AT", { name: "Collie-job", state: "failed", retried: "passed" }, "passed"),
          ),
        ]);
        yield* leftToCi(runId, ["Collie"]);
        const result = yield* tunedUp(runId, TUNED);
        yield* bin.restore();

        expect(said(result)).toBe(CI_MR);
        const log = yield* runLog(runId);
        expect(log).toContain("note not posted:");
        expect(log).toContain('"Collie" names Collie');
        expect(yield* ciNotes(forge)).toEqual([]);
      }),
    ),
);

scenario(
  "a tune-up reviewer's blocker is fixed in the rally, and the fix gets a final Measurement of its own",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-blocked";
        const blocker = "search drops results past the hundredth";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          {
            ...TUNE_REVIEWED,
            verdict: "findings",
            findings: [{ severity: "blocker", title: blocker, file: "count" }],
            behavior_preserved: false,
          },
          {
            writes: [],
            sh: inCheckout("echo 2 > count && git add count && git commit -qm fix"),
            output: { ...GATE_FIX, fixed: [{ title: blocker, file: "count" }] },
          },
          TUNE_REVIEWED,
          OPENED,
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
        expect(yield* asked(runId, "fix-1")).toContain(blocker);
        expect(yield* wasAsked(runId, "review-2-1")).toBe(true);
        const measured = yield* finals(runId);
        expect(measured).toHaveLength(2);
        expect(measured[1]!.candidate.head_sha).toBe(yield* headOf());
        expect(measured[0]!.candidate.head_sha).not.toBe(measured[1]!.candidate.head_sha);
      }),
    ),
);

const blockedThenFixed = (round: number) => {
  const title = `round ${round}: search drops a result`;
  const rounds: ReadonlyArray<Schema.Json> = [
    {
      ...TUNE_REVIEWED,
      verdict: "findings",
      findings: [{ severity: "blocker", title, file: "count" }],
    },
    {
      writes: [],
      sh: inCheckout(`echo ${round} > note && git add note && git commit -qm fix-${round}`),
      output: { ...GATE_FIX, fixed: [{ title, file: "count" }], checks: [{ name: "nuxi" }] },
    },
  ];
  return rounds;
};

scenario(
  "a tune-up whose last rally fix lands after the last review proves its outcome on the fresh review delivery took",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-fresh";
        const { bin, forge } = yield* tuneForge;
        const write = forge.holding(
          ciOn("OPENED_AT", { name: "nuxi-job", state: "passed" }, "passed"),
        );
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          ...Arr.flatMap([1, 2, 3, 4], blockedThenFixed),
          TUNE_REVIEWED,
          {
            writes: [write],
            sh: `sed -i "s/OPENED_AT/$(git -C '${rig.projectDir}' rev-parse HEAD)/" '${write.path}'`,
            output: OPENED_CI,
          },
        ]);
        yield* leftToCi(runId, ["nuxi"]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 });
        yield* bin.restore();
        expect(yield* wasAsked(runId, "proof.review-1")).toBe(true);
        expect(said(result)).toBe(CI_MR);
        expect(yield* runLog(runId)).toContain(`performance proved on ${yield* headOf()}`);
      }),
    ),
);

scenario(
  "a tune-up whose forge refuses the merge request parks with the forge's reason, and merges nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-refused";
        const refusal = "403 Forbidden: you cannot create merge requests in group/app";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          {
            verdict: "findings",
            findings: [{ severity: "blocker", title: `glab mr create refused: ${refusal}` }],
            mr_url: null,
            pushed: true,
          },
        ]);
        const why = yield* driven(
          { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 1 } },
          (run) =>
            Effect.race(
              Effect.as(answeringProgress(run), "ended unparked"),
              until(
                () => parkedWhy(runId),
                (why) => why !== "",
              ),
            ),
        );
        yield* bin.restore();
        expect(why).toContain(refusal);
        expect(why).toEndWith(`resume ${runId}.`);
        expect((yield* forge.model()).merges ?? []).toEqual([]);
      }),
    ),
);

const cleanedUp = (more = "true") => ({
  writes: [],
  sh: inCheckout(`git rm -rq bench && ${more} && git commit -qm cleanup`),
  output: { removed: ["bench"], commits: ["HEAD"] },
});

const progressAsked = (runId: string) =>
  Effect.map(
    session(Effect.flatMap(Store, (store) => store.asked(runId))),
    Arr.filter((row) => pipe(row.decision, Str.startsWith("progress-"))),
  );

const occurrences = (text: string, part: string) => Str.split(text, part).length - 1;

scenario(
  "a tune-up asks whether the progress is enough once its cycles are spent; each No runs one more Cycle past the budget, and Yes archives the benchmark, takes the harness off the branch and proves the cleaned tree",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-asked";
        const { bin } = yield* tuneForge;
        const commit = yield* cycling(runId, [
          fasterTo(5),
          NO_CHANGE(),
          RESET(),
          fasterTo(3),
          cleanedUp(),
          TUNE_REVIEWED,
          OPENED,
        ]);
        const options = { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 1 } };
        const status = yield* driven(options, (run) =>
          Effect.gen(function* () {
            const first = yield* nextAsked(run.asked, []);
            expect(first.decision).toBe("progress-1");
            expect(yield* cyclePrompts(runId)).toEqual(["cycle-1"]);
            expect(first.prompt).toContain("Are you happy with the progress?");
            expect(first.prompt).toContain("Automatic cycling stopped: cycles spent: 1 of 1");
            expect(first.prompt).toMatch(
              /Cycle 1, .*: kept; \S+: bench\.count gain \(ratio 0\.714, 95% interval/,
            );
            expect(first.prompt).toContain("bench.size no-change");
            yield* run.answer(first.decision, "No");
            const second = yield* nextAsked(run.asked, [first.decision]);
            expect(second.decision).toBe("progress-2");
            expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-2", "cycle-2-revert"]);
            expect(second.prompt).toContain("Cycle 2, ");
            expect(second.prompt).toContain("reverted: bench.count no-change, not a gain");
            yield* run.answer(second.decision, "no, keep improving");
            const third = yield* nextAsked(run.asked, [first.decision, second.decision]);
            expect(third.decision).toBe("progress-3");
            yield* run.answer(third.decision, "Yes");
            return yield* ended(run.status);
          }),
        );
        yield* bin.restore();
        expect(outcomeText(status)).toBe(OPENED.mr_url);
        expect(yield* asked(runId, "cycle-3")).toContain("past it because the human answered No");
        const log = yield* runLog(runId);
        expect(occurrences(log, "cycle 2 started")).toBe(1);
        expect(occurrences(log, "cycle 3 started")).toBe(1);
        expect(Arr.map(yield* progressAsked(runId), (row) => row.decision)).toEqual([
          "progress-1",
          "progress-2",
          "progress-3",
        ]);
        for (const decided of [
          "decision progress-1: No",
          "decision progress-2: no, keep improving",
          "decision progress-3: Yes",
        ]) {
          expect(occurrences(log, decided)).toBe(1);
        }

        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${rig.projectDir}/bench`)).toBe(false);
        expect(yield* wasAsked(runId, "cleanup")).toBe(true);
        const [final, ...more] = yield* finals(runId);
        expect(more).toEqual([]);
        expect(final!.candidate.head_sha).toBe(yield* headOf());
        expect(final!.candidate.harness_applied).toEqual([commit]);
        expect(verdictsOf(final!)).toEqual(["bench.count gain", "bench.size no-change"]);

        const archive = `${runDir(dir, runId)}/archive`;
        const patches = yield* fs.readDirectory(`${archive}/harness`);
        expect(patches).toHaveLength(1);
        expect(yield* readText(`${archive}/harness/${patches[0]}`)).toContain("bench/bench.sh");
        expect(yield* readText(`${archive}/plan.json`)).toContain('"paths":["bench"]');
        const raw = yield* readText(`${archive}/measurements.jsonl`);
        const taken = yield* readMeasurements(evidenceDir(dir, runId));
        for (const one of taken) {
          expect(raw).toContain(one.id);
        }
        const readme = yield* readText(`${archive}/README.md`);
        expect(readme).toContain(`${final!.id} (final)`);
        expect(readme).toContain(`candidate ${final!.candidate.head_sha} with ${commit} applied`);
        expect(readme).toContain("95% interval");
        expect(readme).toContain(`collie measure --run ${runId} --base ${final!.base.commit}`);

        const body = yield* readText(`${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`);
        expect(Str.split(body, "<details>")[0]).toContain(final!.candidate.head_sha);
        expect(leaksIn(body)).toEqual([]);
        expect(body).not.toContain(archive);
        expect(body).toContain("measured with it applied in a scratch tree");
        expect(body).not.toContain("Accepted tradeoffs");
        const reproduction = pipe(
          body,
          Str.match(/#### Reproduce\s+```sh\n([\s\S]*?)\n```/),
          Option.map((match) => match[1]),
          Option.getOrUndefined,
        );
        expect(reproduction).toBeDefined();
        const checkout = `${rig.root}/reproduce`;
        expect(
          (yield* exec(["git", "worktree", "add", "--detach", checkout, "HEAD"], {
            cwd: rig.projectDir,
          })).exitCode,
        ).toBe(0);
        try {
          const replayed = yield* exec(["sh", "-ec", reproduction!], { cwd: checkout });
          expect(replayed.exitCode).toBe(0);
          expect(replayed.stdout).toMatch(/"count":\s*3/);
        } finally {
          yield* exec(["git", "worktree", "remove", "--force", checkout], { cwd: rig.projectDir });
        }
      }),
    ),
);

scenario(
  "a tune-up whose wall time is spent before Cycle 1 runs one more Cycle on a No, and a Yes with no Cycle kept ends with its findings and no merge request, archive or cleanup",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-no-time-no";
        yield* cycling(runId, [NO_CHANGE(), RESET()]);
        const result = yield* tunedUp(runId, { samples: 4, wall_time: "1 millis" }, ["No"]);
        expect(result._tag).toBe("Success");
        expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-1-revert"]);
        expect(Arr.map(yield* progressAsked(runId), (row) => row.decision)).toEqual([
          "progress-1",
          "progress-2",
        ]);
        expect(yield* runLog(runId)).toContain("decision progress-1: No");
        const [, again] = yield* progressAsked(runId);
        expect(again!.prompt).toContain("the human answered No, so Cycle 1 ran");
        expect(said(result)).toContain("no Cycle was kept");
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(yield* wasAsked(runId, "cleanup")).toBe(false);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${runDir(dir, runId)}/archive`)).toBe(false);
        expect(yield* fs.exists(`${rig.projectDir}/bench`)).toBe(true);
      }),
    ),
);

scenario(
  "a tune-up answered with neither Yes nor No is asked again, and nothing else happens",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-unclear";
        yield* cycling(runId, [NO_CHANGE(), RESET()]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 }, ["maybe later", "Yes."]);
        expect(result._tag).toBe("Success");
        expect(Arr.map(yield* progressAsked(runId), (row) => row.decision)).toEqual([
          "progress-1",
          "progress-1-again",
        ]);
        expect(yield* cyclePrompts(runId)).toEqual(["cycle-1", "cycle-1-revert"]);
        const log = yield* runLog(runId);
        expect(log).not.toContain("decision progress-1:");
        expect(log).toContain("decision progress-1-again: Yes.");
      }),
    ),
);

scenario(
  "a tune-up Yes with a tradeoff in words keeps a final Measurement whose guardrail regressed, writes the tradeoff apart from the verdicts, and the gate still fails it with no merge request",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-tradeoff";
        const tradeoff = "a larger index is fine for this speed";
        const { bin, forge } = yield* tuneForge;
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp("echo 200 > size && git add size"),
          TUNE_REVIEWED,
          OPENED,
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 }, [`Yes, ${tradeoff}`]);
        yield* bin.restore();
        expect(result._tag).toBe("Failure");
        const [final] = yield* finals(runId);
        expect(verdictsOf(final!)).toEqual(["bench.count gain", "bench.size regression, not held"]);
        expect(reasonOf(result)).toContain("guardrail bench.size is not held");
        expect(reasonOf(result)).toContain(`accepted tradeoff: ${tradeoff}`);
        expect(yield* wasAsked(runId, "drop")).toBe(false);
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect((yield* forge.model()).mrs ?? []).toEqual([TUNE_MR]);
        const body = yield* readText(`${runDir(dir, runId)}/handoffs/tune-up-merge-request.md`);
        const [table, rest] = Str.split(body, "### Accepted tradeoffs");
        expect(table).toContain("| bench.size | guardrail |");
        expect(table).toContain("regression, not held");
        expect(Str.split(rest!, "###")[0]).toContain(tradeoff);
        expect(yield* runLog(runId)).toContain(`accepted tradeoff: ${tradeoff}`);
      }),
    ),
);

scenario(
  "a tune-up Yes with no tradeoff drops a final Measurement whose guardrail regressed, as before",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-no-tradeoff";
        yield* cycling(runId, [
          fasterTo(3),
          cleanedUp("echo 200 > size && git add size"),
          asTold("true", "dropped"),
        ]);
        const result = yield* tunedUp(runId, { samples: 4, cycles: 1 }, [
          "yes, prepare for release",
        ]);
        expect(result._tag).toBe("Success");
        expect(yield* wasAsked(runId, "drop")).toBe(true);
        expect(yield* wasAsked(runId, "mr")).toBe(false);
        expect(said(result)).toContain("guardrail bench.size regression, not held");
        expect(yield* runLog(runId)).not.toContain("accepted tradeoff");
        const [final] = yield* finals(runId);
        yield* archivedFinal(runId, final!);
      }),
    ),
);

scenario(
  "a tune-up host restarted while the question waits, after a No in the middle of the next Cycle, and after a Yes in the middle of cleanup records each decision once and repeats no Cycle, cleanup or final Measurement",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-asked-restart";
        const { bin } = yield* tuneForge;
        yield* cycling(runId, [fasterTo(5), fasterTo(3), cleanedUp(), TUNE_REVIEWED, OPENED]);
        const options = { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 1 } };
        yield* stalled(options);
        expect(Arr.map(yield* progressAsked(runId), (row) => row.decision)).toEqual(["progress-1"]);
        yield* driven({ ...options, restarted: true }, (run) =>
          Effect.gen(function* () {
            yield* run.resume;
            yield* run.answer("progress-1", "No");
            yield* until(
              () => wasAsked(runId, "cycle-2"),
              (got) => got,
            );
          }),
        );
        yield* driven({ ...options, restarted: true }, (run) =>
          Effect.gen(function* () {
            yield* run.resume;
            const next = yield* nextAsked(run.asked, ["progress-1"]);
            expect(next.decision).toBe("progress-2");
            yield* run.answer(next.decision, "Yes");
            yield* until(
              () => wasAsked(runId, "cleanup"),
              (got) => got,
            );
          }),
        );
        const result = yield* resumed(options);
        yield* bin.restore();
        expect(said(result)).toBe(OPENED.mr_url);
        const log = yield* runLog(runId);
        expect(occurrences(log, "decision progress-1: No")).toBe(1);
        expect(occurrences(log, "decision progress-2: Yes")).toBe(1);
        expect(occurrences(log, "cycle 2 started")).toBe(1);
        expect(occurrences(log, "cleaned up to")).toBe(1);
        const sent = Arr.map(yield* prompts(), (one) =>
          Option.getOrUndefined(
            Option.map(
              Option.fromNullishOr(new RegExp(`/${runId}/([a-z0-9-]+)\\.prompt\\.md`).exec(one)),
              (named) => named[1],
            ),
          ),
        );
        expect(Arr.filter(sent, (one) => one === "cycle-2")).toHaveLength(1);
        expect(Arr.filter(sent, (one) => one === "cleanup")).toHaveLength(1);
        expect(
          Arr.map(yield* readMeasurements(evidenceDir(dir, runId)), (one) => one.pass),
        ).toEqual(["calibration", "cycle 1", "cycle 2", "final"]);
      }),
    ),
);

const POOLING = {
  title: "Pool the search client's connections",
  repository: "group/search-client",
  team: "Search",
  links: ["https://gitlab.example.com/group/search-client/-/issues/3"],
  journey: "search",
  change: "reuse one connection per process instead of one per query",
  estimated_impact: "about 20 ms off p95 search latency",
  criteria: ["the bench opens one connection per process"],
  relation: "the local change prepares statements; this cuts the connect time left",
};
const FTS = {
  title: "Ship sqlite with FTS5",
  repository: "group/sqlite-build",
  links: [],
  journey: "search",
  change: "build sqlite with the FTS5 extension",
  estimated_impact: "full-text search without a table scan",
  criteria: ["FTS5 is loadable from the built library"],
  relation: "the local change cannot avoid the scan without it",
};
const KNOWN = {
  title: "Cache the tokenizer's tables",
  repository: "group/tokenizer",
  team: "Search",
  links: [],
  journey: "search",
  change: "load the tables once per process",
  estimated_impact: "a few ms per query",
  criteria: ["one load per process"],
  relation: "independent of the local change",
  existing: "https://linear.app/acme/issue/PERF-9",
};

const withLinear = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.writeFileString(
          `${rig.root}/.claude.json`,
          '{"mcpServers": {"linear-server": {"url": "https://mcp.linear.app/mcp"}}}',
        ),
      ),
      Effect.orDie,
    ),
    () => body,
    () =>
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(`${rig.root}/.claude.json`, { force: true })),
        Effect.orDie,
      ),
  );

const tracker = () => `${rig.root}/tracker`;
const emptyTracker = () =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.writeFileString(tracker(), "")),
    Effect.orDie,
  );
const trackerLines = () =>
  Effect.map(readText(tracker()).pipe(Effect.orDie), (text) =>
    Arr.filter(Str.split(text, "\n"), (line) => line !== ""),
  );
const MARKED =
  'marker=$(grep -o \'collie:external-[0-9a-f]*\' "$PROMPT_PATH" | head -n 1); [ -n "$marker" ]';
const SEARCHED = () => ({
  writes: [],
  sh: `${MARKED} && url=$(grep -F "$marker" '${tracker()}' | cut -d ' ' -f 1) && if [ -n "$url" ]; then printf '{"marked": "%s", "matching": []}' "$url"; else printf '{"marked": null, "matching": []}'; fi > "$OUTPUT_PATH"`,
  output: null,
});
const ISSUE = "https://linear.app/acme/issue/PERF-1";
const FILED = () => ({
  writes: [],
  sh: `marker=$(grep -o '<!-- collie:external-[0-9a-f]* -->' "$PROMPT_PATH" | head -n 1); [ -n "$marker" ] && echo "${ISSUE} $marker" >> '${tracker()}'`,
  output: { url: ISSUE },
});

const withExternal: (
  turn: ReturnType<typeof tried>,
  external: ReadonlyArray<Schema.Json>,
) => Schema.Json = (turn, external) => ({ ...turn, output: { ...turn.output, external } });

const externalPrompts = (runId: string) =>
  Effect.map(prompts(), (all) =>
    Arr.flatMap(all, (one) => {
      const named = new RegExp(
        `/${runId}/(external-[0-9a-f]+-(?:search|create|recheck)(?:-\\d+)?)\\.prompt\\.md`,
      ).exec(one);
      return named === null ? [] : [named[1]!];
    }),
  );

type Asked = { decision: string; prompt: string; options: string; answer: string | null };
const nextAsked = (asked: Effect.Effect<ReadonlyArray<Asked>>, seen: ReadonlyArray<string>) =>
  until(
    () => asked,
    (rows) => Arr.some(rows, (row) => row.answer === null && !seen.includes(row.decision)),
  ).pipe(
    Effect.map((rows) =>
      Option.getOrUndefined(
        Arr.findFirst(rows, (row) => row.answer === null && !seen.includes(row.decision)),
      )!,
    ),
  );
const openOf = (rows: ReadonlyArray<Asked>) => Arr.filter(rows, (row) => row.answer === null);

scenario(
  "a tune-up puts each external finding to the human one at a time as Ignore or Post, files a Post once with its marker, and proves the same outcome whatever is answered",
  () =>
    runEffect(
      withLinear(
        Effect.gen(function* () {
          const runId = "r-tune-external";
          const { bin } = yield* tuneForge;
          yield* emptyTracker();
          yield* cycling(
            runId,
            [
              withExternal(fasterTo(3), [KNOWN]),
              cleanedUp(),
              TUNE_REVIEWED,
              OPENED,
              SEARCHED(),
              FILED(),
            ],
            [],
            { ...TUNE_DISCOVERED, external: [POOLING, FTS] },
          );
          const options = { entry: shipped("tune-up"), runId, input: { samples: 4, cycles: 1 } };
          const driving = yield* driven(options, (run) =>
            Effect.gen(function* () {
              const happy = yield* nextAsked(run.asked, []);
              expect(happy.decision).toBe("progress-1");
              yield* run.answer(happy.decision, "Yes");
              const pooling = yield* nextAsked(run.asked, [happy.decision]);
              expect(
                Arr.map(
                  Arr.filter(openOf(yield* run.asked), (row) => row.decision !== happy.decision),
                  (row) => row.decision,
                ),
              ).toEqual([pooling.decision]);
              expect(pooling.prompt).toContain(POOLING.title);
              expect(optionsOf([pooling], pooling.decision)).toEqual(["Ignore", "Post"]);
              expect(recommendedOf([pooling], pooling.decision)).toEqual({
                recommended: "Post",
                shortfall: null,
              });
              yield* run.answer(pooling.decision, "Post");
              const team = yield* nextAsked(run.asked, [happy.decision, pooling.decision]);
              expect(team.prompt).toContain(FTS.title);
              expect(optionsOf([team], team.decision)).toEqual([]);
              expect(recommendedOf([team], team.decision)).toEqual({
                recommended: null,
                shortfall: null,
              });
              yield* run.answer(team.decision, "Platform");
              const fts = yield* nextAsked(run.asked, [
                happy.decision,
                pooling.decision,
                team.decision,
              ]);
              expect(fts.prompt).toContain(FTS.title);
              expect(optionsOf([fts], fts.decision)).toEqual(["Ignore", "Post"]);
              yield* run.answer(fts.decision, "Ignore");
              return {
                status: yield* ended(run.status),
                pooling: pooling.decision,
                fts: fts.decision,
                asked: yield* run.asked,
              };
            }),
          );
          yield* bin.restore();
          const { pooling, fts } = driving;
          expect(outcomeText(driving.status)).toBe(OPENED.mr_url);
          expect(
            Arr.some(driving.asked, (row) => pipe(row.prompt, Str.includes(KNOWN.title))),
          ).toBe(false);
          expect(yield* externalPrompts(runId)).toEqual([`${pooling}-search`, `${pooling}-create`]);
          const creating = yield* asked(runId, `${pooling}-create`);
          expect(creating).toContain(`hidden HTML comment \`<!-- collie:${pooling} -->\``);
          expect(creating).not.toContain("- Key:");
          expect(yield* trackerLines()).toEqual([`${ISSUE} <!-- collie:${pooling} -->`]);
          const log = yield* runLog(runId);
          const proved = Option.getOrElse(
            pipe(log, Str.indexOf("performance proved on")),
            () => -1,
          );
          expect(proved).toBeGreaterThan(-1);
          for (const decided of [
            `external ${pooling}: posted ${ISSUE}`,
            `external ${fts}: ignored`,
            `: existing ${KNOWN.existing}`,
          ]) {
            expect(Option.getOrElse(pipe(log, Str.indexOf(decided)), () => -1)).toBeGreaterThan(
              proved,
            );
          }
          const report = yield* readText(`${runDir(dir, runId)}/handoffs/tune-up-external.md`);
          for (const one of [POOLING, FTS, KNOWN]) {
            expect(report).toContain(one.title);
            expect(report).toContain(one.estimated_impact);
          }
          expect(report).toContain(KNOWN.existing);
        }),
      ),
    ),
);

const noisyWith = (external: ReadonlyArray<Schema.Json>, turns: ReadonlyArray<Schema.Json> = []) =>
  Effect.gen(function* () {
    const commit = yield* harnessCommit({ "bench/bench.sh": NOISY_BENCH });
    yield* emptyTracker();
    const noisy = tunePlan(commit, [NOISY_PRIMARY]);
    yield* rig.queueOutputs([
      { ...TUNE_DISCOVERED, external },
      noisy,
      repaired(noisy, "unchanged"),
      ...turns,
    ]);
  });

scenario(
  "a tune-up host restarted after an external finding's Post filed its issue but before the Output was collected searches again and files no second issue",
  () =>
    runEffect(
      withLinear(
        Effect.gen(function* () {
          const runId = "r-tune-filed";
          yield* noisyWith([POOLING], [SEARCHED(), { ...FILED(), output: null }, SEARCHED()]);
          const options = { entry: shipped("tune-up"), runId, input: {} };
          const key = yield* driven(options, (run) =>
            Effect.gen(function* () {
              const pooling = yield* nextAsked(run.asked, []);
              yield* run.answer(pooling.decision, "Post");
              yield* until(trackerLines, (lines) => lines.length === 1);
              return pooling.decision;
            }),
          );
          const status = yield* driven({ ...options, restarted: true }, (run) => ended(run.status));
          expect(status.status).toBe("failed");
          expect(yield* externalPrompts(runId)).toEqual([
            `${key}-search`,
            `${key}-create`,
            `${key}-recheck`,
          ]);
          expect(yield* trackerLines()).toEqual([`${ISSUE} <!-- collie:${key} -->`]);
          expect(yield* runLog(runId)).toContain(`external ${key}: posted ${ISSUE}`);
        }),
      ),
    ),
);

scenario(
  "a tune-up host restarted after an external finding's Post launched its create but before it filed asks the finding again, and creates nothing without a second Post",
  () =>
    runEffect(
      withLinear(
        Effect.gen(function* () {
          const runId = "r-tune-unfiled";
          yield* noisyWith([POOLING], [SEARCHED(), { writes: [], output: null }, SEARCHED()]);
          const options = { entry: shipped("tune-up"), runId, input: {} };
          const key = yield* driven(options, (run) =>
            Effect.gen(function* () {
              const pooling = yield* nextAsked(run.asked, []);
              yield* run.answer(pooling.decision, "Post");
              yield* until(
                () => wasAsked(runId, `${pooling.decision}-create`),
                (launched) => launched,
              );
              return pooling.decision;
            }),
          );
          const status = yield* driven({ ...options, restarted: true }, (run) =>
            Effect.gen(function* () {
              const again = yield* nextAsked(run.asked, [key]);
              expect(again.prompt).toContain("may have filed");
              expect(again.prompt).toContain(POOLING.title);
              expect(optionsOf([again], again.decision)).toEqual(["Ignore", "Post"]);
              expect(yield* externalPrompts(runId)).toEqual([
                `${key}-search`,
                `${key}-create`,
                `${key}-recheck`,
              ]);
              yield* run.answer(again.decision, "Ignore");
              return yield* ended(run.status);
            }),
          );
          expect(status.status).toBe("failed");
          expect(yield* externalPrompts(runId)).toEqual([
            `${key}-search`,
            `${key}-create`,
            `${key}-recheck`,
          ]);
          expect(yield* trackerLines()).toEqual([]);
          expect(yield* runLog(runId)).toContain(`external ${key}: ignored`);
        }),
      ),
    ),
);

scenario(
  "a tune-up with no Linear MCP keeps its external report and asks nothing, saying why",
  () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-tune-no-linear";
        yield* noisyWith([POOLING]);
        const result = yield* tunedUp(runId);
        expect(result._tag).toBe("Failure");
        expect(yield* questions(runId)).toEqual([]);
        const file = `${runDir(dir, runId)}/handoffs/tune-up-external.md`;
        expect(yield* readText(file)).toContain(POOLING.title);
        expect(yield* runLog(runId)).toContain(`${file} not asked: no Linear MCP server`);
      }),
    ),
);

scenario("a tune-up with external report writes its external report and asks nothing", () =>
  runEffect(
    withLinear(
      Effect.gen(function* () {
        yield* noisyWith([POOLING]);
        expect((yield* tunedUp("r-tune-report", { external: "report" }))._tag).toBe("Failure");
        expect(yield* questions("r-tune-report")).toEqual([]);
        expect(
          yield* readText(`${runDir(dir, "r-tune-report")}/handoffs/tune-up-external.md`),
        ).toContain(POOLING.title);
      }),
    ),
  ),
);

scenario("a tune-up with external off writes no external report", () =>
  runEffect(
    withLinear(
      Effect.gen(function* () {
        yield* noisyWith([POOLING]);
        expect((yield* tunedUp("r-tune-off", { external: "off" }))._tag).toBe("Failure");
        expect(yield* questions("r-tune-off")).toEqual([]);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${runDir(dir, "r-tune-off")}/handoffs/tune-up-external.md`)).toBe(
          false,
        );
      }),
    ),
  ),
);

once("tune-up declares every input with its default, and its path", () =>
  runEffect(
    Effect.gen(function* () {
      const entry = yield* loadEntry(shipped("tune-up"));
      const defaults = Rec.fromEntries(
        Arr.map(declaredBy(entry), (one) => [one.name, schemaDefault(one.schema)] as const),
      );
      expect(defaults).toEqual({
        repository: "",
        focus: "",
        cycles: 5,
        threshold: 5,
        tolerance: 2,
        samples: 10,
        wall_time: "",
        external: "ask",
        from: "",
      });
      expect(
        Option.getOrUndefined(
          Option.flatMap(Option.fromNullishOr(entry.metadata), (present______________) =>
            Option.map(Option.fromNullishOr(present______________.path), (present_______________) =>
              Arr.map(present_______________, (one) => one.title),
            ),
          ),
        ),
      ).toEqual([
        "Discover",
        "Harness",
        "Calibrate",
        "Repair",
        "Cycles",
        "Progress",
        "Cleanup",
        "Integrate",
        "Review",
        "Checks",
        "Merge request",
        "External report",
      ]);
      expect(entry.metadata?.checkout).toBe("branch");
      expect(entry.metadata?.outcome).toEqual({ fixed: "performance" });
    }),
  ),
);

// WARNING: No prompt may contain $( or a backtick inside a fenced block: those are shell, not Markdown.
const noCommandSubstitution = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runs = yield* fs.readDirectory(`${dir}/agents`).pipe(Effect.orElseSucceed(() => []));
    for (const run of runs) {
      const names = yield* fs
        .readDirectory(`${dir}/agents/${run}`)
        .pipe(Effect.orElseSucceed(() => []));
      for (const name of Arr.filter(names, (one) => /\.(prompt|persona)\.md$/.test(one))) {
        const text = yield* fs.readFileString(`${dir}/agents/${run}/${name}`);
        const fenced = Arr.filter(Str.split(text, "```"), (_, at) => at % 2 === 1);
        expect([
          name,
          pipe(text, Str.includes("$(")),
          Arr.some(fenced, (block) => pipe(block, Str.includes("`"))),
        ]).toEqual([name, false, false]);
      }
    }
  }).pipe(Effect.orDie);

scenario(
  "Flow: while implement builds the second of three tickets, Build is a run per ticket and the rest is expected",
  () =>
    runEffect(
      Effect.gen(function* () {
        const bin = yield* FakeBin.make(`${rig.root}/bin`);
        const forge = yield* noGitlabMrs(bin);
        yield* repository();
        yield* workBranch();
        const plan = yield* planOf([
          { file: "01-first.md", title: "the first one", checks: "unit" },
          { file: "02-second.md", title: "the second one", checks: "unit" },
          { file: "03-third.md", title: "the third one", checks: "unit" },
        ]);
        yield* approve("r-flow-slices", ["unit"]);
        const lane = yield* laneWhen({
          entry: shipped("implement"),
          runId: "r-flow-slices",
          input: { plan, ...FINISH },
          ready: (one) => nodeIn(one, "build")?.runs[1]?.state === "running",
          outputs: [slicedAs("made the first"), CLEAN_SYNTHESIS],
          working: {
            operation: "02-second.md",
            output: { ...SLICE_BUILT, changed: "made the second" },
          },
          rest: [
            CLEAN_SYNTHESIS,
            slicedAs("made the third"),
            CLEAN_SYNTHESIS,
            deliveredAs(forge, "passed"),
          ],
        });
        yield* bin.restore();

        const built = nodeIn(lane, "build")!;
        expect([built.state, built.said]).toEqual(["running", "Slice 2 of 3"]);
        expect(Arr.map(built.runs, (one) => [one.place, one.state])).toEqual([
          ["01-first.md", "done"],
          ["02-second.md", "running"],
          ["03-third.md", "expected"],
        ]);
        expect(statesOf(lane).slice(1)).toEqual([
          ["checks", "expected"],
          ["merge-request", "expected"],
        ]);
      }),
    ),
);

scenario(
  "Flow: a fan-out forecasts its Repo runs, one per repository, and none of the work it hands them",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* repositories("r-flow-fan", [
          { file: "01-api.md", repo: "api" },
          { file: "02-web.md", repo: "web" },
        ]);
        yield* ran({
          entry: shipped("implement"),
          runId: "r-flow-fan",
          input: { plan: `${runDir(dir, "r-flow-fan")}/plan`, ...FINISH },
        });
        const lane = yield* laneNow("r-flow-fan", "succeeded");
        expect(statesOf(lane)).toEqual([["repo-runs", "done"]]);
        expect(Arr.map(nodeIn(lane, "repo-runs")!.runs, (one) => one.place)).toEqual([
          "api",
          "web",
        ]);
      }),
    ),
);

scenario(
  "Flow: a package release waiting at its merge go has done what came before it, and expects the merge and the tag, then nothing",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { target } = RELEASING.gitlab;
        const { bin } = yield* releasable("gitlab");
        claimed.length = 0;
        const runId = "r-flow-go";
        yield* rig.queueOutputs([PACKAGED]);
        yield* driven(
          { entry: shipped("release"), runId, input: { mr: target }, host: releaseHost() },
          (run) => goAsked(run.asked, "go-1"),
        );
        yield* bin.restore();
        expect(statesOf(yield* laneNow(runId, "waiting"))).toEqual([
          ["checkout", "done"],
          ["assess", "done"],
          ["prove", "done"],
          ["review-wait", "done"],
          ["go", "needs-you"],
          ["claim", "expected"],
          ["merge", "expected"],
          ["tag", "expected"],
        ]);
      }),
    ),
);
const withForges = (body: () => Promise<void>) =>
  runEffect(
    Effect.gen(function* () {
      forgeFaces.clear();
      const bin = yield* FakeBin.make(`${rig.root}/default-forges`);
      yield* Effect.addFinalizer(() => bin.restore());
      for (const name of ["gitlab", "github"] as const) {
        yield* forgeOnPath(bin, name, {
          installed: true,
          loggedIn: [FORGE_HOST[name]],
          login: "tester",
          mrs: [],
        });
      }
      yield* Effect.promise(body);
    }),
  );

export const SHARES = 64;

// WARNING: Hashing each name means adding one moves no other share.
export const split = (names: ReadonlyArray<string>, of: number) => {
  const shares = Array.from({ length: of }, () => {
    const returned: Array<string> = [];
    return returned;
  });
  for (const name of names) {
    shares[Bun.hash.crc32(name) % of]!.push(name);
  }
  return shares;
};

export const scenarioNames = () => Arr.map(scenarios, (one) => one.name);

export const register = (pass: "shipped" | "unrelated", share: number) => {
  const mine = new Set(split(scenarioNames(), SHARES)[share]);
  let fileScope: Scope.Closeable | null = null;
  beforeAll(() =>
    runShared(
      Effect.gen(function* () {
        fileScope = yield* Scope.make();
        forgeApi = yield* serveForges(
          ...Arr.map(["gitlab", "github"] as const, (name) => ({
            forge: name,
            face: (input: string, init?: RequestInit) => forgeFaces.get(name)!.face(input, init),
          })),
        ).pipe(Scope.provide(fileScope));
        if (pass === "unrelated") {
          const fs = yield* FileSystem.FileSystem;
          unrelatedDir = yield* fs
            .makeTempDirectoryScoped({ prefix: "collie-unrelated-" })
            .pipe(Scope.provide(fileScope));
          for (const [name, id] of Rec.toEntries(UNRELATED)) {
            yield* fs.writeFileString(
              `${unrelatedDir}/${id}.workflow.ts`,
              Arr.join(
                [
                  `import shipped from "${ROOT}workflows/${name}.workflow.ts";`,
                  `import { defineWorkflow } from "collie";`,
                  `export default defineWorkflow({`,
                  `  ...shipped,`,
                  `  id: "${id}",`,
                  `  title: "${id}",`,
                  `  description: "The shipped ${name}, saved under an id of its own.",`,
                  `});`,
                  "",
                ],
                "\n",
              ),
            );
          }
        }
      }),
    ),
  );
  afterAll(() =>
    runShared(
      Effect.suspend(() => (fileScope === null ? Effect.void : Scope.close(fileScope, Exit.void))),
    ),
  );
  beforeEach(() =>
    runEffect(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        yield* rig.startCore();
        slack = fakeSlack();
        const fs = yield* FileSystem.FileSystem;
        dir = `${rig.root}/host`;
        started = [];
        failing = new Set();
        modules = new Map();
        childWaits = new Map();
        admittedChildren = new Set();
        runningChildren = null;
        childRuns = new Map();
        startsAfter = new Map();
        startSignals = new Map();
        hostOver = {};
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.makeDirectory(rig.projectDir, { recursive: true });
        yield* installFakeSkills(rig.root);
        yield* fs.makeDirectory(`${rig.root}/user/workflows`, { recursive: true });
      }),
    ),
  );

  afterEach(() => runEffect(rig.close()));
  for (const one of Arr.filter(scenarios, (one) => mine.has(one.name))) {
    test(pass === "unrelated" ? `${one.name} (under an unrelated id)` : one.name, () => {
      renamed = pass === "unrelated";
      return withForges(() =>
        one
          .body()
          .then(() => runEffect(noCommandSubstitution()))
          .then(() => runEffect(undeclaredWork()))
          .then((loose) => expect(loose).toEqual([])),
      );
    });
  }
  if (pass === "shipped" && share === 0) {
    for (const one of shippedOnly) {
      one();
    }
  }
};
