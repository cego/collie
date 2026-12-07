// oxlint-disable-next-line effecttsgo/node-builtin-import -- A signal handler writes its reading synchronously.
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import { Clock, Config, Duration, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import { stringifyJson } from "./json";

const ROWS = 0;
const DERIVATIONS = 1;
const WAKEUPS = 2;
const CARDS = 3;
const SLOTS = 4;
let counts: BigInt64Array | undefined;
let countsPath: string | undefined;
export interface Build {
  readonly began: number;
  readonly ended?: number;
}
const builds: Array<Build> = [];
let planted: Database | undefined;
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

const mapped = (path: string) => {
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
    writeFileSync(path, new Uint8Array(SLOTS * BigInt64Array.BYTES_PER_ELEMENT));
  }
  return adoptCosts(path);
};

export const costsTaken = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => keepCosts(path)),
    (restore) => Effect.sync(() => restore?.()),
  );

export const rowsReadSoFar = () => Number(counts?.[ROWS] ?? 0n);

export const countsIn = (path: string) => {
  const read = mapped(path);
  return () => ({
    rows_read: Number(read[ROWS]),
    derivations: Number(read[DERIVATIONS]),
    wakeups: Number(read[WAKEUPS]),
    cards_derived: Number(read[CARDS]),
  });
};

export interface Dump {
  readonly at: number;
  readonly builds: ReadonlyArray<Build>;
}

export const buildTimes = ({ at, builds: all }: Dump, windowMs: number) =>
  Arr.flatMap(all, ({ began, ended = at }) =>
    began < at && ended > at - windowMs ? [Math.min(ended, at) - began] : [],
  );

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
    const started: Build = { began: monotonicMs() };
    building.add(started);
    return build.pipe(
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
  yield* Effect.sync(() =>
    process.on("SIGUSR2", () => {
      writeFileSync(
        `${file}.part`,
        stringifyJson({ at: monotonicMs(), builds: [...builds, ...building] }),
      );
      renameSync(`${file}.part`, file);
    }),
  );
}).pipe(Effect.orDie);
