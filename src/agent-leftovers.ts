import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Clock, Effect, Option, Schedule } from "effect";
import { boundProcesses, groupOf, psEnvironments, readsSessions, stillRunning } from "./processes";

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
export const boundInPs = (text: string, names: ReadonlyArray<string>) =>
  Arr.flatMap(Str.split(text, "\n"), (line) => {
    const words = Str.split(Str.trim(line), /\s+/);
    const pid = Number(words[0]);
    if (words.length < 7 || !Number.isInteger(pid)) {
      return [];
    }
    const bound: Record<string, string> = {};
    for (const word of words.slice(6)) {
      const at = Option.getOrElse(pipe(word, Str.indexOf("=")), () => -1);
      const name = pipe(word, Str.slice(0, at));
      if (at > 0 && names.includes(name)) {
        bound[name] = pipe(word, Str.slice(at + 1));
      }
    }
    return [{ pid, started: Arr.join(words.slice(1, 6), " "), bound }];
  });

export const markedProcesses = Effect.gen(function* () {
  const found = (yield* readsSessions)
    ? yield* boundProcesses(MARKERS)
    : boundInPs(yield* psEnvironments, MARKERS);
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

const signal = (one: Pick<MarkedProcess, "pid" | "started">, name: NodeJS.Signals) =>
  Effect.gen(function* () {
    if (!(yield* stillRunning(one))) {
      return;
    }
    const leads =
      (yield* groupOf(one.pid)) === one.pid && (yield* groupOf(process.pid)) !== one.pid;
    yield* Effect.ignore(Effect.try(() => process.kill(leads ? -one.pid : one.pid, name)));
  });

const goneWithin = (one: Pick<MarkedProcess, "pid" | "started">, within: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + within;
    return yield* stillRunning(one).pipe(
      Effect.map((running) => !running),
      Effect.repeat({
        until: (gone) => gone,
        schedule: Schedule.spaced("100 millis").pipe(Schedule.while(({ now }) => now < until)),
      }),
    );
  });

// WARNING: signals only while pid and start still match, and the group only where the process leads it.
export const endLeftover = Effect.fn("AgentLeftovers.end")(function* (
  one: Pick<MarkedProcess, "pid" | "started">,
) {
  if (!(yield* stillRunning(one))) {
    return "already gone" satisfies LeftoverEnd;
  }
  yield* signal(one, "SIGTERM");
  if (yield* goneWithin(one, 2000)) {
    return "ended" satisfies LeftoverEnd;
  }
  yield* signal(one, "SIGKILL");
  const returned: LeftoverEnd = (yield* goneWithin(one, 1000)) ? "ended" : "still running";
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
