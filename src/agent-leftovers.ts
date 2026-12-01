import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Clock, Effect, Option, Schedule } from "effect";
import {
  boundProcesses,
  groupMembers,
  groupOf,
  processOf,
  psCommands,
  psEnvironments,
  psTerminals,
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

// WARNING: the environment follows the command, so a later NAME=value word overrides an argument's.
const psLines = (text: string) =>
  Arr.flatMap(Str.split(text, "\n"), (line) => {
    const words = Str.split(Str.trim(line), /\s+/);
    const pid = Number(words[0]);
    return words.length < 7 || !Number.isInteger(pid)
      ? []
      : [{ pid, started: Arr.join(words.slice(1, 6), " "), command: words.slice(6) }];
  });

// WARNING: ps -E appends the environment to the command, so only what follows the plain command is environment.
export const boundInPs = (plain: string, withEnv: string, names: ReadonlyArray<string>) => {
  const commands = new Map(
    Arr.map(psLines(plain), (one) => [`${one.pid} ${one.started}`, one.command] as const),
  );
  return Arr.flatMap(psLines(withEnv), ({ pid, started, command }) => {
    const own = commands.get(`${pid} ${started}`);
    if (own === undefined || !Arr.every(own, (word, at) => command[at] === word)) {
      return [];
    }
    const entries: Array<[string, string]> = [];
    for (const word of command.slice(own.length)) {
      const named = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
      const last = entries.at(-1);
      if (named !== null) {
        entries.push([named[1]!, named[2]!]);
      } else if (last !== undefined) {
        last[1] = `${last[1]} ${word}`;
      }
    }
    const bound = Rec.fromEntries(Arr.filter(entries, ([name]) => names.includes(name)));
    return Rec.keys(bound).length === 0 ? [] : [{ pid, started, bound }];
  });
};

export const terminalSession = (listing: string, root: number) => {
  const rows = Arr.flatMap(Str.split(listing, "\n"), (line) => {
    const [pid, tty] = Str.split(Str.trim(line), /\s+/);
    return pid === undefined || tty === undefined ? [] : [{ pid: Number(pid), tty }];
  });
  const own = Arr.findFirst(rows, (one) => one.pid === root);
  if (Option.isNone(own) || own.value.tty === "??") {
    return null;
  }
  const returned: ReadonlySet<number> = new Set(
    Arr.map(
      Arr.filter(rows, (one) => one.tty === own.value.tty),
      (one) => one.pid,
    ),
  );
  return returned;
};

// WARNING: without /proc a pane's session is its terminal, since setsid gives up the controlling terminal.
export const inPaneOf = Effect.fn("AgentLeftovers.inPaneOf")(function* (root: number, pid: number) {
  if (pid === root) {
    return true;
  }
  if (yield* readsSessions) {
    const one = yield* processOf(pid);
    return one !== null && one.session === root;
  }
  const session = terminalSession(yield* psTerminals([root, pid]), root);
  return session === null ? null : session.has(pid);
});

export const markedProcesses = Effect.gen(function* () {
  const found = (yield* readsSessions)
    ? yield* boundProcesses(MARKERS)
    : boundInPs(yield* psCommands, yield* psEnvironments, MARKERS);
  return Arr.flatMap(found, ({ pid, started, bound }) => {
    const marks = marksOf(bound);
    const returned: ReadonlyArray<MarkedProcess> =
      marks.length === 0 || pid === process.pid || pid === process.ppid
        ? []
        : [{ pid, started, marks }];
    return returned;
  });
});

export type LeftoverEnd = "ended" | "already gone" | "still running";

type Proved = Pick<MarkedProcess, "pid" | "started">;

const kill = (target: number, name: NodeJS.Signals) =>
  Effect.ignore(Effect.try(() => process.kill(target, name)));

const runningOf = (all: ReadonlyArray<Proved>) => Effect.filter(all, (one) => stillRunning(one));

const goneWithin = (all: ReadonlyArray<Proved>, within: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + within;
    return yield* runningOf(all).pipe(
      Effect.map((left) => left.length === 0),
      Effect.repeat({
        until: (gone) => gone,
        schedule: Schedule.spaced("100 millis").pipe(Schedule.while(({ now }) => now < until)),
      }),
    );
  });

export const endLeftover = Effect.fn("AgentLeftovers.end")(function* (one: Proved) {
  if (!(yield* stillRunning(one))) {
    return "already gone" satisfies LeftoverEnd;
  }
  const leads = (yield* groupOf(one.pid)) === one.pid && (yield* groupOf(process.pid)) !== one.pid;
  const members = leads
    ? Arr.filter(yield* groupMembers(one.pid), (member) => member.pid !== one.pid)
    : [];
  const all = [one, ...members];
  if (yield* stillRunning(one)) {
    yield* kill(leads ? -one.pid : one.pid, "SIGTERM");
  }
  if (yield* goneWithin(all, 2000)) {
    return "ended" satisfies LeftoverEnd;
  }
  if (leads && (yield* stillRunning(one))) {
    yield* kill(-one.pid, "SIGKILL");
  }
  for (const left of yield* runningOf(all)) {
    yield* kill(left.pid, "SIGKILL");
  }
  const returned: LeftoverEnd = (yield* goneWithin(all, 1000)) ? "ended" : "still running";
  return returned;
});

export const endAgentLeftovers = Effect.fn("AgentLeftovers.endAgent")(function* (mark: AgentMark) {
  const left = Arr.filter(yield* markedProcesses, (one) =>
    Arr.some(
      one.marks,
      (its) => its.stateDir === mark.stateDir && its.run === mark.run && its.agent === mark.agent,
    ),
  );
  const ends = yield* Effect.forEach(left, endLeftover, { concurrency: "unbounded" });
  return Arr.filter(ends, (end) => end === "ended").length;
});
