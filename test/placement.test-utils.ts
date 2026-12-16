import { Herdr, HerdrError } from "../src/herdr";
import { finishedOnRecord } from "../src/cards";
import { epochMs } from "../src/time";
import { recordsAt } from "./support/records";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import { pipe as pipe_ } from "effect/Function";
import { afterEach, beforeEach, expect } from "bun:test";
import type { PlatformServices } from "../src/platform";
import {
  Clock,
  ConfigProvider,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Result,
  Schema,
  flow,
} from "effect";
import { ConnectionDeadline } from "../src/connections";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { Rig } from "./support/recorder";
import { exec } from "./support/command";
import { FakeBin } from "./support/bin";
import { FORGE_HOST, forgeOnPath, serveForges, storedAnswers } from "./support/forge";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { Registry, evidenceDir, foundationLayer, registryLayer, runDir } from "../src/engine";
import type { Generation, HostServices } from "../src/engine";
import { Store, migrate } from "../src/store";
import { RunRecords } from "../src/run-records";
import { readLaunches, recordLaunch } from "../src/launches";
import { sweep, worktreesSweeper } from "../src/cleanup";
import { CardRows } from "../src/card-rows";
import { listTasks } from "../src/task";
import { factsOfView } from "../src/runs";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import { SqlClient } from "effect/sql";
import { approvedIn } from "../src/verify-spec";
import { Tasks, readTask, removeTask, withTaskLock, writeTask } from "../src/task";
import type { TaskRecord } from "../src/task";
import type { MrState } from "../src/board-model";
import { HELLE_URL } from "../src/helle-url";
import type { Call } from "./support/recorder";
import { shardedTest } from "./support/sharded";

export const SHARES = 3;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const asJson = flow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
    Result.getOrThrow,
  );

  const ROOT = new URL("../", import.meta.url).pathname;
  const shipped = (name: string) => `${ROOT}workflows/${name}.workflow.ts`;
  const LOGIN = "mk";

  let rig: Rig;

  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        helleUrl = HELLE_URL;
        coreGone = false;
        yield* rig.startCore();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(rig.projectDir, { recursive: true });
        yield* installFakeSkills(rig.root);
        yield* gitRepo(rig.projectDir);
      }),
    ),
  );

  afterEach(() => runEffect(rig.close()));

  const gitRepo = Effect.fn("test.gitRepo")(function* (at: string) {
    const git = (...args: Array<string>) =>
      exec(["git", ...args], {
        cwd: at,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: rig.root,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      }).pipe(
        Effect.flatMap((done) =>
          done.exitCode === 0
            ? Effect.void
            : Effect.die(new Error(`git ${Arr.join(args, " ")}: ${done.stderr}`)),
        ),
      );
    yield* git("init", "--quiet", "-b", "master");
    yield* git("commit", "--quiet", "--allow-empty", "-m", "init");
    yield* git("remote", "add", "upstream", "git@gitlab.example.com:group/app.git");
  });

  let helleUrl = HELLE_URL;
  let coreGone = false;
  const env = () => {
    const given = {
      COLLIE_ROOT: ROOT,
      GITLAB_USER_LOGIN: LOGIN,
      GITLAB_HOST: FORGE_HOST.gitlab,
      COLLIE_HELLE_URL: helleUrl,
    };
    return rig.pluginEnv(coreGone ? { ...given, HC_SOCKET: `${rig.root}/gone.sock` } : given);
  };
  const dir = () => env().stateDir;

  const hostOf: () => AgentHost = () => ({
    dir: dir(),
    env: env(),
    herdr: new Herdr(env()),
    harness: "claude",
    model: "opus",
    permissions: "auto",
    compactAtTokens: 0,
    pollMs: 20,
    collectMs: 60_000,
  });

  const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
    runLive(fastForward(effect));

  const lockedFor: Array<string> = [];
  const lockingWatched = Layer.effect(Tasks)(
    Effect.gen(function* () {
      const tasks = yield* Tasks;
      const watched: typeof tasks = {
        ...tasks,
        locked: (id, effect) =>
          Effect.andThen(
            Effect.sync(() => lockedFor.push(id)),
            tasks.locked(id, effect),
          ),
      };
      return watched;
    }),
  );

  const storeReads: Array<string> = [];
  const readsWatched = Layer.effect(Store)(
    Effect.gen(function* () {
      const store = yield* Store;
      const read =
        (seam: string) =>
        <R extends { readonly run: string }, E>(rows: Effect.Effect<ReadonlyArray<R>, E>) =>
          Effect.tap(rows, (found) =>
            Effect.sync(() => storeReads.push(...Arr.map(found, (row) => `${seam}:${row.run}`))),
          );
      const watched: typeof store = {
        ...store,
        runs: read("every")(store.runs),
        onBranch: (branches) => read("branch")(store.onBranch(branches)),
        onMergeRequest: (mr) => read("mr")(store.onMergeRequest(mr)),
      };
      return watched;
    }),
  );

  const hosted = <A, E>(
    run: Effect.Effect<
      A,
      E,
      Registry | Store | HostServices | MessageStorage.MessageStorage | SqlClient.SqlClient
    >,
    agents: Partial<AgentHost> = {},
  ) =>
    run.pipe(
      Effect.provide(
        registryLayer(dir(), {
          placing: {
            herdr: new Herdr(env()),
            env: env(),
          },
          userDir: rig.userDir,
        }).pipe(
          Layer.provideMerge(lockingWatched),
          Layer.provideMerge(readsWatched),
          Layer.provideMerge(
            agentsLayer({
              ...hostOf(),
              ...agents,
            }),
          ),
          Layer.provideMerge(
            foundationLayer({
              dir: dir(),
              userDir: rig.userDir,
              placing: {
                herdr: new Herdr(env()),
                env: env(),
              },
            }),
          ),
        ),
      ),
      Effect.scoped,
      Effect.orDie,
    );

  const worktreeOf = (branch: string) => `${rig.root}/.collie/worktrees/project/${LOGIN}/${branch}`;

  const aTask = Effect.gen(function* () {
    const task: TaskRecord = {
      id: "task-1",
      workspace: null,
      label: "Project | Picker",
      cwd: rig.projectDir,
      created_at: "2026-09-23T00:00:00.000Z",
    };
    yield* writeTask(task);
    return task;
  });

  const approvedByOperator = FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(
        `${rig.userDir}/verify.json`,
        '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
      ),
    ),
    Effect.orDie,
  );

  const launchedIn = (calls: ReadonlyArray<Call>) =>
    Arr.map(
      Arr.filter(calls, (call) => call.cmd === "terminal.run"),
      (call) => call.params?.cwd,
    );

  const loaded = (registry: typeof Registry.Service, names: ReadonlyArray<string>) =>
    Effect.forEach(names, (name) => registry.load(name));

  const finished = (runId: string) =>
    Registry.pipe(
      Effect.flatMap((registry) =>
        until(
          () => registry.status(runId),
          (status) => isOver(status.status),
        ).pipe(Effect.andThen(registry.view(runId))),
      ),
    );

  const isOver = (status: string) => status === "complete" || status === "failed";

  test("registration copies and imports a module once per generation", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = `${rig.root}/module`;
        const file = `${at}/cost.workflow.ts`;
        const imports = `${rig.root}/imports.log`;
        yield* fs.makeDirectory(at);
        yield* fs.writeFileString(`${rig.root}/helper.ts`, 'export const title = "Before";');
        yield* fs.writeFileString(
          file,
          `
  import { defineWorkflow } from "collie";
  import { Effect } from "effect";
  import { title } from "../helper";
  import { appendFileSync } from "node:fs";
  appendFileSync(${asJson(imports)}, "loaded\\n");
  export default defineWorkflow({ id: "cost", title, run: () => Effect.void });
  `,
        );
        const copies: Array<string> = [];
        const reads: Array<string> = [];
        const listings: Array<string> = [];
        const counted: FileSystem.FileSystem = {
          ...fs,
          copy: (from, to, options) =>
            Effect.sync(() => copies.push(from)).pipe(Effect.andThen(fs.copy(from, to, options))),
          readFileString: (file, encoding) =>
            Effect.sync(() => reads.push(file)).pipe(
              Effect.andThen(fs.readFileString(file, encoding)),
            ),
          readDirectory: (dir, options) =>
            Effect.sync(() => listings.push(dir)).pipe(
              Effect.andThen(fs.readDirectory(dir, options)),
            ),
        };
        yield* Effect.gen(function* () {
          const registry = yield* Registry;
          const first = yield* registry
            .load(file)
            .pipe(Effect.provideService(FileSystem.FileSystem, counted));
          expect(first.name).toBe("cost@1");
          expect(yield* fs.readFileString(imports)).toBe("loaded\n");
          expect(copies).toHaveLength(1);
          expect(Arr.filter(listings, (dir) => dir === at)).toHaveLength(1);
          expect(Arr.filter(listings, (dir) => dir === file)).toHaveLength(0);
          expect(Arr.filter(reads, (one) => one === file)).toHaveLength(1);
          expect(Arr.filter(reads, (one) => one === `${rig.root}/helper.ts`)).toHaveLength(1);
          copies.length = 0;
          reads.length = 0;
          listings.length = 0;
          const second = yield* registry
            .load(file)
            .pipe(Effect.provideService(FileSystem.FileSystem, counted));
          expect(second.name).toBe("cost@2");
          expect(yield* fs.readFileString(imports)).toBe("loaded\nloaded\n");
          expect(copies).toHaveLength(1);
          expect(Arr.filter(listings, (dir) => dir === at)).toHaveLength(1);
          expect(Arr.filter(listings, (dir) => dir === file)).toHaveLength(0);
          expect(Arr.filter(reads, (one) => one === file)).toHaveLength(1);
          expect(Arr.filter(reads, (one) => one === `${rig.root}/helper.ts`)).toHaveLength(1);
        }).pipe(hosted);
        yield* fs.writeFileString(`${rig.root}/helper.ts`, 'export const title = "After";');
        const recovered = yield* Registry.pipe(
          Effect.flatMap((registry) => registry.newest("cost")),
          hosted,
        );
        expect(recovered.name).toBe("cost@2");
        expect(recovered.title).toBe("After");
      }),
    ));

  const start = (
    generation: Generation,
    ask: {
      readonly request: string;
      readonly project?: string;
      readonly text?: Readonly<Record<string, string>>;
      readonly options?: Readonly<Record<string, string>>;
      readonly task?: string;
      readonly taskLabel?: string;
    },
  ) =>
    Registry.pipe(
      Effect.flatMap((registry) =>
        registry.start({
          generation,
          request: ask.request,
          project: ask.project ?? rig.projectDir,
          input: {},
          text: ask.text ?? {},
          options: ask.options,
          task: ask.task ?? null,
          taskLabel: ask.taskLabel,
        }),
      ),
      Effect.result,
    );

  const asPlacing = flow(
    Schema.encodeResult(
      Schema.fromJsonString(
        Schema.Struct({
          from: Schema.String,
          taskLabel: Schema.String,
          workspace: Schema.optionalKey(Schema.NullOr(Schema.String)),
          checkout: Schema.optionalKey(Schema.Null),
        }),
      ),
    ),
    Result.getOrThrow,
  );

  const claimCut = (
    receipt: { readonly workspace?: string | null; readonly checkout?: null } = {},
    workflow = "builds",
  ) =>
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const [claimed] = yield* loaded(registry, [`${fixtures}/${workflow}.workflow.ts`]);
        const store = yield* Store;
        const payload = { runId: "run-cut", input: { work: "Add a picker" } };
        yield* store.admit({
          request: "r1",
          run: "run-cut",
          workflow,
          project: rig.projectDir,
          input: payload.input,
          provenance: { work: "given" },
          options: {},
          placing: asPlacing({ from: rig.projectDir, taskLabel: "Project | P", ...receipt }),
          generation: claimed!.name,
          execution: yield* claimed!.registration.workflow.executionId(payload),
          task: null,
          parent: null,
        });
        return (yield* store.run("run-cut"))?.checkout ?? null;
      }),
    );

  const refusedWith = (result: Result.Result<unknown, { readonly reason: string }>) =>
    Result.isFailure(result) ? result.failure.reason : "";

  test("a chained build is the same Task, on a worktree of its own", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains] = yield* loaded(registry, [
              `${fixtures}/chains.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
            ]);
            const started = yield* start(chains!, { request: "r1", task: task.id });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const parent = yield* finished(started.success.runId);
            const child = yield* registry.view(`${started.success.runId}.build`);
            return { parent, child };
          }),
        );

        const worktree = worktreeOf("add-a-picker");
        expect(views.parent?.status.status).toBe("complete");
        expect(views.parent).toMatchObject({
          task: "task-1",
          cwd: rig.projectDir,
          workspace: null,
        });
        expect(views.child).toMatchObject({
          task: "task-1",
          cwd: worktree,
          branch: `${LOGIN}/add-a-picker`,
          workspace: null,
        });
        expect(views.child?.options).toEqual({ task: "add-a-picker" });
        expect(yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(worktree)))).toBe(
          true,
        );
        expect(launchedIn(yield* rig.calls())).toEqual([rig.projectDir, worktree]);
        expect(yield* listTasks).toHaveLength(1);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a child that is work of its own is a Task of its own, on its checkout", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [spins] = yield* loaded(registry, [
              `${fixtures}/spins-off.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
            ]);
            const started = yield* start(spins!, { request: "r1", task: task.id });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const parent = yield* finished(started.success.runId);
            const child = yield* registry.view(`${started.success.runId}.build`);
            return { parent, child };
          }),
        );

        const worktree = worktreeOf("add-a-picker");
        expect(views.parent).toMatchObject({ task: "task-1", status: { status: "complete" } });
        expect(views.child).toMatchObject({ cwd: worktree, parent: views.parent?.runId });
        expect(views.child?.task).not.toBe("task-1");
        const own = yield* readTask(views.child?.task ?? "");
        expect(own?.cwd).toBe(worktree);
        expect(own?.label).toBe("Project | Add a picker");
        const launched = Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.run");
        expect(Arr.map(launched, (call) => [call.params?.cwd, call.params?.labels])).toEqual([
          [rig.projectDir, expect.objectContaining({ task: "task-1" })],
          [worktree, expect.objectContaining({ task: own?.id })],
        ]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a child that is work of its own joins the open Task working its target branch", () =>
    runEffect(
      Effect.gen(function* () {
        const parentTask = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds, spins] = yield* loaded(registry, [
              `${fixtures}/builds.workflow.ts`,
              `${fixtures}/spins-off.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
            ]);
            const built = yield* start(builds!, {
              request: "build",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (built._tag === "Failure") {
              return yield* Effect.die(built.failure);
            }
            const build = yield* finished(built.success.runId);
            const spun = yield* start(spins!, {
              request: "parent",
              task: parentTask.id,
              text: { target: `branch:master...${LOGIN}/add-a-picker` },
            });
            if (spun._tag === "Failure") {
              return yield* Effect.die(spun.failure);
            }
            const parent = yield* finished(spun.success.runId);
            return { build, parent, child: yield* registry.view(`${spun.success.runId}.build`) };
          }),
        );
        expect(views.parent?.status.status).toBe("complete");
        expect(views.child).toMatchObject({
          task: views.build?.task,
          parent: views.parent?.runId,
          status: { status: "complete" },
        });
        expect(views.child?.task).not.toBe(parentTask.id);
        expect(yield* listTasks).toHaveLength(2);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a workflow that changes the repository, started from a directory that is not one, is refused naming it", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const container = `${rig.root}/gitlab.example.com`;
        yield* fs.makeDirectory(container, { recursive: true });
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const refused = yield* start(builds!, {
              request: "r1",
              project: container,
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            return { refused, rows: yield* (yield* Store).runs };
          }),
        );

        expect(refusedWith(outcome.refused)).toContain(`invalid_input:`);
        expect(refusedWith(outcome.refused)).toContain(container);
        expect(outcome.rows).toEqual([]);
        expect(yield* fs.exists(`${rig.root}/.collie/worktrees`)).toBe(false);
        expect(yield* listTasks.pipe(Effect.provide(recordsAt(dir())))).toEqual([]);
        expect(launchedIn(yield* rig.calls())).toEqual([]);
      }),
    ));

  test("a placement is decoded at admission, and one that asks for nothing this workflow has is refused", () =>
    runEffect(
      Effect.gen(function* () {
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains, builds] = yield* loaded(registry, [
              `${fixtures}/chains.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
            ]);
            return {
              nonsense: yield* start(builds!, {
                request: "r1",
                text: { work: "Add a picker" },
                options: { workspace: "elsewhere" },
              }),
              nowhere: yield* start(builds!, {
                request: "r2",
                text: { work: "Add a picker" },
                options: { workspace: `${rig.root}/not-there` },
              }),
              separate: yield* start(chains!, { request: "r3", options: { workspace: "new" } }),
              rows: yield* (yield* Store).runs,
            };
          }),
        );

        expect(refusedWith(outcome.nonsense)).toStartWith("invalid_input: workspace:");
        expect(refusedWith(outcome.nonsense)).toContain('"elsewhere"');
        expect(refusedWith(outcome.nowhere)).toStartWith("invalid_input: workspace:");
        expect(refusedWith(outcome.nowhere)).toContain(`${rig.root}/not-there`);
        expect(refusedWith(outcome.separate)).toStartWith("invalid_input: workspace:");
        expect(refusedWith(outcome.separate)).toContain('"chains"');
        expect(outcome.rows).toEqual([]);
        expect(launchedIn(yield* rig.calls())).toEqual([]);
      }),
    ));

  test("a follow-up builds on its parent's branch, in its parent's worktree", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const parent = yield* finished(started.success.runId);
            const child = yield* registry
              .invoke({
                runId: started.success.runId,
                offer: "keep-going",
                input: { work: "Also sort it" },
                request: "r2",
              })
              .pipe(Effect.orDie);
            return { parent, child: yield* finished(child.runId) };
          }),
        );

        expect(seen.parent).toMatchObject({
          branch: `${LOGIN}/add-a-picker`,
          cwd: worktreeOf("add-a-picker"),
        });
        expect(seen.child).toMatchObject({
          branch: seen.parent?.branch,
          cwd: seen.parent?.cwd,
          task: seen.parent?.task,
        });
      }),
    ));

  test("a start whose branch's checkout path is held works one slot along, and its log says whose the path is", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const held = worktreeOf("add-a-picker");
        yield* fs.makeDirectory(held, { recursive: true });
        yield* fs.writeFileString(`${held}/notes.txt`, "mine\n");
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return {
              run: yield* finished(started.success.runId),
              log: yield* fs.readFileString(`${dir()}/runs/${started.success.runId}/log.txt`),
            };
          }),
        );

        expect(seen.run?.cwd).toBe(`${held}-2`);
        const passing = `passing over ${held} is a checkout that does not say which repository it belongs to`;
        expect(Str.split(seen.log, passing)).toHaveLength(2);
        expect(yield* fs.readFileString(`${held}/notes.txt`)).toBe("mine\n");
      }),
    ));

  test("a stopped Run on a branch offers no follow-up, since it could be resumed in that checkout", () =>
    runEffect(
      Effect.gen(function* () {
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const [waits] = yield* loaded(registry, [`${fixtures}/waits.workflow.ts`]);
            const started = yield* start(waits!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            yield* until(
              () => store.asked(runId),
              (rows) => rows.length > 0,
            );
            yield* registry.control({ runId, control: "stop", set: true });
            return {
              offers: yield* registry.offers(runId),
              invoked: yield* registry
                .invoke({ runId, offer: "carry-on", input: { work: "more" }, request: "r2" })
                .pipe(Effect.result),
              rows: yield* store.runs,
            };
          }),
        );

        expect(seen.offers[0]?.unavailable).toContain("could be resumed");
        expect(refusedWith(seen.invoked)).toContain("could be resumed");
        expect(seen.rows).toHaveLength(1);
      }),
    ));

  test("a fresh Task is rooted at the checkout its first Run was given, and its agent starts there", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const done = yield* finished(started.success.runId);
            const offers = yield* registry.offers(started.success.runId);
            return { ...done!, offers: Arr.map(offers, (one) => one.id) };
          }),
        );

        const worktree = worktreeOf("add-a-picker");
        expect(view.offers).toEqual(["keep-going"]);
        expect(view).toMatchObject({ cwd: worktree, workspace: null });
        const task = yield* readTask(view?.task ?? "");
        expect(task).toMatchObject({ label: "Project | Picker", cwd: worktree, workspace: null });
        expect(launchedIn(yield* rig.calls())).toEqual([worktree]);
        expect(task?.root_pane ?? null).toBeNull();
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("one request started twice at once is placed once: one worktree, one Task", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const ask = { request: "r1", text: { work: "Add a picker" }, taskLabel: "Project | P" };
            const both = yield* Effect.all([start(builds!, ask), start(builds!, ask)], {
              concurrency: "unbounded",
            });
            const ids = Arr.map(both, (one) => (one._tag === "Success" ? one.success.runId : ""));
            yield* finished(ids[0] ?? "");
            return { ids, rows: yield* (yield* Store).runs };
          }),
        );

        expect(new Set(outcome.ids).size).toBe(1);
        expect(outcome.rows).toHaveLength(1);
        expect(yield* listTasks.pipe(Effect.provide(recordsAt(dir())))).toHaveLength(1);
      }),
    ));

  test("a start the host died between claiming and placing is placed and run when it comes back", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        expect(yield* claimCut()).toBeNull();

        const view = yield* hosted(finished("run-cut"));
        expect(view?.cwd).toStartWith(`${rig.root}/.collie/worktrees/`);
        expect(view?.worktree?.path).toBe(view?.cwd);
        expect(view?.task).not.toBeNull();
        expect(view?.status.status).toBe("complete");
      }),
    ));

  test("a start the host died after a Herdr 1 placement recorded its workspace keeps that workspace's Task", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        yield* claimCut({ workspace: "wX" });

        const view = yield* hosted(finished("run-cut"));
        expect(view?.status.status).toBe("complete");
        expect((yield* readTask(view?.task ?? ""))?.workspace).toBe("wX");
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a start the host died cutting a checkout for cuts no second one, and keeps its claim", () =>
    runEffect(
      Effect.gen(function* () {
        yield* claimCut({ checkout: null });

        const again = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const ask = { request: "r1", text: { work: "Add a picker" }, taskLabel: "Project | P" };
            return {
              started: yield* start(builds!, ask),
              row: yield* (yield* Store).run("run-cut"),
            };
          }),
        );
        expect(refusedWith(again.started)).toContain("may have been cut for run-cut");
        expect(again.row?.checkout).toBeNull();
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${rig.root}/.collie/worktrees`)).toBe(false);
      }),
    ));

  const twoRepoPlan = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const plan = `${rig.root}/plan`;
    yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
    yield* fs.writeFileString(`${plan}/SPEC.md`, "# The spec\n");
    yield* fs.writeFileString(`${plan}/issues/01-api.md`, "# The api\n\n**Repo:** api\n");
    yield* fs.writeFileString(
      `${plan}/issues/02-web.md`,
      "# The web\n\n**Repo:** web\n\n**Blocked by:** 01\n",
    );
    return plan;
  });

  test("implement started on a plan that spans repositories cuts no checkout, and starts each repository's Run", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plan = yield* twoRepoPlan;
        for (const repo of ["api", "web"]) {
          yield* fs.makeDirectory(`${rig.projectDir}/${repo}/.collie`, { recursive: true });
          yield* gitRepo(`${rig.projectDir}/${repo}`);
        }
        yield* fs.writeFileString(
          `${rig.projectDir}/api/.collie/verify.json`,
          '[{"name":"api-unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        yield* fs.writeFileString(
          `${rig.projectDir}/web/.collie/verify.json`,
          '[{"name":"web-unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        for (const repo of ["api", "web"]) {
          yield* checksCommitted(`${rig.projectDir}/${repo}`);
        }

        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const started = yield* start(implement!, { request: "r1", text: { plan } });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            const [api, approved] = yield* until(
              () =>
                Effect.all([
                  registry.view(`${runId}.implement-api`),
                  approvedIn(evidenceDir(dir(), `${runId}.implement-api`)),
                ]),
              ([view, frozen]) => view?.branch != null && frozen.length > 0,
            );
            return {
              runId,
              parent: yield* registry.view(runId),
              api,
              web: yield* registry.view(`${runId}.implement-web`),
              approved,
            };
          }),
        );
        expect(seen.parent?.worktree).toBeNull();
        expect(seen.parent?.cwd).toBe(rig.projectDir);
        expect(seen.api?.options).toMatchObject({ repo: "api" });
        expect(seen.api?.worktree?.path).toStartWith(`${rig.root}/.collie/worktrees/api/`);
        expect(seen.api?.branch).toBe(`${LOGIN}/${seen.runId}`);
        expect(Arr.map(seen.approved, (spec) => spec.name)).toContain("api-unit");
        expect(seen.web).toBeNull();
      }),
    ));

  const twoChangePlan = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const plan = `${rig.root}/plan`;
    yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
    yield* fs.writeFileString(`${plan}/SPEC.md`, "# The spec\n");
    yield* fs.writeFileString(`${plan}/issues/01-api.md`, "# The api\n\n**Repo:** .\n");
    yield* fs.writeFileString(
      `${plan}/issues/02-schema.md`,
      "# The schema\n\n**Repo:** .\n\n**Change:** schema\n\n**Blocked by:** 01\n",
    );
    return plan;
  });

  test("implement on a plan of two Changes in one repository builds the first on the plan's branch, and cuts the stacked one from its pushed branch", () =>
    runEffect(
      Effect.gen(function* () {
        const plan = yield* twoChangePlan;
        yield* withOrigin;
        const head = (cwd: string, ref = "HEAD") =>
          committing(cwd, "rev-parse", ref).pipe(Effect.map((done) => Str.trim(done.stdout)));
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const started = yield* start(implement!, { request: "r1", text: { plan } });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            const first = yield* until(
              () => registry.view(`${runId}.implement-.`),
              (view) => view?.branch != null,
            );
            const waiting = yield* registry.view(`${runId}.implement-.--schema`);
            const at = first!.worktree!.path;
            yield* committing(at, "commit", "--quiet", "--allow-empty", "-m", "the api");
            yield* committing(at, "push", "--quiet", "origin", first!.branch!);
            const pushed = yield* head(at);
            yield* committing(at, "commit", "--quiet", "--allow-empty", "-m", "not pushed");
            const stacking = yield* start(implement!, {
              request: "r2",
              // oxlint-disable-next-line unicorn/no-thenable -- implement's Input is named `then`
              text: { plan, then: "finish" },
              options: {
                task: runId,
                repo: ".",
                change: "schema",
                stacked: ".",
                workspace: rig.projectDir,
              },
            });
            if (stacking._tag === "Failure") {
              return yield* Effect.die(stacking.failure);
            }
            const stacked = yield* until(
              () => registry.view(stacking.success.runId),
              (view) => view?.branch != null,
            );
            return { runId, first, waiting, pushed, stacked };
          }),
        );
        expect(seen.first?.branch).toBe(`${LOGIN}/${seen.runId}`);
        expect(seen.first?.options).toMatchObject({ repo: "." });
        expect(seen.waiting).toBeNull();
        expect(seen.stacked?.branch).toBe(`${LOGIN}/${seen.runId}--schema`);
        expect(yield* head(seen.stacked!.worktree!.path)).toBe(seen.pushed);
      }),
    ));

  test("implement on a plan spanning repositories is admitted where one names no checks, and refuses one --verify for all", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plan = yield* twoRepoPlan;
        for (const repo of ["api", "web"]) {
          yield* fs.makeDirectory(`${rig.projectDir}/${repo}/.collie`, { recursive: true });
          yield* gitRepo(`${rig.projectDir}/${repo}`);
        }
        yield* fs.writeFileString(
          `${rig.projectDir}/api/.collie/verify.json`,
          '[{"name":"api-unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        yield* checksCommitted(`${rig.projectDir}/api`);
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const verified = yield* registry
              .start({
                generation: implement!,
                request: "r0",
                project: rig.projectDir,
                input: {},
                text: { plan },
                verify: [{ name: "unit", executable: "true", argv: [], cwd: "worktree" }],
                task: null,
              })
              .pipe(Effect.result);
            const started = yield* start(implement!, { request: "r1", text: { plan } });
            const rows = yield* (yield* Store).runs;
            yield* fs.writeFileString(`${rig.projectDir}/web/.collie/verify.json`, '[{"name":');
            yield* checksCommitted(`${rig.projectDir}/web`);
            return {
              verified,
              started,
              rows,
              unreadable: yield* start(implement!, { request: "r2", text: { plan } }),
            };
          }),
        );
        expect(refusedWith(outcome.verified)).toContain("this plan spans repositories");
        expect(refusedWith(outcome.started)).toBe("");
        expect(outcome.rows.length).toBeGreaterThan(0);
        expect(refusedWith(outcome.unreadable)).toContain("web/.collie/verify.json");
      }),
    ));

  const UNIT = { name: "unit", executable: "true", argv: [], cwd: "worktree" } as const;

  for (const { following, retry, name } of [
    {
      following: "finish",
      retry: false,
      name: "implement then=finish refuses another Release while its first is pending",
    },
    {
      following: "release",
      retry: false,
      name: "implement then=release refuses another Release while its first is pending",
    },
    {
      following: "finish",
      retry: true,
      name: "a succeeded implement Run offers another Release after its Offer-started Release fails",
    },
  ]) {
    test(name, () =>
      runLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* approvedByOperator;
          yield* withOrigin;
          yield* committing(rig.projectDir, "checkout", "-q", "-b", "built");
          yield* committing(rig.projectDir, "commit", "-q", "--allow-empty", "-m", "the change");
          yield* committing(rig.projectDir, "checkout", "-q", "master");
          const plan = `${rig.root}/plan`;
          yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
          yield* fs.writeFileString(`${plan}/SPEC.md`, "# The spec\n");
          yield* fs.writeFileString(
            `${plan}/issues/01-only.md`,
            "# Build it\n\n**Checks:** unit\n",
          );
          const release = `${rig.userDir}/workflows/release.workflow.ts`;
          yield* fs.makeDirectory(`${rig.userDir}/workflows`, { recursive: true });
          yield* fs.writeFileString(
            release,
            `
              import { defineWorkflow } from "collie";
              import { Schema } from "effect";
              import ships from "${fixtures}/ships.workflow.ts";
              export default defineWorkflow({
                ...ships,
                id: "release",
                input: Schema.Struct({
                  ...ships.input.fields,
                  ship: Schema.optionalKey(Schema.Literals(["release", "merge"])),
                }),
              });
            `,
          );
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (bin) =>
            bin.restore(),
          );
          const gitlab = yield* forgeOnPath(bin, "gitlab", {
            installed: true,
            loggedIn: [FORGE_HOST.gitlab],
            login: LOGIN,
            mrs: [],
          });
          const api = yield* serveForges(gitlab);
          const mr = "https://gitlab.example.com/group/app/-/merge_requests/7";
          // WARNING: the Run works in a worktree of its own, which only its prompt names.
          const inCheckout = `cd "$(sed -n 's/^Project root: //p' "$PROMPT_PATH" | head -n 1)" && git push -q origin HEAD`;
          const delivered = gitlab.holding({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab],
            login: LOGIN,
            mrs: [
              {
                project: "gitlab.example.com/group/app",
                iid: "7",
                state: "open",
                head: "DELIVERED_AT",
                checks: [{ name: "test", state: "passed" }],
                mergeable: "yes",
              },
            ],
          });
          yield* rig.queueOutputs([
            {
              writes: [],
              sh: inCheckout,
              output: { changed: "built it", fixed_on_the_way: [], assumed: [], head: "" },
            },
            {
              verdict: "clean",
              findings: [],
              dropped: [],
              fixed: [],
              scope_met: true,
              summary: "Built it",
            },
            {
              writes: [delivered],
              sh: `${inCheckout} && sed -i "s/DELIVERED_AT/$(git rev-parse HEAD)/" '${delivered.path}'`,
              output: {
                verdict: "clean",
                findings: [],
                mr_url: mr,
                linear_issues: [],
                branch: "mk/delivery",
                pushed: true,
              },
            },
          ]);
          yield* hosted(
            Effect.gen(function* () {
              const registry = yield* Registry;
              const store = yield* Store;
              const [implement] = yield* loaded(registry, [shipped("implement"), release]);
              const started = yield* registry
                .start({
                  generation: implement!,
                  project: rig.projectDir,
                  request: "delivery",
                  branchBase: "built",
                  // oxlint-disable-next-line unicorn/no-thenable -- implement's input is named then
                  input: { plan, then: following },
                })
                .pipe(Effect.result);
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              const runId = started.success.runId;
              if (following === "finish") {
                expect((yield* finished(runId))?.status.status).toBe("complete");
                yield* registry.invoke({
                  runId,
                  offer: "release",
                  input: {},
                  request: "first-release",
                });
              }
              const rows = yield* until(
                () =>
                  store.runs.pipe(
                    Effect.map((rows) => Arr.filter(rows, (row) => row.workflow === "release")),
                  ),
                (rows) => rows.length === 1,
              );
              const child = rows[0]!.run;
              yield* until(
                () => registry.view(child),
                (view) => Arr.some(view?.waiting ?? [], (one) => one.name === "go"),
              );
              if (retry) {
                yield* registry.answer({
                  runId: child,
                  decision: "go",
                  value: "no",
                  request: "no",
                });
                expect((yield* finished(child))?.status.status).toBe("failed");
                expect((yield* registry.view(runId))?.status.status).toBe("complete");
                expect(yield* registry.offers(runId)).toContainEqual(
                  expect.objectContaining({ id: "release", unavailable: null }),
                );
                yield* registry.invoke({
                  runId,
                  offer: "release",
                  input: {},
                  request: "retry-release",
                });
                expect(
                  Arr.filter(yield* store.runs, (row) => row.workflow === "release"),
                ).toHaveLength(2);
              } else {
                const going = `a Release of ${mr} is still going: ${child}`;
                expect(yield* registry.offers(runId)).toContainEqual(
                  expect.objectContaining({ id: "release", unavailable: going }),
                );
                const refused = yield* registry
                  .invoke({ runId, offer: "release", input: {}, request: "second-release" })
                  .pipe(Effect.flip);
                expect(refused.reason).toContain(going);
                expect(
                  Arr.filter(yield* store.runs, (row) => row.workflow === "release"),
                ).toHaveLength(1);
              }
            }),
          ).pipe(
            Effect.provide(
              ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
            ),
          );
        }).pipe(Effect.scoped),
      ),
    );
  }

  const checksCommitted = (at: string) =>
    committing(at, "add", ".collie/verify.json").pipe(
      Effect.andThen(committing(at, "commit", "--quiet", "-m", "checks")),
    );

  const frozen = (runId: string) =>
    approvedIn(evidenceDir(dir(), runId)).pipe(Effect.provide(recordsAt(dir())));

  test("an empty set given with a start is none given, and the project's verify.json proves it", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${rig.projectDir}/.collie`, { recursive: true });
        yield* fs.writeFileString(
          `${rig.projectDir}/.collie/verify.json`,
          '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        yield* checksCommitted(rig.projectDir);
        const started = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [proved] = yield* loaded(registry, [`${fixtures}/proved.workflow.ts`]);
            return yield* registry
              .start({
                generation: proved!,
                request: "r1",
                project: rig.projectDir,
                input: { note: "x" },
                verify: [],
              })
              .pipe(Effect.result);
          }),
        );
        expect(refusedWith(started)).toBe("");
        if (started._tag === "Success") {
          expect(yield* frozen(started.success.runId)).toEqual([UNIT]);
        }
      }),
    ));

  test("a chained child is held to its parent's checks, grants included, rather than the project's", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${rig.projectDir}/.collie`, { recursive: true });
        yield* fs.writeFileString(
          `${rig.projectDir}/.collie/verify.json`,
          '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const granted = { ...UNIT, name: "granted" };
        const runId = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains] = yield* loaded(registry, [
              `${fixtures}/chains.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
            ]);
            const started = yield* registry
              .start({
                generation: chains!,
                request: "r1",
                project: rig.projectDir,
                input: {},
                verify: [granted],
                task: task.id,
              })
              .pipe(Effect.result);
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            yield* finished(started.success.runId);
            return started.success.runId;
          }),
        );
        expect(yield* frozen(runId)).toEqual([granted]);
        expect(yield* frozen(`${runId}.build`)).toEqual([granted]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a Run started in a checkout with a remote begins with the checks remembered for it, over the user's", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* exec(["git", "remote", "add", "origin", "git@example.test:team/app.git"], {
          cwd: rig.projectDir,
        });
        yield* fs.writeFileString(
          `${rig.userDir}/verify.json`,
          '[{"name":"lint","executable":"false","argv":[],"cwd":"worktree"}]',
        );
        yield* fs.makeDirectory(`${rig.userDir}/verify/example.test/team`, { recursive: true });
        yield* fs.writeFileString(
          `${rig.userDir}/verify/example.test/team/app.json`,
          '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        const started = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [proved] = yield* loaded(registry, [`${fixtures}/proved.workflow.ts`]);
            return yield* registry
              .start({
                generation: proved!,
                request: "r1",
                project: rig.projectDir,
                input: { note: "x" },
              })
              .pipe(Effect.result);
          }),
        );
        expect(refusedWith(started)).toBe("");
        if (started._tag === "Success") {
          expect(yield* frozen(started.success.runId)).toEqual([UNIT]);
        }
      }),
    ));

  test("a retried start admitted before its set was frozen is frozen with the set it carries", () =>
    runEffect(
      Effect.gen(function* () {
        const runId = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [proved] = yield* loaded(registry, [`${fixtures}/proved.workflow.ts`]);
            const input = { note: "x" };
            // WARNING: the host died between admitting the Run and freezing what proves it.
            yield* (yield* Store).admit({
              request: "r1",
              run: "run-cut",
              workflow: "proved",
              project: rig.projectDir,
              input,
              provenance: { note: "given" },
              options: {},
              placing: asPlacing({ from: rig.projectDir, taskLabel: "Project | P" }),
              generation: proved!.name,
              execution: yield* proved!.registration.workflow.executionId({
                runId: "run-cut",
                input,
              }),
              task: null,
              parent: null,
            });
            const retried = yield* registry.start({
              generation: proved!,
              request: "r1",
              project: rig.projectDir,
              input,
              verify: [UNIT],
            });
            return retried.runId;
          }),
        );
        expect(runId).toBe("run-cut");
        expect(yield* frozen(runId)).toEqual([UNIT]);
      }),
    ));

  test("implement started on a plan it cannot fan out is refused, and nothing is admitted", () =>
    runEffect(
      Effect.gen(function* () {
        const plan = yield* twoRepoPlan;
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            return {
              started: yield* start(implement!, { request: "r1", text: { plan } }),
              rows: yield* (yield* Store).runs,
            };
          }),
        );
        expect(refusedWith(outcome.started)).toContain(
          '"implement" cannot run here: These repositories are named by a ticket but not checked out',
        );
        expect(outcome.rows).toEqual([]);
      }),
    ));

  test("a roaming start found holding a checkout when its host comes back keeps its claim", () =>
    runEffect(
      Effect.gen(function* () {
        yield* claimCut({}, "roams");
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        yield* exec(["git", "worktree", "add", "--quiet", "--detach", roaming, "master"], {
          cwd: rig.projectDir,
        });

        const row = yield* hosted(
          Effect.gen(function* () {
            yield* Registry;
            return yield* (yield* Store).run("run-cut");
          }),
        );
        expect(row?.run).toBe("run-cut");
        expect(row?.checkout).toBeNull();
      }),
    ));

  test("a roaming start takes over the checkout a failed Run of the repository left, and moves it to the default branch", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            const failed = yield* finished(first.success.runId);
            yield* exec(["git", "checkout", "--quiet", "-b", "renovate/left", "master"], {
              cwd: roaming,
            });
            const again = yield* start(roams!, { request: "r2", text: { work: "again" } });
            if (again._tag === "Failure") {
              return yield* Effect.die(again.failure);
            }
            return { failed, retried: yield* finished(again.success.runId) };
          }),
        );

        expect(views.failed?.status.status).toBe("failed");
        expect(views.retried?.status).toEqual({ status: "complete", value: roaming });
        expect(views.retried?.worktree?.path).toBe(roaming);
        const head = yield* exec(["git", "symbolic-ref", "-q", "HEAD"], { cwd: roaming });
        expect(head.exitCode).not.toBe(0);
        const left = yield* exec(["git", "rev-parse", "--verify", "renovate/left"], {
          cwd: rig.projectDir,
        });
        expect(left.exitCode).toBe(0);
      }),
    ));

  test("self-improve started on a checkout works in a fresh worktree detached at origin's latest default branch, leaving the checkout alone", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const git = (cwd: string, ...args: Array<string>) =>
          exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
        const origin = `${rig.root}/origin.git`;
        const elsewhere = `${rig.root}/elsewhere`;
        yield* git(rig.root, "init", "--quiet", "--bare", "-b", "master", origin);
        yield* git(rig.projectDir, "remote", "add", "origin", origin);
        yield* git(rig.projectDir, "push", "--quiet", "origin", "master");
        yield* git(rig.root, "clone", "--quiet", origin, elsewhere);
        yield* git(elsewhere, "commit", "--quiet", "--allow-empty", "-m", "later");
        yield* git(elsewhere, "push", "--quiet", "origin", "master");
        const latest = Str.trim((yield* git(elsewhere, "rev-parse", "HEAD")).stdout);
        yield* fs.writeFileString(`${rig.projectDir}/other-work.txt`, "someone else's");
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [improve] = yield* loaded(registry, [shipped("self-improve")]);
            const started = yield* start(improve!, {
              request: "r1",
              text: { runs: "checkout" },
              options: { workspace: rig.projectDir },
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        expect(view?.status.status).toBe("complete");
        expect(view?.worktree?.path).toBe(roaming);
        const head = yield* exec(["git", "symbolic-ref", "-q", "HEAD"], { cwd: roaming });
        expect(head.exitCode).not.toBe(0);
        expect(Str.trim((yield* git(roaming, "rev-parse", "HEAD")).stdout)).toBe(latest);
        expect(Str.trim((yield* git(rig.projectDir, "rev-parse", "master")).stdout)).not.toBe(
          latest,
        );
        expect(yield* fs.exists(`${roaming}/other-work.txt`)).toBe(false);
        expect(yield* fs.readFileString(`${rig.projectDir}/other-work.txt`)).toBe("someone else's");
      }),
    ));

  test("a roaming start is refused the checkout of a Run that may still go on, stopped or waiting, with its changes in it", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const refusals = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams, waits] = yield* loaded(registry, [
              `${fixtures}/roams.workflow.ts`,
              `${fixtures}/roams-and-waits.workflow.ts`,
            ]);
            const waiting = yield* start(waits!, { request: "r1", text: { work: "wait" } });
            if (waiting._tag === "Failure") {
              return yield* Effect.die(waiting.failure);
            }
            yield* until(
              () => registry.view(waiting.success.runId),
              (view) => view?.status.status === "suspended",
            );
            yield* fs.writeFileString(`${roaming}/left.txt`, "live work");
            const whileWaiting = refusedWith(
              yield* start(roams!, { request: "r2", text: { work: "next" } }),
            );
            const runId = waiting.success.runId;
            yield* registry.control({ runId, control: "stop", set: true });
            const whileStopped = refusedWith(
              yield* start(roams!, { request: "r2-stopped", text: { work: "next" } }),
            );
            yield* registry.control({ runId, control: "stop", set: false });
            yield* registry.answer({
              runId: waiting.success.runId,
              decision: "go",
              value: "yes",
              request: "answer-go",
            });
            const ended = yield* finished(waiting.success.runId);
            return { whileWaiting, whileStopped, ended };
          }),
        );

        expect(refusals.whileWaiting).toContain(`${roaming} is a checkout of`);
        expect(refusals.whileWaiting).toContain("has not ended");
        expect(refusals.whileStopped).toContain("has not ended");
        expect(refusals.whileWaiting).not.toContain("uncommitted changes");
        expect(refusals.whileStopped).not.toContain("uncommitted changes");
        expect(refusals.ended?.status).toEqual({ status: "complete", value: roaming });
        expect(yield* fs.readFileString(`${roaming}/left.txt`)).toBe("live work");
      }),
    ));

  const headOf = (at: string) =>
    exec(["git", "rev-parse", "HEAD"], { cwd: at }).pipe(
      Effect.map((done) => Str.trim(done.stdout)),
    );

  const logOf = (runId: string) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.readFileString(`${runDir(dir(), runId)}/log.txt`)),
      Effect.orElseSucceed(() => ""),
    );

  const committing = (cwd: string, ...args: Array<string>) =>
    exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });

  const withOrigin = Effect.gen(function* () {
    const origin = `${rig.root}/origin.git`;
    yield* committing(rig.root, "init", "--quiet", "--bare", "-b", "master", origin);
    yield* committing(rig.projectDir, "remote", "add", "origin", origin);
    yield* committing(rig.projectDir, "push", "--quiet", "origin", "master");
    return origin;
  });

  const endedIn = (roams: Generation, request: string) =>
    Effect.gen(function* () {
      const started = yield* start(roams, { request, text: { work: "fail" } });
      if (started._tag === "Failure") {
        return yield* Effect.die(started.failure);
      }
      const view = yield* finished(started.success.runId);
      return { runId: started.success.runId, at: view?.worktree?.path ?? "" };
    });

  test("a roaming start passes over the checkout an ended Run left changes in, and works in the next one", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const left = yield* endedIn(roams!, "r1");
            yield* fs.writeFileString(`${roaming}/left.txt`, "work");
            const kept = yield* headOf(roaming);
            const next = yield* start(roams!, { request: "r2", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            return {
              left: left.runId,
              kept,
              view: yield* finished(next.success.runId),
              log: yield* logOf(next.success.runId),
            };
          }),
        );

        expect(seen.view?.status).toEqual({ status: "complete", value: `${roaming}-2` });
        expect(seen.log).toContain(
          `passed over ${roaming}: a checkout of ${rig.projectDir}, recorded by Run ${seen.left}, kept: uncommitted changes`,
        );
        expect(yield* fs.readFileString(`${roaming}/left.txt`)).toBe("work");
        expect(yield* headOf(roaming)).toBe(seen.kept);
      }),
    ));

  test("the cleanup sweep removes a clean roaming checkout an ended Run left past a kept one, and keeps the kept one", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        yield* withOrigin;
        const runs = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            yield* endedIn(roams!, "r1");
            yield* fs.writeFileString(`${roaming}/left.txt`, "work");
            const next = yield* start(roams!, { request: "r2", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            yield* finished(next.success.runId);
            return Arr.map(yield* registry.scoped({ _tag: "live" }), (view) =>
              factsOfView(dir(), view),
            );
          }),
        );
        const herdr = new Herdr(env());
        const report = yield* sweep(
          [
            worktreesSweeper({
              herdr,
              stateDir: dir(),
              runs,
              registered: [],
              cwd: rig.projectDir,
            }),
          ],
          dir(),
          "host",
        );

        expect(Arr.map(report.remove, (one) => one.target)).toEqual([`${roaming}-2`]);
        expect(report.keep).toContainEqual({
          kind: "worktree",
          target: roaming,
          reason: "uncommitted changes",
        });
        expect(yield* fs.exists(`${roaming}-2`)).toBe(false);
        expect(yield* fs.readFileString(`${roaming}/left.txt`)).toBe("work");
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a roaming start passes over the checkout an ended Run left a commit on no branch in", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            yield* endedIn(roams!, "r1");
            yield* committing(roaming, "commit", "--quiet", "--allow-empty", "-m", "kept");
            const kept = yield* headOf(roaming);
            const next = yield* start(roams!, { request: "r2", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            return {
              kept,
              view: yield* finished(next.success.runId),
              log: yield* logOf(next.success.runId),
            };
          }),
        );

        expect(seen.view?.status).toEqual({ status: "complete", value: `${roaming}-2` });
        expect(seen.log).toContain(`passed over ${roaming}: `);
        expect(seen.log).toContain("kept: 1 commit on no branch or remote");
        expect(yield* headOf(roaming)).toBe(seen.kept);
      }),
    ));

  test("a roaming start takes over the next checkout an ended Run left clean rather than making another", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            yield* endedIn(roams!, "r1");
            yield* fs.writeFileString(`${roaming}/left.txt`, "work");
            const first = yield* endedIn(roams!, "r2");
            const next = yield* start(roams!, { request: "r3", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            return {
              first,
              view: yield* finished(next.success.runId),
              log: yield* logOf(next.success.runId),
            };
          }),
        );

        expect(seen.first.at).toBe(`${roaming}-2`);
        expect(seen.view?.status).toEqual({ status: "complete", value: `${roaming}-2` });
        expect(seen.log).toContain(`took worktree ${roaming}-2 over from Run ${seen.first.runId}`);
        expect(yield* fs.exists(`${roaming}-3`)).toBe(false);
      }),
    ));

  test("two roaming starts at once past a kept checkout: one works, the other is refused while it has not ended", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams, waits] = yield* loaded(registry, [
              `${fixtures}/roams.workflow.ts`,
              `${fixtures}/roams-and-waits.workflow.ts`,
            ]);
            yield* endedIn(roams!, "r1");
            yield* fs.writeFileString(`${roaming}/left.txt`, "work");
            const kept = yield* headOf(roaming);
            const both = yield* Effect.all(
              [
                start(waits!, { request: "r2", text: { work: "wait" } }),
                start(waits!, { request: "r3", text: { work: "wait" } }),
              ],
              { concurrency: "unbounded" },
            );
            const worked = Arr.map(Arr.filter(both, Result.isSuccess), (one) => one.success.runId);
            const refused = Arr.map(Arr.filter(both, Result.isFailure), refusedWith);
            const places: Array<string> = [];
            for (const runId of worked) {
              const view = yield* until(
                () => registry.view(runId),
                (view) => view?.status.status === "suspended",
              );
              places.push(view?.worktree?.path ?? "");
              yield* registry.answer({
                runId,
                decision: "go",
                value: "yes",
                request: `go-${runId}`,
              });
              yield* finished(runId);
            }
            return { kept, worked, refused, places };
          }),
        );

        expect(seen.worked).toHaveLength(1);
        expect(seen.places).toEqual([`${roaming}-2`]);
        expect(seen.refused).toHaveLength(1);
        expect(seen.refused[0]).toContain(`${seen.worked[0]} has not ended`);
        expect(yield* fs.readFileString(`${roaming}/left.txt`)).toBe("work");
        expect(yield* headOf(roaming)).toBe(seen.kept);
      }),
    ));

  test("a roaming start passes over another clone's checkout of the same name and leaves it alone", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const other = `${rig.root}/elsewhere/project`;
        yield* committing(rig.root, "clone", "--quiet", yield* withOrigin, other);
        yield* committing(other, "worktree", "add", "--quiet", "--detach", roaming, "master");
        yield* fs.writeFileString(`${roaming}/theirs.txt`, "theirs");
        const kept = yield* headOf(roaming);
        const listed = (yield* committing(other, "worktree", "list", "--porcelain")).stdout;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const next = yield* start(roams!, { request: "r1", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            return {
              view: yield* finished(next.success.runId),
              log: yield* logOf(next.success.runId),
            };
          }),
        );

        expect(seen.view?.status).toEqual({ status: "complete", value: `${roaming}-2` });
        expect(seen.log).toContain(
          `passed over ${roaming}: a checkout of ${other}, kept: another clone's`,
        );
        expect(yield* fs.readFileString(`${roaming}/theirs.txt`)).toBe("theirs");
        expect(yield* headOf(roaming)).toBe(kept);
        expect((yield* committing(other, "worktree", "list", "--porcelain")).stdout).toBe(listed);
      }),
    ));

  test("a roaming start is refused once all three checkouts are kept, naming each and why", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const left: Array<{ runId: string; at: string; head: string }> = [];
            for (const request of ["r1", "r2", "r3"]) {
              const ended = yield* endedIn(roams!, request);
              yield* fs.writeFileString(`${ended.at}/left.txt`, request);
              left.push({ ...ended, head: yield* headOf(ended.at) });
            }
            const refused = refusedWith(
              yield* start(roams!, { request: "r4", text: { work: "next" } }),
            );
            return { left, refused };
          }),
        );

        expect(Arr.map(seen.left, (one) => one.at)).toEqual([
          roaming,
          `${roaming}-2`,
          `${roaming}-3`,
        ]);
        for (const [at, one] of seen.left.entries()) {
          expect(seen.refused).toContain(
            `${one.at} is a checkout of ${rig.projectDir}, recorded by Run ${one.runId}, kept: uncommitted changes`,
          );
          expect(yield* fs.readFileString(`${one.at}/left.txt`)).toBe(`r${at + 1}`);
          expect(yield* headOf(one.at)).toBe(one.head);
        }
      }),
    ));

  test("a roaming claim that fails past a kept checkout leaves nothing behind, and the next start works", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const origin = yield* withOrigin;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            yield* endedIn(roams!, "r1");
            yield* fs.writeFileString(`${roaming}/left.txt`, "work");

            yield* committing(
              rig.projectDir,
              "remote",
              "set-url",
              "origin",
              `${rig.root}/gone.git`,
            );
            const unfetched = refusedWith(
              yield* start(roams!, { request: "r2", text: { work: "next" } }),
            );
            yield* committing(rig.projectDir, "remote", "set-url", "origin", origin);
            yield* fs.chmod(`${rig.root}/.collie/worktrees/project`, 0o555);
            const unadded = refusedWith(
              yield* start(roams!, { request: "r3", text: { work: "next" } }),
            );
            yield* fs.chmod(`${rig.root}/.collie/worktrees/project`, 0o755);
            const recorded = Arr.flatMap(yield* registry.scoped({ _tag: "live" }), (view) =>
              view.worktree === null ? [] : [view.worktree.path],
            );
            const next = yield* start(roams!, { request: "r4", text: { work: "next" } });
            if (next._tag === "Failure") {
              return yield* Effect.die(next.failure);
            }
            return { unfetched, unadded, recorded, view: yield* finished(next.success.runId) };
          }),
        );

        expect(seen.unfetched).toContain("could not fetch origin");
        expect(seen.unadded).toContain(`${roaming}-2`);
        expect(seen.recorded).not.toContain(`${roaming}-2`);
        expect(seen.view?.status).toEqual({ status: "complete", value: `${roaming}-2` });
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while another Run works in it or is being placed in it", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const refusals = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const [roams, waits] = yield* loaded(registry, [
              `${fixtures}/roams.workflow.ts`,
              `${fixtures}/waits-here.workflow.ts`,
            ]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);

            const borrower = yield* start(waits!, {
              request: "r2",
              project: roaming,
              text: { work: "wait" },
            });
            if (borrower._tag === "Failure") {
              return yield* Effect.die(borrower.failure);
            }
            yield* until(
              () => registry.view(borrower.success.runId),
              (view) => view?.status.status === "suspended",
            );
            const whileBorrowed = refusedWith(
              yield* start(roams!, { request: "r3", text: { work: "next" } }),
            );
            yield* registry.answer({
              runId: borrower.success.runId,
              decision: "go",
              value: "yes",
              request: "answer-go",
            });
            yield* finished(borrower.success.runId);

            const payload = { runId: "run-placing", input: { work: "next" } };
            const placed = { cwd: roaming, branch: null, workspace: null };
            yield* store.admit({
              request: "r-placing",
              run: "run-placing",
              workflow: "roams",
              project: rig.projectDir,
              input: payload.input,
              provenance: { work: "given" },
              options: {},
              placing: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                from: rig.projectDir,
                taskLabel: null,
                checkout: {
                  placed: {
                    ...placed,
                    worktree: (yield* registry.view(first.success.runId))?.worktree,
                  },
                  opened: null,
                },
              }).pipe(Effect.orDie),
              generation: roams!.name,
              execution: yield* roams!.registration.workflow.executionId(payload),
              task: null,
              parent: null,
            });
            const whilePlacing = refusedWith(
              yield* start(roams!, { request: "r4", text: { work: "next" } }),
            );
            return { whileBorrowed, whilePlacing };
          }),
        );

        expect(refusals.whileBorrowed).toContain(`${roaming} is a checkout of`);
        expect(refusals.whileBorrowed).toContain("has not ended");
        expect(refusals.whilePlacing).toContain("recorded by Run run-placing");
        expect(refusals.whilePlacing).toContain("run-placing has not ended");
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while a Run works in it through a symlink", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const link = `${rig.root}/roaming-link`;
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams, waits] = yield* loaded(registry, [
              `${fixtures}/roams.workflow.ts`,
              `${fixtures}/waits-here.workflow.ts`,
            ]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            yield* (yield* FileSystem.FileSystem).symlink(roaming, link);
            const borrower = yield* start(waits!, {
              request: "r2",
              options: { workspace: link },
              text: { work: "wait" },
            });
            if (borrower._tag === "Failure") {
              return yield* Effect.die(borrower.failure);
            }
            yield* until(
              () => registry.view(borrower.success.runId),
              (view) => view?.status.status === "suspended",
            );
            return refusedWith(yield* start(roams!, { request: "r3", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`${roaming} is a checkout of`);
        expect(refused).toContain("has not ended");
      }),
    ));

  test("a roaming start is refused an ended Run's checkout where moving it would overwrite an ignored file", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const fs = yield* FileSystem.FileSystem;
        const git = (...args: Array<string>) =>
          exec(["git", ...args], {
            cwd: rig.projectDir,
            env: {
              PATH: "/usr/bin:/bin",
              HOME: rig.root,
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@example.com",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@example.com",
            },
          }).pipe(
            Effect.flatMap((done) =>
              done.exitCode === 0 ? Effect.void : Effect.die(new Error(done.stderr)),
            ),
          );
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            // WARNING: the default branch tracks a file the checkout holds as ignored, so git keeps it as its own.
            yield* fs.writeFileString(`${rig.projectDir}/.git/info/exclude`, "generated.txt\n");
            yield* fs.writeFileString(`${rig.projectDir}/generated.txt`, "tracked");
            yield* git("add", "-f", "generated.txt");
            yield* git("commit", "--quiet", "-m", "track generated.txt");
            yield* fs.writeFileString(`${roaming}/generated.txt`, "local");
            return refusedWith(yield* start(roams!, { request: "r2", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`${roaming} is a checkout of`);
        expect(refused).toContain("would be overwritten");
        expect(yield* fs.readFileString(`${roaming}/generated.txt`)).toBe("local");
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while an agent works in it", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        let at = "";
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            at = yield* rig.addAgent("claude", roaming);
            return refusedWith(yield* start(roams!, { request: "r2", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`agent claude in terminal ${at} works in it`);
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while core will not list its agents", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        coreGone = true;
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            return refusedWith(yield* start(roams!, { request: "r2", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`${roaming} is a checkout of`);
        expect(refused).toContain("core would not say which agents work in it");
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while an agent no Run recorded moved into it", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        let at = "";
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            at = yield* rig.addAgent("claude", rig.projectDir);
            (yield* rig.startCore()).cd("claude", roaming);
            return refusedWith(yield* start(roams!, { request: "r2", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`${roaming} is a checkout of`);
        expect(refused).toContain(`agent claude in terminal ${at} works in it`);
      }),
    ));

  test("a roaming start is refused an ended Run's checkout while a server of an agent core no longer lists may write in it", () =>
    runEffect(
      Effect.gen(function* () {
        const roaming = `${rig.root}/.collie/worktrees/project/roaming`;
        const refused = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [roams] = yield* loaded(registry, [`${fixtures}/roams.workflow.ts`]);
            const first = yield* start(roams!, { request: "r1", text: { work: "fail" } });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            yield* finished(first.success.runId);
            const fs = yield* FileSystem.FileSystem;
            const control = `${dir()}/compaction/r1-worker`;
            yield* fs.makeDirectory(control, { recursive: true });
            yield* fs.writeFileString(
              `${control}/control.json`,
              asJson({
                agent: "r1-worker",
                harness: "codex",
                cwd: roaming,
                dir: control,
                endpoint: "ws://127.0.0.1:1",
                pid: process.pid,
                command: null,
                started: null,
                attempt: null,
              }),
            );
            return refusedWith(yield* start(roams!, { request: "r2", text: { work: "next" } }));
          }),
        );

        expect(refused).toContain(`${roaming} is a checkout of`);
        expect(refused).toContain("r1-worker's server may still be writing in it");
      }),
    ));

  test("a stop ends the Run's agent and keeps its Task, and a resume starts the work again", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([null, { verdict: "clean" }]);
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              task: task.id,
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            yield* until(
              () => rig.cmds().pipe(Effect.orDie),
              (cmds) => cmds.includes("terminal.send"),
            );
            yield* registry.control({ runId, control: "stop", set: true });
            const stopped = yield* until(
              () => registry.view(runId),
              (seen) => seen?.status.status === "suspended",
            );
            expect(stopped?.controls).toEqual(["stop"]);
            expect(yield* rig.cmds()).toContain("terminal.kill");
            yield* registry.control({ runId, control: "stop", set: false });
            return yield* finished(runId);
          }),
        );

        expect(view?.status.status).toBe("complete");
        const cmds = yield* rig.cmds();
        expect(Arr.filter(cmds, (cmd) => cmd === "terminal.kill")).toHaveLength(1);
        expect(launchedIn(yield* rig.calls())).toHaveLength(2);
        expect(view?.task).toBe(task.id);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a stop that cannot close the Run's agent says so rather than confirming it", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([null]);
        const stopped = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              task: task.id,
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            yield* until(
              () => rig.cmds().pipe(Effect.orDie),
              (cmds) => cmds.includes("terminal.send"),
            );
            return yield* registry.control({
              runId: started.success.runId,
              control: "stop",
              set: true,
            });
          }),
          {
            herdr: new (class extends Herdr {
              override terminalKill() {
                return Effect.fail(new HerdrError({ message: "terminal is busy", detail: "" }));
              }
            })(env()),
          },
        );
        expect(Arr.join(stopped.left, "\n")).toContain("would not close (terminal is busy)");
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("an offer of a plan that spans repositories is refused, and says how to build each", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const repo of ["api", "web"]) {
          yield* fs.makeDirectory(`${rig.projectDir}/${repo}/.git`, { recursive: true });
        }
        const outcome = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [planned] = yield* loaded(registry, [
              `${fixtures}/planned.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
            ]);
            const started = yield* start(planned!, { request: "r1", text: { goal: "two repos" } });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            yield* finished(runId);
            const issues = `${runDir(dir(), runId)}/plan/issues`;
            yield* fs.makeDirectory(issues, { recursive: true });
            yield* fs.writeFileString(`${issues}/01-api.md`, "# The api\n\n**Repo:** api\n");
            yield* fs.writeFileString(
              `${issues}/02-web.md`,
              "# The web\n\n**Repo:** web\n\n**Blocked by:** 01\n",
            );
            return {
              offers: yield* registry.offers(runId),
              invoked: yield* registry
                .invoke({ runId, offer: "build-it", input: {}, request: "r2" })
                .pipe(Effect.result),
              rows: yield* (yield* Store).runs,
            };
          }),
        );

        expect(outcome.offers[0]?.unavailable).toContain("spans repositories (api, web)");
        expect(refusedWith(outcome.invoked)).toContain("`collie run start builds --input work=");
        expect(outcome.rows).toHaveLength(1);
      }),
    ));

  test("a Run that asks for a worktree of its own gets one, and a fresh Task takes it as its own", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const own = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              options: { workspace: "new" },
              task: task.id,
            });
            if (own._tag === "Failure") {
              return yield* Effect.die(own.failure);
            }
            const fresh = yield* start(builds!, {
              request: "r2",
              text: { work: "Add a menu" },
              options: { workspace: "new" },
              taskLabel: "Project | Menu",
            });
            if (fresh._tag === "Failure") {
              return yield* Effect.die(fresh.failure);
            }
            return {
              own: yield* finished(own.success.runId),
              fresh: yield* finished(fresh.success.runId),
            };
          }),
        );

        expect(views.own).toMatchObject({
          task: "task-1",
          branch: `${LOGIN}/add-a-picker`,
          cwd: worktreeOf("add-a-picker"),
        });
        const fresh = yield* readTask(views.fresh?.task ?? "");
        expect(views.fresh?.cwd).toBe(worktreeOf("add-a-menu"));
        expect(fresh).toMatchObject({ label: "Project | Menu", cwd: views.fresh?.cwd });
        expect(launchedIn(yield* rig.calls())).toEqual([views.own?.cwd, views.fresh?.cwd]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a branch git already has a worktree of is given that one, never a second", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        const existing = `${rig.root}/elsewhere/add-a-picker`;
        const added = yield* exec(
          ["git", "worktree", "add", "-q", "-b", `${LOGIN}/add-a-picker`, existing],
          { cwd: rig.projectDir },
        );
        expect(added.stderr).toBe("");
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              options: { workspace: "new" },
              task: task.id,
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        expect(view).toMatchObject({ cwd: existing, workspace: null });
        expect(launchedIn(yield* rig.calls())).toEqual([existing]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  const REPORT = {
    verdict: "clean",
    findings: [],
    report: "plan/ARCHITECTURE.md",
    applied: [],
    deferred: [],
    slug: "one-registry",
    outcome: "refactor",
  };
  const SPEC = {
    verdict: "clean",
    findings: [],
    spec: "plan/SPEC.md",
    slug: "one-registry",
    outcome: "feature",
    decided: [],
  };
  const TICKETS = { verdict: "clean", findings: [], issues_dir: "plan/issues", tickets: 1 };

  const chainedFrom = (options: {
    readonly entry: string;
    readonly text: Readonly<Record<string, string>>;
    readonly decision: string;
    readonly project?: string;
  }) =>
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const store = yield* Store;
        const [parent] = yield* loaded(registry, [options.entry, shipped("implement")]);
        const started = yield* start(parent!, {
          request: "r1",
          project: options.project,
          text: options.text,
          task: "task-1",
        });
        if (started._tag === "Failure") {
          return yield* Effect.die(started.failure);
        }
        const runId = started.success.runId;
        yield* until(
          () => store.asked(runId),
          (rows) => Arr.some(rows, (row) => row.decision === options.decision),
        );
        yield* registry
          .answer({ runId, decision: options.decision, value: "Implement now", request: "a1" })
          .pipe(Effect.orDie);
        const child = `${runId}.implement`;
        const settled = yield* until(
          () =>
            Effect.all({
              parent: registry.view(runId),
              child: registry.view(child),
              launched: rig.calls().pipe(Effect.map(launchedIn), Effect.orDie),
            }),
          (seen) =>
            seen.launched.length === 2 ||
            (seen.parent !== null && isOver(seen.parent.status.status)),
        );
        return settled;
      }),
    );

  const CHAINS: ReadonlyArray<{
    readonly name: string;
    readonly outputs: ReadonlyArray<Schema.Json>;
    readonly text: Readonly<Record<string, string>>;
    readonly decision: string;
  }> = [
    {
      name: "architecture",
      outputs: [REPORT],
      text: { goal: "why are there two registries" },
      decision: "next",
    },
    {
      name: "plan",
      outputs: [SPEC, TICKETS],
      text: { goal: "make the registries one" },
      decision: "next-1",
    },
  ];

  test("a review's findings built in a full implement run are built on the branch that was reviewed", () =>
    runEffect(
      Effect.gen(function* () {
        yield* aTask;
        yield* approvedByOperator;
        const origin = `${rig.root}/origin.git`;
        for (const args of [
          ["init", "--quiet", "--bare", origin],
          ["branch", "picker"],
          ["remote", "add", "origin", origin],
          ["push", "--quiet", "origin", "master", "picker"],
        ]) {
          yield* exec(["git", ...args], { cwd: rig.projectDir });
        }
        const finding = { severity: "major", title: "the guard is backwards", file: "a.ts" };
        yield* rig.queueOutputs([
          { verdict: "findings", findings: [finding] },
          {
            verdict: "findings",
            summary: "One thing.",
            findings: [finding],
            dropped: [],
            fixed: [],
          },
        ]);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const [review] = yield* loaded(registry, [shipped("review"), shipped("implement")]);
            const started = yield* start(review!, {
              request: "r1",
              text: { target: "branch:master...picker" },
              task: "task-1",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const runId = started.success.runId;
            yield* until(
              () => store.asked(runId),
              (rows) => Arr.some(rows, (row) => row.decision === "post-1"),
            );
            yield* registry
              .answer({
                runId,
                decision: "post-1",
                value: "Fix findings in a full implement run",
                request: "a1",
              })
              .pipe(Effect.orDie);
            return yield* until(
              () =>
                Effect.all({
                  parent: registry.view(runId),
                  child: registry.view(`${runId}.implement`),
                }),
              (both) =>
                both.child?.branch != null ||
                (both.parent !== null && isOver(both.parent.status.status)),
            );
          }),
        );

        expect(seen.parent?.status.status === "failed" ? seen.parent.status.reason : "").toBe("");
        expect(seen.child).toMatchObject({ branch: "picker", task: "task-1" });
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  for (const chain of CHAINS) {
    test(`${chain.name} chained into implement: one Task, the build on its own worktree`, () =>
      runEffect(
        Effect.gen(function* () {
          yield* aTask;
          yield* approvedByOperator;
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (made) =>
            made.restore(),
          );
          const api = yield* serveForges(
            yield* forgeOnPath(bin, "gitlab", {
              installed: true,
              loggedIn: ["gitlab.example.com"],
              login: LOGIN,
              mrs: [],
            }),
          );
          yield* rig.queueOutputs(chain.outputs);
          const seen = yield* chainedFrom({
            entry: shipped(chain.name),
            text: chain.text,
            decision: chain.decision,
          }).pipe(
            Effect.provide(
              ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
            ),
          );

          const worktree = worktreeOf("one-registry");
          expect(seen.parent).toMatchObject({
            task: "task-1",
            cwd: rig.projectDir,
            workspace: null,
          });
          expect(seen.child).toMatchObject({
            task: "task-1",
            cwd: worktree,
            branch: `${LOGIN}/one-registry`,
            workspace: null,
          });
          expect(seen.child?.options.workspace).toBeUndefined();
          expect(launchedIn(yield* rig.calls())).toEqual([rig.projectDir, worktree]);
          expect(yield* listTasks).toHaveLength(1);
        }).pipe(Effect.provide(recordsAt(dir())), Effect.scoped),
      ));

    test(`${chain.name} started in a directory that is not a repository cannot chain into implement`, () =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const container = `${rig.root}/gitlab.example.com`;
          yield* fs.makeDirectory(container, { recursive: true });
          yield* aTask;
          yield* rig.queueOutputs(chain.outputs);
          const seen = yield* chainedFrom({
            entry: shipped(chain.name),
            text: chain.text,
            decision: chain.decision,
            project: container,
          });

          expect(seen.child).toBeNull();
          const status = seen.parent?.status;
          expect(status?.status === "failed" ? status.reason : "").toContain(container);
          expect(yield* fs.exists(`${rig.root}/.collie/worktrees`)).toBe(false);
          expect(launchedIn(yield* rig.calls())).toEqual([container]);
        }).pipe(Effect.provide(recordsAt(dir()))),
      ));
  }

  test("a fresh start about a branch an open Task works is that Task's; one about no branch is new", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const views = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds, targeted, hello] = yield* loaded(registry, [
              `${fixtures}/builds.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
              `${fixtures}/hello.workflow.ts`,
            ]);
            const ids: Array<string> = [];
            for (const [generation, ask] of [
              [
                builds!,
                { request: "r1", text: { work: "Add a picker" }, taskLabel: "Project | P" },
              ],
              [
                targeted!,
                {
                  request: "r2",
                  text: { target: `branch:master...${LOGIN}/add-a-picker` },
                  taskLabel: "Project | Review",
                },
              ],
              [hello!, { request: "r3", text: { name: "you" }, taskLabel: "Project | Hello" }],
              [
                hello!,
                {
                  request: "r4",
                  project: worktreeOf("add-a-picker"),
                  text: { name: "there" },
                  taskLabel: "Project | There",
                },
              ],
            ] as const) {
              const started = yield* start(generation, ask);
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              ids.push(started.success.runId);
              yield* finished(started.success.runId);
            }
            return yield* Effect.forEach(ids, (id) => registry.view(id));
          }),
        );

        const [build, review, hello, there] = views;
        expect(review?.task).toBe(build?.task);
        expect(hello?.task).not.toBe(build?.task);
        expect(there?.task).not.toBe(build?.task);
        expect(new Set(Arr.map(views, (view) => view?.task)).size).toBe(3);
      }),
    ));

  const builtByAChild = (
    registry: typeof Registry.Service,
    chain: Generation,
    task: string,
    mr = "",
  ) =>
    Effect.gen(function* () {
      const started = yield* start(chain, {
        request: `built-${task}`,
        task,
        text: mr === "" ? {} : { mr },
      });
      if (started._tag === "Failure") {
        return yield* Effect.die(started.failure);
      }
      yield* finished(started.success.runId);
      return started.success.runId;
    });

  const elsewhere = (hello: Generation) =>
    Effect.gen(function* () {
      const started = yield* start(hello, {
        request: "r-elsewhere",
        text: { name: "you" },
        taskLabel: "Project | Elsewhere",
      });
      if (started._tag === "Failure") {
        return yield* Effect.die(started.failure);
      }
      yield* finished(started.success.runId);
      return started.success.runId;
    });

  const MR_URL = "https://gitlab.example.com/group/app/-/merge_requests/355";
  const MR_TARGET = "mr:gitlab.example.com/group/app!355";

  test("a fresh start on the branch an open Task's child built joins that Task, with no parent", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const review = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains, , targeted, hello] = yield* loaded(registry, [
              `${fixtures}/chains.workflow.ts`,
              `${fixtures}/builds.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
              `${fixtures}/hello.workflow.ts`,
            ]);
            const other = yield* elsewhere(hello!);
            const built = yield* builtByAChild(registry, chains!, task.id);
            storeReads.length = 0;
            const started = yield* start(targeted!, {
              request: "r-review",
              text: { target: `branch:master...${LOGIN}/add-a-picker` },
              taskLabel: "Project | Review",
            });
            const read = [...storeReads];
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return { view: yield* finished(started.success.runId), read, other, built };
          }),
        );

        expect(review.view).toMatchObject({ task: "task-1", parent: null });
        expect(review.read).toEqual([`branch:${review.built}.build`]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a fresh start on the merge request an open Task's child opened joins that Task, with no parent", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        const release = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains, , targeted, hello] = yield* loaded(registry, [
              `${fixtures}/chains-and-opens.workflow.ts`,
              `${fixtures}/opens.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
              `${fixtures}/hello.workflow.ts`,
            ]);
            yield* elsewhere(hello!);
            const built = yield* builtByAChild(registry, chains!, task.id, MR_URL);
            storeReads.length = 0;
            const started = yield* start(targeted!, {
              request: "r-release",
              text: { target: MR_TARGET },
              taskLabel: "Project | Release",
            });
            const read = [...storeReads];
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return {
              view: yield* finished(started.success.runId),
              read,
              built,
              placed: started.success.runId,
            };
          }),
        );

        expect(release.view).toMatchObject({ task: "task-1", parent: null });
        expect(new Set(release.read)).toEqual(
          new Set([`mr:${release.built}.build`, `mr:${release.placed}`]),
        );
        expect(release.read).toHaveLength(2);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  const builtFromItsPlan = (mrState: MrState | null) =>
    Effect.gen(function* () {
      const task = yield* aTask;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      return yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const fs = yield* FileSystem.FileSystem;
          const [chains, , builds] = yield* loaded(registry, [
            `${fixtures}/chains-and-opens.workflow.ts`,
            `${fixtures}/opens.workflow.ts`,
            `${fixtures}/builds.workflow.ts`,
          ]);
          const planner = yield* builtByAChild(registry, chains!, task.id, MR_URL);
          const plan = `${runDir(dir(), planner)}/plan`;
          yield* fs.makeDirectory(plan, { recursive: true });
          yield* fs.writeFileString(`${plan}/SPEC.md`, "# Add a picker\n");
          if (mrState !== null) {
            yield* storedAnswers(dir(), new Map([["gitlab.example.com/group/app!355", mrState]]));
          }
          const started = yield* start(builds!, {
            request: "r-by-hand",
            text: { work: plan },
            taskLabel: "Project | By hand",
          });
          if (started._tag === "Failure") {
            return yield* Effect.die(started.failure);
          }
          return { runId: started.success.runId, view: yield* finished(started.success.runId) };
        }),
      );
    });

  test("a build started from another Run's plan directory is on that Run's Task branch, in its Task", () =>
    runEffect(
      Effect.gen(function* () {
        const { view } = yield* builtFromItsPlan(null);

        expect(view).toMatchObject({ branch: `${LOGIN}/add-a-picker`, task: "task-1" });
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a build started from a plan whose branch has merged is on a fresh branch named by the Run", () =>
    runEffect(
      Effect.gen(function* () {
        const { runId, view } = yield* builtFromItsPlan("merged");

        expect(view?.branch).toBe(`${LOGIN}/${runId}`);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  const archive = (task: string) => CardRows.use((rows) => rows.write([], [], [{ task, at: 1 }]));

  const archivedAt = (task: string) =>
    CardRows.use((rows) => Effect.map(rows.archive, (archive) => archive.get(task)?.archived));

  test("a start that found a Task retention forgets before it is placed opens a Task of its own", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const review = { target: `branch:master...${LOGIN}/add-a-picker` };
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds, targeted] = yield* loaded(registry, [
              `${fixtures}/builds.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
            ]);
            const first = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            const done = yield* finished(first.success.runId);
            const forgotten = done?.task ?? "";
            yield* archive(forgotten);
            const joining = yield* withTaskLock(
              forgotten,
              Effect.gen(function* () {
                const before = lockedFor.length;
                const joining = yield* Effect.forkChild(
                  start(targeted!, { request: "r2", text: review, taskLabel: "Project | Review" }),
                );
                yield* until(
                  () => Effect.sync(() => lockedFor.slice(before)),
                  (asked) => asked.includes(forgotten),
                );
                yield* registry.retire([done?.runId ?? ""]);
                yield* removeTask(forgotten);
                yield* CardRows.use((rows) => rows.forget([forgotten]));
                return joining;
              }),
            );
            const second = yield* Fiber.join(joining);
            if (second._tag === "Failure") {
              return yield* Effect.die(second.failure);
            }
            const view = yield* finished(second.success.runId);
            return { forgotten, task: view?.task ?? "", record: yield* readTask(view?.task ?? "") };
          }),
        );

        expect(seen.task).not.toBe(seen.forgotten);
        expect(seen.record).toMatchObject({ id: seen.task, label: "Project | Review" });
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a start carrying a Task that retention forgets before it is placed opens a Task of its own", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const first = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (first._tag === "Failure") {
              return yield* Effect.die(first.failure);
            }
            const done = yield* finished(first.success.runId);
            const forgotten = done?.task ?? "";
            yield* archive(forgotten);
            const following = yield* withTaskLock(
              forgotten,
              Effect.gen(function* () {
                const following = yield* Effect.forkChild(
                  start(builds!, { request: "r2", text: { work: "Follow up" }, task: forgotten }),
                );
                yield* until(
                  () => store.runs,
                  (rows) =>
                    Arr.some(
                      rows,
                      (row) =>
                        row.run !== done?.runId &&
                        pipe_(row.placing ?? "", Str.includes('"placed"')),
                    ),
                );
                yield* registry.retire([done?.runId ?? ""]);
                yield* removeTask(forgotten);
                return following;
              }),
            );
            const second = yield* Fiber.join(following);
            if (second._tag === "Failure") {
              return yield* Effect.die(second.failure);
            }
            const view = yield* finished(second.success.runId);
            return { forgotten, task: view?.task ?? "", record: yield* readTask(view?.task ?? "") };
          }),
        );

        expect(seen.task).not.toBe(seen.forgotten);
        expect(seen.record).toMatchObject({ id: seen.task });
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("the first start of this version archives a folded Task, and run show still reads its Run", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const ran = yield* hosted(
          Effect.gen(function* () {
            const [generation] = yield* loaded(yield* Registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(generation!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );
        const runId = ran?.runId ?? "";
        const task = ran?.task ?? "";
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO collie_cards (task, view, digest, due, at) VALUES (${task}, NULL, 'd', NULL, 1)
          ON CONFLICT (task) DO UPDATE SET view = NULL
        `;
        yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 33`;
        yield* sql`DROP TABLE collie_archive`;

        yield* migrate(undefined);

        const finishedAt = yield* finishedOnRecord(`${dir()}/runs/${runId}`);
        expect(yield* archivedAt(task)).toBe(epochMs(finishedAt ?? ""));
        const cards = yield* sql<{ readonly task: string }>`SELECT task FROM collie_cards`;
        expect(Arr.map(cards, (row) => row.task)).not.toContain(task);
        expect(
          yield* hosted(Effect.flatMap(Registry, (registry) => registry.view(runId))),
        ).toMatchObject({ runId, task, status: { status: "complete" } });
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a fresh start on an archived Task's merge request joins it and makes it Live", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        yield* rig.queueOutputs([{ verdict: "released" }]);
        const release = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [chains, , releases] = yield* loaded(registry, [
              `${fixtures}/chains-and-opens.workflow.ts`,
              `${fixtures}/opens.workflow.ts`,
              `${fixtures}/releases.workflow.ts`,
            ]);
            yield* builtByAChild(registry, chains!, task.id, MR_URL);
            yield* archive(task.id);
            const started = yield* start(releases!, {
              request: "r-release",
              text: { mr: MR_TARGET },
              taskLabel: "Project | Release",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        expect(release).toMatchObject({
          task: "task-1",
          parent: null,
          status: { status: "complete" },
        });
        expect(yield* archivedAt("task-1")).toBeNull();
        expect(launchedIn(yield* rig.calls()).at(-1)).toBe(rig.projectDir);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a fresh start on a merge request two Tasks share joins the one whose Run had it first", () =>
    runEffect(
      Effect.gen(function* () {
        for (const [id, created] of [
          ["task-old", "2026-09-01T00:00:00.000Z"],
          ["task-new", "2026-09-20T00:00:00.000Z"],
        ] as const) {
          yield* writeTask({
            id,
            workspace: `w-${id}`,
            label: `Project | ${id}`,
            cwd: rig.projectDir,
            created_at: created,
          });
        }
        const fresh = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [targeted] = yield* loaded(registry, [`${fixtures}/targeted.workflow.ts`]);
            for (const task of ["task-new", "task-old"]) {
              const named = yield* start(targeted!, {
                request: `r-${task}`,
                text: { target: MR_TARGET },
                task,
              });
              if (named._tag === "Failure") {
                return yield* Effect.die(named.failure);
              }
              yield* finished(named.success.runId);
            }
            const started = yield* start(targeted!, {
              request: "r-fresh",
              text: { target: MR_TARGET },
              taskLabel: "Project | Release",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        expect(fresh?.task).toBe("task-new");
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a fresh start joins the Task whose merge request it names in any case, and only on its host", () =>
    runEffect(
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w-task-1",
          label: "Project | task-1",
          cwd: rig.projectDir,
          created_at: "2026-09-01T00:00:00.000Z",
        });
        const [shouted, elsewhere] = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [targeted] = yield* loaded(registry, [`${fixtures}/targeted.workflow.ts`]);
            const named = yield* start(targeted!, {
              request: "r-task",
              text: { target: MR_TARGET },
              task: "task-1",
            });
            if (named._tag === "Failure") {
              return yield* Effect.die(named.failure);
            }
            yield* finished(named.success.runId);
            return yield* Effect.forEach(
              ["mr:GitLab.example.com/Group/App!355", "mr:gitlab.other.com/group/app!355"],
              (target, at) =>
                Effect.gen(function* () {
                  const started = yield* start(targeted!, {
                    request: `r-fresh-${at}`,
                    text: { target },
                    taskLabel: "Project | Release",
                  });
                  if (started._tag === "Failure") {
                    return yield* Effect.die(started.failure);
                  }
                  return yield* finished(started.success.runId);
                }),
            );
          }),
        );

        expect(shouted?.task).toBe("task-1");
        expect(elsewhere?.task).not.toBe("task-1");
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a legacy bare merge request target joins the Task given it in full in its checkout, and the reverse", () =>
    runEffect(
      Effect.gen(function* () {
        for (const [id, first, fresh] of [
          ["task-full", MR_TARGET, "mr:355"],
          ["task-bare", "mr:356", "mr:gitlab.example.com/group/app!356"],
        ] as const) {
          yield* writeTask({
            id,
            workspace: `w-${id}`,
            label: `Project | ${id}`,
            cwd: rig.projectDir,
            created_at: "2026-09-01T00:00:00.000Z",
          });
          const joined = yield* hosted(
            Effect.gen(function* () {
              const registry = yield* Registry;
              const [targeted] = yield* loaded(registry, [`${fixtures}/targeted.workflow.ts`]);
              const named = yield* start(targeted!, {
                request: `r-${id}`,
                text: { target: first },
                task: id,
              });
              if (named._tag === "Failure") {
                return yield* Effect.die(named.failure);
              }
              yield* finished(named.success.runId);
              const started = yield* start(targeted!, {
                request: `r-${id}-fresh`,
                text: { target: fresh },
                taskLabel: "Project | Release",
              });
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              return yield* finished(started.success.runId);
            }),
          );
          expect(joined?.task).toBe(id);
        }
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("after an upgrade a start joins the older Run given its merge request as its target, never one that only mentions it", () =>
    runEffect(
      Effect.gen(function* () {
        const older = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [noted, targeted] = yield* loaded(registry, [
              `${fixtures}/noted.workflow.ts`,
              `${fixtures}/targeted.workflow.ts`,
            ]);
            const mentions = yield* start(noted!, {
              request: "r-mentions",
              text: { note: MR_URL },
              taskLabel: "Project | Mentions",
            });
            const given = yield* start(targeted!, {
              request: "r-given",
              text: { target: "mr:355" },
              taskLabel: "Project | Given",
            });
            if (mentions._tag === "Failure" || given._tag === "Failure") {
              return yield* Effect.die("an older Run was not started");
            }
            return {
              mentions: (yield* registry.view(mentions.success.runId))?.task,
              given: (yield* finished(given.success.runId))?.task,
            };
          }),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM collie_run_mrs`;
        yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 34`;
        yield* migrate(undefined);

        const fresh = yield* hosted(
          Effect.gen(function* () {
            const [targeted] = yield* loaded(yield* Registry, [`${fixtures}/targeted.workflow.ts`]);
            const started = yield* start(targeted!, {
              request: "r-fresh",
              text: { target: MR_TARGET },
              taskLabel: "Project | Fresh",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        expect(older.mentions).not.toBe(older.given);
        expect(fresh?.task).toBe(older.given);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  for (const [closed, given] of [
    [
      "kept in a Herdr 1 workspace",
      (task: TaskRecord) => writeTask({ ...task, workspace: "w-herdr" }),
    ],
  ] as const) {
    test(`a fresh start on the branch of a Task ${closed} is a Task of its own`, () =>
      runEffect(
        Effect.gen(function* () {
          const task = yield* aTask;
          yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "clean" }]);
          const review = yield* hosted(
            Effect.gen(function* () {
              const registry = yield* Registry;
              const [chains, , targeted] = yield* loaded(registry, [
                `${fixtures}/chains.workflow.ts`,
                `${fixtures}/builds.workflow.ts`,
                `${fixtures}/targeted.workflow.ts`,
              ]);
              yield* builtByAChild(registry, chains!, task.id);
              yield* given(task);
              const started = yield* start(targeted!, {
                request: "r-review",
                text: { target: `branch:master...${LOGIN}/add-a-picker` },
                taskLabel: "Project | Review",
              });
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              return yield* finished(started.success.runId);
            }),
          );

          expect(review?.task).not.toBe("task-1");
          expect(review?.task).not.toBeNull();
        }).pipe(Effect.provide(recordsAt(dir()))),
      ));
  }

  test("forgetting a Run removes its row, its launches and what the engine kept of it, and leaves a claim alone", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const sql = yield* SqlClient.SqlClient;
            const [hello] = yield* loaded(registry, [`${fixtures}/hello.workflow.ts`]);
            const ids: Array<string> = [];
            for (const request of ["r1", "r2"]) {
              const started = yield* start(hello!, { request, text: { name: "you" } });
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              ids.push(started.success.runId);
              yield* finished(started.success.runId);
            }
            const gone = ids[0]!;
            const kept = ids[1]!;
            const execution = (yield* store.run(gone))!.execution;
            // WARNING: a claim the engine never accepted; recovery would hand it over.
            yield* store.admit({
              request: "r-claim",
              run: "run-claimed",
              workflow: hello!.id,
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              generation: hello!.name,
              execution: "e-claimed",
              task: null,
              parent: null,
            });

            const count = sql<{
              readonly n: number;
            }>`SELECT count(*) AS n FROM cluster_messages WHERE entity_id = ${execution}`;
            const before = (yield* count)[0]?.n;
            for (const runId of ids) {
              yield* recordLaunch({
                agent: `${runId}-build`,
                output: "/dev/null",
                reused: false,
                runId,
                operation: "build",
                role: "implementer",
                workflow: hello!.id,
                harness: "claude",
                agentSession: { kind: "id", value: `${runId}-session` },
              });
            }
            const forgotten = yield* registry.retire([gone, "run-claimed"]);
            const messages = yield* count;
            return {
              launches: {
                gone: yield* readLaunches(gone),
                kept: Arr.map(yield* readLaunches(kept), (one) => one.agent),
              },
              forgotten,
              view: yield* registry.view(gone),
              other: yield* registry.view(kept),
              listed: Arr.map(yield* registry.scoped({ _tag: "live" }), (one) => one.runId),
              claim: yield* store.run("run-claimed"),
              before,
              messages: messages[0]?.n,
            };
          }),
        );

        expect(seen.forgotten).toHaveLength(1);
        expect(seen.view).toBeNull();
        expect(seen.listed).not.toContain(seen.forgotten?.[0]);
        expect(seen.listed).toContain(seen.other!.runId);
        expect(seen.other?.status.status).toBe("complete");
        expect(seen.claim).not.toBeNull();
        expect(seen.before).toBeGreaterThan(0);
        expect(seen.messages).toBe(0);
        expect(seen.launches).toEqual({ gone: [], kept: [`${seen.other!.runId}-build`] });
      }),
    ));

  const stalled = Layer.effect(WorkflowEngine.WorkflowEngine)(
    Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
      ...engine,
      // WARNING: the same arguments reach the real engine; only a discarded send stalls.
      execute: ((workflow, options) =>
        options.discard
          ? Effect.never
          : engine.execute(workflow, options)) as typeof engine.execute,
    })),
  );

  test("a start the engine never takes is refused within a bound, and stays recorded for the next host", () =>
    runEffect(
      Effect.gen(function* () {
        const task = yield* aTask;
        const outcome = yield* Effect.gen(function* () {
          const registry = yield* Registry;
          const [quiet] = yield* loaded(registry, [`${fixtures}/quiet.workflow.ts`]);
          const started = yield* start(quiet!, { request: "r1", task: task.id });
          const pending = yield* (yield* Store).pending;
          return { reason: refusedWith(started), pending: Arr.map(pending, (row) => row.request) };
        }).pipe(
          Effect.provide(
            registryLayer(dir(), {
              userDir: rig.userDir,
            }).pipe(
              Layer.provideMerge(stalled),
              Layer.provideMerge(agentsLayer(hostOf())),
              Layer.provideMerge(
                foundationLayer({
                  dir: dir(),
                  userDir: rig.userDir,
                }),
              ),
            ),
          ),
          Effect.scoped,
          Effect.orDie,
        );
        expect(outcome.reason).toContain("the next host start hands it over");
        expect(outcome.pending).toEqual(["r1"]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a host whose recovery stalls on the engine still serves before that hand-over gives up", () =>
    runEffect(
      Effect.gen(function* () {
        yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [quiet] = yield* loaded(registry, [`${fixtures}/quiet.workflow.ts`]);
            const payload = { runId: "run-left", input: {} };
            yield* (yield* Store).admit({
              request: "r1",
              run: "run-left",
              workflow: "quiet",
              project: rig.projectDir,
              input: payload.input,
              provenance: {},
              options: {},
              generation: quiet!.name,
              execution: yield* quiet!.registration.workflow.executionId(payload),
              task: null,
              parent: null,
            });
          }),
        );

        const before = yield* Clock.currentTimeMillis;
        const served = yield* Effect.gen(function* () {
          const held = yield* (yield* Registry).registrations;
          const pending = yield* (yield* Store).pending;
          return { live: held.live, pending: Arr.map(pending, (row) => row.run) };
        }).pipe(
          Effect.provide(
            registryLayer(dir(), {
              userDir: rig.userDir,
            }).pipe(
              Layer.provideMerge(stalled),
              Layer.provideMerge(agentsLayer(hostOf())),
              Layer.provideMerge(
                foundationLayer({
                  dir: dir(),
                  userDir: rig.userDir,
                }),
              ),
            ),
          ),
          Effect.scoped,
          Effect.orDie,
        );
        expect(served.live).toHaveLength(1);
        expect(served.pending).toEqual(["run-left"]);
        expect((yield* Clock.currentTimeMillis) - before).toBeLessThan(30_000);
      }),
    ));

  const REVIEWED = "branch:master...feature";

  const git = (...args: Array<string>) =>
    exec(["git", ...args], { cwd: rig.projectDir }).pipe(Effect.map((ran) => Str.trim(ran.stdout)));

  const cutsOf = () =>
    Effect.all([
      git("worktree", "list", "--porcelain"),
      git("branch", "--format=%(refname:short)"),
    ]);

  const startWith = (
    generation: Generation,
    request: string,
    input: Readonly<Record<string, Schema.Json>>,
    parent: string | null = null,
  ) =>
    Registry.pipe(
      Effect.flatMap((registry) =>
        registry.start({ generation, request, project: rig.projectDir, input, text: {}, parent }),
      ),
      Effect.orDie,
    );

  test("a Stage child its parent awaits works in the parent's clean checkout at the merge request's head, and cuts nothing", () =>
    runEffect(
      Effect.gen(function* () {
        yield* git("branch", "feature");
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [awaits] = yield* loaded(registry, [
              `${fixtures}/awaits-checkout.workflow.ts`,
              `${fixtures}/checks-out.workflow.ts`,
            ]);
            const started = yield* startWith(awaits!, "r1", {
              work: "Ship the picker",
              mr: REVIEWED,
              child: "checks-out",
            });
            return yield* finished(started.runId);
          }),
        );

        const parent = view?.cwd ?? "";
        expect(parent).toStartWith(`${rig.root}/.collie/worktrees/project/${LOGIN}/`);
        expect(view?.status).toEqual({ status: "complete", value: `${parent} ${parent}` });
        const [list, branches] = yield* cutsOf();
        expect(
          Arr.filter(Str.split(list, "\n"), (line) => pipe_(line, Str.startsWith("worktree "))),
        ).toEqual([`worktree ${rig.projectDir}`, `worktree ${parent}`]);
        expect(Str.split(branches, "\n")).toEqual(["feature", "master", view?.branch ?? ""]);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(`${dir()}/runs/${view?.runId}.stage-1/log.txt`)).toContain(
          `working in ${parent}, Run ${view?.runId}'s checkout`,
        );
      }),
    ));

  test("a child its parent awaits that does not ask for its starter's checkout cuts its own", () =>
    runEffect(
      Effect.gen(function* () {
        yield* git("branch", "feature");
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [awaits] = yield* loaded(registry, [
              `${fixtures}/awaits-checkout.workflow.ts`,
              `${fixtures}/checks-out.workflow.ts`,
            ]);
            const started = yield* startWith(awaits!, "r1", {
              work: "Ship the picker",
              mr: REVIEWED,
              child: "checks-out",
              inStarter: false,
            });
            return yield* finished(started.runId);
          }),
        );

        const parent = view?.cwd ?? "";
        expect(view?.status).toEqual({
          status: "complete",
          value: `${parent} ${rig.root}/.collie/worktrees/project/feature`,
        });
      }),
    ));

  test.each([
    { awaits: "nothing", parent: "placed" },
    { awaits: "another child", parent: "awaits-checkout" },
  ])("a Stage whose starting Run awaits $awaits cuts its own checkout", ({ parent: which }) =>
    runEffect(
      Effect.gen(function* () {
        yield* git("branch", "feature");
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [parent, checksOut] = yield* loaded(registry, [
              `${fixtures}/${which}.workflow.ts`,
              `${fixtures}/checks-out.workflow.ts`,
              `${fixtures}/asks.workflow.ts`,
            ]);
            const work = "Ship the picker";
            const started = yield* startWith(
              parent!,
              "r1",
              which === "placed"
                ? { work, ending: "succeed" }
                : { work, mr: REVIEWED, child: "asks" },
            );
            if (which === "placed") {
              yield* finished(started.runId);
            } else {
              yield* until(
                () => registry.view(`${started.runId}.asks-1`),
                (child) => child?.status.status === "suspended",
              );
            }
            const stage = yield* startWith(checksOut!, "r2", { mr: REVIEWED }, started.runId);
            return yield* finished(stage.runId);
          }),
        );

        expect(view?.status).toEqual({
          status: "complete",
          value: `${rig.root}/.collie/worktrees/project/feature`,
        });
      }),
    ),
  );

  test.each([
    { workflow: "stage", offer: "stage-again" },
    { workflow: "release", offer: "release-again" },
  ])(
    "a $workflow refused its checkout lists $offer as unavailable while every path is held, and as available once one is freed",
    ({ workflow, offer }) =>
      runEffect(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const helle = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({ port: 0, fetch: () => Response.json({ user_id: LOGIN }) }),
            ),
            (server) => Effect.promise(() => server.stop(true)),
          );
          helleUrl = `http://127.0.0.1:${helle.port}`;
          yield* fs.makeDirectory(`${rig.root}/.config/helle`, { recursive: true });
          yield* fs.writeFileString(
            `${rig.root}/.config/helle/env`,
            "HELLE_API_TOKEN=fixture-token\n",
          );
          yield* git("branch", "feature");
          const first = `${rig.root}/.collie/worktrees/project/feature`;
          for (const slot of [first, `${first}-2`, `${first}-3`]) {
            yield* fs.makeDirectory(slot, { recursive: true });
          }
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (made) =>
            made.restore(),
          );
          const api = yield* serveForges(
            yield* forgeOnPath(bin, "gitlab", {
              installed: true,
              loggedIn: ["gitlab.example.com"],
              login: LOGIN,
              mrs: [
                {
                  project: "gitlab.example.com/group/app",
                  iid: "355",
                  state: "open",
                  sourceBranch: "feature",
                },
              ],
            }),
          );
          const unavailable = (registry: typeof Registry.Service, runId: string) =>
            registry
              .offers(runId)
              .pipe(
                Effect.map(
                  (offers) =>
                    Option.getOrUndefined(Arr.findFirst(offers, (one) => one.id === offer))
                      ?.unavailable,
                ),
              );

          const [held, freed] = yield* hosted(
            Effect.gen(function* () {
              const registry = yield* Registry;
              const [refused] = yield* loaded(registry, [shipped(workflow)]);
              const started = yield* startWith(refused!, "r1", { mr: MR_TARGET });
              const view = yield* finished(started.runId);
              expect(view?.status).toMatchObject({
                status: "failed",
                reason: expect.stringContaining("free one of them and retry"),
              });
              const held = yield* unavailable(registry, started.runId);
              const picked = yield* registry
                .invoke({ runId: started.runId, offer, input: {}, request: "r2" })
                .pipe(Effect.flip);
              expect(picked.reason).toContain(`does not offer "${offer}": no worktree for feature`);
              yield* fs.remove(`${first}-3`, { recursive: true });
              return [held, yield* unavailable(registry, started.runId)];
            }),
          ).pipe(
            Effect.provide(
              ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
            ),
          );

          const occupants = Arr.join(
            Arr.map(
              [first, `${first}-2`, `${first}-3`],
              (slot) => `${slot} is a checkout that does not say which repository it belongs to`,
            ),
            "; ",
          );
          expect(held).toBe(`no worktree for feature: ${occupants}; free one of them and retry`);
          expect(freed).toBeNull();
        }).pipe(Effect.scoped),
      ),
  );

  test("a Connection deadline provided around the host is the one its start reads under", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const helle = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } }),
          ),
          (listener) => Effect.sync(() => listener.stop(true)),
        );
        helleUrl = `http://127.0.0.1:${helle.port}`;
        yield* fs.makeDirectory(`${rig.root}/.config/helle`, { recursive: true });
        yield* fs.writeFileString(
          `${rig.root}/.config/helle/env`,
          "HELLE_API_TOKEN=fixture-token\n",
        );

        const reason = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [release] = yield* loaded(registry, [shipped("release")]);
            return refusedWith(
              yield* registry
                .start({
                  generation: release!,
                  request: "r1",
                  project: rig.projectDir,
                  input: { mr: MR_TARGET },
                  text: {},
                })
                .pipe(Effect.result),
            );
          }),
        ).pipe(Effect.provideService(ConnectionDeadline, Duration.millis(1)));

        expect(reason).toContain("release needs helle");
        expect(reason).toContain("within 1ms");
        expect(reason).not.toContain("within 6s");
      }).pipe(Effect.scoped),
    ));

  const configured = (settings: string) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs
          .makeDirectory(rig.userDir, { recursive: true })
          .pipe(
            Effect.andThen(fs.writeFileString(`${rig.userDir}/config.json`, `{ ${settings} }`)),
          ),
      ),
      Effect.orDie,
    );

  test("a mutating Run works in a checkout git made under the worktrees directory, its agent labelled with its Task", () =>
    runEffect(
      Effect.gen(function* () {
        yield* configured(`"worktrees_directory": "${rig.root}/trees"`);
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const view = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [builds] = yield* loaded(registry, [`${fixtures}/builds.workflow.ts`]);
            const started = yield* start(builds!, {
              request: "r1",
              text: { work: "Add a picker" },
              taskLabel: "Project | Picker",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            return yield* finished(started.success.runId);
          }),
        );

        const worktree = `${rig.root}/trees/project/${LOGIN}/add-a-picker`;
        expect(view).toMatchObject({ cwd: worktree, workspace: null });
        expect(view?.status.status).toBe("complete");
        const task = yield* readTask(view?.task ?? "");
        expect(task).toMatchObject({ label: "Project | Picker", cwd: worktree, workspace: null });
        const launched = Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.run");
        expect(Arr.map(launched, (call) => call.params)).toEqual([
          expect.objectContaining({
            cwd: worktree,
            labels: expect.objectContaining({ task: task?.id }),
          }),
        ]);
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  test("a start on the branch of an archived Task joins it and makes it Live again, though Cleanup removed its checkout", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* withOrigin;
        yield* rig.queueOutputs([{ verdict: "clean" }]);
        const taskOf = (workflow: string, request: string, text: Record<string, string>) =>
          hosted(
            Effect.gen(function* () {
              const [generation] = yield* loaded(yield* Registry, [
                `${fixtures}/${workflow}.workflow.ts`,
              ]);
              const started = yield* start(generation!, {
                request,
                text,
                taskLabel: `Project | ${request}`,
              });
              if (started._tag === "Failure") {
                return yield* Effect.die(started.failure);
              }
              return (yield* finished(started.success.runId))?.task ?? "";
            }),
          );
        const review = { target: `branch:master...${LOGIN}/add-a-picker` };

        const first = yield* taskOf("builds", "r1", { work: "Add a picker" });
        yield* committing(rig.projectDir, "push", "--quiet", "origin", `${LOGIN}/add-a-picker`);
        yield* committing(rig.projectDir, "merge", "--quiet", "--ff-only", `${LOGIN}/add-a-picker`);
        yield* committing(rig.projectDir, "push", "--quiet", "origin", "master");
        yield* committing(
          rig.projectDir,
          "push",
          "--quiet",
          "origin",
          "--delete",
          `${LOGIN}/add-a-picker`,
        );
        expect(yield* taskOf("targeted", "r2", review)).toBe(first);

        yield* archive(first);
        const runs = yield* hosted(
          Effect.map(
            Effect.flatMap(Registry, (registry) => registry.history(null, 100)),
            (views) => Arr.map(views, (view) => factsOfView(dir(), view)),
          ),
        );
        const checkout = Option.getOrUndefined(
          Arr.findFirst(runs, (run) => run.worktree?.created_by_collie === true),
        )?.worktree?.path;
        for (const call of yield* rig.calls()) {
          const launched = Schema.decodeUnknownOption(
            Schema.Struct({ name: Schema.String, cwd: Schema.String }),
          )(call.params);
          if (
            call.cmd === "terminal.run" &&
            Option.isSome(launched) &&
            launched.value.cwd === checkout
          ) {
            yield* rig.dropAgent(launched.value.name);
          }
        }
        const swept = yield* sweep(
          [
            worktreesSweeper({
              herdr: new Herdr(env()),
              stateDir: dir(),
              runs,
              registered: [],
              cwd: rig.projectDir,
            }),
          ],
          dir(),
          "host",
        );
        expect([checkout, swept.keep, yield* fs.exists(checkout ?? "")]).toEqual([
          expect.any(String),
          [],
          false,
        ]);
        yield* committing(rig.projectDir, "branch", `${LOGIN}/add-a-picker`);
        expect(yield* archivedAt(first)).not.toBeNull();
        expect(yield* taskOf("targeted", "r3", review)).toBe(first);
        expect(yield* archivedAt(first)).toBeNull();
      }).pipe(Effect.provide(recordsAt(dir()))),
    ));

  const sharedBranchCut = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* withOrigin;
    const commitOn = (branch: string, body: string) =>
      Effect.gen(function* () {
        yield* committing(rig.projectDir, "checkout", "--quiet", branch);
        yield* fs.writeFileString(`${rig.projectDir}/shared.txt`, body);
        yield* committing(rig.projectDir, "add", "shared.txt");
        yield* committing(rig.projectDir, "commit", "--quiet", "-m", `${branch}: ${body}`);
        yield* committing(rig.projectDir, "push", "--quiet", "origin", branch);
        return yield* headOf(rig.projectDir);
      });
    yield* committing(rig.projectDir, "branch", "feature/x");
    const shared = yield* commitOn("feature/x", "the shared branch's\n");
    const master = yield* commitOn("master", "the default branch's\n");
    return { shared, master };
  });

  const onePlan = (name: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const plan = `${rig.root}/${name}`;
      yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
      yield* fs.writeFileString(`${plan}/SPEC.md`, "# The spec\n");
      yield* fs.writeFileString(`${plan}/issues/01-only.md`, "# The only one\n");
      return plan;
    });

  test("in a narrow checkout implement cuts and reads checks from the fetched branch even when its local namesake is stale", () =>
    runEffect(
      Effect.gen(function* () {
        const heads = yield* sharedBranchCut;
        const fs = yield* FileSystem.FileSystem;
        yield* committing(rig.projectDir, "switch", "-q", "feature/x");
        yield* fs.makeDirectory(`${rig.projectDir}/.collie`, { recursive: true });
        yield* fs.writeFileString(
          `${rig.projectDir}/.collie/verify.json`,
          '[{"name":"shared","executable":"true","argv":[],"cwd":"worktree"}]',
        );
        for (const args of [
          ["add", ".collie/verify.json"],
          ["commit", "-qm", "Check the shared branch"],
          ["push", "-q", "origin", "feature/x"],
          ["switch", "-q", "master"],
        ]) {
          expect((yield* committing(rig.projectDir, ...args)).exitCode).toBe(0);
        }
        const shared = yield* committing(rig.projectDir, "rev-parse", "origin/feature/x");
        for (const args of [
          ["config", "remote.origin.fetch", "+refs/heads/master:refs/remotes/origin/master"],
          ["update-ref", "-d", "refs/remotes/origin/feature/x"],
          ["branch", "-f", "feature/x", "master"],
        ]) {
          expect((yield* committing(rig.projectDir, ...args)).exitCode).toBe(0);
        }
        const onto = yield* onePlan("onto");
        const plain = yield* onePlan("plain");
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const placed = (request: string, text: Readonly<Record<string, string>>) =>
              Effect.gen(function* () {
                const started = yield* start(implement!, { request, text });
                if (started._tag === "Failure") {
                  return yield* Effect.die(started.failure);
                }
                const view = yield* until(
                  () => registry.view(started.success.runId),
                  (view) => view?.worktree?.path != null,
                );
                return {
                  head: yield* headOf(view!.worktree!.path),
                  checks: Arr.map(
                    yield* approvedIn(evidenceDir(dir(), started.success.runId)),
                    (spec) => spec.name,
                  ),
                };
              });
            return {
              onto: yield* placed("r1", { plan: onto, onto: "feature/x" }),
              plain: yield* placed("r2", { plan: plain }),
            };
          }),
        );
        expect(seen).toEqual({
          onto: { head: Str.trim(shared.stdout), checks: ["shared"] },
          plain: { head: heads.master, checks: [] },
        });
      }),
    ));

  test("a start onto a branch origin does not have is refused at admission, naming the branch, and admits no Run", () =>
    runEffect(
      Effect.gen(function* () {
        yield* sharedBranchCut;
        const plan = yield* onePlan("gone");
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const started = yield* start(implement!, {
              request: "r1",
              text: { plan, onto: "feature/gone" },
            });
            return { refused: refusedWith(started), runs: yield* (yield* Store).runs };
          }),
        );
        expect(seen.refused).toContain("feature/gone");
        expect(seen.runs).toEqual([]);
      }),
    ));

  test("where origin cannot be listed, a start onto a branch its last fetch has is admitted and one it lacks is refused", () =>
    runEffect(
      Effect.gen(function* () {
        yield* sharedBranchCut;
        expect(
          (yield* committing(
            rig.projectDir,
            "remote",
            "set-url",
            "origin",
            `${rig.root}/unreachable.git`,
          )).exitCode,
        ).toBe(0);
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [plan] = yield* loaded(registry, [shipped("plan")]);
            const fetched = yield* start(plan!, {
              request: "r1",
              text: { goal: "Build the picker", onto: "feature/x" },
            });
            const lacking = yield* start(plan!, {
              request: "r2",
              text: { goal: "Build the picker", onto: "feature/gone" },
            });
            return { fetched: fetched._tag, lacking: refusedWith(lacking) };
          }),
        );
        expect(seen.fetched).toBe("Success");
        expect(seen.lacking).toContain("feature/gone");
        expect(seen.lacking).toContain("origin could not be read");
      }),
    ));

  test("the first Run of a Task queued onto a branch is cut from that branch and keeps it as its onto", () =>
    runEffect(
      Effect.gen(function* () {
        const heads = yield* sharedBranchCut;
        const plan = yield* onePlan("queued");
        const seen = yield* hosted(
          Effect.gen(function* () {
            yield* writeTask({
              id: "task-1",
              workspace: null,
              label: "Project | Picker",
              cwd: rig.projectDir,
              created_at: "2026-09-23T00:00:00.000Z",
              instruction: "Build the picker",
              queued_at: "2026-09-23T00:00:00.000Z",
              onto: "feature/x",
            });
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            const started = yield* start(implement!, {
              request: "r1",
              text: { plan },
              task: "task-1",
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            const view = yield* until(
              () => registry.view(started.success.runId),
              (view) => view?.worktree?.path != null,
            );
            return { head: yield* headOf(view!.worktree!.path), onto: view!.input.onto };
          }),
        );
        expect(seen).toEqual({ head: heads.shared, onto: "feature/x" });
      }),
    ));

  test("a plan started onto a pattern origin's branches match is refused, though origin has a branch it matches", () =>
    runEffect(
      Effect.gen(function* () {
        yield* sharedBranchCut;
        const seen = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [plan] = yield* loaded(registry, [shipped("plan")]);
            const started = yield* start(plan!, {
              request: "r1",
              text: { goal: "Build the picker", onto: "feature/*" },
            });
            return { refused: refusedWith(started), runs: yield* (yield* Store).runs };
          }),
        );
        expect(seen.refused).toContain("feature/*");
        expect(seen.runs).toEqual([]);
      }),
    ));

  test("a child Run started without onto takes its parent's", () =>
    runEffect(
      Effect.gen(function* () {
        yield* sharedBranchCut;
        const onto = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [targets] = yield* loaded(registry, [`${fixtures}/targets.workflow.ts`]);
            const started = yield* start(targets!, {
              request: "r1",
              text: { note: "chain", onto: "feature/x" },
            });
            if (started._tag === "Failure") {
              return yield* Effect.die(started.failure);
            }
            yield* finished(started.success.runId);
            return (yield* registry.view(`${started.success.runId}.child`))?.input.onto;
          }),
        );
        expect(onto).toBe("feature/x");
      }),
    ));

  test("a Run admitted onto a branch and recovered by a host before it was placed still targets that branch", () =>
    runEffect(
      Effect.gen(function* () {
        yield* sharedBranchCut;
        const plan = yield* onePlan("recovered");
        const target = yield* hosted(
          Effect.gen(function* () {
            const registry = yield* Registry;
            const [implement] = yield* loaded(registry, [shipped("implement")]);
            yield* (yield* Store).admit({
              request: "r1",
              run: "run-recovered",
              workflow: "implement",
              project: rig.projectDir,
              input: { plan, onto: "feature/x" },
              provenance: {},
              options: {},
              generation: implement!.name,
              execution: "run-recovered",
              task: null,
              parent: null,
            });
            yield* registry.recover;
            return yield* (yield* RunRecords).control("target-branch", "run-recovered");
          }),
        );
        expect(target).toBe("feature/x");
      }),
    ));
};
