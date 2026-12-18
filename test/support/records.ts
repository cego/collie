// WARNING: Written out in full rather than cast, so a field a rule reads cannot silently disappear.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Data, Effect, FileSystem, Layer, Option, Stream } from "effect";
import type { RunFacts } from "../../src/runs";
import { readLaunches, runAgents } from "../../src/launches";
import { hostDatabase, recordsAt, recordsLayer, recordsReadLayer } from "../../src/records";
import { storeLayer } from "../../src/store";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Statement from "effect/sql/Statement";
import type { Records } from "../../src/records";
import { everyRegistered } from "../../src/registry";
import { deliveriesOf, readLedger } from "../../src/steering";
import { RunRecords } from "../../src/run-records";
import type { RunRecordsApi } from "../../src/run-records";
import { platformLayer } from "../../src/platform";

export function runFacts(over: Partial<RunFacts> = {}) {
  const id = over.id ?? "r1";
  const returned: RunFacts = {
    id,
    workflow: "implement",
    project: "/project",
    cwd: "/project",
    task: null,
    parent: null,
    outcome: "unspecified",
    created: "2026-09-14T10:00:00Z",
    finished: null,
    state: "running",
    settled: { inputs: {}, strategies: {}, sources: {} },
    branch: null,
    mr: null,
    landing: null,
    workspace: null,
    worktree: null,
    dir: `/state/runs/${id}`,
    evidence: `/state/evidence/${id}`,
    asking: [],
    answered: [],
    held: false,
    repo: null,
    parked: null,
    awaiting: null,
    undriven: false,
    note: null,
    summary: null,
    ...over,
  };
  return returned;
}

export const madeRun = Effect.fn("test.madeRun")(function* (
  stateDir: string,
  over: Partial<RunFacts> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const id = over.id ?? "r1";
  const run = runFacts({
    dir: `${stateDir}/runs/${id}`,
    evidence: `${stateDir}/evidence/${id}`,
    ...over,
  });
  yield* fs.makeDirectory(run.dir, { recursive: true }).pipe(Effect.orDie);
  yield* fs.makeDirectory(run.evidence, { recursive: true }).pipe(Effect.orDie);
  return run;
});

export { recordsAt };

// WARNING: the check a held Run's kept read makes before it answers; any other statement reads a record.
export const isVersionProbe = (statement: Statement.Statement<unknown>) =>
  Str.trim(statement.compile()[0]) === "PRAGMA data_version";

export const issued = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let statements = 0;
    let probes = 0;
    const value = yield* read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (isVersionProbe(statement)) {
            probes++;
          } else {
            statements++;
          }
          return statement;
        }),
      ),
    );
    return { value, statements, probes };
  });

// WARNING: counts reads only; every call is passed on unchanged.
export const wholeReadsOf = <A, E, R>(journal: string, read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const records = yield* RunRecords;
    const whole = new Set<string>();
    const ofJournal = (name: string) => Str.endsWith(journal)(name);
    const value = yield* read.pipe(
      Effect.provideService(RunRecords, {
        ...records,
        lines: (run, name) => {
          if (ofJournal(name)) {
            whole.add(run);
          }
          return records.lines(run, name);
        },
        linesOf: (runs, name) => {
          if (ofJournal(name)) {
            for (const run of runs) {
              whole.add(run);
            }
          }
          return records.linesOf(runs, name);
        },
      }),
    );
    return { value, whole: Arr.sort([...whole], Str.Order) };
  });

export class NoHostDb extends Data.TaggedError("NoHostDb")<{ readonly stateDir: string }> {}

// WARNING: A read fails until the host has made and migrated host.db; the poll retries.
export const hostRecords = <A, E>(stateDir: string, read: Effect.Effect<A, E, Records>) =>
  Effect.gen(function* () {
    if (!(yield* (yield* FileSystem.FileSystem).exists(`${stateDir}/host.db`).pipe(Effect.orDie))) {
      return yield* new NoHostDb({ stateDir });
    }
    return yield* read.pipe(
      Effect.provide(recordsReadLayer(stateDir)),
      Effect.catchCause(() => Effect.fail(new NoHostDb({ stateDir }))),
    );
  });

export const deliveredTo = (stateDir: string, run: string) =>
  hostRecords(stateDir, deliveriesOf(run));

export const ledgerOf = (stateDir: string, terminalId: string) =>
  hostRecords(stateDir, readLedger(terminalId));

export const registeredAt = (stateDir: string) =>
  hostRecords(stateDir, everyRegistered).pipe(Effect.orElseSucceed(() => []));

export const launchesAt = (stateDir: string, run: string) =>
  readLaunches(run).pipe(Effect.provide(recordsAt(stateDir)));

export const agentsAt = (stateDir: string, run: string) =>
  runAgents(run).pipe(Effect.provide(recordsAt(stateDir)));

export const launchOf = (stateDir: string, run: string, operation: string) =>
  hostRecords(stateDir, readLaunches(run)).pipe(
    Effect.map((launches) =>
      Option.getOrUndefined(Arr.findFirst(launches, (one) => one.operation === operation)),
    ),
    Effect.orElseSucceed(() => undefined),
  );

export const launchedAt = (stateDir: string, run: string, operation: string) =>
  launchesAt(stateDir, run).pipe(
    Effect.map((launches) =>
      Option.getOrThrow(Arr.findFirst(launches, (one) => one.operation === operation)),
    ),
  );

// WARNING: Reads and writes must meet the host's records, not runEffect's empty ones.
// WARNING: one per state directory, as one host holds one, so a write through any of these wakes a wait on another.
const moves = new Map<string, Reactivity.Reactivity>();
const movesIn = (dir: string) => {
  const known = moves.get(dir);
  if (known !== undefined) {
    return known;
  }
  const made = Effect.runSync(Reactivity.make);
  moves.set(dir, made);
  return made;
};

export const sharedMoves = (dir: string) => Layer.succeed(Reactivity.Reactivity)(movesIn(dir));

export const hostRunRecords: (stateDir: () => string) => RunRecordsApi = (stateDir) => {
  const sharingMoves = (dir: string) =>
    recordsLayer.pipe(
      Layer.provideMerge(storeLayer(dir)),
      Layer.provideMerge(Layer.orDie(hostDatabase(dir))),
      Layer.provideMerge(sharedMoves(dir)),
    );
  const at = <A, E, R>(use: (records: RunRecordsApi) => Effect.Effect<A, E, R>) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.makeDirectory(stateDir(), { recursive: true })),
      Effect.orDie,
      Effect.andThen(
        Effect.suspend(() =>
          RunRecords.use(use).pipe(Effect.provide(Layer.orDie(sharingMoves(stateDir())))),
        ),
      ),
      Effect.provide(platformLayer),
    );
  const moved = (run: string) =>
    Stream.unwrap(at((records) => Effect.succeed(records.runTold(run))));
  return {
    lines: (run, journal) => at((records) => records.lines(run, journal)),
    linesOf: (runs, journal) => at((records) => records.linesOf(runs, journal)),
    briefsOf: (runs, journal) => at((records) => records.briefsOf(runs, journal)),
    lastOf: (runs, journal, kinds) => at((records) => records.lastOf(runs, journal, kinds)),
    append: (run, journal, lines) => at((records) => records.append(run, journal, lines)),
    fact: (run, name) => at((records) => records.fact(run, name)),
    factsOf: (runs, name) => at((records) => records.factsOf(runs, name)),
    factsUnder: (run, prefix) => at((records) => records.factsUnder(run, prefix)),
    put: (run, name, value) => at((records) => records.put(run, name, value)),
    update: (run, name, change) => at((records) => records.update(run, name, change)),
    activity: (runs) => at((records) => records.activity(runs)),
    stepSamples: at((records) => records.stepSamples),
    touch: (run) => at((records) => records.touch(run)),
    control: (control, run, key) => at((records) => records.control(control, run, key)),
    controlsOf: (control, run) => at((records) => records.controlsOf(control, run)),
    everyControl: (control) => at((records) => records.everyControl(control)),
    controlsIn: (runs) => at((records) => records.controlsIn(runs)),
    dispositionsOf: (runs) => at((records) => records.dispositionsOf(runs)),
    setControl: (control, run, data, key) =>
      at((records) => records.setControl(control, run, data, key)),
    untilControl: (run, controls) =>
      moved(run).pipe(
        Stream.mapEffect(() =>
          at((records) =>
            Effect.map(
              Effect.forEach(controls, (control) => records.control(control, run)),
              (set) => Arr.some(set, (one) => one !== null),
            ),
          ),
        ),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      ),
    runTold: moved,
    latestVerifications: (run) =>
      at((records) => records.latestVerifications?.(run) ?? Effect.succeed([])),
    stepState: (run) => at((records) => records.stepState?.(run) ?? Effect.succeed(null)),
    cardLatest: (run) => at((records) => records.cardLatest?.(run) ?? Effect.succeed(null)),
    recoveryState: (run) => at((records) => records.recoveryState?.(run) ?? Effect.succeed(null)),
    familyMrsOf: (run) => at((records) => records.familyMrsOf?.(run) ?? Effect.succeed([])),
    usageEvents: (run) => at((records) => records.usageEvents?.(run) ?? Effect.succeed([])),
    usageTotals: (run) => at((records) => records.usageTotals?.(run) ?? Effect.succeed([])),
    recordUsageEntries: (run, entries, healAgent) =>
      at((records) => records.recordUsageEntries?.(run, entries, healAgent) ?? Effect.void),
    pruneUsageEvents: (runs, archivedBefore) =>
      at((records) => records.pruneUsageEvents?.(runs, archivedBefore) ?? Effect.succeed(0)),
    usageEventsPrunable: (runs, limit) =>
      at((records) => records.usageEventsPrunable?.(runs, limit) ?? Effect.succeed([])),
    clusterPrunable: (runs, limit) =>
      at((records) => records.clusterPrunable?.(runs, limit) ?? Effect.succeed([])),
    pruneClusterExecution: (execution, archivedBefore) =>
      at(
        (records) =>
          records.pruneClusterExecution?.(execution, archivedBefore) ?? Effect.succeed(0),
      ),
    reclaimSpace: (pages) => at((records) => records.reclaimSpace?.(pages) ?? Effect.void),
  };
};

export const overHost =
  (stateDir: () => string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, RunRecords, hostRunRecords(stateDir));

export const harnessArgv = (argv: ReadonlyArray<string>) =>
  argv[0] === "/usr/bin/env" ? argv.slice(3) : argv;
export const harnessOf = (argv: ReadonlyArray<string>) => harnessArgv(argv)[0];
