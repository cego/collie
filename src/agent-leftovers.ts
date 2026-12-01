import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Clock, Effect, Option, Schedule } from "effect";
import { darwinProcArgs, darwinSession } from "./darwin-processes";
import {
  bindingsOf,
  boundProcesses,
  groupMembers,
  groupOf,
  processAbsent,
  processOf,
  procExecutable,
  psStarts,
  readsSessions,
  stillRunning,
} from "./processes";

export const OWNER_STATE_DIR = "COLLIE_OWNER_STATE_DIR";
export const OWNER_RUN = "COLLIE_OWNER_RUN";
export const OWNER_AGENT = "COLLIE_OWNER_AGENT";
const MARKERS = [
  "COLLIE_STATE_DIR",
  "COLLIE_RUN",
  "COLLIE_AGENT",
  OWNER_STATE_DIR,
  OWNER_RUN,
  OWNER_AGENT,
];

export interface AgentMark {
  readonly stateDir: string;
  readonly run: string;
  readonly agent: string;
}

export interface MarkedProcess {
  readonly pid: number;
  readonly started: string;
  readonly marks: ReadonlyArray<AgentMark>;
}

// WARNING: set only where absent, so a nested host's whole stack still names the outermost agent.
export const ownerOf = (env: Readonly<Record<string, string>>, own: AgentMark) =>
  env[OWNER_AGENT]
    ? {
        [OWNER_STATE_DIR]: env[OWNER_STATE_DIR] ?? "",
        [OWNER_RUN]: env[OWNER_RUN] ?? "",
        [OWNER_AGENT]: env[OWNER_AGENT],
      }
    : { [OWNER_STATE_DIR]: own.stateDir, [OWNER_RUN]: own.run, [OWNER_AGENT]: own.agent };

const markOf = (
  bound: Readonly<Record<string, string>>,
  names: readonly [string, string, string],
) => {
  const [stateDir, run, agent] = Arr.map(names, (name) => bound[name] ?? "");
  const returned: ReadonlyArray<AgentMark> =
    stateDir && run && agent ? [{ stateDir, run, agent }] : [];
  return returned;
};

const marksOf = (bound: Readonly<Record<string, string>>) =>
  Arr.dedupeWith(
    [
      ...markOf(bound, ["COLLIE_STATE_DIR", "COLLIE_RUN", "COLLIE_AGENT"]),
      ...markOf(bound, [OWNER_STATE_DIR, OWNER_RUN, OWNER_AGENT]),
    ],
    (one, other) =>
      one.stateDir === other.stateDir && one.run === other.run && one.agent === other.agent,
  );

const markersOf = Effect.fn("AgentLeftovers.markersOf")(function* (pid: number) {
  if (yield* readsSessions) {
    return yield* bindingsOf(pid, MARKERS);
  }
  return (yield* darwinProcArgs(pid, MARKERS))?.bound ?? null;
});

// WARNING: a pid is kept only where its start is the same before and after its environment is read.
const darwinBound = Effect.gen(function* () {
  const before = yield* psStarts;
  const read = yield* Effect.forEach([...before], ([pid, started]) =>
    Effect.map(markersOf(pid), (bound) => ({ pid, started, bound: bound ?? {} })),
  );
  const after = yield* psStarts;
  return Arr.filter(
    read,
    (one) => Rec.keys(one.bound).length > 0 && after.get(one.pid) === one.started,
  );
});

export const executableOf = Effect.fn("AgentLeftovers.executableOf")(function* (pid: number) {
  if (yield* readsSessions) {
    return yield* procExecutable(pid);
  }
  const path = (yield* darwinProcArgs(pid, []))?.executable ?? "";
  return Option.getOrElse(Arr.last(Str.split(path, "/")), () => "");
});

export const inPaneOf = Effect.fn("AgentLeftovers.inPaneOf")(function* (root: number, pid: number) {
  if (pid === root) {
    return true;
  }
  if (yield* readsSessions) {
    const one = yield* processOf(pid);
    return one !== null && one.session === root;
  }
  const session = yield* darwinSession(pid);
  return session === null ? null : session === root;
});

const PROTECTED = [process.pid, process.ppid];

export const markedProcesses = Effect.gen(function* () {
  const found = (yield* readsSessions) ? yield* boundProcesses(MARKERS) : yield* darwinBound;
  return Arr.flatMap(found, ({ pid, started, bound }) => {
    const marks = marksOf(bound);
    const returned: ReadonlyArray<MarkedProcess> =
      marks.length === 0 || PROTECTED.includes(pid) ? [] : [{ pid, started, marks }];
    return returned;
  });
});

// WARNING: the markers are read before the start is checked, so an exec that kept the pid is seen.
export const markedNow = Effect.fn("AgentLeftovers.markedNow")(function* (one: Proved) {
  const bound = yield* markersOf(one.pid);
  if (bound === null || !(yield* stillRunning(one))) {
    return null;
  }
  const returned: MarkedProcess = { ...one, marks: marksOf(bound) };
  return returned;
});

export type LeftoverEnd = "ended" | "already gone" | "still running";

type Proved = Pick<MarkedProcess, "pid" | "started">;

const kill = (target: number, name: NodeJS.Signals) =>
  Effect.ignore(Effect.try(() => process.kill(target, name)));

// WARNING: a group outlives its leader, so its number is proved by the leader's start while the leader lives.
const survivorsOf = (group: number, one: Proved, protect: ReadonlyArray<number>) =>
  Effect.map(groupMembers(group), (members) =>
    Arr.some(members, (member) => member.pid === group && member.started !== one.started)
      ? []
      : Arr.filter(members, (member) => !protect.includes(member.pid)),
  );

const settled = (one: Proved, group: number | null, within: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + within;
    return yield* Effect.gen(function* () {
      return !(yield* stillRunning(one)) && (group === null || (yield* processAbsent(-group)));
    }).pipe(
      Effect.repeat({
        until: (gone) => gone,
        schedule: Schedule.spaced("100 millis").pipe(Schedule.while(({ now }) => now < until)),
      }),
    );
  });

export const endLeftover = Effect.fn("AgentLeftovers.end")(function* (
  one: Proved,
  { grace = 2000, protect = PROTECTED }: { grace?: number; protect?: ReadonlyArray<number> } = {},
) {
  if (protect.includes(one.pid) || !(yield* stillRunning(one))) {
    return "already gone" satisfies LeftoverEnd;
  }
  const leads = (yield* groupOf(one.pid)) === one.pid;
  const shared = Arr.contains(yield* Effect.forEach(protect, groupOf), one.pid);
  const group = leads && !shared ? one.pid : null;
  if (yield* stillRunning(one)) {
    yield* kill(group === null ? one.pid : -group, "SIGTERM");
  }
  if (yield* settled(one, group, grace)) {
    return "ended" satisfies LeftoverEnd;
  }
  if (yield* stillRunning(one)) {
    yield* kill(group === null ? one.pid : -group, "SIGKILL");
  }
  const survivors = group === null ? [] : yield* survivorsOf(group, one, protect);
  for (const left of survivors) {
    if (yield* stillRunning(left)) {
      yield* kill(left.pid, "SIGKILL");
    }
  }
  if (yield* settled(one, group, 1000)) {
    return "ended" satisfies LeftoverEnd;
  }
  const returned: LeftoverEnd =
    !(yield* stillRunning(one)) &&
    (group === null || (yield* survivorsOf(group, one, protect)).length === 0)
      ? "ended"
      : "still running";
  return returned;
});

export const endAgentLeftovers = Effect.fn("AgentLeftovers.endAgent")(function* (mark: AgentMark) {
  const left = Arr.filter(yield* markedProcesses, (one) =>
    Arr.some(
      one.marks,
      (its) => its.stateDir === mark.stateDir && its.run === mark.run && its.agent === mark.agent,
    ),
  );
  const ends = yield* Effect.forEach(left, (one) => endLeftover(one), { concurrency: "unbounded" });
  return Arr.filter(ends, (end) => end === "ended").length;
});
