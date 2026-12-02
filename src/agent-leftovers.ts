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
    : {
        [OWNER_STATE_DIR]: own.stateDir,
        [OWNER_RUN]: own.run,
        [OWNER_AGENT]: own.agent,
      };

// WARNING: the host for an agent's own state directory serves every Run, so it must not carry that agent's marks; a nested host for another directory keeps them.
export const withoutOwnMarks = (
  env: Readonly<Record<string, string | undefined>>,
  dirs: ReadonlyArray<string>,
) => {
  const marked = env[OWNER_STATE_DIR] || env.COLLIE_STATE_DIR;
  if (!marked || !Arr.contains(dirs, marked)) {
    return env;
  }
  const { COLLIE_RUN: _run, COLLIE_AGENT: _agent, ...rest } = env;
  const {
    [OWNER_STATE_DIR]: _dir,
    [OWNER_RUN]: _ownerRun,
    [OWNER_AGENT]: _ownerAgent,
    ...kept
  } = rest;
  return kept;
};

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

const darwinBound = Effect.gen(function* () {
  const before = yield* psStarts;
  const read = yield* Effect.forEach([...before], ([pid, started]) =>
    Effect.map(markersOf(pid), (bound) => ({
      pid,
      started,
      bound: bound ?? {},
    })),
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

// WARNING: the start is checked after the markers are read, so they cannot be a reused pid's.
export const markedNow = Effect.fn("AgentLeftovers.markedNow")(function* (one: Proved) {
  const bound = yield* markersOf(one.pid);
  if (bound === null || !(yield* stillRunning(one))) {
    return null;
  }
  const returned: MarkedProcess = { ...one, marks: marksOf(bound) };
  return returned;
});

export type LeftoverEnd = "ended" | "already gone" | "still running" | "kept";

type Proved = Pick<MarkedProcess, "pid" | "started">;

export type Eligible<R = never> = (one: MarkedProcess) => Effect.Effect<boolean, never, R>;

const sameMark = (one: AgentMark, other: AgentMark) =>
  one.stateDir === other.stateDir && one.run === other.run && one.agent === other.agent;

const kill = (target: Proved, name: NodeJS.Signals) =>
  Effect.gen(function* () {
    if (yield* stillRunning(target)) {
      yield* Effect.ignore(Effect.try(() => process.kill(target.pid, name)));
    }
  });

// WARNING: a group outlives its leader, so its number names the leftover's group only while no other process holds that pid.
const membersOf = (one: Proved, leads: boolean) =>
  leads
    ? Effect.map(groupMembers(one.pid), (members) =>
        Arr.some(members, (member) => member.pid === one.pid && member.started !== one.started)
          ? []
          : Arr.filter(members, (member) => member.pid !== one.pid),
      )
    : Effect.succeed([]);

// WARNING: a member that dropped its markers is judged by the leftover's, never by its own lack of them.
const targetsOf = <R>(
  one: MarkedProcess,
  members: ReadonlyArray<Proved>,
  judging: Effect.Effect<Eligible<R>, never, R>,
  protect: ReadonlyArray<number>,
) =>
  Effect.gen(function* () {
    const eligible = yield* judging;
    const judged = yield* Effect.forEach([one, ...members], (each) =>
      Effect.gen(function* () {
        const now = protect.includes(each.pid) ? null : yield* markedNow(each);
        if (now === null) {
          return [];
        }
        const judgedAs = now.marks.length > 0 || each === one ? now : { ...now, marks: one.marks };
        return (yield* eligible(judgedAs)) ? [now] : [];
      }),
    );
    const returned: ReadonlyArray<Proved> = Arr.flatten(judged);
    return returned;
  });

const until = <E, R>(attempt: Effect.Effect<boolean, E, R>, within: number, tick: number) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + within;
    return yield* attempt.pipe(
      Effect.repeat({
        until: (done) => done,
        schedule: Schedule.spaced(tick).pipe(Schedule.while(({ now }) => now < deadline)),
      }),
    );
  });

export const endLeftover = Effect.fn("AgentLeftovers.end")(function* <R>(
  one: MarkedProcess,
  {
    judging,
    grace = 2000,
    tick = 100,
    protect = PROTECTED,
  }: {
    judging: Effect.Effect<Eligible<R>, never, R>;
    grace?: number;
    tick?: number;
    protect?: ReadonlyArray<number>;
  },
) {
  if (!(yield* stillRunning(one))) {
    return "already gone" satisfies LeftoverEnd;
  }
  const leads = (yield* groupOf(one.pid)) === one.pid;
  const spared = yield* membersOf(one, leads);
  const terming = yield* targetsOf(one, spared, judging, protect);
  if (!Arr.some(terming, (each) => each.pid === one.pid)) {
    const returned: LeftoverEnd = (yield* stillRunning(one)) ? "kept" : "already gone";
    return returned;
  }
  yield* Effect.forEach(terming, (each) => kill(each, "SIGTERM"), {
    discard: true,
  });
  const left = (member: Proved) =>
    !Arr.some(spared, (was) => was.pid === member.pid && was.started === member.started) ||
    Arr.some(terming, (was) => was.pid === member.pid);
  const quiet = Effect.gen(function* () {
    return !(yield* stillRunning(one)) && !Arr.some(yield* membersOf(one, leads), left);
  });
  if (yield* until(quiet, grace, tick)) {
    return "ended" satisfies LeftoverEnd;
  }
  const remaining = Effect.flatMap(membersOf(one, leads), (members) =>
    targetsOf(one, members, judging, protect),
  );
  const killing = Effect.gen(function* () {
    const left = yield* remaining;
    yield* Effect.forEach(left, (each) => kill(each, "SIGKILL"), {
      discard: true,
    });
    return left.length === 0;
  });
  const settled = (yield* until(killing, 1000, tick)) || (yield* remaining).length === 0;
  const returned: LeftoverEnd = !settled
    ? "still running"
    : (yield* stillRunning(one))
      ? "kept"
      : "ended";
  return returned;
});

const closedWith: (mark: AgentMark) => Eligible = (mark) => (one) =>
  Effect.succeed(Arr.some(one.marks, (its) => sameMark(its, mark)));

export const endAgentLeftover = (mark: AgentMark, one: Proved) =>
  endLeftover({ ...one, marks: [mark] }, { judging: Effect.succeed(closedWith(mark)) });

export const endAgentLeftovers = Effect.fn("AgentLeftovers.endAgent")(function* (mark: AgentMark) {
  const left = Arr.filter(yield* markedProcesses, (one) =>
    Arr.some(one.marks, (its) => sameMark(its, mark)),
  );
  const ends = yield* Effect.forEach(left, (one) => endAgentLeftover(mark, one), {
    concurrency: "unbounded",
  });
  return Arr.filter(ends, (end) => end === "ended").length;
});
