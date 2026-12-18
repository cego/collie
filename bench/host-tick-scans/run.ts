/* oxlint-disable effecttsgo/global-console -- benchmark harness prints JSON metrics to stdout. */
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Option,
  PubSub,
  Schema,
  Stream,
} from "effect";
import { serveFakeHc } from "../../test/support/fake-hc";
import { agentsLayer } from "../../src/agents";
import { Artefacts, artefactsLayer } from "../../src/artefacts";
import { BoardMessage, FrontDoorRpcs } from "../../src/board-model";
import type { BoardSnapshot, TaskView, Toasted } from "../../src/board-model";
import { catalogueLayer } from "../../src/catalogue";
import { CheckProcesses, hostCheckProcesses } from "../../src/check-processes";
import { collectingLayer } from "../../src/collecting";
import { writeConfigValue } from "../../src/config";
import { foundationLayer, registryLayer } from "../../src/engine";
import type { RunView } from "../../src/engine";
import { readEnv } from "../../src/env";
import { foregroundLayer } from "../../src/foreground";
import { Herdr } from "../../src/herdr";
import { frontDoorHandlers, sharedBoardLayer } from "../../src/host";
import { stringifyJson } from "../../src/json";
import { readMetrics } from "../../src/metrics";
import type { Metric } from "../../src/metrics";
import { shell } from "../../src/mr";
import { newsPath, pending, read as readNews } from "../../src/news";
import { healParks, recoverParks } from "../../src/park-recovery";
import { platformLayer } from "../../src/platform";
import { Projects } from "../../src/project";
import { PROPOSALS, Proposals } from "../../src/proposals";
import type { ProposalLine } from "../../src/proposals";
import { RunModel, runModelLayer } from "../../src/run-model";
import { RunRecords, runRecordsLayer } from "../../src/run-records";
import { factsOfView } from "../../src/runs";
import type { RunFacts } from "../../src/runs";
import { schedulesLayer } from "../../src/schedules";
import { Host, WorkflowError } from "../../src/sdk";
import type { HostApi } from "../../src/sdk";
import { boardLookup, sideJobs } from "../../src/side-jobs";
import { herdOf } from "../../src/steering";
import { Store } from "../../src/store";
import { deriveSuggestions } from "../../src/suggestions";
import { Tasks } from "../../src/task";
import { TaskContext } from "../../src/task-context";
import { readinessKeeper, withHandOvers } from "../../src/task-hand-over";
import { epochMs } from "../../src/time";
import { usageLayer } from "../../src/usage";

type DoorRpcs = RpcGroup.Rpcs<typeof FrontDoorRpcs>;

const PROJECT_COUNT = 8;
const ASSIGNED_TASK_COUNT = 10;
const UNASSIGNED_TASK_COUNT = 10;
const QUEUED_TASK_COUNT = 10;
const ACTIVE_RUN_COUNT = 40;
const SETTLED_RUN_COUNT = 40;
const RUN_COUNT = ACTIVE_RUN_COUNT + SETTLED_RUN_COUNT;
const DISPOSED_SETTLED_COUNT = 25;
const SEEN_ONLY_SETTLED_COUNT = 8;
const UNDISPOSED_SETTLED_COUNT =
  SETTLED_RUN_COUNT - DISPOSED_SETTLED_COUNT - SEEN_ONLY_SETTLED_COUNT;
const METRICS_PER_RUN = 8;
const LISTING_ROUNDS = 16;
const JOIN_ROUNDS = 60;
const NEWS_ROUNDS = 80;
const RECOVERY_ROUNDS = 80;
const HEAL_ROUNDS = 80;
const INSTALLATION = "bench-install";
const BASE_AT = "2026-09-14T10:00:00.000Z";
const EXPIRES_AT = "2099-09-14T10:00:00.000Z";
const NOW_MS = epochMs("2026-09-14T10:30:00.000Z");
const COLLIE = "github.com/cego/collie";

const READY_SPEC = `# Bench spec

## Objective

Keep host ticks fast.

## Done when

Scans stay within budget.

## Tickets

### 01 Batch reads

**Repo:** .
**Domain:** performance

- [ ] SQL statements drop cleanly
`;

const READY_TICKETS = [
  {
    id: "1",
    title: "Batch reads",
    repo: ".",
    blockedBy: [],
    criteria: ["SQL statements drop cleanly"],
    afterMerge: [],
    checks: [],
    text: "**Repo:** .\n**Domain:** performance\n\n- [ ] SQL statements drop cleanly",
  },
] as const;

const pad2 = (value: number) => (value < 10 ? `0${value}` : `${value}`);

const decodeBoardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
const unwired = (sent: BoardMessage | { readonly wire: string }) =>
  "wire" in sent ? decodeBoardMessage(sent.wire).pipe(Effect.orDie) : Effect.succeed(sent);

const isVersionProbe = (statement: Statement.Statement<unknown>) =>
  Str.trim(statement.compile()[0]) === "PRAGMA data_version";

const makeRunView = (
  runId: string,
  taskId: string,
  cwd: string,
  index: number,
  active: boolean,
) => {
  const parked =
    active && index >= 6 && index < 16
      ? {
          kind: "rechecks" as const,
          cause: "forge-unavailable" as const,
          id: `park-${runId}`,
          since: "2099-01-01T00:00:00.000Z",
          summary: "forge unavailable",
        }
      : undefined;
  const returned: RunView = {
    runId,
    workflow: "implement",
    project: cwd,
    task: taskId,
    parent: null,
    registration: "implement@1",
    entry: "implement.workflow.ts",
    input: { slice: index },
    provenance: {},
    strategies: {},
    options: {},
    cwd,
    branch: null,
    workspace: null,
    worktree: null,
    outcome: "feature",
    created: BASE_AT,
    status: active ? { status: "suspended" } : { status: "complete", value: { ok: true } },
    waiting: [],
    controls: [],
    diagnostic: null,
    parked: parked === undefined ? null : parked.summary,
    ...(parked !== undefined && { park: parked }),
    awaiting: null,
    mr: null,
    landing: null,
  };
  return returned;
};

const makeNewsView = (taskId: string, runId: string) => {
  const returned: TaskView = {
    id: taskId,
    name: taskId,
    project: "proj",
    state: "active",
    steps: [],
    sentence: "",
    age: "0m",
    drift: null,
    held: null,
    heldBy: null,
    decision: null,
    agents: [],
    children: [],
    mr: null,
    branch: null,
    disposition: null,
    landed: false,
    ended: null,
    mrState: null,
    planReady: false,
    offer: null,
    run: runId,
    runs: [runId],
    at: NOW_MS,
  };
  return returned;
};

const NO_WATCHES = {
  outstanding: Effect.succeed([]),
  still: () => Effect.succeed(true),
  observe: () => Effect.void,
  wake: () => Effect.succeed(true),
  unavailable: () => Effect.void,
};

const NO_REQUESTS = {
  claimed: () => Effect.succeed(true),
  start: () => Effect.void,
};

const makeHealHost = (baseHost: HostApi) => {
  const returned: HostApi = {
    ...baseHost,
    issues: (_runId, _which, on) =>
      on === "collie"
        ? Effect.succeed([
            {
              number: 42,
              title: "Bench known defect",
              body: "Known defect.\n\n<!-- collie-finding: bench-defect-0 -->",
              url: `https://${COLLIE}/issues/42`,
              state: "open",
              labels: [],
              updatedAt: BASE_AT,
            },
          ])
        : Effect.succeed([]),
    fileIssue: () => Effect.fail(new WorkflowError({ reason: "403 refused in bench" })),
    commentIssue: () => Effect.fail(new WorkflowError({ reason: "403 refused in bench" })),
  };
  return returned;
};

const runtime = ManagedRuntime.make(platformLayer);

const result = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bench-host-ticks-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      const projectsRoot = `${root}/projects-root`;
      const suggestedRepo = `${projectsRoot}/acme/unassigned-repo`;
      const procDir = `${root}/proc`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.makeDirectory(suggestedRepo, { recursive: true });
      yield* fs.makeDirectory(procDir, { recursive: true });
      yield* shell("git", ["-C", suggestedRepo, "init", "-q"]);
      yield* shell("git", [
        "-C",
        suggestedRepo,
        "remote",
        "add",
        "origin",
        "https://github.com/acme/unassigned-repo.git",
      ]);
      yield* fs.writeFileString(
        `${procDir}/meminfo`,
        "MemTotal:       67108864 kB\nMemAvailable:   50000000 kB\n",
      );
      yield* fs.writeFileString(`${stateDir}/installation`, `${INSTALLATION}\n`);
      yield* writeConfigValue(userDir, "projects.root", projectsRoot);
      yield* writeConfigValue(userDir, "proactive", true);

      const scope = yield* Effect.scope;
      const coreSocket = `${root}/hc.sock`;
      const core = yield* serveFakeHc(coreSocket, `${root}/hc.log`, scope);
      core.adopt([
        {
          address: "mgr-00",
          name: "mgr-00",
          labels: {
            "project-manager": "proj-00",
            harness: "claude",
            model: "opus",
            effort: "medium",
          },
          argv: ["claude"],
          cwd: workDir,
          status: "idle",
          turn: 0,
        },
        {
          address: "mgr-01",
          name: "mgr-01",
          labels: {
            "project-manager": "proj-01",
            harness: "claude",
            model: "opus",
            effort: "medium",
          },
          argv: ["claude"],
          cwd: workDir,
          status: "idle",
          turn: 0,
        },
      ]);

      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        COLLIE_PROC: procDir,
        HC_SOCKET: coreSocket,
      });
      const herdr = new Herdr(env);
      const tickEnv = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        COLLIE_PROC: procDir,
        HC_SOCKET: `${root}/none.sock`,
      });
      const tickHerdr = new Herdr(tickEnv);

      let measuring = false;
      let nonProbeStatements = 0;
      let versionProbes = 0;
      const counting: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          if (measuring) {
            if (isVersionProbe(statement)) {
              versionProbes += 1;
            } else {
              nonProbeStatements += 1;
            }
          }
          return statement;
        });

      const baseLayer = registryLayer(stateDir, {
        userDir,
        placing: { herdr, env },
      }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir: stateDir,
            env,
            herdr,
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(
          foundationLayer({
            dir: stateDir,
            userDir,
            placing: { herdr, env },
          }),
        ),
        Layer.provideMerge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({
              ...env.raw,
              COLLIE_TEST_FAST_SQLITE: "true",
              COLLIE_HOST_MERGES_EVERY: "1 hour",
              COLLIE_RECOVERY_EVERY: "1 hour",
            }),
            { asPrimary: true },
          ),
        ),
        Layer.provideMerge(runModelLayer(stateDir, INSTALLATION)),
      );

      const toasted = yield* PubSub.unbounded<Toasted>();
      const doorLayer = frontDoorHandlers(
        stateDir,
        INSTALLATION,
        {},
        new Map(),
        new Map(),
        "bench-stamp",
        toasted,
        Effect.succeed(0),
        Effect.void,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            usageLayer(stateDir),
            catalogueLayer(workDir),
            collectingLayer,
            foregroundLayer,
          ).pipe(
            Layer.provideMerge(
              schedulesLayer({
                dir: stateDir,
                env,
                installation: INSTALLATION,
                seconds: false,
              }),
            ),
            Layer.provideMerge(artefactsLayer),
            Layer.provideMerge(
              Layer.effect(
                CheckProcesses,
                hostCheckProcesses({ dir: stateDir, installation: INSTALLATION, sweep: false }),
              ),
            ),
            Layer.provideMerge(runRecordsLayer),
            Layer.provideMerge(sharedBoardLayer(stateDir)),
          ),
        ),
      );

      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        const projects = yield* Projects;
        const tasks = yield* Tasks;
        const taskContext = yield* TaskContext;
        const proposals = yield* Proposals;
        const runRecords = yield* RunRecords;
        const reactivity = yield* Reactivity.Reactivity;
        const model = yield* RunModel;

        const unassignedTaskIds: Array<string> = [];
        const queuedTaskIds: Array<string> = [];
        const activeRunIds: Array<string> = [];
        const allViews: Array<RunView> = [];
        const allFacts: Array<RunFacts> = [];
        const expectedNewsKeys: Array<string> = [];

        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let p = 0; p < PROJECT_COUNT; p++) {
              yield* projects.put({
                id: `proj-${pad2(p)}`,
                name: `project-${pad2(p)}`,
                created_at: BASE_AT,
                repository: `acme/service-${pad2(p)}`,
                forge: "gitlab",
              });
            }

            for (let t = 0; t < ASSIGNED_TASK_COUNT; t++) {
              const id = `task-${pad2(t)}`;
              yield* tasks.put({
                id,
                workspace: workDir,
                label: `assigned-${pad2(t)}`,
                cwd: workDir,
                created_at: BASE_AT,
                project: { installation: INSTALLATION, id: `proj-${pad2(t % PROJECT_COUNT)}` },
              });
            }

            for (let t = 0; t < UNASSIGNED_TASK_COUNT; t++) {
              const index = ASSIGNED_TASK_COUNT + t;
              const id = `task-${pad2(index)}`;
              unassignedTaskIds.push(id);
              yield* tasks.put({
                id,
                workspace: workDir,
                label: `unassigned-${pad2(t)}`,
                cwd: workDir,
                created_at: BASE_AT,
              });
            }

            for (let t = 0; t < QUEUED_TASK_COUNT; t++) {
              const index = ASSIGNED_TASK_COUNT + UNASSIGNED_TASK_COUNT + t;
              const id = `task-${pad2(index)}`;
              queuedTaskIds.push(id);
              yield* tasks.put({
                id,
                workspace: null,
                label: `queued-${pad2(t)}`,
                cwd: workDir,
                created_at: BASE_AT,
                queued_at: BASE_AT,
                project: { installation: INSTALLATION, id: `proj-${pad2(t % PROJECT_COUNT)}` },
              });
              yield* taskContext.append({
                task: id,
                revision: 1,
                at: BASE_AT,
                actor: "bench",
                rationale: null,
                text: READY_SPEC,
                tickets: [...READY_TICKETS],
                source: null,
                digest: `digest-${id}`,
              });
            }

            for (let r = 0; r < RUN_COUNT; r++) {
              const active = r < ACTIVE_RUN_COUNT;
              const runId = `run-${pad2(r)}`;
              const taskIndex = r % (ASSIGNED_TASK_COUNT + UNASSIGNED_TASK_COUNT);
              const taskId = `task-${pad2(taskIndex)}`;
              if (active) {
                activeRunIds.push(runId);
              }

              yield* store.admit({
                request: `req-${runId}`,
                run: runId,
                workflow: "implement",
                project: workDir,
                input: { slice: r },
                provenance: { origin: "cli" },
                options: {},
                generation: "implement@1",
                execution: `exec-${runId}`,
                task: taskId,
                parent: null,
              });
              const runCwd = taskIndex >= ASSIGNED_TASK_COUNT ? suggestedRepo : workDir;
              yield* store.place(runId, {
                checkout: stringifyJson({
                  cwd: runCwd,
                  branch: null,
                  workspace: null,
                  worktree: null,
                }),
                task: taskId,
              });

              const view = makeRunView(runId, taskId, workDir, r, active);
              allViews.push(view);
              allFacts.push(factsOfView(stateDir, view));

              const metricLines: Array<string> = [];
              for (let m = 0; m < METRICS_PER_RUN; m++) {
                metricLines.push(
                  stringifyJson({
                    at: BASE_AT,
                    kind: m % 2 === 0 ? "verification" : "slice",
                    subject: `item-${m}`,
                    value: m,
                    note: "pass",
                  }),
                );
              }
              if (r === 5) {
                metricLines.push(
                  stringifyJson({
                    at: BASE_AT,
                    kind: "recovery",
                    subject: runId,
                    value: 1000,
                    note: "cleared",
                    cause: "forge-unavailable",
                    action: "resumed",
                    outcome: "claimed",
                    recoveryId: `recover:${runId}:p1:1`,
                    park: "p1",
                    since: BASE_AT,
                  }),
                );
              }
              if (r === 16 || r === 17) {
                const defectIndex = r - 16;
                metricLines.push(
                  stringifyJson({
                    at: BASE_AT,
                    kind: "recovery",
                    subject: runId,
                    value: 0,
                    note: "",
                    action: "healed",
                    outcome: "escalated",
                    heal: `heal-${runId}`,
                    recoveryId: `heal:heal-${runId}`,
                    finding: {
                      collie_defect: true,
                      key: `bench-defect-${defectIndex}`,
                      root_cause: "Bench root cause",
                      fix: "Bench fix",
                      regression: "Bench regression",
                    },
                  }),
                );
              }
              yield* runRecords.append(runId, "evidence/metrics.jsonl", metricLines);

              if (active && (r === 0 || r === 1)) {
                yield* runRecords.append(runId, "steering/drift.jsonl", [
                  stringifyJson({
                    id: `d-${runId}`,
                    at: BASE_AT,
                    run: runId,
                    intent_version: 1,
                    constraint: `constraint-${r}`,
                    kind: "rule",
                    severity: "block",
                    evidence: [],
                    evidence_truncated: false,
                    resolution: "escalated",
                  }),
                ]);
                expectedNewsKeys.push(`${runId}:drift:constraint-${r}`);
              } else if (active && r < 10) {
                yield* runRecords.append(runId, "steering/drift.jsonl", [
                  stringifyJson({
                    id: `d-${runId}`,
                    at: BASE_AT,
                    run: runId,
                    intent_version: 1,
                    constraint: `ok-${r}`,
                    kind: "rule",
                    severity: "warn",
                    evidence: [],
                    evidence_truncated: false,
                    resolution: "verified",
                  }),
                ]);
              }

              if (active && (r === 2 || r === 3 || r === 4)) {
                const mr = "https://github.com/acme/app/pull/7";
                const comment = `${mr}#issuecomment-${r}`;
                yield* runRecords.append(runId, "replies.jsonl", [
                  stringifyJson({
                    at: BASE_AT,
                    mr,
                    comment,
                    kind: "disputed",
                    body: `Disputed comment ${r}`,
                  }),
                ]);
                expectedNewsKeys.push(`${runId}:disputed:${comment}`);
              } else if (r < 15) {
                const mr = "https://github.com/acme/app/pull/7";
                yield* runRecords.append(runId, "replies.jsonl", [
                  stringifyJson({
                    at: BASE_AT,
                    mr,
                    comment: `${mr}#issuecomment-fixed-${r}`,
                    kind: "fixed",
                    body: "Fixed",
                  }),
                ]);
              }

              if (!active) {
                const settledOffset = r - ACTIVE_RUN_COUNT;
                if (settledOffset < DISPOSED_SETTLED_COUNT) {
                  yield* runRecords.append(runId, "steering/disposition.jsonl", [
                    stringifyJson({
                      at: BASE_AT,
                      by: "human",
                      kind: "merged",
                      ref: `mr-${r}`,
                      note: "done",
                    }),
                  ]);
                } else if (settledOffset < DISPOSED_SETTLED_COUNT + SEEN_ONLY_SETTLED_COUNT) {
                  yield* runRecords.append(runId, "steering/seen.jsonl", [
                    stringifyJson({
                      at: BASE_AT,
                      by: "human",
                    }),
                  ]);
                } else {
                  expectedNewsKeys.push(`${runId}:ended:succeeded`);
                }
              }
            }
          }),
        );

        for (let t = 0; t < QUEUED_TASK_COUNT; t++) {
          const taskId = queuedTaskIds[t]!;
          yield* proposals.append("bench", {
            kind: "proposal",
            id: `p-hand-${t}`,
            content_hash: `h-hand-${t}`,
            interpretation: "hand over",
            targets: [],
            actions: [{ kind: "task_start", task: taskId, revision: 1 }],
            allowed_now: [],
            created_at: BASE_AT,
            expires_at: EXPIRES_AT,
            intent_versions: {},
            escalation: { task: taskId, revisions: {} },
            by: "chat",
            state: "pending",
          });
          yield* proposals.append("bench", {
            kind: "proposal",
            id: `p-esc-${t}`,
            content_hash: `h-esc-${t}`,
            interpretation: "decision needed",
            targets: [],
            actions: [{ kind: "task_post", task: taskId, text: "Decision" }],
            allowed_now: [],
            created_at: BASE_AT,
            expires_at: EXPIRES_AT,
            intent_versions: {},
            escalation: { task: taskId, revisions: {} },
            by: "chat",
            state: "pending",
          });
        }

        for (let i = 0; i < 30; i++) {
          const runId = `run-${pad2(i)}`;
          yield* proposals.append("bench", {
            kind: "proposal",
            id: `p-run-${i}`,
            content_hash: `h-run-${i}`,
            interpretation: "run proposal",
            targets: [{ run: runId }],
            actions: [{ kind: "task_post", task: `task-${pad2(i % 20)}`, text: "Run note" }],
            allowed_now: [],
            created_at: BASE_AT,
            expires_at: EXPIRES_AT,
            intent_versions: {},
            by: "chat",
            state: "pending",
          });
        }

        for (let i = 0; i < 20; i++) {
          const id = `p-mgr-${i}`;
          yield* proposals.append("bench", {
            kind: "proposal",
            id,
            content_hash: `h-mgr-${i}`,
            interpretation: "manager proposal",
            targets: [],
            actions: [{ kind: "task_post", task: "task-00", text: "Manager" }],
            allowed_now: [],
            created_at: BASE_AT,
            expires_at: EXPIRES_AT,
            intent_versions: {},
            manager: `proj-${pad2(i % PROJECT_COUNT)}`,
            by: "manager",
            state: "pending",
          });
          if (i >= 10) {
            yield* proposals.append("bench", {
              kind: "confirmed",
              id,
              at: BASE_AT,
              by: "human:bench",
            });
          }
        }

        for (let i = 0; i < 50; i++) {
          const id = `p-old-${i}`;
          yield* proposals.append("bench", {
            kind: "proposal",
            id,
            content_hash: `h-old-${i}`,
            interpretation: "old proposal",
            targets: [],
            actions: [{ kind: "task_post", task: "task-00", text: "Old" }],
            allowed_now: [],
            created_at: BASE_AT,
            expires_at: EXPIRES_AT,
            intent_versions: {},
            by: "chat",
            state: "pending",
          });
          yield* proposals.append("bench", {
            kind: "declined",
            id,
            at: BASE_AT,
            by: "human:bench",
          });
        }

        const allProposals: ReadonlyArray<ProposalLine> = yield* proposals.all;

        yield* deriveSuggestions(env, unassignedTaskIds);

        let mismatches = 0;
        const keptReadiness = readinessKeeper();
        const emptyStrings: ReadonlyArray<string> = [];
        const queuedViews = Arr.map(queuedTaskIds, (id) => ({
          id,
          runs: emptyStrings,
          queued: true as const,
          contextSeq: 1,
        }));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const handlers = yield* Layer.build(doorLayer);
            let answered: (response: RpcMessage.FromServer<DoorRpcs>) => Effect.Effect<void> = () =>
              Effect.void;
            const served = yield* RpcServer.makeNoSerialization(FrontDoorRpcs, {
              onFromServer: (response) => answered(response),
            }).pipe(Effect.provideContext(handlers));
            const rpcClient = yield* RpcClient.makeNoSerialization(FrontDoorRpcs, {
              supportsAck: true,
              onFromClient: ({ message }) => served.write(1, message),
            });
            answered = rpcClient.write;
            const door = rpcClient.client;

            const snapshotOf = () =>
              door.boardFresh().pipe(
                Effect.orDie,
                Effect.flatMap(unwired),
                Effect.filterOrElse(
                  (first): first is BoardSnapshot => first._tag === "Snapshot",
                  () => Effect.die(new Error("no board snapshot")),
                ),
              );

            yield* snapshotOf();
            yield* reactivity.invalidate([PROPOSALS]);
            yield* snapshotOf();

            measuring = true;
            for (let round = 0; round < LISTING_ROUNDS; round++) {
              yield* reactivity.invalidate([PROPOSALS]);
              const snap = yield* snapshotOf();
              if (
                (snap.projects?.length ?? 0) !== PROJECT_COUNT ||
                snap.tasks.length < QUEUED_TASK_COUNT
              ) {
                mismatches += 1;
              }
              for (const taskId of queuedTaskIds) {
                const view = Option.getOrUndefined(
                  Arr.findFirst(snap.tasks, (one) => one.id === taskId),
                );
                if (
                  view?.handOver === undefined ||
                  view.handOver.revision !== 1 ||
                  view.handOver.missing.length !== 1 ||
                  view.handOver.missing[0] !== "1 open decision on the Task"
                ) {
                  mismatches += 1;
                }
              }
            }
            measuring = false;
          }),
        );

        measuring = true;
        for (let round = 0; round < JOIN_ROUNDS; round++) {
          const suggested = yield* deriveSuggestions(env, unassignedTaskIds);
          if (
            suggested.length !== 1 ||
            suggested[0]?.suggestion.key !== "repo:github.com/acme/unassigned-repo" ||
            suggested[0]?.suggestion.tasks.length !== UNASSIGNED_TASK_COUNT
          ) {
            mismatches += 1;
          }
          const handed = yield* withHandOvers({
            stateDir,
            views: queuedViews,
            run: () => undefined,
            proposals: allProposals,
            now: NOW_MS,
            kept: keptReadiness,
            readinessOf: taskContext.readinessOf,
          });
          for (const view of handed) {
            if (
              view.handOver?.missing.length !== 1 ||
              view.handOver.missing[0] !== "1 open decision on the Task"
            ) {
              mismatches += 1;
            }
          }
        }

        model.hold(new Set(activeRunIds));
        const newsViews = Arr.map(allFacts, (run, i) =>
          makeNewsView(`task-${pad2(i % 20)}`, run.id),
        );
        const newsLookup = boardLookup(allFacts);
        const emptyRuns: ReadonlyArray<RunFacts> = [];
        const emptyViews: ReadonlyArray<TaskView> = [];
        const newsBoards = [
          ...Arr.makeBy(NEWS_ROUNDS, () => ({
            runs: allFacts,
            views: newsViews,
            ...newsLookup,
          })),
          {
            runs: emptyRuns,
            views: emptyViews,
            ...boardLookup([]),
          },
        ];
        const newsDone = yield* Deferred.make<void>();
        let newsSeen = 0;
        const baseArtefacts = yield* Artefacts;
        const newsArtefacts: typeof baseArtefacts = {
          ...baseArtefacts,
          pass: () =>
            Effect.suspend(() => {
              newsSeen += 1;
              if (newsSeen > NEWS_ROUNDS) {
                Deferred.doneUnsafe(newsDone, Exit.void);
                return Effect.never;
              }
              return Effect.void;
            }),
        };
        const newsFiber = yield* Effect.forkChild(
          sideJobs({
            env: tickEnv,
            herdr: tickHerdr,
            board: Effect.succeed({ runs: [], views: [] }),
            boards: Stream.fromIterable(newsBoards),
            rows: Effect.succeed({ runs: [], views: [] }),
            panels: new Map(),
            record: () => Effect.void,
            stop: () => Effect.void,
            watches: NO_WATCHES,
            requested: NO_REQUESTS,
            intake: {
              me: { installation: INSTALLATION, host: "bench" },
              peers: Effect.succeed([]),
              ask: () => Effect.die("no peers"),
            },
            asking: Effect.succeed(new Set<string>()),
            sweepers: Effect.succeed([]),
          }).pipe(Effect.provideService(Artefacts, newsArtefacts)),
        );
        yield* Deferred.await(newsDone);
        yield* Fiber.interrupt(newsFiber);

        const herdKey = yield* herdOf(tickEnv.raw.HC_SOCKET ?? null);
        const newsLines = yield* readNews(yield* newsPath(stateDir, herdKey));
        const pendingKeys = Arr.sort(
          Arr.map(pending(newsLines, "flock@bench", 100).items, (item) => item.key),
          Order.String,
        );
        const wantedKeys = Arr.sort(expectedNewsKeys, Order.String);
        if (
          pendingKeys.length !== wantedKeys.length ||
          pendingKeys.length !== 2 + 3 + UNDISPOSED_SETTLED_COUNT ||
          Arr.join(pendingKeys, "|") !== Arr.join(wantedKeys, "|")
        ) {
          mismatches += 1;
        }

        const recoveryDone = yield* Deferred.make<void>();
        let recoveryRound = 0;
        const resumedRuns: Array<string> = [];
        const fastRecovery = ConfigProvider.layerAdd(
          ConfigProvider.fromUnknown({ COLLIE_RECOVERY_EVERY: "1 millis" }),
          { asPrimary: true },
        );
        const recoveryFiber = yield* Effect.forkChild(
          recoverParks({
            env: tickEnv,
            herdr: tickHerdr,
            views: Effect.suspend(() => {
              if (recoveryRound < RECOVERY_ROUNDS) {
                recoveryRound += 1;
                return Effect.succeed(allViews);
              }
              return Deferred.succeed(recoveryDone, undefined).pipe(Effect.andThen(Effect.never));
            }),
            reconnects: Effect.succeed(0),
            panels: new Map(),
            resume: (view) =>
              Effect.sync(() => {
                resumedRuns.push(view.runId);
                return { applied: true };
              }),
          }).pipe(Effect.provide(fastRecovery)),
        );
        yield* Deferred.await(recoveryDone);
        yield* Fiber.interrupt(recoveryFiber);
        if (resumedRuns.length !== 1 || resumedRuns[0] !== "run-05") {
          mismatches += 1;
        }

        const healDone = yield* Deferred.make<void>();
        let healRound = 0;
        const baseHost = yield* Host;
        const healHost = makeHealHost(baseHost);
        const healFiber = yield* Effect.forkChild(
          healParks({
            env: tickEnv,
            herdr: tickHerdr,
            views: Effect.suspend(() => {
              if (healRound < HEAL_ROUNDS) {
                healRound += 1;
                return Effect.succeed(healRound === 1 ? allViews : allViews.slice(0, -1));
              }
              return Deferred.succeed(healDone, undefined).pipe(Effect.andThen(Effect.never));
            }),
            start: () => Effect.die("no heal start expected"),
            notify: () => Effect.void,
            host: healHost,
          }).pipe(Effect.provide(fastRecovery)),
        );
        yield* Deferred.await(healDone);
        yield* Fiber.interrupt(healFiber);

        measuring = false;

        const linkedMetrics: ReadonlyArray<Metric> = yield* readMetrics(
          `${stateDir}/evidence/run-16`,
        );
        const linkedReports = Arr.filter(linkedMetrics, (line) => line.kind === "report");
        const refusedMetrics: ReadonlyArray<Metric> = yield* readMetrics(
          `${stateDir}/evidence/run-17`,
        );
        const refusedReports = Arr.filter(refusedMetrics, (line) => line.kind === "report");
        if (
          linkedReports.length !== 1 ||
          linkedReports[0]?.publication !== "linked" ||
          linkedReports[0]?.issue !== `https://${COLLIE}/issues/42` ||
          refusedReports.length !== 1 ||
          refusedReports[0]?.publication !== "refused"
        ) {
          mismatches += 1;
        }

        return {
          runs: RUN_COUNT,
          tasks: ASSIGNED_TASK_COUNT + UNASSIGNED_TASK_COUNT + QUEUED_TASK_COUNT,
          sql_statements: nonProbeStatements + versionProbes,
          non_probe_statements: nonProbeStatements,
          data_version_probes: versionProbes,
          mismatches,
        };
      }).pipe(
        Effect.provide(Layer.mergeAll(baseLayer, Logger.layer([]))),
        Effect.provideService(Statement.CurrentTransformer, counting),
      );
    }),
  ),
);

await runtime.dispose();
console.log(stringifyJson(result));
