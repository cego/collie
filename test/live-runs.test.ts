import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Context, Effect, FileSystem, Layer, Schema, Stream } from "effect";
import * as Statement from "effect/sql/Statement";
import type { Scope } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { Herdr } from "../src/herdr";
import type { PlatformServices } from "../src/platform";
import { agentsLayer } from "../src/agents";
import { STOP, Registry, foundationLayer, registryLayer } from "../src/engine";
import type { Generation, HostServices, RunView } from "../src/engine";
import { CardRows, cardRowsLayer } from "../src/card-rows";
import { Store } from "../src/store";
import { Rig } from "./support/recorder";
import { makeRunModel } from "../src/run-model";
import type { RunModelApi } from "../src/run-model";
import { RunRecords } from "../src/run-records";
import type { RunRecordsApi } from "../src/run-records";
import { HeldRecords, StoreWrites, named } from "../src/store-writes";
import { heldAsListed, listDoor, modelListing } from "../src/door";
import type { Unlisted } from "../src/door";
import { recordsReadLayer } from "../src/records";
import { Artefacts } from "../src/artefacts";
import { Launched, Launches, readLaunches, recordLaunch } from "../src/launches";
import { NarrativeReport } from "../src/narrative-model";
import { appendMetric } from "../src/metrics";
import { factsOfView } from "../src/runs";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { isVersionProbe } from "./support/records";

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
  model?: RunModelApi,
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
        Layer.provide(
          model === undefined
            ? Layer.empty
            : Layer.mergeAll(
                Layer.succeed(StoreWrites, model.wrote),
                Layer.succeed(HeldRecords, model.heldRecords),
              ),
        ),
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

const stored = (run: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.all({
      facts: sql<{ readonly name: string; readonly data: string }>`
        SELECT name, data FROM collie_run_facts WHERE run = ${run} ORDER BY name
      `,
      controls: sql<{ readonly control: string; readonly key: string; readonly data: string }>`
        SELECT control, key, data FROM collie_controls WHERE run = ${run} ORDER BY control, key
      `,
      lines: sql<{ readonly journal: string; readonly line: string }>`
        SELECT journal, line FROM collie_run_lines WHERE run = ${run} ORDER BY journal, seq
      `,
      decisions: sql<Record<string, string | null>>`
        SELECT run, decision, prompt, options, answer, request, asker, answerer, asked, answered,
          superseded, cause, superseder, messaged, revises, reached, shortfall, shipping
        FROM collie_decisions WHERE run = ${run} ORDER BY asked, decision
      `,
    }),
  ).pipe(Effect.orDie);

const parsed = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const narrativeOf = Schema.decodeUnknownEffect(Schema.fromJsonString(NarrativeReport));
const launchedOf = Schema.decodeUnknownEffect(Schema.fromJsonString(Launched));
const JSON_COLUMNS = new Set(["answerer", "superseder", "messaged", "shipping"]);

const routedAs = (
  records: RunRecordsApi,
  run: string,
  rows: Effect.Success<ReturnType<typeof stored>>,
) =>
  Effect.all({
    facts: Effect.forEach(rows.facts, ({ name }) => records.fact(run, name)),
    under: records.factsUnder(run, ""),
    controls: Effect.forEach(rows.controls, ({ control, key }) =>
      records.control(control, run, key),
    ),
    byControl: Effect.forEach(Arr.dedupe(Arr.map(rows.controls, (row) => row.control)), (control) =>
      records.controlsOf(control, run),
    ),
    all: records.controlsIn([run]),
    lines: Effect.forEach(Arr.dedupe(Arr.map(rows.lines, (row) => row.journal)), (journal) =>
      records.lines(run, journal),
    ),
  });

const asStored = (run: string, rows: Effect.Success<ReturnType<typeof stored>>) => {
  const journals = Arr.dedupe(Arr.map(rows.lines, (row) => row.journal));
  const controls = Arr.map(rows.controls, ({ control, key, data }) => ({ control, key, data }));
  return {
    facts: Arr.map(rows.facts, (row) => row.data),
    under: Arr.map(rows.facts, ({ name, data }) => ({ name, data })),
    controls: Arr.map(rows.controls, (row) => row.data),
    byControl: Arr.map(Arr.dedupe(Arr.map(rows.controls, (row) => row.control)), (control) =>
      Arr.flatMap(rows.controls, (row) =>
        row.control === control ? [{ key: row.key, data: row.data }] : [],
      ),
    ),
    all: controls.length === 0 ? new Map() : new Map([[run, controls]]),
    lines: Arr.map(journals, (journal) =>
      Arr.flatMap(rows.lines, (row) => (row.journal === journal ? [row.line] : [])),
    ),
  };
};

const statementsOf = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let statements = 0;
    let probes = 0;
    const counting: Statement.Transformer = (self) =>
      Effect.sync(() => {
        if (isVersionProbe(self)) {
          probes++;
        } else {
          statements++;
        }
        return self;
      });
    const value = yield* read.pipe(Effect.provideService(Statement.CurrentTransformer, counting));
    return { value, statements, probes };
  });

test("a Run the door and the engine's decisions read what SQLite holds while Live, settled, archived and resumed, and from their models only while the host lists it Live", () =>
  runEffect(
    Effect.gen(function* () {
      const counter = new Int32Array(new SharedArrayBuffer(4));
      const unlinked = { counter, epoch: "e", invalidated: () => {}, disabled: () => {} };
      const doorModel = yield* makeRunModel(dir(), "installation", {
        ...unlinked,
        touched: () => {},
      });
      const model = yield* makeRunModel(dir(), "installation", {
        ...unlinked,
        touched: doorModel.heard,
      });
      const unlisted: Unlisted = {
        roster: () => model.liveRuns(),
        full: null,
        order: [],
        runs: new Map(),
      };
      const toDoor = listDoor(
        (listed) => heldAsListed(doorModel, listed),
        (runs) => Arr.map(runs, (fact) => ({ fact, seq: null })),
        unlisted,
        new Map(),
      );
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const door = yield* Layer.build(recordsReadLayer(dir())).pipe(
            Effect.provideService(HeldRecords, doorModel.heldRecords),
          );
          const records = Context.get(door, RunRecords);
          const kept = { revision: model.factsAt, views: new Map() };
          yield* (yield* Store).moved(({ left, joined }) =>
            model.wroteFacts(Arr.map([...left, ...joined], (row) => named.run(row.run))),
          );
          const facts = (views: ReadonlyArray<RunView>) =>
            Arr.map(views, (view) => factsOfView(dir(), view));
          const listed = Effect.gen(function* () {
            yield* (yield* Store).liveOf([]);
            yield* modelListing(
              model,
              unlisted,
              {
                live: Effect.map(registry.scoped({ _tag: "live" }, model.reading, kept), facts),
                named: (ids) => Effect.map(registry.liveOf(ids, model.reading, kept), facts),
              },
              () => Effect.void,
            );
            toDoor();
          });
          const same = (run: string, live: boolean) =>
            Effect.gen(function* () {
              expect((yield* liveNow).includes(run)).toBe(live);
              yield* listed;
              const rows = yield* stored(run);
              expect(rows.lines.length).toBeGreaterThan(0);
              expect(yield* routedAs(records, run, rows)).toEqual(asStored(run, rows));
              const again = yield* statementsOf(routedAs(records, run, rows));
              expect(again.value).toEqual(asStored(run, rows));
              const kept =
                rows.facts.length +
                rows.controls.length +
                Arr.dedupe(Arr.map(rows.controls, (row) => row.control)).length +
                Arr.dedupe(Arr.map(rows.lines, (row) => row.journal)).length +
                2;
              expect({ none: again.statements === 0, probes: again.probes }).toEqual({
                none: live,
                probes: live ? kept : 0,
              });
              expect(rows.decisions.length).toBeGreaterThan(0);
              const decisions = yield* Effect.forEach(rows.decisions, (row) =>
                Effect.map(
                  Effect.forEach(
                    Rec.toEntries(Rec.filter(row, (_, column) => JSON_COLUMNS.has(column))),
                    ([column, value]) =>
                      Effect.map(
                        value === null ? Effect.succeed(null) : parsed(value),
                        (decoded) => [column, decoded] as const,
                      ),
                  ),
                  (entries) => ({ ...row, ...Rec.fromEntries(entries) }),
                ),
              ).pipe(Effect.orDie);
              const asked: Effect.Effect<ReadonlyArray<unknown>, never, Store> = Effect.flatMap(
                Store,
                (store) => store.asked(run),
              );
              expect(yield* asked).toEqual(decisions);
              const askedAgain = yield* statementsOf(asked);
              expect(askedAgain.value).toEqual(decisions);
              expect({ none: askedAgain.statements === 0, probes: askedAgain.probes }).toEqual({
                none: live,
                probes: live ? 1 : 0,
              });

              const sql = yield* SqlClient.SqlClient;
              const narratives = yield* sql<{ readonly data: string }>`
                SELECT data FROM collie_narratives WHERE run = ${run} ORDER BY ordinal
              `.pipe(
                Effect.flatMap((got) => Effect.forEach(got, (row) => narrativeOf(row.data))),
                Effect.orDie,
              );
              const launches = yield* sql<{ readonly record: string }>`
                SELECT record FROM collie_launches WHERE run = ${run}
                ORDER BY ordered, stem || '.launch.json'
              `.pipe(
                Effect.flatMap((got) => Effect.forEach(got, (row) => launchedOf(row.record))),
                Effect.orDie,
              );
              expect(narratives.length).toBeGreaterThan(0);
              expect(launches.length).toBeGreaterThan(0);
              const view = yield* registry.view(run);
              expect(view?.narratives).toEqual(narratives);
              const read = Effect.all({
                engine: Effect.all({
                  narratives: Effect.flatMap(Artefacts, (catalogue) => catalogue.reports(run)),
                  launches: readLaunches(run),
                }),
                door: Effect.all({
                  narratives: Context.get(door, Artefacts).reports(run),
                  launches: Effect.map(
                    Context.get(door, Launches).of([run]),
                    (byRun) => byRun.get(run) ?? [],
                  ),
                }),
              });
              const expected = { narratives, launches };
              expect(yield* read).toEqual({ engine: expected, door: expected });
              const readAgain = yield* statementsOf(read);
              expect(readAgain.value).toEqual({ engine: expected, door: expected });
              expect({ none: readAgain.statements === 0, probes: readAgain.probes }).toEqual({
                none: live,
                probes: live ? 4 : 0,
              });
            });
          const launched = (runId: string, operation: string) =>
            recordLaunch({
              agent: `${runId}-${operation}`,
              output: `${dir()}/agents/${runId}/${operation}.json`,
              reused: false,
              runId,
              operation,
              role: operation,
              workflow: "echo",
              harness: "claude",
            });
          const echo = yield* loaded("echo");
          const { runId } = yield* started(echo, "old", { text: "hi", times: 1 }, "task-old");
          yield* reaches(runId, "suspended");
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${dir()}/installation`, "host-a");
          const view = yield* registry.view(runId);
          const ran = factsOfView(dir(), view!);
          yield* fs.makeDirectory(ran.evidence, { recursive: true });
          yield* appendMetric(ran.evidence, {
            at: "2026-11-01T00:00:00Z",
            kind: "recovery",
            subject: runId,
            value: 0,
            recoveryId: "episode-1",
            park: "p1",
            action: "healed",
            outcome: "escalated",
            cause: "unknown",
            note: "The socket refused connections.",
          });
          yield* Effect.flatMap(Artefacts, (catalogue) => catalogue.reconcile(ran));
          yield* launched(runId, "plan");
          yield* same(runId, true);

          yield* registry.control({ runId, control: STOP, set: true });
          yield* same(runId, true);

          yield* archive("task-old");
          yield* same(runId, false);

          expect((yield* registry.resume(runId)).applied).toBe(true);
          yield* reaches(runId, "suspended");
          yield* same(runId, true);
          yield* launched(runId, "review");
          yield* same(runId, true);

          yield* registry.answer({ runId, decision: "keep", value: "yes", request: "kept" });
          yield* reaches(runId, "complete");
          yield* same(runId, true);
        }),
        model,
      );
    }),
  ));
