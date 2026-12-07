import { Session } from "node:inspector";
import { Effect, FileSystem, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Foreground } from "./foreground";
import { monotonicMs } from "./costs";
import { stringifyJson } from "./json";
import { nowIso } from "./time";

export const MAX_PROFILE_MS = 600_000;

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

export const HostProfile = Schema.Struct({
  path: Schema.String,
  windowMs: Schema.Finite,
  cpu: Schema.Struct({ processMs: Schema.Finite, mainThreadMs: Schema.Finite }),
  functions: Schema.Array(RankedFunction),
});
export type HostProfile = typeof HostProfile.Type;

const locationOf = ({ url, lineNumber, columnNumber }: typeof CallFrame.Type) =>
  url === "" ? null : `${Str.replace(/^file:\/\//, "")(url)}:${lineNumber + 1}:${columnNumber + 1}`;

// WARNING: a sample lasts until the next one, and the last until the profile's end, as DevTools reads it.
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
    const us =
      at + 1 < profile.samples.length
        ? (profile.timeDeltas[at + 1] ?? 0)
        : profile.endTime - lastAt;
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

const posting = (session: Session, method: string) =>
  Effect.callback<unknown>((resume) => {
    session.post(method, {}, (error, result) =>
      resume(error === null ? Effect.succeed(result) : Effect.die(error)),
    );
  });

const Stopped = Schema.Struct({ profile: Schema.Unknown });

export const sampleHost = Effect.fn("Host.profile")(function* (
  stateDir: string,
  forMs: number,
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
  yield* posting(session, "Profiler.start");
  const began = { at: monotonicMs(), cpu: process.cpuUsage(), thread: process.threadCpuUsage() };
  yield* Effect.flatMap(Foreground, ({ wait }) => wait(Effect.sleep(forMs)));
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
  const answered: HostProfile = {
    path,
    windowMs,
    cpu: {
      processMs: (used.user + used.system) / 1000,
      mainThreadMs: (threadUsed.user + threadUsed.system) / 1000,
    },
    functions: rankProfile(ranked, top),
  };
  return answered;
}, Effect.scoped);
