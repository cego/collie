import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Stream } from "effect";
import type { Scope } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { Herdr } from "../src/herdr";
import type { PlatformServices } from "../src/platform";
import { agentsLayer } from "../src/agents";
import { STOP, Registry, foundationLayer, registryLayer } from "../src/engine";
import type { Generation, HostServices } from "../src/engine";
import { CardRows, cardRowsLayer } from "../src/card-rows";
import { Store } from "../src/store";
import { Rig } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";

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
  run: Effect.Effect<
    A,
    E,
    | Registry
    | Store
    | CardRows
    | SqlClient.SqlClient
    | HostServices
    | PlatformServices
    | Scope.Scope
  >,
) =>
  Effect.suspend(() => {
    polls = new Map();
    return run;
  }).pipe(
    Effect.provide(
      registryLayer(dir(), { placing: { herdr: new Herdr(env()), env: env() } }).pipe(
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
        Layer.provideMerge(cardRowsLayer),
        Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const loaded = (name: string) =>
  Effect.flatMap(Registry, (registry) => registry.load(`${fixtures}/${name}.workflow.ts`));

const started = Effect.fn("LiveRuns.started")(function* (
  generation: Generation,
  request: string,
  input: Readonly<Record<string, string | number>>,
  task: string,
) {
  const { runId } = yield* (yield* Registry).start({
    generation,
    request,
    project: rig.projectDir,
    input,
    text: {},
    task,
  });
  return { runId, execution: (yield* (yield* Store).run(runId))?.execution ?? "" };
});

const reaches = (runId: string, status: string) =>
  Effect.flatMap(Registry, (registry) =>
    until(
      () => registry.view(runId),
      (view) => view?.status.status === status,
    ),
  );

const archive = (task: string) => CardRows.use((rows) => rows.write([], [], [{ task, at: 1 }]));

const liveNow = Effect.flatMap(Store, (store) =>
  Effect.map(
    store.runs,
    Arr.map((row) => row.run),
  ),
);

const registered = Effect.flatMap(Registry, (registry) =>
  Effect.map(registry.registrations, (held) => held.live),
);

const withHistory = () =>
  hosted(
    Effect.gen(function* () {
      const registry = yield* Registry;
      const echo = yield* loaded("echo");
      const old = yield* started(echo, "old", { text: "hi", times: 1 }, "task-old");
      yield* reaches(old.runId, "suspended");
      yield* registry.control({ runId: old.runId, control: STOP, set: true });
      const quiet = yield* loaded("quiet");
      const done = yield* started(quiet, "done", {}, "task-old");
      const live = yield* started(quiet, "live", {}, "task-live");
      yield* reaches(done.runId, "complete");
      yield* reaches(live.runId, "complete");
      yield* archive("task-old");
      return { old, done, live, echo: echo.name, quiet: quiet.name };
    }),
  );

test("archiving a Task drops its Runs from the Live set at once", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const quiet = yield* loaded("quiet");
        const kept = yield* started(quiet, "kept", {}, "task-kept");
        const gone = yield* started(quiet, "gone", {}, "task-gone");
        yield* reaches(gone.runId, "complete");
        yield* reaches(kept.runId, "complete");
        expect(yield* liveNow).toEqual([kept.runId, gone.runId]);

        yield* archive("task-gone");

        expect(yield* liveNow).toEqual([kept.runId]);
        expect((yield* (yield* Registry).view(gone.runId))?.status.status).toBe("complete");
      }),
    ),
  ));

test("a host started on History holds only Live Runs and registers only their generations", () =>
  runEffect(
    Effect.gen(function* () {
      const seeded = yield* withHistory();
      yield* hosted(
        Effect.gen(function* () {
          yield* (yield* Registry).scoped({ _tag: "live" });
          expect(yield* liveNow).toEqual([seeded.live.runId]);
          expect(polls.has(seeded.old.execution)).toBe(false);
          expect(polls.has(seeded.done.execution)).toBe(false);
          const live = yield* registered;
          expect(live).toContain(seeded.quiet);
          expect(live).not.toContain(seeded.echo);
        }),
      );
    }),
  ));

test("resuming a History Run registers its generation, makes its Task Live and runs it to the end", () =>
  runEffect(
    Effect.gen(function* () {
      const seeded = yield* withHistory();
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          expect(yield* registered).not.toContain(seeded.echo);

          const resumed = yield* registry.resume(seeded.old.runId);

          expect(resumed.applied).toBe(true);
          expect(yield* registered).toContain(seeded.echo);
          expect(
            (yield* CardRows.use((rows) => rows.archive)).get("task-old")?.archived,
          ).toBeNull();
          expect(yield* liveNow).toEqual([seeded.old.runId, seeded.done.runId, seeded.live.runId]);
          yield* reaches(seeded.old.runId, "suspended");
          yield* registry.answer({
            runId: seeded.old.runId,
            decision: "keep",
            value: "yes",
            request: "kept",
          });
          yield* reaches(seeded.old.runId, "complete");
        }),
      );
    }),
  ));

test("a History Run is read with its own generation after a restart and stays History", () =>
  runEffect(
    Effect.gen(function* () {
      const seeded = yield* withHistory();
      yield* hosted(
        Effect.gen(function* () {
          const view = yield* (yield* Registry).view(seeded.old.runId);

          expect(view?.diagnostic ?? null).toBeNull();
          expect(view?.status.status).toBe("suspended");
          expect(yield* liveNow).toEqual([seeded.live.runId]);
          expect(
            (yield* CardRows.use((rows) => rows.archive)).get("task-old")?.archived,
          ).not.toBeNull();
        }),
      );
    }),
  ));

test("a replayed start of an archived Task's Run leaves it out of the engine's watch", () =>
  runEffect(
    Effect.gen(function* () {
      const seeded = yield* withHistory();
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const quiet = yield* loaded("quiet");

          const replayed = yield* started(quiet, "done", {}, "task-old");
          yield* Effect.forkScoped(Stream.runDrain(registry.watch(seeded.live.runId)));
          yield* Effect.sleep("3 seconds");

          expect(replayed.runId).toBe(seeded.done.runId);
          expect(yield* liveNow).toEqual([seeded.live.runId]);
          expect(polls.has(seeded.done.execution)).toBe(false);
        }),
      );
    }),
  ));

test("listing History registers no generation that only History uses", () =>
  runEffect(
    Effect.gen(function* () {
      const seeded = yield* withHistory();
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const listed = yield* registry.history(null, 100);
          const paged = yield* registry.scoped({ _tag: "runs", runs: [seeded.old.runId] });

          expect(Arr.map(listed, (view) => view.runId)).toContain(seeded.old.runId);
          expect(Arr.map(paged, (view) => view.runId)).toEqual([seeded.old.runId]);
          expect(yield* registered).not.toContain(seeded.echo);
        }),
      );
    }),
  ));

const upgradeKeepsTarget = (legacy: boolean) =>
  runEffect(
    Effect.gen(function* () {
      const mrsOf = (run: string) =>
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly mr: string }>`SELECT mr FROM collie_run_mrs WHERE run = ${run}`,
        ).pipe(Effect.map(Arr.map((row) => row.mr)));
      const seeded = yield* hosted(
        Effect.gen(function* () {
          const targeted = yield* loaded("noted-target");
          const given = yield* started(
            targeted,
            "given",
            {
              notes: "https://gitlab.com/g/p/-/merge_requests/5",
              target: "https://gitlab.com/g/p/-/merge_requests/12",
            },
            "task-mr",
          );
          yield* reaches(given.runId, "complete");
          yield* archive("task-mr");
          const mrs = yield* mrsOf(given.runId);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM collie_run_mrs`;
          yield* sql`INSERT INTO collie_run_mrs_unread (run) VALUES (${given.runId})`;
          if (legacy) {
            yield* sql`UPDATE collie_generations SET hints = NULL`;
          }
          return { run: given.runId, mrs, targeted: targeted.name };
        }),
      );
      expect(seeded.mrs.length).toBe(1);
      const fs = yield* FileSystem.FileSystem;
      const staged = yield* fs.readDirectory(`${dir()}/generations`);
      yield* hosted(
        Effect.gen(function* () {
          yield* until(
            () => mrsOf(seeded.run),
            (mrs) => mrs.length > 0,
          );
          expect(yield* mrsOf(seeded.run)).toEqual(seeded.mrs);
          expect(yield* registered).not.toContain(seeded.targeted);
          expect(
            Arr.filter(
              yield* fs
                .readDirectory(`${dir()}/generations`)
                .pipe(Effect.orElseSucceed(() => staged.slice(0, 0))),
              (name) => !staged.includes(name),
            ),
          ).toEqual([]);
          const [view] = yield* (yield* Registry).history(null, 1);
          expect(view?.strategies).toEqual({ target: "diff-target" });
        }),
      );
    }),
  );

test("an upgrade keeps an archived Run's merge request without registering its generation", () =>
  upgradeKeepsTarget(false));

test("an upgrade learns the declared target of a generation registered before its hints were kept", () =>
  upgradeKeepsTarget(true));
