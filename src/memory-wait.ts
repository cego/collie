import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import {
  BigDecimal,
  Clock,
  Config,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Random,
  Schema,
  Scope,
} from "effect";
import { slotFreed, slotsHeld, slotsOf } from "./check-slot";
import type { CheckSlot } from "./check-slot";
import { loadOne, machineShare } from "./cores";
import type { PluginEnv } from "./env";
import { diskSaid, lowOn, readDisk } from "./disk";
import type { DiskReserve } from "./disk";
import { launchDir } from "./launches";
import { machineMemory, PRESSURE_HIGH, PROC_ENV } from "./memory";
import type { Memory } from "./memory";
import { machineName } from "./peers";
import { RUNNING_CHECK, RunRecords } from "./run-records";
import { took } from "./time";
import { machineAgainAfter } from "./syncers/machine";

const every = Config.Duration("COLLIE_MEMORY_EVERY").pipe(
  Config.withDefault(Duration.seconds(15)),
  Effect.orElseSucceed(() => Duration.seconds(15)),
);
export const MEMORY_WAIT = "memory-wait";
const CHECK_SLOT = "a Check slot";

const GB = 1024 ** 3;

const MemoryWaitJson = Schema.fromJsonString(
  Schema.Struct({
    what: Schema.String,
    sentence: Schema.String,
    since: Schema.Finite,
    // WARNING: An older read means the waiting host is dead.
    read: Schema.Finite,
    every: Schema.Finite,
    asker: Schema.NullOr(Schema.String),
    slot: Schema.optionalKey(Schema.Boolean),
    cpu: Schema.optionalKey(Schema.Boolean),
  }),
);
export type MemoryWait = typeof MemoryWaitJson.Type;
const decodeMemoryWait = Schema.decodeOption(MemoryWaitJson);

export const memorySentence = (memory: Memory & { known: true }) =>
  `waiting for memory on ${machineName()}: ${(memory.available / GB).toFixed(1)} of ${(memory.total / GB).toFixed(1)} GB available${memory.pressure !== null && memory.pressure >= PRESSURE_HIGH ? `, pressure ${memory.pressure.toFixed(1)}` : ""}`;

const waitsOf = (runId: string) =>
  Effect.gen(function* () {
    const rows = yield* RunRecords.use((records) => records.controlsOf(MEMORY_WAIT, runId));
    const now = yield* Clock.currentTimeMillis;
    const waits: Array<MemoryWait> = [];
    for (const row of rows) {
      const decoded = decodeMemoryWait(row.data);
      if (Option.isSome(decoded) && now - decoded.value.read <= 3 * decoded.value.every) {
        waits.push(decoded.value);
      }
    }
    return waits.sort((a, b) => a.since - b.since);
  });

export const waitLine = (wait: MemoryWait) =>
  `${Str.toUpperCase(wait.sentence[0]!)}${pipe_(wait.sentence, Str.slice(1))}.`;

export const memoryWaitOf = (runId: string) =>
  Effect.map(waitsOf(runId), (waits) => waits[0] ?? null);

export const holdsBudgetOf = (runId: string, agent: string) =>
  Effect.map(waitsOf(runId), (waits) => Arr.some(waits, (one) => one.asker === agent));

const product = (a: number, b: number) =>
  BigDecimal.multiply(BigDecimal.fromNumberUnsafe(a), BigDecimal.fromNumberUnsafe(b));

const takeSlot = (env: PluginEnv, stateDir: string, asked: AskedSlot) =>
  Effect.gen(function* () {
    const { cap, cores, cpuHold, quota, period } = yield* machineShare(env);
    const load = cpuHold === "off" ? 0 : yield* loadOne(env.raw[PROC_ENV]);
    const recorded = new Set(
      Arr.map(
        yield* RunRecords.use((records) => records.everyControl(RUNNING_CHECK)),
        (row) => row.key,
      ),
    );
    const own = slotsOf(stateDir);
    const running = slotsHeld(recorded, own.taken);
    if (running >= cap) {
      return {
        on: CHECK_SLOT,
        sentence: `waiting for a Check slot on ${machineName()}: ${running} running`,
      };
    }
    if (
      cpuHold !== "off" &&
      Number.isFinite(load) &&
      BigDecimal.isGreaterThanOrEqualTo(product(load, period), product(cpuHold, quota))
    ) {
      return {
        on: "CPU",
        sentence: `waiting for CPU on ${machineName()}: load ${Number(load.toFixed(2))} on ${cores} cores`,
      };
    }
    own.taken.add(asked.slot);
    yield* Scope.addFinalizer(
      asked.scope,
      Effect.sync(() => own.taken.delete(asked.slot)).pipe(Effect.andThen(slotFreed(stateDir))),
    );
    return null;
  });

interface AskedSlot {
  readonly scope: Scope.Scope;
  readonly slot: CheckSlot;
}

export const waitForMemory = (opts: {
  readonly env: PluginEnv;
  readonly stateDir: string;
  readonly runId: string;
  readonly what: string;
  readonly checkout?: string;
  readonly memory?: boolean;
  readonly reserve: DiskReserve;
  readonly asker?: string | null;
  readonly checkSlot?: AskedSlot;
  readonly stopped?: Effect.Effect<boolean, never, FileSystem.FileSystem>;
  readonly untilStopped: Effect.Effect<void, never, FileSystem.FileSystem>;
  readonly say?: (sentence: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const read = Effect.gen(function* () {
      const memory =
        opts.memory === false
          ? { memory: null, short: false }
          : yield* machineMemory(opts.env).pipe(
              Effect.orElseSucceed(() => ({ memory: null, short: false })),
            );
      if (memory.short && memory.memory !== null && memory.memory.known) {
        return { on: "memory", sentence: memorySentence(memory.memory) } as const;
      }
      const low = Arr.findFirst(
        yield* readDisk(opts.env, [opts.stateDir, ...(opts.checkout ? [opts.checkout] : [])]).pipe(
          Effect.orElseSucceed(() => []),
        ),
        lowOn(opts.reserve),
      );
      if (Option.isSome(low)) {
        return {
          on: "disk",
          sentence: `short of disk on ${machineName()}, waiting for space: ${diskSaid(low.value)}`,
        } as const;
      }
      return opts.checkSlot === undefined
        ? null
        : yield* takeSlot(opts.env, opts.stateDir, opts.checkSlot);
    });
    // WARNING: taken before each read, so a slot freed while it reads still wakes the wait.
    let freedSlot = slotsOf(opts.stateDir).freed;
    const first = yield* read;
    if (first === null) {
      return "free";
    }
    let short: { readonly on: string; readonly sentence: string } = first;
    const stopped = opts.stopped ?? Effect.succeed(false);
    const fs = yield* FileSystem.FileSystem;
    const records = yield* RunRecords;
    const since = yield* Clock.currentTimeMillis;
    const key = `${since}-${yield* Random.nextInt}.json`;
    const runLog = launchDir(opts.stateDir, opts.runId);
    const log = (line: string) =>
      fs
        .makeDirectory(runLog, { recursive: true })
        .pipe(
          Effect.andThen(fs.writeFileString(`${runLog}/agents.log`, `${line}\n`, { flag: "a" })),
          Effect.ignore({ log: "Warn" }),
        );
    const period = yield* every;
    const mark = (waited: typeof short, announce: boolean) =>
      Effect.gen(function* () {
        if (announce) {
          yield* log(`${opts.what}: ${waited.sentence}`);
          if (opts.say !== undefined) {
            yield* opts.say(waited.sentence);
          }
        }
        yield* records.setControl(
          MEMORY_WAIT,
          opts.runId,
          yield* Schema.encodeEffect(MemoryWaitJson)({
            what: opts.what,
            sentence: waited.sentence,
            ...(waited.on === CHECK_SLOT && { slot: true }),
            ...(waited.on === "CPU" && { cpu: true }),
            since,
            read: yield* Clock.currentTimeMillis,
            every: Duration.toMillis(period),
            asker: opts.asker ?? null,
          }).pipe(Effect.orDie),
          key,
        );
      }).pipe(Effect.ignore({ log: "Warn" }));
    const freed = Effect.gen(function* () {
      for (;;) {
        yield* opts.checkSlot === undefined || short.on === "CPU"
          ? machineAgainAfter(period)
          : Effect.raceFirst(machineAgainAfter(period), Deferred.await(freedSlot));
        freedSlot = slotsOf(opts.stateDir).freed;
        const now = yield* read;
        if (now === null) {
          return;
        }
        const changed = short.on !== now.on;
        short = now;
        yield* mark(now, changed);
      }
    });
    return yield* Effect.gen(function* () {
      yield* mark(first, true);
      const ended = yield* Effect.raceFirst(
        freed.pipe(Effect.as("waited" as const)),
        opts.untilStopped.pipe(Effect.as("stopped" as const)),
      );
      return ended === "waited" && (yield* stopped) ? "stopped" : ended;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          yield* records.setControl(MEMORY_WAIT, opts.runId, null, key);
          const waited = took((yield* Clock.currentTimeMillis) - since);
          yield* log(
            exit._tag === "Success" && exit.value === "waited"
              ? `${opts.what}: waited ${waited} for ${short.on}`
              : `${opts.what}: stopped after waiting ${waited} for ${short.on}`,
          );
        }),
      ),
    );
  });
