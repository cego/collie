// oxlint-disable-next-line effecttsgo/node-builtin-import -- A signal handler writes its reading synchronously.
import { renameSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import { Clock, Config, Duration, Effect, Option } from "effect";
import { stringifyJson } from "./json";

const ROWS = 0;
const DERIVATIONS = 1;
const WAKEUPS = 2;
let counts: BigInt64Array | undefined;
const builds: Array<number> = [];
const building = new Set<{ readonly began: number }>();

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
};

const { setTimeout: uncountedTimeout, clearTimeout: uncountedClear } = globalThis;

export const syncer = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() =>
    counts === undefined
      ? work
      : Clock.clockWith((clock) => {
          const unclocked: Clock.Clock = Object.assign(Object.create(clock), {
            sleep: (duration: Duration.Duration) =>
              Effect.callback<void>((resume) => {
                const handle = uncountedTimeout(
                  () => resume(Effect.void),
                  Duration.toMillis(duration),
                );
                return Effect.sync(() => uncountedClear(handle));
              }),
          });
          return Effect.provideService(work, Clock.Clock, unclocked);
        }),
  );

export const costsBuffer = () => counts?.buffer;

export const adoptCosts = (buffer: SharedArrayBuffer | ArrayBufferLike | undefined) => {
  if (buffer !== undefined && counts === undefined) {
    counts = new BigInt64Array(buffer);
    instrument();
  }
};

export const derived = () => add(DERIVATIONS, 1);

export const timedBuild = <A, E, R>(build: Effect.Effect<A, E, R>) =>
  Clock.clockWith((clock) => {
    if (counts === undefined) {
      return build;
    }
    const started = { began: clock.currentTimeMillisUnsafe() };
    building.add(started);
    return build.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          building.delete(started);
          if (exit._tag === "Success") {
            builds.push(clock.currentTimeMillisUnsafe() - started.began);
          }
        }),
      ),
    );
  });

export const countCosts = Effect.gen(function* () {
  const file = Option.getOrUndefined(yield* Config.option(Config.String("COLLIE_COSTS_FILE")));
  if (file === undefined || counts !== undefined) {
    return;
  }
  adoptCosts(new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT));
  const clock = yield* Clock.Clock;
  yield* Effect.sync(() =>
    process.on("SIGUSR2", () => {
      const read = counts!;
      writeFileSync(
        `${file}.part`,
        stringifyJson({
          rows_read: Number(read[ROWS]),
          derivations: Number(read[DERIVATIONS]),
          wakeups: Number(read[WAKEUPS]),
          builds,
          building: Array.from(building, ({ began }) => clock.currentTimeMillisUnsafe() - began),
        }),
      );
      renameSync(`${file}.part`, file);
    }),
  );
}).pipe(Effect.orDie);
