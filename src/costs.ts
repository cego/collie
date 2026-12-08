import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
  // oxlint-disable-next-line effecttsgo/node-builtin-import -- A signal handler writes its reading synchronously.
} from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a held build waits on a FIFO's writer without blocking the host.
import { readFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import { Clock, Config, Duration, Effect, Layer, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import * as Arr from "effect/Array";
import { stringifyJson } from "./json";

const ROWS = 0;
const DERIVATIONS = 1;
const WAKEUPS = 2;
const CARDS = 3;
const FILES = 4;
const COMMANDS = 5;
const FACTS = 6;
export const MOVED_FACTS = ["delivery", "agent", "notice", "decision"] as const;
export type MovedFact = (typeof MOVED_FACTS)[number];
const SLOTS = FACTS + MOVED_FACTS.length;
let counts: BigInt64Array | undefined;
let countsPath: string | undefined;
export interface Build {
  readonly began: number;
  readonly ended?: number;
}
const builds: Array<Build> = [];
export interface SyncRound {
  readonly ended: number;
  readonly ms: number;
}
const syncRounds: Array<SyncRound> = [];
let planted: Database | undefined;
let plantedAgents: string | undefined;
let holdBuilds: string | undefined;
const building = new Set<Build>();

const add = (at: number, n: number) => {
  if (counts !== undefined && n > 0) {
    Atomics.add(counts, at, BigInt(n));
  }
};

const counted = new WeakSet<Statement>();

const counting = (statement: Statement) => {
  if (!counted.has(statement)) {
    counted.add(statement);
    const all = statement.all.bind(statement);
    const values = statement.values.bind(statement);
    const get = statement.get.bind(statement);
    Object.assign(statement, {
      all: (...args: Parameters<typeof all>) => {
        const read = all(...args);
        add(ROWS, read.length);
        return read;
      },
      values: (...args: Parameters<typeof values>) => {
        const read = values(...args);
        add(ROWS, read.length);
        return read;
      },
      get: (...args: Parameters<typeof get>) => {
        const read = get(...args);
        add(ROWS, read === null ? 0 : 1);
        return read;
      },
    });
  }
  return statement;
};

// WARNING: the wrapper takes F's own arguments and passes them on, so it is an F.
const clocked = <F extends (...args: Array<never>) => void>(fire: F, ms: number | undefined) =>
  ((...args: Parameters<F>) => {
    if ((ms ?? 0) > 0) {
      add(WAKEUPS, 1);
    }
    fire(...args);
  }) as F;

const instrument = () => {
  // WARNING: a Statement's readers are its own fields, so each is wrapped as a Database hands it out.
  // oxlint-disable-next-line typescript/unbound-method -- each is applied to its own Database below.
  const { query, prepare } = Database.prototype;
  Object.assign(Database.prototype, {
    query(this: Database, ...args: Parameters<typeof query>) {
      return counting(query.apply(this, args));
    },
    prepare(this: Database, ...args: Parameters<typeof prepare>) {
      return counting(prepare.apply(this, args));
    },
  });
  // WARNING: a zero delay is a fiber yielding, not a clock.
  const { setTimeout: timeout, setInterval: interval } = globalThis;
  Object.assign(globalThis, {
    setTimeout: (...[fire, ms, ...rest]: Parameters<typeof timeout>) =>
      timeout(clocked(fire, ms), ms, ...rest),
    setInterval: (...[fire, ms, ...rest]: Parameters<typeof interval>) =>
      interval(clocked(fire, ms), ms, ...rest),
  });
  return () => {
    Object.assign(Database.prototype, { query, prepare });
    Object.assign(globalThis, { setTimeout: timeout, setInterval: interval });
    counts = undefined;
    countsPath = undefined;
    cards.clear();
  };
};

const { setTimeout: uncountedTimeout, clearTimeout: uncountedClear } = globalThis;

const unclockedOf = (clock: Clock.Clock) => {
  const unclocked: Clock.Clock = Object.assign(Object.create(clock), {
    sleep: (duration: Duration.Duration) =>
      Effect.callback<void>((resume) => {
        const handle = uncountedTimeout(() => resume(Effect.void), Duration.toMillis(duration));
        return Effect.sync(() => uncountedClear(handle));
      }),
  });
  return unclocked;
};

export const syncer = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() =>
    counts === undefined
      ? work
      : Clock.clockWith((clock) => Effect.provideService(work, Clock.Clock, unclockedOf(clock))),
  );

export const syncerClock = Layer.effect(Clock.Clock)(
  Clock.clockWith((clock) => Effect.succeed(counts === undefined ? clock : unclockedOf(clock))),
);

const BYTES = SLOTS * BigInt64Array.BYTES_PER_ELEMENT;

const mapped = (path: string) => {
  if (statSync(path).size < BYTES) {
    truncateSync(path, BYTES);
  }
  const bytes = Bun.mmap(path);
  return new BigInt64Array(bytes.buffer, bytes.byteOffset, SLOTS);
};

export const costsPath = () => countsPath;

export const adoptCosts = (path: string | undefined) => {
  if (path !== undefined && counts === undefined) {
    counts = mapped(path);
    countsPath = path;
    return instrument();
  }
  return undefined;
};

export const keepCosts = (path: string) => {
  if (!existsSync(path)) {
    writeFileSync(path, new Uint8Array(BYTES));
  }
  return adoptCosts(path);
};

export const costsTaken = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => keepCosts(path)),
    (restore) => Effect.sync(() => restore?.()),
  );

export const rowsReadSoFar = () => Number(counts?.[ROWS] ?? 0n);

const countsOf = (read: BigInt64Array) => ({
  rows_read: Number(read[ROWS]),
  derivations: Number(read[DERIVATIONS]),
  wakeups: Number(read[WAKEUPS]),
  cards_derived: Number(read[CARDS]),
  files_read: Number(read[FILES]),
  commands_spawned: Number(read[COMMANDS]),
  moved_facts: {
    delivery: Number(read[FACTS]),
    agent: Number(read[FACTS + 1]),
    notice: Number(read[FACTS + 2]),
    decision: Number(read[FACTS + 3]),
  },
});

export const countsIn = (path: string) => {
  const read = mapped(path);
  return () => countsOf(read);
};

export const countsNow = () => (counts === undefined ? undefined : countsOf(counts));

export const fileRead = (files = 1) => add(FILES, files);

export const countingSpawner = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  ChildProcessSpawner.make((command) =>
    Effect.tap(spawner.spawn(command), () => Effect.sync(() => add(COMMANDS, 1))),
  );

const walked = (dir: string) => {
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    if (entry.isDirectory()) {
      walked(`${dir}/${entry.name}`);
    } else if (entry.isFile()) {
      readFileSync(`${dir}/${entry.name}`);
      add(FILES, 1);
    }
  }
};

export const factMoved = (kind: MovedFact) => {
  add(FACTS + MOVED_FACTS.indexOf(kind), 1);
  if (plantedAgents !== undefined) {
    walked(`${plantedAgents}/agents`);
    walked(`${plantedAgents}/compaction`);
  }
};

export const gitSyncRead = (ms: number) => {
  if (counts !== undefined) {
    syncRounds.push({ ended: monotonicMs(), ms });
  }
};

export interface Dump {
  readonly at: number;
  readonly builds: ReadonlyArray<Build>;
  readonly syncs?: ReadonlyArray<SyncRound>;
}

export const buildTimes = ({ at, builds: all }: Dump, windowMs: number) =>
  Arr.flatMap(all, ({ began, ended = at }) =>
    began < at && ended > at - windowMs ? [Math.min(ended, at) - began] : [],
  );

export const syncTimes = ({ at, syncs = [] }: Dump, windowMs: number) =>
  Arr.flatMap(syncs, ({ ended, ms }) => (ended <= at && ended > at - windowMs ? [ms] : []));

const cards = new Set<string>();

// WARNING: how often a card is derived moves with how a workload's builds fall; which cards are derived does not.
export const derived = (task: string) => {
  add(DERIVATIONS, 1);
  if (counts !== undefined && !cards.has(task)) {
    cards.add(task);
    add(CARDS, 1);
  }
};

// oxlint-disable-next-line no-restricted-globals -- builds are timed on one clock with the dump that reads them.
export const monotonicMs = () => performance.timeOrigin + performance.now();

export const timedBuild = <A, E, R>(build: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    if (counts === undefined) {
      return build;
    }
    planted?.query("SELECT * FROM collie_runs").all();
    const hold = holdBuilds;
    // WARNING: a test's hold: while its FIFO exists, a build waits for a writer to open and close it.
    const held =
      hold !== undefined && existsSync(hold)
        ? Effect.promise(() => readFile(hold).catch(() => undefined))
        : Effect.void;
    const started: Build = { began: monotonicMs() };
    building.add(started);
    return Effect.andThen(held, build).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          building.delete(started);
          builds.push({ ...started, ended: monotonicMs() });
        }),
      ),
    );
  });

export const countCosts = Effect.gen(function* () {
  const file = Option.getOrUndefined(yield* Config.option(Config.String("COLLIE_COSTS_FILE")));
  if (file === undefined || counts !== undefined) {
    return;
  }
  keepCosts(`${file}.counts`);
  // WARNING: the History-size gate's own proof: a read of every Run on each board build, which it must fail.
  if (yield* Config.Boolean("COLLIE_COSTS_PLANT_HISTORY").pipe(Config.withDefault(false))) {
    planted = new Database(`${yield* Config.String("COLLIE_STATE_DIR")}/host.db`, {
      readonly: true,
    });
  }
  // WARNING: the live-Runs gate's own proof: a walk of every agent's files on each moved fact, which it must fail.
  if (yield* Config.Boolean("COLLIE_COSTS_PLANT_LIVE").pipe(Config.withDefault(false))) {
    plantedAgents = yield* Config.String("COLLIE_STATE_DIR");
  }
  holdBuilds = Option.getOrUndefined(
    yield* Config.option(Config.String("COLLIE_COSTS_HOLD_BUILDS")),
  );
  yield* Effect.sync(() =>
    process.on("SIGUSR2", () => {
      writeFileSync(
        `${file}.part`,
        stringifyJson({
          at: monotonicMs(),
          builds: [...builds, ...building],
          syncs: syncRounds,
        }),
      );
      renameSync(`${file}.part`, file);
    }),
  );
}).pipe(Effect.orDie);
