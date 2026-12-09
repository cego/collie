import { Session } from "node:inspector";
import { Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import { Effect, Fiber, FileSystem, Option, Schema, Semaphore } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { HostRefused } from "./board-model";
import { monotonicMs } from "./costs";
import { stringifyJson } from "./json";
import { nowIso } from "./time";
import { spanNameOf, turnTime } from "./turns";

export const MAX_PROFILE_MS = 600_000;
const SAMPLE_US = 1000;

const CallFrame = Schema.Struct({
  functionName: Schema.String,
  url: Schema.String,
  lineNumber: Schema.Finite,
  columnNumber: Schema.Finite,
});

export const CpuProfile = Schema.Struct({
  startTime: Schema.Finite,
  endTime: Schema.Finite,
  nodes: Schema.Array(Schema.Struct({ id: Schema.Finite, callFrame: CallFrame })),
  samples: Schema.Array(Schema.Finite),
  timeDeltas: Schema.Array(Schema.Finite),
});
export type CpuProfile = typeof CpuProfile.Type;

export const RankedFunction = Schema.Struct({
  name: Schema.String,
  location: Schema.NullOr(Schema.String),
  selfMs: Schema.Finite,
  share: Schema.Finite,
});
export type RankedFunction = typeof RankedFunction.Type;

export const RankedStatement = Schema.Struct({
  sql: Schema.String,
  span: Schema.String,
  calls: Schema.Finite,
  rows: Schema.Finite,
  ms: Schema.Finite,
});
export type RankedStatement = typeof RankedStatement.Type;

export const RankedTurn = Schema.Struct({
  span: Schema.String,
  ms: Schema.Finite,
  share: Schema.Finite,
});
export type RankedTurn = typeof RankedTurn.Type;

export const HostProfile = Schema.Struct({
  path: Schema.String,
  windowMs: Schema.Finite,
  cpu: Schema.Struct({ processMs: Schema.Finite, mainThreadMs: Schema.Finite }),
  functions: Schema.Array(RankedFunction),
  statements: Schema.Array(RankedStatement),
  turns: Schema.Array(RankedTurn),
});
export type HostProfile = typeof HostProfile.Type;

const locationOf = ({ url, lineNumber, columnNumber }: typeof CallFrame.Type) =>
  url === "" ? null : `${Str.replace(/^file:\/\//, "")(url)}:${lineNumber + 1}:${columnNumber + 1}`;

// WARNING: a sample lasts until the next one, and the last until the profile's end, but no longer than two sampling intervals: Bun records no idle samples, so a longer gap is unsampled time.
export const rankProfile = (profile: CpuProfile, top: number) => {
  const frames = new Map(Arr.map(profile.nodes, (node) => [node.id, node.callFrame] as const));
  const lastAt = profile.startTime + Arr.reduce(profile.timeDeltas, 0, (sum, delta) => sum + delta);
  const self = new Map<string, { frame: typeof CallFrame.Type; us: number }>();
  let total = 0;
  Arr.forEach(profile.samples, (node, at) => {
    const frame = frames.get(node);
    if (frame === undefined) {
      return;
    }
    const us = Math.min(
      2 * SAMPLE_US,
      at + 1 < profile.samples.length
        ? (profile.timeDeltas[at + 1] ?? 0)
        : profile.endTime - lastAt,
    );
    const key = stringifyJson([
      frame.functionName,
      frame.url,
      frame.lineNumber,
      frame.columnNumber,
    ]);
    self.set(key, { frame, us: (self.get(key)?.us ?? 0) + us });
    total += us;
  });
  const ranked: ReadonlyArray<RankedFunction> = Arr.map(
    Arr.take(
      Arr.sort([...self.values()], (a: { us: number }, b: { us: number }) =>
        a.us > b.us ? -1 : a.us < b.us ? 1 : 0,
      ),
      top,
    ),
    ({ frame, us }) => ({
      name: frame.functionName === "" ? "(anonymous)" : frame.functionName,
      location: locationOf(frame),
      selfMs: us / 1000,
      share: total === 0 ? 0 : us / total,
    }),
  );
  return ranked;
};

interface Tally {
  calls: number;
  rows: number;
  ms: number;
}
let tallies: Map<string, Map<string, Tally>> | undefined;
const timed = new WeakSet<Statement>();

const tallied = (sql: string, began: number, rows: number) => {
  if (tallies !== undefined) {
    const span = spanNameOf(Fiber.getCurrent());
    const bySpan = tallies.get(sql) ?? new Map<string, Tally>();
    const tally = bySpan.get(span) ?? { calls: 0, rows: 0, ms: 0 };
    tally.calls += 1;
    tally.rows += rows;
    tally.ms += monotonicMs() - began;
    bySpan.set(span, tally);
    tallies.set(sql, bySpan);
  }
};

// WARNING: a Statement's readers are its own fields, and a sampled stack ends in Effect's run loop, so each statement is timed by its text as a Database hands it out.
const timing = (sql: string, statement: Statement) => {
  if (!timed.has(statement)) {
    timed.add(statement);
    const all = statement.all.bind(statement);
    const values = statement.values.bind(statement);
    const get = statement.get.bind(statement);
    Object.assign(statement, {
      all: (...args: Parameters<typeof all>) => {
        const began = monotonicMs();
        const read = all(...args);
        tallied(sql, began, read.length);
        return read;
      },
      values: (...args: Parameters<typeof values>) => {
        const began = monotonicMs();
        const read = values(...args);
        tallied(sql, began, read.length);
        return read;
      },
      get: (...args: Parameters<typeof get>) => {
        const began = monotonicMs();
        const read = get(...args);
        tallied(sql, began, read === null ? 0 : 1);
        return read;
      },
    });
  }
  return statement;
};

const statementsTimed = Effect.acquireRelease(
  Effect.sync(() => {
    // oxlint-disable-next-line typescript/unbound-method -- each is applied to its own Database below.
    const { query, prepare } = Database.prototype;
    Object.assign(Database.prototype, {
      query(this: Database, ...args: Parameters<typeof query>) {
        return timing(args[0], query.apply(this, args));
      },
      prepare(this: Database, ...args: Parameters<typeof prepare>) {
        return timing(args[0], prepare.apply(this, args));
      },
    });
    const kept = new Map<string, Map<string, Tally>>();
    tallies = kept;
    return { kept, restore: { query, prepare } };
  }),
  ({ restore }) =>
    Effect.sync(() => {
      Object.assign(Database.prototype, restore);
      tallies = undefined;
    }),
);

export const rankStatements = (
  kept: ReadonlyMap<string, ReadonlyMap<string, Tally>>,
  top: number,
) => {
  const ranked: ReadonlyArray<RankedStatement> = Arr.take(
    Arr.sort(
      Arr.flatMap([...kept], ([sql, bySpan]) =>
        Arr.map([...bySpan], ([span, tally]) => ({ sql, span, ...tally })),
      ),
      (a: RankedStatement, b: RankedStatement) => (a.ms > b.ms ? -1 : a.ms < b.ms ? 1 : 0),
    ),
    top,
  );
  return ranked;
};

const turnsTimedOver = (window: Effect.Effect<void>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const kept = new Map<string, number>();
      turnTime.bySpan = kept;
      return kept;
    }),
    (kept) => Effect.as(window, kept),
    () =>
      Effect.sync(() => {
        turnTime.bySpan = undefined;
      }),
  );

const rankTurns = (kept: ReadonlyMap<string, number>, mainThreadMs: number, top: number) => {
  const ranked: ReadonlyArray<RankedTurn> = Arr.map(
    Arr.take(
      Arr.sort([...kept], (a: readonly [string, number], b: readonly [string, number]) =>
        a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0,
      ),
      top,
    ),
    ([span, ms]) => ({ span, ms, share: mainThreadMs === 0 ? 0 : ms / mainThreadMs }),
  );
  return ranked;
};

const posting = (session: Session, method: string, params: { readonly interval?: number } = {}) =>
  Effect.callback<unknown>((resume) => {
    session.post(method, params, (error, result) =>
      resume(error === null ? Effect.succeed(result) : Effect.die(error)),
    );
  });

const Stopped = Schema.Struct({ profile: Schema.Unknown });

const sampleHost = Effect.fn("Host.profile")(function* (
  stateDir: string,
  window: Effect.Effect<void>,
  top: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const session = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const opened = new Session();
      opened.connect();
      return opened;
    }),
    (opened) => Effect.sync(() => opened.disconnect()),
  );
  yield* posting(session, "Profiler.enable");
  yield* posting(session, "Profiler.setSamplingInterval", { interval: SAMPLE_US });
  yield* posting(session, "Profiler.start");
  const { kept } = yield* statementsTimed;
  const began = { at: monotonicMs(), cpu: process.cpuUsage(), thread: process.threadCpuUsage() };
  const turned = yield* turnsTimedOver(window);
  const { profile } = yield* Schema.decodeUnknownEffect(Stopped)(
    yield* posting(session, "Profiler.stop"),
  ).pipe(Effect.orDie);
  const ranked = yield* Schema.decodeUnknownEffect(CpuProfile)(profile).pipe(Effect.orDie);
  const used = process.cpuUsage(began.cpu);
  const threadUsed = process.threadCpuUsage(began.thread);
  const windowMs = monotonicMs() - began.at;
  const dir = `${stateDir}/profiles`;
  const path = `${dir}/host-${Str.replaceAll(":", "-")(yield* nowIso)}.cpuprofile`;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path, stringifyJson(profile));
  const mainThreadMs = (threadUsed.user + threadUsed.system) / 1000;
  const answered: HostProfile = {
    path,
    windowMs,
    cpu: { processMs: (used.user + used.system) / 1000, mainThreadMs },
    functions: rankProfile(ranked, top),
    statements: rankStatements(kept, top),
    turns: rankTurns(turned, mainThreadMs, top),
  };
  return answered;
}, Effect.scoped);

export const profilerOf = (stateDir: string, window: (forMs: number) => Effect.Effect<void>) =>
  Effect.map(
    Semaphore.make(1),
    (one) =>
      ({ forMs, top }: { readonly forMs: number; readonly top: number }) =>
        !(forMs > 0 && forMs <= MAX_PROFILE_MS) || top < 1
          ? Effect.fail(
              new HostRefused({
                reason:
                  "invalid_input: a profile lasts more than nothing and at most 10 minutes, and ranks at least one function",
              }),
            )
          : one
              .withPermitsIfAvailable(1)(sampleHost(stateDir, window(forMs), top))
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new HostRefused({ reason: `could not keep the profile: ${cause.message}` }),
                ),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new HostRefused({
                          reason:
                            "invalid_state: a profile of this host is already running; ask again once it ends",
                        }),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              ),
  );
