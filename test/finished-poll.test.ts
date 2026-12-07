import { Herdr } from "../src/herdr";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import type { Schema } from "effect";
import { Deferred, Effect, Exit, FileSystem, Layer, Queue, Stream } from "effect";
import type { Scope } from "effect";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { Rig } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { agentsLayer } from "../src/agents";
import { HOLD, Registry, foundationLayer, registryLayer, runDir } from "../src/engine";
import type { Generation, HostServices } from "../src/engine";
import type { RunReport, RequestedBy } from "../src/board-model";
import { Store } from "../src/store";
import { writeTask } from "../src/task";
import { socketOf } from "../src/host";
import { RunRecords } from "../src/run-records";
import { recordLaunch } from "../src/launches";
import { reportsLayer } from "../src/reports";
import { DEFAULT_AUTHORITY, writeIntent } from "../src/intent";
import type { Peer } from "../src/peers-model";

const ROOT = new URL("../", import.meta.url).pathname;

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const env = () => rig.pluginEnv({ COLLIE_ROOT: ROOT });
const dir = () => env().stateDir;

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
  runLive(fastForward(effect));

let polls: Map<string, number>;

const counted = Layer.effect(WorkflowEngine.WorkflowEngine)(
  Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
    ...engine,
    // WARNING: the same arguments reach the real engine; only the count is added.
    poll: ((workflow, execution) => {
      polls.set(execution, (polls.get(execution) ?? 0) + 1);
      return engine.poll(workflow, execution);
    }) as typeof engine.poll,
  })),
);

const hosted = <A, E>(
  run: Effect.Effect<A, E, Registry | Store | HostServices | PlatformServices | Scope.Scope>,
) =>
  Effect.suspend(() => {
    polls = new Map();
    return run;
  }).pipe(
    Effect.provide(
      registryLayer(dir(), {
        placing: {
          herdr: new Herdr(env()),
          env: env(),
        },
      }).pipe(
        Layer.provideMerge(counted),
        Layer.provideMerge(
          agentsLayer({
            dir: dir(),
            env: env(),
            herdr: new Herdr(env()),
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
            dir: dir(),
            userDir: rig.userDir,
          }),
        ),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const started = Effect.fn("FinishedPoll.started")(function* (
  generation: Generation,
  request: string,
  input: Readonly<Record<string, Schema.Json>>,
  task: string | null = null,
  requestedBy?: RequestedBy,
) {
  const registry = yield* Registry;
  const { runId } = yield* registry.start({
    requestedBy,
    generation,
    request,
    project: rig.projectDir,
    input,
    text: {},
    task,
  });
  const store = yield* Store;
  const row = yield* store.run(runId);
  return { runId, execution: row?.execution ?? "" };
});

const settled = (runId: string, status: string) =>
  Registry.pipe(
    Effect.flatMap((registry) =>
      until(
        () => registry.view(runId),
        (view) => view?.status.status === status,
      ),
    ),
  );

const loaded = (name: string) =>
  Registry.pipe(
    Effect.flatMap((registry) => registry.load(`${fixtures}/${name}.workflow.ts`)),
    Effect.map((generation) => generation),
  );

const write = (path: string, text: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs
        .makeDirectory(
          pipe_(
            path,
            Str.slice(
              0,
              Option.getOrElse(pipe_(path, Str.lastIndexOf("/")), () => -1),
            ),
          ),
          {
            recursive: true,
          },
        )
        .pipe(Effect.andThen(fs.writeFileString(path, text))),
    ),
    Effect.orDie,
  );

const REPORT: RunReport = {
  state: "delivered",
  at: "2026-10-15T00:00:00.000Z",
  note: "done",
  closed: true,
};

test("Run listings and related views given a reader still take intent and displayed controls from the Run's records", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const fs = yield* FileSystem.FileSystem;
        const run = yield* started(yield* loaded("quiet"), "reader-snapshot", {});
        yield* settled(run.runId, "complete");
        const before = yield* registry.view(run.runId);
        expect(before?.options.outcome).not.toBe("performance");
        expect(before?.controls).toEqual([]);
        yield* writeIntent(runDir(dir(), run.runId), {
          version: 1,
          run: run.runId,
          goal: "Reader snapshot",
          outcome: "performance",
          constraints: [],
          authority: DEFAULT_AUTHORITY,
          parent: null,
          history: [],
        });
        yield* RunRecords.use((records) =>
          records.setControl(HOLD, run.runId, "2026-09-14T10:00:00Z"),
        );
        const all = yield* registry.scoped({ _tag: "live" }, fs);
        expect(
          Option.getOrUndefined(Arr.findFirst(all, (view) => view.runId === run.runId)),
        ).toMatchObject({
          options: { outcome: "performance" },
          controls: [HOLD],
        });
        const related = yield* registry.related(run.runId, [], fs);
        expect(
          Option.getOrUndefined(Arr.findFirst(related, (view) => view.runId === run.runId)),
        ).toMatchObject({
          options: { outcome: "performance" },
          controls: [HOLD],
        });
        const fresh = yield* registry.view(run.runId);
        expect(fresh?.options.outcome).toBe("performance");
        expect(fresh?.controls).toEqual([HOLD]);
      }),
    ),
  ));

test("a completed Run is polled at most once across two listings, and its records are read on each", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const quiet = yield* loaded("quiet");
        const run = yield* started(quiet, "r1", {});
        yield* settled(run.runId, "complete");
        polls.delete(run.execution);

        const first = Option.getOrUndefined(
          Arr.findFirst(
            yield* registry.scoped({ _tag: "live" }),
            (view) => view.runId === run.runId,
          ),
        );
        expect(first?.report).toBeUndefined();
        expect(first?.controls).toEqual([]);

        yield* (yield* Store).reported(run.runId, REPORT);
        yield* RunRecords.use((records) =>
          records.setControl(HOLD, run.runId, "2026-09-14T10:00:00Z"),
        );
        const second = Option.getOrUndefined(
          Arr.findFirst(
            yield* registry.scoped({ _tag: "live" }),
            (view) => view.runId === run.runId,
          ),
        );

        expect(polls.get(run.execution) ?? 0).toBeLessThanOrEqual(1);
        expect(second?.status.status).toBe("complete");
        expect(second?.report?.note).toBe("done");
        expect(second?.controls).toEqual([HOLD]);
      }),
    ),
  ));

test("a failed Run is polled at most once, and says the claim it kept only while the file is there", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const retains = yield* loaded("retains");
        const run = yield* started(retains, "r1", { note: "half-merged" });
        yield* settled(run.runId, "failed");
        polls.delete(run.execution);
        const claim = `${runDir(dir(), run.runId)}/helle.json`;

        yield* write(claim, '{"slug":"project","claim":"mine"}');
        const held = Option.getOrUndefined(
          Arr.findFirst(
            yield* registry.scoped({ _tag: "live" }),
            (view) => view.runId === run.runId,
          ),
        );
        expect(held?.diagnostic).toContain("claim on project retained; recovery required");

        yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.remove(claim)));
        const gone = Option.getOrUndefined(
          Arr.findFirst(
            yield* registry.scoped({ _tag: "live" }),
            (view) => view.runId === run.runId,
          ),
        );
        expect(gone?.status.status).toBe("failed");
        expect(gone?.diagnostic).toBeNull();
        expect(polls.get(run.execution) ?? 0).toBeLessThanOrEqual(1);
      }),
    ),
  ));

test("a suspended Run is not polled again while the engine writes nothing for it, and reads complete once it finishes", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const echo = yield* loaded("echo");
        const run = yield* started(echo, "r1", { text: "hi", times: 1 });
        yield* settled(run.runId, "suspended");
        polls.delete(run.execution);

        yield* registry.scoped({ _tag: "live" });
        yield* registry.scoped({ _tag: "live" });
        expect(polls.get(run.execution)).toBeUndefined();

        yield* registry.answer({
          runId: run.runId,
          decision: "keep",
          value: "yes",
          request: "a1",
        });
        const after = yield* until(
          () => registry.scoped({ _tag: "live" }),
          (views) => Arr.some(views, (view) => view.status.status === "complete"),
        );
        expect(
          Option.getOrUndefined(Arr.findFirst(after, (view) => view.runId === run.runId))?.status
            .status,
        ).toBe("complete");
      }),
    ),
  ));

test("a listing keeps every Run, finished ones included, in the store's order", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const store = yield* Store;
        yield* writeTask({
          id: "task-1",
          workspace: null,
          label: "Project | Picker",
          cwd: rig.projectDir,
          created_at: "2026-10-15T00:00:00.000Z",
        });
        const quiet = yield* loaded("quiet");
        const runs: Array<string> = [];
        for (const [at, task] of [null, "task-1", null, "task-1"].entries()) {
          const run = yield* started(quiet, `r${at}`, {}, task);
          yield* settled(run.runId, "complete");
          runs.push(run.runId);
        }

        const rows = yield* store.runs;
        const all = yield* registry.scoped({ _tag: "live" });
        expect(Arr.map(all, (view) => view.runId)).toEqual(Arr.map(rows, (row) => row.run));
        expect(
          Arr.sortWith(
            Arr.map(all, (view) => view.runId),
            (value) => value,
            (a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0),
          ),
        ).toEqual(
          Arr.sortWith(
            runs,
            (value) => value,
            (a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0),
          ),
        );
        const ofTask = yield* registry.scoped({ _tag: "task", task: "task-1" });
        expect(Arr.map(ofTask, (view) => view.runId)).toEqual(
          Arr.map(
            Arr.filter(rows, (row) => row.task === "task-1"),
            (row) => row.run,
          ),
        );
        expect(ofTask).toHaveLength(2);
      }),
    ),
  ));

let built: Array<string | null>;

const sweeping = Effect.gen(function* () {
  built = [];
  const registry = yield* Registry;
  yield* write(socketOf(dir()), "");
  yield* Layer.build(
    reportsLayer({
      env: env(),
      installation: "this-machine",
      stamp: "test",
      linked: yield* Queue.unbounded<Peer>(),
      live: () => Effect.succeed(false),
      moved: Stream.make(undefined),
      coreMoved: Stream.never,
    }).pipe(
      Layer.provide(
        Layer.succeed(Registry)({
          ...registry,
          view: (runId) =>
            Effect.sync(() => built.push(runId)).pipe(Effect.andThen(registry.view(runId))),
          scoped: (asked) =>
            Effect.sync(() => built.push(asked._tag)).pipe(Effect.andThen(registry.scoped(asked))),
        }),
      ),
    ),
  );
});

const asker: RequestedBy = {
  run: "asker-run",
  agent: "asker",
  machine: { installation: "this-machine", name: "here" },
};

test("the reports sweep builds a view only for the Run an agent started, and never delivers its closed report again", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const quiet = yield* loaded("quiet");
        const asked = yield* started(quiet, "r0", {}, null, asker);
        yield* settled(asked.runId, "complete");
        for (const request of ["r1", "r2"]) {
          yield* settled((yield* started(quiet, request, {})).runId, "complete");
        }
        const store = yield* Store;
        yield* store.reported(asked.runId, REPORT);
        const waiting = yield* started(
          yield* loaded("asks"),
          "waiting",
          { goal: "still going" },
          null,
          asker,
        );
        yield* settled(waiting.runId, "suspended");

        yield* sweeping;
        yield* until(
          () => Effect.succeed(built),
          (views) => Arr.filter(views, (run) => run === waiting.runId).length >= 2,
        );

        expect(new Set(built)).toEqual(new Set([waiting.runId]));
        expect((yield* (yield* Registry).view(asked.runId))?.report).toEqual(REPORT);
      }),
    ),
  ));

const closeTimers = () =>
  Effect.gen(function* () {
    const registered = yield* Queue.unbounded<{
      failures: number;
      due: Deferred.Deferred<void>;
      ended: Deferred.Deferred<Exit.Exit<void>>;
    }>();
    const closeAgain = (failures: number) =>
      Effect.gen(function* () {
        const due = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<Exit.Exit<void>>();
        yield* Queue.offer(registered, { failures, due, ended });
        yield* Deferred.await(due).pipe(Effect.onExit((exit) => Deferred.succeed(ended, exit)));
      });
    return { registered, closeAgain };
  });

const closing = (core: { refuse: (method: string, code: string, message: string) => void }) =>
  Effect.gen(function* () {
    const { runId } = yield* started(yield* loaded("reported"), "closing", {});
    yield* settled(runId, "complete");
    const agent = "closing-agent";
    const terminalId = yield* rig.addAgent(agent);
    yield* recordLaunch({
      runId,
      workflow: "reported",
      operation: "close",
      role: "implementer",
      agent,
      terminalId,
      output: `${rig.root}/agent-output.json`,
      reused: false,
      harness: "claude",
    });
    core.refuse("terminal.list", "unavailable", "core cannot list agents yet");
    yield* write(socketOf(dir()), "");
    return runId;
  });

test("a report closure that failed on a transient error is retried when its backoff is due, with no roster change", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const core = yield* rig.startCore();
        const runId = yield* closing(core);
        const store = yield* Store;
        const registry = yield* Registry;
        const timers = yield* closeTimers();
        yield* Layer.build(
          reportsLayer({
            env: env(),
            installation: "this-machine",
            stamp: "test",
            linked: yield* Queue.unbounded<Peer>(),
            live: () => Effect.succeed(false),
            moved: store.watching(Effect.void),
            coreMoved: Stream.never,
            closeAgain: timers.closeAgain,
          }),
        );
        const first = yield* Queue.take(timers.registered);
        expect(first.failures).toBe(1);
        const failed = yield* until(
          () => registry.view(runId),
          (view) => pipe_(view?.report?.closure ?? "", Str.includes("core cannot say")),
        );
        expect(failed?.report?.closed).toBe(false);
        core.restore("terminal.list");
        yield* Deferred.succeed(first.due, undefined);
        const closed = yield* until(
          () => registry.view(runId),
          (view) => view?.report?.closed === true,
        );
        expect(closed?.report?.closure).toBe("The Run's agents are closed.");
      }),
    ),
  ));

test("a closure that fails again after a roster change waits out its own backoff, not the one before", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const core = yield* rig.startCore();
        yield* closing(core);
        const store = yield* Store;
        const timers = yield* closeTimers();
        const roster = yield* Queue.unbounded<void>();
        yield* Layer.build(
          reportsLayer({
            env: env(),
            installation: "this-machine",
            stamp: "test",
            linked: yield* Queue.unbounded<Peer>(),
            live: () => Effect.succeed(false),
            moved: store.watching(Effect.void),
            coreMoved: Stream.fromQueue(roster),
            closeAgain: timers.closeAgain,
          }),
        );
        const first = yield* Queue.take(timers.registered);
        yield* Queue.offer(roster, undefined);
        const second = yield* Queue.take(timers.registered);
        expect([first.failures, second.failures]).toEqual([1, 2]);
        yield* Deferred.succeed(first.due, undefined);
        expect(Exit.hasInterrupts(yield* Deferred.await(first.ended))).toBe(true);
      }),
    ),
  ));
