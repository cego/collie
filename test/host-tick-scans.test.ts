import { expect, test } from "bun:test";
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
  Option,
  PubSub,
  Schema,
  Stream,
} from "effect";
import { agentsLayer } from "../src/agents";
import { Artefacts, artefactsLayer } from "../src/artefacts";
import { BoardMessage, FrontDoorRpcs } from "../src/board-model";
import type { BoardSnapshot, TaskView, Toasted } from "../src/board-model";
import { catalogueLayer } from "../src/catalogue";
import { CheckProcesses, hostCheckProcesses } from "../src/check-processes";
import { collectingLayer } from "../src/collecting";
import { writeConfigValue } from "../src/config";
import { foundationLayer, registryLayer } from "../src/engine";
import type { RunView } from "../src/engine";
import { readEnv } from "../src/env";
import { foregroundLayer } from "../src/foreground";
import { Herdr } from "../src/herdr";
import { frontDoorHandlers, sharedBoardLayer } from "../src/host";
import { stringifyJson } from "../src/json";
import { readMetrics } from "../src/metrics";
import type { Metric } from "../src/metrics";
import { newsPath, pending, read as readNews } from "../src/news";
import { healParks, recoverParks } from "../src/park-recovery";
import { Projects } from "../src/project";
import { PROPOSALS, Proposals } from "../src/proposals";
import type { ProposalLine } from "../src/proposals";
import { RunModel, runModelLayer } from "../src/run-model";
import { RunRecords, runRecordsLayer } from "../src/run-records";
import { factsOfView } from "../src/runs";
import type { RunFacts } from "../src/runs";
import { schedulesLayer } from "../src/schedules";
import { Host, WorkflowError } from "../src/sdk";
import type { HostApi } from "../src/sdk";
import { boardLookup, sideJobs } from "../src/side-jobs";
import { herdOf } from "../src/steering";
import { Store } from "../src/store";
import { deriveSuggestions } from "../src/suggestions";
import { Tasks } from "../src/task";
import { TaskContext } from "../src/task-context";
import { openDecisionsOn, readinessKeeper, withHandOvers } from "../src/task-hand-over";
import { epochMs } from "../src/time";
import { usageLayer } from "../src/usage";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { serveFakeHc } from "./support/fake-hc";
import { isVersionProbe } from "./support/records";

type DoorRpcs = RpcGroup.Rpcs<typeof FrontDoorRpcs>;

const INSTALLATION = "test-install";
const BASE_AT = "2026-09-14T10:00:00.000Z";
const EXPIRES_AT = "2099-09-14T10:00:00.000Z";
const NOW_MS = epochMs("2026-09-14T10:30:00.000Z");
const COLLIE = "github.com/cego/collie";

const READY_SPEC = `# Test spec

## Objective

Verify batched scans.

## Done when

Budgets hold.

## Tickets

### 01 Batch reads

**Repo:** .
**Domain:** performance

- [ ] SQL stays within budget
`;

const READY_TICKETS = [
  {
    id: "1",
    title: "Batch reads",
    repo: ".",
    blockedBy: [],
    criteria: ["SQL stays within budget"],
    afterMerge: [],
    checks: [],
    text: "**Repo:** .\n**Domain:** performance\n\n- [ ] SQL stays within budget",
  },
] as const;

const decodeBoardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
const unwired = (sent: BoardMessage | { readonly wire: string }) =>
  "wire" in sent ? decodeBoardMessage(sent.wire).pipe(Effect.orDie) : Effect.succeed(sent);

const makeRunView = (
  runId: string,
  taskId: string,
  cwd: string,
  active: boolean,
  parked = false,
) => {
  const park = parked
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
    input: {},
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
    parked: park === undefined ? null : park.summary,
    ...(park !== undefined && { park }),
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

interface RecordedSql {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly probe: boolean;
}

const makeSqlRecorder = () => {
  let active = false;
  const log: Array<RecordedSql> = [];
  const transformer: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      if (active) {
        const [compiled, params] = statement.compile();
        log.push({
          sql: Str.trim(compiled),
          params,
          probe: isVersionProbe(statement),
        });
      }
      return statement;
    });
  return {
    transformer,
    log,
    start: () => {
      log.length = 0;
      active = true;
    },
    stop: () => {
      active = false;
      return log.slice();
    },
  };
};

test("host listing calls listProjects once, skips Proposals.ofManagers, and batches data_version probes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-listing-budget-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      const projectsRoot = `${root}/projects-root`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.makeDirectory(projectsRoot, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/installation`, `${INSTALLATION}\n`);
      yield* writeConfigValue(userDir, "projects.root", projectsRoot);

      const scope = yield* Effect.scope;
      const coreSocket = `${root}/hc.sock`;
      const core = yield* serveFakeHc(coreSocket, `${root}/hc.log`, scope);
      core.adopt([
        {
          address: "mgr-00",
          name: "mgr-00",
          labels: {
            "project-manager": "proj-0",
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
        HC_SOCKET: coreSocket,
      });
      const herdr = new Herdr(env);
      const recorder = makeSqlRecorder();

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

      yield* Effect.gen(function* () {
        const projects = yield* Projects;
        const tasks = yield* Tasks;
        const taskContext = yield* TaskContext;
        const proposals = yield* Proposals;
        const reactivity = yield* Reactivity.Reactivity;

        let listProjectCalls = 0;
        const countedProjects: typeof projects = {
          ...projects,
          list: Effect.suspend(() => {
            listProjectCalls += 1;
            return projects.list;
          }),
        };

        yield* projects.put({
          id: "proj-0",
          name: "project-0",
          created_at: BASE_AT,
          repository: "acme/service-0",
          forge: "gitlab",
        });
        yield* projects.put({
          id: "proj-1",
          name: "project-1",
          created_at: BASE_AT,
          repository: "acme/service-1",
          forge: "gitlab",
        });
        yield* tasks.put({
          id: "task-unassigned",
          workspace: workDir,
          label: "unassigned",
          cwd: workDir,
          created_at: BASE_AT,
        });
        yield* tasks.put({
          id: "task-queued",
          workspace: null,
          label: "queued",
          cwd: workDir,
          created_at: BASE_AT,
          queued_at: BASE_AT,
          project: { installation: INSTALLATION, id: "proj-0" },
        });
        yield* taskContext.append({
          task: "task-queued",
          revision: 1,
          at: BASE_AT,
          actor: "test",
          rationale: null,
          text: READY_SPEC,
          tickets: [...READY_TICKETS],
          source: null,
          digest: "digest-queued",
        });
        yield* proposals.append("test", {
          kind: "proposal",
          id: "p-mgr-0",
          content_hash: "h-mgr-0",
          interpretation: "manager proposal",
          targets: [],
          actions: [{ kind: "task_post", task: "task-queued", text: "Manager" }],
          allowed_now: [],
          created_at: BASE_AT,
          expires_at: EXPIRES_AT,
          intent_versions: {},
          manager: "proj-0",
          by: "manager",
          state: "pending",
        });
        yield* proposals.append("test", {
          kind: "proposal",
          id: "p-esc-0",
          content_hash: "h-esc-0",
          interpretation: "decision needed",
          targets: [],
          actions: [{ kind: "task_post", task: "task-queued", text: "Decision" }],
          allowed_now: [],
          created_at: BASE_AT,
          expires_at: EXPIRES_AT,
          intent_versions: {},
          escalation: { task: "task-queued", revisions: {} },
          by: "chat",
          state: "pending",
        });

        const toasted = yield* PubSub.unbounded<Toasted>();
        const doorLayer = frontDoorHandlers(
          stateDir,
          INSTALLATION,
          {},
          new Map(),
          new Map(),
          "test-stamp",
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

            for (let attempt = 0; attempt < 20; attempt++) {
              const warmed = yield* snapshotOf();
              const found = Option.getOrUndefined(
                Arr.findFirst(warmed.projects ?? [], (one) => one.id === "proj-0"),
              );
              if (found?.manager !== undefined) {
                break;
              }
              yield* Effect.sleep("15 millis");
            }
            yield* reactivity.invalidate([PROPOSALS]);
            yield* snapshotOf();

            listProjectCalls = 0;
            recorder.start();
            yield* reactivity.invalidate([PROPOSALS]);
            const snap = yield* snapshotOf();
            const queries = recorder.stop();

            expect(listProjectCalls).toBe(1);
            expect(
              Arr.filter(queries, (q) => Str.includes("WHERE proposal IN")(q.sql)).length,
            ).toBe(0);
            expect(Arr.filter(queries, (q) => q.probe).length).toBeLessThanOrEqual(2);

            const proj0 = Option.getOrUndefined(
              Arr.findFirst(snap.projects ?? [], (one) => one.id === "proj-0"),
            );
            expect(proj0?.manager?.state).toBe("waiting");
            const queued = Option.getOrUndefined(
              Arr.findFirst(snap.tasks, (one) => one.id === "task-queued"),
            );
            expect(queued?.handOver?.missing).toEqual(["1 open decision on the Task"]);
          }).pipe(Effect.provideService(Projects, countedProjects)),
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(baseLayer, Logger.layer([]))),
        Effect.provideService(Statement.CurrentTransformer, recorder.transformer),
      );
    }),
  ));

test("openDecisionsOn matches indexed lookup across escalations, task_start, run targets, and asking", () => {
  const proposals: ReadonlyArray<ProposalLine> = [
    {
      kind: "proposal",
      id: "p-hand",
      content_hash: "h1",
      interpretation: "hand over",
      targets: [],
      actions: [{ kind: "task_start", task: "t1", revision: 1 }],
      allowed_now: [],
      created_at: BASE_AT,
      expires_at: EXPIRES_AT,
      intent_versions: {},
      escalation: { task: "t1", revisions: {} },
      by: "chat",
      state: "pending",
    },
    {
      kind: "proposal",
      id: "p-esc",
      content_hash: "h2",
      interpretation: "decision",
      targets: [],
      actions: [{ kind: "task_post", task: "t1", text: "decide" }],
      allowed_now: [],
      created_at: BASE_AT,
      expires_at: EXPIRES_AT,
      intent_versions: {},
      escalation: { task: "t1", revisions: {} },
      by: "chat",
      state: "pending",
    },
    {
      kind: "proposal",
      id: "p-run",
      content_hash: "h3",
      interpretation: "steer",
      targets: [{ run: "r1" }, { run: "r1" }, { run: "r2" }],
      actions: [{ kind: "task_post", task: "t1", text: "steer" }],
      allowed_now: [],
      created_at: BASE_AT,
      expires_at: EXPIRES_AT,
      intent_versions: {},
      by: "chat",
      state: "pending",
    },
    {
      kind: "proposal",
      id: "p-answered",
      content_hash: "h4",
      interpretation: "done",
      targets: [{ run: "r1" }],
      actions: [{ kind: "task_post", task: "t1", text: "done" }],
      allowed_now: [],
      created_at: BASE_AT,
      expires_at: EXPIRES_AT,
      intent_versions: {},
      by: "chat",
      state: "pending",
    },
    {
      kind: "confirmed",
      id: "p-answered",
      at: BASE_AT,
      by: "human:test",
    },
  ];
  expect(
    openDecisionsOn(
      proposals,
      "t1",
      [
        { id: "r1", asking: [{ name: "q1", prompt: "?", options: [] }] },
        { id: "r2", asking: [] },
      ],
      NOW_MS,
    ),
  ).toBe(3);
  expect(openDecisionsOn(proposals, "t1", [], NOW_MS)).toBe(1);
  expect(openDecisionsOn(proposals, "t-other", [], NOW_MS)).toBe(0);
});

test("sideJobs batches replies, drift, dispositions, and seen reads with warm zero-SQL held ticks", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-news-budget-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/installation`, `${INSTALLATION}\n`);
      yield* writeConfigValue(userDir, "proactive", true);

      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        HC_SOCKET: `${root}/none.sock`,
      });
      const herdr = new Herdr(env);
      const recorder = makeSqlRecorder();

      const baseLayer = foundationLayer({
        dir: stateDir,
        userDir,
        placing: { herdr, env },
      }).pipe(
        Layer.provideMerge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({
              ...env.raw,
              COLLIE_TEST_FAST_SQLITE: "true",
              COLLIE_HOST_MERGES_EVERY: "1 hour",
            }),
            { asPrimary: true },
          ),
        ),
        Layer.provideMerge(runModelLayer(stateDir, INSTALLATION)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runRecords = yield* RunRecords;
        const model = yield* RunModel;
        const baseArtefacts = yield* Artefacts;

        const allFacts: Array<RunFacts> = [];
        const activeIds: Array<string> = [];
        const allIds: Array<string> = [];
        const expectedKeys: Array<string> = [];

        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 24; i++) {
              const active = i < 12;
              const runId = `run-${i < 10 ? `0${i}` : `${i}`}`;
              allIds.push(runId);
              if (active) {
                activeIds.push(runId);
              }
              allFacts.push(
                factsOfView(stateDir, makeRunView(runId, `task-${i}`, workDir, active)),
              );

              if (i === 0 || i === 1) {
                yield* runRecords.append(runId, "steering/drift.jsonl", [
                  stringifyJson({
                    id: `d-${runId}`,
                    at: BASE_AT,
                    run: runId,
                    intent_version: 1,
                    constraint: `rule-${i}`,
                    kind: "rule",
                    severity: "block",
                    evidence: [],
                    evidence_truncated: false,
                    resolution: "escalated",
                  }),
                ]);
                expectedKeys.push(`${runId}:drift:rule-${i}`);
              }

              if (i === 2 || i === 3 || i === 12) {
                const mr = "https://github.com/acme/app/pull/9";
                const comment = `${mr}#issuecomment-${i}`;
                yield* runRecords.append(runId, "replies.jsonl", [
                  stringifyJson({
                    at: BASE_AT,
                    mr,
                    comment,
                    kind: "disputed",
                    body: `Disputed ${i}`,
                  }),
                ]);
                expectedKeys.push(`${runId}:disputed:${comment}`);
              }

              if (!active) {
                const offset = i - 12;
                if (offset < 6) {
                  yield* runRecords.append(runId, "steering/disposition.jsonl", [
                    stringifyJson({
                      at: BASE_AT,
                      by: "human",
                      kind: "merged",
                      ref: `mr-${i}`,
                      note: "done",
                    }),
                  ]);
                } else if (offset < 9) {
                  yield* runRecords.append(runId, "steering/seen.jsonl", [
                    stringifyJson({ at: BASE_AT, by: "human" }),
                  ]);
                } else {
                  expectedKeys.push(`${runId}:ended:succeeded`);
                }
              }
            }
          }),
        );

        const newsViews = Arr.map(allFacts, (run, i) => makeNewsView(`task-${i}`, run.id));
        const lookup = boardLookup(allFacts);
        const emptyRuns: ReadonlyArray<RunFacts> = [];
        const emptyViews: ReadonlyArray<TaskView> = [];

        const runNewsRounds = (rounds: number) =>
          Effect.gen(function* () {
            const done = yield* Deferred.make<void>();
            let seen = 0;
            const boards = [
              ...Arr.makeBy(rounds, () => ({
                runs: allFacts,
                views: newsViews,
                ...lookup,
              })),
              { runs: emptyRuns, views: emptyViews, ...boardLookup([]) },
            ];
            const newsArtefacts: typeof baseArtefacts = {
              ...baseArtefacts,
              pass: () =>
                Effect.sync(() => {
                  seen += 1;
                  if (seen > rounds) {
                    Deferred.doneUnsafe(done, Exit.void);
                  }
                }),
            };
            const fiber = yield* Effect.forkChild(
              sideJobs({
                env,
                herdr,
                board: Effect.succeed({ runs: emptyRuns, views: emptyViews }),
                boards: Stream.fromIterable(boards),
                rows: Effect.succeed({ runs: emptyRuns, views: emptyViews }),
                panels: new Map(),
                record: () => Effect.void,
                stop: () => Effect.void,
                watches: NO_WATCHES,
                requested: NO_REQUESTS,
                intake: {
                  me: { installation: INSTALLATION, host: "test" },
                  peers: Effect.succeed([]),
                  ask: () => Effect.die("no peers"),
                },
                asking: Effect.succeed(new Set<string>()),
                sweepers: Effect.succeed([]),
              }).pipe(Effect.provideService(Artefacts, newsArtefacts)),
            );
            yield* Deferred.await(done);
            yield* Fiber.interrupt(fiber);
          });

        model.hold(new Set(activeIds));
        yield* runNewsRounds(1);

        recorder.start();
        yield* runNewsRounds(1);
        const halfHeldQueries = recorder.stop();

        const perRunLineSelects = Arr.filter(
          halfHeldQueries,
          (q) => Str.includes("FROM collie_run_lines")(q.sql) && Str.includes("run = ?")(q.sql),
        );
        expect(perRunLineSelects.length).toBe(0);

        const seenSelects = Arr.filter(
          halfHeldQueries,
          (q) =>
            Str.includes("FROM collie_run_lines")(q.sql) &&
            q.params.includes("steering/seen.jsonl"),
        );
        expect(seenSelects.length).toBe(1);
        expect(seenSelects[0]!.params.length).toBe(1 + 6);

        const probes = Arr.filter(halfHeldQueries, (q) => q.probe);
        expect(probes.length).toBeLessThanOrEqual(3);

        model.hold(new Set(allIds));
        yield* runNewsRounds(1);
        recorder.start();
        yield* runNewsRounds(1);
        const warmHeldQueries = recorder.stop();
        const warmLineSelects = Arr.filter(warmHeldQueries, (q) =>
          Str.includes("FROM collie_run_lines")(q.sql),
        );
        expect(warmLineSelects.length).toBe(0);

        const herdKey = yield* herdOf(env.raw.HC_SOCKET ?? null);
        const newsLines = yield* readNews(yield* newsPath(stateDir, herdKey));
        const pendingKeys = Arr.sort(
          Arr.map(pending(newsLines, "flock@test", 100).items, (item) => item.key),
          Order.String,
        );
        expect(pendingKeys).toEqual(Arr.sort(expectedKeys, Order.String));
      }).pipe(
        Effect.provide(Layer.mergeAll(baseLayer, Logger.layer([]))),
        Effect.provideService(Statement.CurrentTransformer, recorder.transformer),
      );
    }),
  ));

test("recoverParks batches metrics reads and data_version probes with identical resume behavior", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-recover-budget-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/installation`, `${INSTALLATION}\n`);

      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        HC_SOCKET: `${root}/none.sock`,
      });
      const herdr = new Herdr(env);
      const recorder = makeSqlRecorder();

      const baseLayer = foundationLayer({
        dir: stateDir,
        userDir,
        placing: { herdr, env },
      }).pipe(
        Layer.provideMerge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({
              ...env.raw,
              COLLIE_TEST_FAST_SQLITE: "true",
              COLLIE_RECOVERY_EVERY: "1 millis",
            }),
            { asPrimary: true },
          ),
        ),
        Layer.provideMerge(runModelLayer(stateDir, INSTALLATION)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runRecords = yield* RunRecords;
        const model = yield* RunModel;

        const views: Array<RunView> = [];
        const heldIds: Array<string> = [];
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 16; i++) {
              const runId = `run-${i < 10 ? `0${i}` : `${i}`}`;
              if (i < 8) {
                heldIds.push(runId);
              }
              views.push(makeRunView(runId, `task-${i}`, workDir, true, i >= 2 && i < 6));
              const lines = [
                stringifyJson({
                  at: BASE_AT,
                  kind: "verification",
                  subject: "test",
                  value: 1,
                  note: "ok",
                }),
              ];
              if (i === 0) {
                lines.push(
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
              yield* runRecords.append(runId, "evidence/metrics.jsonl", lines);
            }
          }),
        );

        model.hold(new Set(heldIds));

        const done = yield* Deferred.make<void>();
        let round = 0;
        const resumed: Array<string> = [];
        recorder.start();
        const fiber = yield* Effect.forkChild(
          recoverParks({
            env,
            herdr,
            views: Effect.suspend(() => {
              if (round < 3) {
                round += 1;
                return Effect.succeed(views);
              }
              return Deferred.succeed(done, undefined).pipe(Effect.andThen(Effect.never));
            }),
            reconnects: Effect.succeed(0),
            panels: new Map(),
            resume: (view) =>
              Effect.sync(() => {
                resumed.push(view.runId);
                return { applied: true };
              }),
          }),
        );
        yield* Deferred.await(done);
        yield* Fiber.interrupt(fiber);
        const queries = recorder.stop();

        expect(resumed).toEqual(["run-00"]);
        const perRunSelects = Arr.filter(
          queries,
          (q) =>
            Str.includes("FROM collie_run_lines")(q.sql) &&
            Str.includes("run = ?")(q.sql) &&
            !Str.includes("max(seq)")(q.sql),
        );
        expect(perRunSelects.length).toBe(0);
        const probes = Arr.filter(queries, (q) => q.probe);
        expect(probes.length).toBeLessThanOrEqual(6);
      }).pipe(
        Effect.provide(Layer.mergeAll(baseLayer, Logger.layer([]))),
        Effect.provideService(Statement.CurrentTransformer, recorder.transformer),
      );
    }),
  ));

test("healParks batches judging reads, prunes departed runs from healLines, and reporting reuses loaded metrics", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-heal-budget-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/installation`, `${INSTALLATION}\n`);

      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        HC_SOCKET: `${root}/none.sock`,
      });
      const herdr = new Herdr(env);
      const recorder = makeSqlRecorder();

      const baseLayer = foundationLayer({
        dir: stateDir,
        userDir,
        placing: { herdr, env },
      }).pipe(
        Layer.provideMerge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({
              ...env.raw,
              COLLIE_TEST_FAST_SQLITE: "true",
              COLLIE_RECOVERY_EVERY: "1 millis",
            }),
            { asPrimary: true },
          ),
        ),
        Layer.provideMerge(runModelLayer(stateDir, INSTALLATION)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runRecords = yield* RunRecords;
        const model = yield* RunModel;
        const baseHost = yield* Host;

        const views: Array<RunView> = [];
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 8; i++) {
              const runId = `run-${i}`;
              views.push(makeRunView(runId, `task-${i}`, workDir, true));
              const lines = [
                stringifyJson({
                  at: BASE_AT,
                  kind: "verification",
                  subject: "test",
                  value: 1,
                  note: "ok",
                }),
              ];
              if (i === 0 || i === 1 || i === 7) {
                lines.push(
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
                      key: `defect-${i}`,
                      root_cause: "Root cause",
                      fix: "Fix",
                      regression: "Regression",
                    },
                  }),
                );
              }
              yield* runRecords.append(runId, "evidence/metrics.jsonl", lines);
            }
          }),
        );

        model.hold(new Set(["run-0", "run-1", "run-2", "run-3"]));

        const reportedForHeals: Array<string> = [];
        const host: HostApi = {
          ...baseHost,
          issues: (healId, _which, on) =>
            Effect.sync(() => {
              reportedForHeals.push(healId);
              if (on === "collie") {
                return [
                  {
                    number: 42,
                    title: "Known defect",
                    body: "Body\n\n<!-- collie-finding: defect-0 -->",
                    url: `https://${COLLIE}/issues/42`,
                    state: "open",
                    labels: [],
                    updatedAt: BASE_AT,
                  },
                ];
              }
              return [];
            }),
          fileIssue: () => Effect.fail(new WorkflowError({ reason: "403 refused in test" })),
          commentIssue: () => Effect.fail(new WorkflowError({ reason: "403 refused in test" })),
        };

        const judgingDone = yield* Deferred.make<void>();
        const reportedAfterPrune = yield* Deferred.make<void>();
        let judgingRound = 0;
        let pruned = false;
        let retriesAfterPrune = 0;
        const reportedAfterPruneHeals: Array<string> = [];

        const observedHost: HostApi = {
          ...host,
          issues: (healId, which, on) =>
            Effect.suspend(() => {
              if (pruned) {
                reportedAfterPruneHeals.push(healId);
                if (healId === "heal-run-1") {
                  retriesAfterPrune += 1;
                  if (retriesAfterPrune >= 2) {
                    Deferred.doneUnsafe(reportedAfterPrune, Exit.void);
                  }
                }
              }
              return host.issues(healId, which, on);
            }),
        };

        recorder.start();
        const fiber = yield* Effect.forkChild(
          healParks({
            env,
            herdr,
            views: Effect.suspend(() => {
              judgingRound += 1;
              if (judgingRound === 1) {
                return Effect.succeed(views);
              }
              if (judgingRound === 2) {
                return Effect.succeed(views.slice(0, 7));
              }
              pruned = true;
              return Deferred.succeed(judgingDone, undefined).pipe(Effect.andThen(Effect.never));
            }),
            start: () => Effect.die("no heal start expected"),
            notify: () => Effect.void,
            host: observedHost,
          }),
        );

        yield* Deferred.await(judgingDone);
        const judgingQueries = recorder.stop();

        const perRunJudging = Arr.filter(
          judgingQueries,
          (q) =>
            Str.includes("FROM collie_run_lines")(q.sql) &&
            Str.includes("run = ?")(q.sql) &&
            !Str.includes("max(seq)")(q.sql),
        );
        expect(perRunJudging.length).toBe(0);
        expect(Arr.filter(judgingQueries, (q) => q.probe).length).toBeLessThanOrEqual(4);

        recorder.start();
        yield* Deferred.await(reportedAfterPrune);
        yield* Fiber.interrupt(fiber);
        const reportingQueries = recorder.stop();

        expect(reportedAfterPruneHeals).toContain("heal-run-1");
        expect(reportedAfterPruneHeals).not.toContain("heal-run-7");

        const reportingLineSelects = Arr.filter(
          reportingQueries,
          (q) => Str.includes("FROM collie_run_lines")(q.sql) && !Str.includes("max(seq)")(q.sql),
        );
        expect(reportingLineSelects.length).toBe(0);

        const linkedMetrics: ReadonlyArray<Metric> = yield* readMetrics(
          `${stateDir}/evidence/run-0`,
        );
        const linkedReports = Arr.filter(linkedMetrics, (line) => line.kind === "report");
        expect(linkedReports.length).toBe(1);
        expect(linkedReports[0]?.publication).toBe("linked");

        const refusedMetrics: ReadonlyArray<Metric> = yield* readMetrics(
          `${stateDir}/evidence/run-1`,
        );
        const refusedReports = Arr.filter(refusedMetrics, (line) => line.kind === "report");
        expect(refusedReports.length).toBe(1);
        expect(refusedReports[0]?.publication).toBe("refused");
      }).pipe(
        Effect.provide(Layer.mergeAll(baseLayer, Logger.layer([]))),
        Effect.provideService(Statement.CurrentTransformer, recorder.transformer),
      );
    }),
  ));

test("withHandOvers matches expected readiness across multiple queued tasks", () =>
  runEffect(
    Effect.gen(function* () {
      const kept = readinessKeeper();
      const views = [
        { id: "t1", runs: [], queued: true as const, contextSeq: 1 },
        { id: "t2", runs: ["r1"], queued: true as const, contextSeq: 1 },
      ];
      const proposals: ReadonlyArray<ProposalLine> = [
        {
          kind: "proposal",
          id: "p1",
          content_hash: "h1",
          interpretation: "decision",
          targets: [],
          actions: [{ kind: "task_post", task: "t1", text: "yes" }],
          allowed_now: [],
          created_at: BASE_AT,
          expires_at: EXPIRES_AT,
          intent_versions: {},
          escalation: { task: "t1", revisions: {} },
          by: "chat",
          state: "pending",
        },
        {
          kind: "proposal",
          id: "p2",
          content_hash: "h2",
          interpretation: "steer",
          targets: [{ run: "r1" }],
          actions: [{ kind: "task_post", task: "t2", text: "steer" }],
          allowed_now: [],
          created_at: BASE_AT,
          expires_at: EXPIRES_AT,
          intent_versions: {},
          by: "chat",
          state: "pending",
        },
      ];
      const handed = yield* withHandOvers({
        stateDir: "/tmp/state",
        views,
        run: (id) =>
          id === "r1"
            ? {
                id: "r1",
                asking: [],
                settled: { inputs: {}, strategies: {}, sources: {} },
              }
            : undefined,
        proposals,
        now: NOW_MS,
        kept,
        readinessOf: (ids) =>
          Effect.succeed(
            new Map(
              Arr.map(ids, (id) => [
                id,
                {
                  spec: {
                    task: id,
                    revision: 1,
                    at: BASE_AT,
                    actor: "user",
                    rationale: null,
                    text: READY_TICKETS[0].text,
                    tickets: [...READY_TICKETS],
                    source: null,
                    digest: "d1",
                  },
                  challenges: 0,
                },
              ]),
            ),
          ),
      });
      expect(handed[0]?.handOver?.missing).toEqual(["1 open decision on the Task"]);
      expect(handed[1]?.handOver?.missing).toEqual(["1 open decision on the Task"]);
    }),
  ));

test("deriveSuggestions indexes Run checkouts per Task under projects root and respects loadedProjects", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-suggest-budget-" });
      const stateDir = `${root}/state`;
      const userDir = `${root}/user`;
      const workDir = `${root}/work`;
      const projectsRoot = `${root}/projects-root`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.makeDirectory(projectsRoot, { recursive: true });
      yield* writeConfigValue(userDir, "projects.root", projectsRoot);

      const makeRepo = (dir: string, origin: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* exec(["git", "init", "-q"], { cwd: dir });
          yield* exec(["git", "remote", "add", "origin", origin], { cwd: dir });
          return dir;
        });

      const repoAlpha = yield* makeRepo(
        `${projectsRoot}/acme/alpha`,
        "https://github.com/acme/alpha.git",
      );
      const repoBeta = yield* makeRepo(
        `${projectsRoot}/acme/beta`,
        "https://github.com/acme/beta.git",
      );
      const repoNamed = yield* makeRepo(
        `${projectsRoot}/acme/named`,
        "https://github.com/acme/named.git",
      );

      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        COLLIE_USER_DIR: userDir,
        COLLIE_CWD: workDir,
        HC_SOCKET: `${root}/none.sock`,
      });
      const herdr = new Herdr(env);
      const baseLayer = foundationLayer({
        dir: stateDir,
        userDir,
        placing: { herdr, env },
      }).pipe(
        Layer.provideMerge(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({ ...env.raw, COLLIE_TEST_FAST_SQLITE: "true" }),
            { asPrimary: true },
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const tasks = yield* Tasks;
        const store = yield* Store;
        const placeRun = (run: string, task: string, cwd: string) =>
          Effect.gen(function* () {
            yield* store.admit({
              request: `req-${run}`,
              run,
              workflow: "implement",
              project: cwd,
              input: {},
              provenance: { origin: "cli" },
              options: {},
              generation: "implement@1",
              execution: `exec-${run}`,
              task,
              parent: null,
            });
            yield* store.place(run, {
              checkout: stringifyJson({ cwd, branch: null, workspace: null, worktree: null }),
              task,
            });
          });

        yield* tasks.put({
          id: "t-a",
          workspace: workDir,
          label: "a",
          cwd: workDir,
          created_at: BASE_AT,
        });
        yield* tasks.put({
          id: "t-b",
          workspace: repoAlpha,
          label: "b",
          cwd: repoAlpha,
          created_at: BASE_AT,
        });
        yield* tasks.put({
          id: "t-c",
          workspace: workDir,
          label: "c",
          cwd: workDir,
          created_at: BASE_AT,
        });
        yield* placeRun("run-a", "t-a", repoAlpha);
        yield* placeRun("run-b", "t-b", repoBeta);
        yield* placeRun("run-c", "t-c", repoNamed);

        const loadedProjects = [
          {
            id: "proj-named",
            name: "Named",
            created_at: BASE_AT,
            repository: "github.com/acme/named",
            forge: "github" as const,
          },
        ];

        const withLoaded = yield* deriveSuggestions(env, ["t-a", "t-b", "t-c"], loadedProjects);
        expect(Arr.map(withLoaded, (one) => one.suggestion)).toEqual([
          {
            key: "repo:github.com/acme/alpha",
            name: "Alpha",
            repository: "github.com/acme/alpha",
            forge: "github",
            tasks: ["t-a"],
          },
        ]);

        const withoutLoaded = yield* deriveSuggestions(env, ["t-a", "t-b", "t-c"]);
        expect(Arr.map(withoutLoaded, (one) => one.suggestion)).toEqual([
          {
            key: "repo:github.com/acme/alpha",
            name: "Alpha",
            repository: "github.com/acme/alpha",
            forge: "github",
            tasks: ["t-a"],
          },
          {
            key: "repo:github.com/acme/named",
            name: "Named",
            repository: "github.com/acme/named",
            forge: "github",
            tasks: ["t-c"],
          },
        ]);
      }).pipe(Effect.provide(baseLayer));
    }),
  ));
