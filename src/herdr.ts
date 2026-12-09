import * as Arr from "effect/Array";
import type { PlatformServices } from "./platform";
import type { Schema } from "effect";
import {
  Config,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  PubSub,
  Queue,
  Stream,
} from "effect";
import type { PluginEnv } from "./env";
import { reason } from "./naming";
import type { HerdrMachine } from "./peers-model";
import { viaTarget } from "./ssh-argv";
import { resubscribingToCore } from "./syncers/core";
import { applyNote, connect as connectCore, coreSocket, snapshotOf } from "./hc";
import type { HcError, HcMachine, HcMethod, HcNote, HcSnapshot, HcTerminal } from "./hc";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export class HerdrError extends Data.TaggedError("HerdrError")<{
  readonly message: string;
  readonly detail: string;
  readonly code?: string;
  // WARNING: Absent where nobody knows whether the request arrived: only a failed send, not an unknown one, is safe to resend.
  readonly answered?: true;
}> {}

export function herdrFailureReason(cause: unknown) {
  if (!(cause instanceof HerdrError)) {
    return reason(cause);
  }
  const returned: string =
    cause.detail === "" ? cause.message : `${cause.message}: ${cause.detail}`;
  return returned;
}

type HerdrEffect<A> = Effect.Effect<A, HerdrError, PlatformServices>;

export type Submission = "observed" | "unobserved" | "pressed";

export const isSettled = (status: AgentStatus) => status === "idle" || status === "done";

function agentStatus(value: string) {
  if (value === "idle" || value === "working" || value === "blocked" || value === "done") {
    const returned: AgentStatus = value;
    return returned;
  }
  const returned: AgentStatus = "unknown";
  return returned;
}

export interface AgentInfo {
  name: string;
  paneId: string;
  status: AgentStatus;
  terminalId: string;
  cwd: string;
  foregroundCwd: string | null;
}

export type AgentsAlive = "unasked" | "absent" | "live" | "unverified";

const coreCode = (kind: string) =>
  kind === "blocked"
    ? "agent_blocked"
    : kind === "not_found" || kind === "finished"
      ? "agent_not_found"
      : kind;

const coreFailure = (cause: HcError) => {
  const failed = {
    message: `core ${cause.method} failed`,
    detail: cause.message,
    code: coreCode(cause.kind),
  };
  return cause.kind === "unreachable"
    ? new HerdrError(failed)
    : new HerdrError({ ...failed, answered: true });
};

const coreCall = <M extends HcMethod>(
  socket: string,
  method: M,
  params: Schema.JsonObject,
  connected: Effect.Effect<void> = Effect.void,
) =>
  Effect.scoped(
    Effect.flatMap(connectCore(socket), (hc) => Effect.andThen(connected, hc.call(method, params))),
  ).pipe(Effect.mapError(coreFailure));

export const CoreAnswerDeadline = Context.Reference<Duration.Duration>(
  "collie/CoreAnswerDeadline",
  {
    defaultValue: () => Duration.minutes(2),
  },
);

// WARNING: a connected core can stay silent, and an unanswered send must settle unknown rather than wait forever.
const answeredWithin =
  (method: string) =>
  <A, R>(call: Effect.Effect<A, HerdrError, R>) =>
    Effect.gen(function* () {
      const within = yield* CoreAnswerDeadline;
      return yield* call.pipe(
        Effect.timeoutOrElse({
          duration: within,
          orElse: () =>
            Effect.fail(
              new HerdrError({
                message: `core ${method} did not answer`,
                detail: `no reply within ${Duration.format(within)}`,
              }),
            ),
        }),
      );
    });

const rosterEntry: (machine: HcMachine) => HerdrMachine = (machine) => ({
  id: machine.name,
  label: machine.name,
  target: machine.via === true ? viaTarget(machine.target) : machine.target,
  session: machine.session ?? "default",
  enabled: true,
});

export const RUN_LABEL = "run";

const ROSTER_WAIT = "5 seconds" as const;

const rosterWait = Config.Duration("COLLIE_ROSTER_READ_WITHIN").pipe(
  Config.withDefault(Duration.fromInputUnsafe(ROSTER_WAIT)),
  // WARNING: a typed failure, not a defect, so a malformed deadline still answers with the paired list.
  Effect.mapError(
    () =>
      new HerdrError({
        message: "core machine.list has no deadline",
        detail: "COLLIE_ROSTER_READ_WITHIN is not a duration",
      }),
  ),
  Effect.filterOrFail(
    (wait) => Duration.isFinite(wait) && Duration.toMillis(wait) > 0,
    (wait) =>
      new HerdrError({
        message: "core machine.list has no deadline",
        detail: `COLLIE_ROSTER_READ_WITHIN is ${Duration.format(wait)}, not a finite positive duration`,
      }),
  ),
);

const isAgentTerminal = (terminal: HcTerminal) =>
  terminal.state === "live" && Boolean(terminal.name) && terminal.labels[RUN_LABEL] !== undefined;

const coreStatus = (terminal: HcTerminal) => agentStatus(terminal.status?.state ?? "");

const coreAgent: (terminal: HcTerminal) => AgentInfo = (terminal) => ({
  name: terminal.name ?? terminal.address,
  paneId: terminal.address,
  status: coreStatus(terminal),
  terminalId: terminal.address,
  cwd: terminal.cwd,
  foregroundCwd: terminal.foreground?.cwd ?? null,
});

const AGENT_EVENTS = new Set([
  "created",
  "restarted",
  "removed",
  "status",
  "turn",
  "finished",
  "lost",
]);

const rosterOf = (snapshot: HcSnapshot) =>
  Arr.map(Arr.filter([...snapshot.terminals.values()], isAgentTerminal), coreAgent);

export const sameRoster = Arr.makeEquivalence<AgentInfo>(
  (before, after) =>
    before.paneId === after.paneId &&
    before.name === after.name &&
    before.status === after.status &&
    before.cwd === after.cwd,
);

const watching = new Map<string, Deferred.Deferred<{ current: HcSnapshot }, HerdrError>>();

const watched = (socket: string) =>
  Effect.suspend(() => {
    const found = watching.get(socket);
    if (found !== undefined) {
      return Deferred.await(found);
    }
    const ready = Deferred.makeUnsafe<{ current: HcSnapshot }, HerdrError>();
    watching.set(socket, ready);
    const follow = Effect.gen(function* () {
      const hc = yield* connectCore(socket);
      const view = { current: snapshotOf(yield* hc.call("events.subscribe", {})) };
      yield* Deferred.succeed(ready, view);
      for (;;) {
        view.current = applyNote(view.current, yield* Queue.take(hc.notes));
      }
    }).pipe(
      Effect.scoped,
      Effect.mapError(coreFailure),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          if (watching.get(socket) === ready) {
            watching.delete(socket);
          }
          return exit._tag === "Failure"
            ? Deferred.failCause(ready, exit.cause).pipe(Effect.asVoid)
            : Effect.void;
        }),
      ),
    );
    return Effect.forkDetach(follow).pipe(Effect.andThen(Deferred.await(ready)));
  });

interface Told {
  readonly note: HcNote | null;
  readonly named: HcTerminal["name"] | undefined;
  readonly roster: ReadonlyArray<AgentInfo>;
  readonly turns: ReadonlyMap<string, number>;
}

// WARNING: applyNote updates the view in place, so a reader gets what it reads of the view as of its note.
const toldOf = (view: HcSnapshot, note: HcNote | null, before: Told | undefined) => {
  const terminal = note?.method === "event" ? note.params.terminal : undefined;
  const unmoved =
    before !== undefined &&
    (note?.method === "heartbeat" || (note?.method === "event" && note.params.type === "size"));
  const roster = unmoved ? before.roster : rosterOf(view);
  const told: Told = {
    note,
    named: terminal === undefined ? undefined : view.terminals.get(terminal)?.name,
    roster,
    turns: unmoved
      ? before.turns
      : new Map(
          Arr.map(roster, (agent) => [agent.paneId, view.terminals.get(agent.paneId)?.turn ?? 0]),
        ),
  };
  return told;
};

// WARNING: subscribed again at once when the stream drops, and backed off only while core cannot be reached; each subscription's snapshot, as a told of null, resyncs what moved while it was down.
const toldBy = (socket: string) => {
  let failures = 0;
  const subscribed = Stream.unwrap(
    Effect.gen(function* () {
      const hc = yield* connectCore(socket);
      let view = snapshotOf(yield* hc.call("events.subscribe", {}));
      failures = 0;
      let told = toldOf(view, null, undefined);
      const first = told;
      return Stream.concat(
        Stream.succeed(first),
        // WARNING: a closed connection shuts its queue down, which reads as an interruption, not an end.
        Stream.fromQueue(hc.notes).pipe(
          Stream.catchCause(() => Stream.empty),
          Stream.map((note) => (told = toldOf((view = applyNote(view, note)), note, told))),
        ),
      );
    }),
  );
  return resubscribingToCore(
    subscribed.pipe(
      Stream.catch(() => {
        failures += 1;
        return Stream.empty;
      }),
    ),
    () => failures,
  );
};

interface SharedTold {
  readonly news: PubSub.PubSub<Told>;
  latest: Told | undefined;
  readers: number;
  follow: Fiber.Fiber<void> | undefined;
}

const sharing = new Map<string, SharedTold>();

// WARNING: one core subscription per socket, whatever the number of readers: each reader applying every note itself cost the host a copy of core's whole terminal map per note per reader. A reader that joins late starts from the latest view, as a told of null.
const sharedTold = (socket: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const services = yield* Effect.context<PlatformServices>();
      const shared = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const news = yield* PubSub.unbounded<Told>();
          const joined = Effect.sync(() => {
            const found = sharing.get(socket);
            const one: SharedTold = found ?? {
              news,
              latest: undefined,
              readers: 0,
              follow: undefined,
            };
            if (found === undefined) {
              sharing.set(socket, one);
            }
            one.readers += 1;
            return { one, started: found === undefined };
          });
          const { one, started } = yield* joined;
          if (started) {
            one.follow = yield* Effect.forkDetach(
              Stream.runForEach(toldBy(socket), (told) =>
                Effect.sync(() => {
                  one.latest = told;
                  PubSub.publishUnsafe(one.news, told);
                }),
              ).pipe(Effect.provideContext(services)),
            );
          } else {
            yield* PubSub.shutdown(news);
          }
          return one;
        }),
        (one) =>
          Effect.suspend(() => {
            one.readers -= 1;
            if (one.readers > 0) {
              return Effect.void;
            }
            if (sharing.get(socket) === one) {
              sharing.delete(socket);
            }
            return Effect.andThen(
              one.follow === undefined ? Effect.void : Fiber.interrupt(one.follow),
              PubSub.shutdown(one.news),
            );
          }),
      );
      const reading = yield* PubSub.subscribe(shared.news);
      const latest = shared.latest;
      const rest = Stream.fromSubscription(reading);
      if (latest === undefined) {
        return rest;
      }
      const resynced: Told = { ...latest, note: null };
      return Stream.concat(Stream.succeed(resynced), rest);
    }),
  );

export class Herdr {
  constructor(readonly env: PluginEnv) {}

  private onCore<A, R>(use: (socket: string) => Effect.Effect<A, HerdrError, R>) {
    return Effect.flatMap(coreSocket(this.env.raw), use);
  }

  // WARNING: Given this host's PATH: a core started over SSH has no login shell's PATH.
  agentLaunch(opts: {
    readonly name: string;
    readonly argv: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly labels: Readonly<Record<string, string>>;
  }) {
    const env: Record<string, string> = {};
    if (this.env.raw.PATH !== undefined) {
      env.PATH = this.env.raw.PATH;
    }
    Object.assign(env, opts.env);
    const returned: HerdrEffect<string> = this.onCore((socket) =>
      coreCall(socket, "terminal.run", {
        name: opts.name,
        argv: [...opts.argv],
        cwd: opts.cwd,
        env,
        labels: { ...opts.labels },
        no_parent: true,
      }).pipe(Effect.map((started) => started.address)),
    );
    return returned;
  }

  private told() {
    const returned: Stream.Stream<Told, never, PlatformServices> = Stream.unwrap(
      Effect.map(coreSocket(this.env.raw), sharedTold),
    );
    return returned;
  }

  private followed(counts: (type: string) => boolean) {
    const returned: Stream.Stream<void, never, PlatformServices> = this.told().pipe(
      Stream.filter(
        ({ note }) =>
          note === null ||
          note.method === "missed" ||
          (note.method === "event" && counts(note.params.type)),
      ),
      Stream.as(undefined),
    );
    return returned;
  }

  agentRoster(onAgentMoved?: (agent: string, resynced: boolean) => void) {
    const returned: Stream.Stream<
      ReadonlyArray<AgentInfo>,
      never,
      PlatformServices
    > = Stream.suspend(() => {
      let statuses: ReadonlyMap<string, AgentInfo["status"]> | undefined;
      let names: ReadonlyMap<string, string> = new Map();
      let turns: ReadonlyMap<string, number> = new Map();
      return this.told().pipe(
        Stream.map(({ note, roster, turns: turned }) => {
          if (onAgentMoved === undefined) {
            return roster;
          }
          const now = new Map(Arr.map(roster, (agent) => [agent.paneId, agent.status] as const));
          const named = new Map(Arr.map(roster, (agent) => [agent.paneId, agent.name] as const));
          const at = note?.method === "event" ? (note.params.terminal ?? "") : "";
          if (
            note?.method === "event" &&
            AGENT_EVENTS.has(note.params.type) &&
            (now.has(at) || statuses?.has(at)) &&
            (note.params.type !== "status" || now.get(at) !== statuses?.get(at))
          ) {
            onAgentMoved(named.get(at) ?? names.get(at) ?? at, false);
          }
          if ((note === null || note.method === "missed") && statuses !== undefined) {
            for (const pane of new Set([...now.keys(), ...statuses.keys()])) {
              if (now.get(pane) !== statuses.get(pane) || turned.get(pane) !== turns.get(pane)) {
                onAgentMoved(named.get(pane) ?? names.get(pane) ?? pane, true);
              }
            }
          }
          statuses = now;
          names = named;
          turns = turned;
          return roster;
        }),
        Stream.changesWith(sameRoster),
      );
    });
    return returned;
  }

  agentTold(name: string) {
    const returned: Stream.Stream<void, never, PlatformServices> = this.told().pipe(
      Stream.filter(
        ({ note, named }) =>
          note === null ||
          note.method === "missed" ||
          (note.method === "event" && (named ?? name) === name),
      ),
      Stream.as(undefined),
    );
    return returned;
  }

  terminalsEnded() {
    const returned: Stream.Stream<void, never, PlatformServices> = this.followed((type) =>
      ["finished", "lost", "removed"].includes(type),
    );
    return returned;
  }

  terminalLive(name: string) {
    const returned: HerdrEffect<boolean> = this.onCore((socket) =>
      coreCall(socket, "terminal.list", {}).pipe(
        Effect.map((listed) =>
          Arr.some(listed.terminals, (one) => one.state === "live" && one.name === name),
        ),
      ),
    );
    return returned;
  }

  // WARNING: A send that started no turn gets one Enter, never the text again: the work would run twice.
  agentPrompt(target: string, text: string, handing: Effect.Effect<void> = Effect.void) {
    const returned: HerdrEffect<Submission> = this.onCore((socket) =>
      Effect.gen(function* () {
        const sent = yield* coreCall(
          socket,
          "terminal.send",
          { terminal: target, text },
          handing,
        ).pipe(answeredWithin("terminal.send"));
        if (sent.started === true) {
          return "observed";
        }
        if (sent.started !== false) {
          return "unobserved";
        }
        // WARNING: the text is already typed, so a refused Enter is unanswered: retrying it as a send would type a second copy.
        yield* coreCall(socket, "terminal.keys", { terminal: target, keys: ["enter"] }).pipe(
          Effect.mapError(
            (cause) => new HerdrError({ message: cause.message, detail: cause.detail }),
          ),
          answeredWithin("terminal.keys"),
        );
        return "pressed";
      }),
    );
    return returned;
  }

  agentPressEnter(target: string) {
    const returned: HerdrEffect<void> = this.agentSendKeys(target, ["enter"]);
    return returned;
  }

  agentSendKeys(target: string, keys: ReadonlyArray<string>) {
    const returned: HerdrEffect<void> = this.onCore((socket) =>
      coreCall(socket, "terminal.keys", { terminal: target, keys: [...keys] }).pipe(Effect.asVoid),
    );
    return returned;
  }

  agentList() {
    const returned: HerdrEffect<Array<AgentInfo>> = this.onCore((socket) =>
      coreCall(socket, "terminal.list", {}).pipe(
        Effect.map((listed) => Arr.map(Arr.filter(listed.terminals, isAgentTerminal), coreAgent)),
      ),
    );
    return returned;
  }

  machineList() {
    const ask = (within: Duration.Duration) =>
      this.onCore((socket) =>
        coreCall(socket, "machine.list", {}).pipe(
          Effect.timeoutOrElse({
            duration: within,
            orElse: () =>
              Effect.fail(
                new HerdrError({
                  message: "core machine.list did not answer",
                  detail: `no reply within ${Duration.format(within)}`,
                }),
              ),
          }),
          Effect.map((listed) => Arr.map(listed.machines, rosterEntry)),
        ),
      );
    return Effect.flatMap(rosterWait, ask);
  }

  machineAdd(name: string, via: string) {
    return this.onCore((socket) => coreCall(socket, "machine.add", { name, via }));
  }

  machineDial(name: string) {
    return this.onCore((socket) => coreCall(socket, "machine.connect", { machine: name }));
  }

  machineRemove(name: string) {
    return this.onCore((socket) => coreCall(socket, "machine.rm", { machine: name }));
  }

  // WARNING: Anything that could not be asked may be live: 'could not ask' is not 'absent'.
  agentsAlive(names: ReadonlyArray<string>) {
    const ask = (name: string) => this.agentStatus(name);
    const returned: Effect.Effect<AgentsAlive, never, PlatformServices> = Effect.gen(function* () {
      if (names.length === 0) {
        return "absent" as const;
      }
      let verdict: AgentsAlive = "absent";
      for (const name of names) {
        const status = yield* ask(name).pipe(
          Effect.catch((cause) =>
            Effect.succeed(cause.code === "agent_not_found" ? ("gone" as const) : null),
          ),
        );
        // WARNING: Idle is alive: it holds its name and terminal, so a new start under that name would collide.
        if (status === "working" || status === "blocked" || status === "idle") {
          return "live" as const;
        }
        if (status === "gone" || status === "done") {
          continue;
        }
        verdict = "unverified";
      }
      return verdict;
    });
    return returned;
  }

  private liveTerminal(target: string) {
    const returned: HerdrEffect<HcTerminal> = this.onCore((socket) =>
      Effect.gen(function* () {
        const view = yield* watched(socket);
        const named = Arr.filter(
          [...view.current.terminals.values()],
          (one) => one.name === target,
        );
        // WARNING: A restarted agent shares its name with the incarnation core lost: prefer the live one.
        const seen = Arr.findFirst(named, (one) => one.state === "live").pipe(
          Option.orElse(() => Arr.head(named)),
          Option.getOrUndefined,
        );
        const terminal = seen ?? (yield* coreCall(socket, "terminal.get", { terminal: target }));
        if (terminal.state !== "live") {
          return yield* new HerdrError({
            message: `core has no live ${target}`,
            detail: terminal.state,
            code: "agent_not_found",
            answered: true,
          });
        }
        return terminal;
      }),
    );
    return returned;
  }

  agentStatus(target: string) {
    const returned: HerdrEffect<AgentStatus> = Effect.map(this.liveTerminal(target), coreStatus);
    return returned;
  }

  agentTurn(target: string) {
    return Effect.flatMap(this.liveTerminal(target), (live) =>
      this.onCore((socket) => coreCall(socket, "terminal.get", { terminal: live.address })).pipe(
        Effect.map((terminal) => ({
          status: coreStatus(terminal),
          turn: terminal.turn ?? 0,
          since: terminal.status_ms ?? null,
        })),
      ),
    );
  }

  terminalRoot(address: string) {
    const returned: HerdrEffect<number | null> = this.onCore((socket) =>
      coreCall(socket, "terminal.list", {}).pipe(
        Effect.map(
          (listed) =>
            Option.getOrUndefined(
              Arr.findFirst(
                listed.terminals,
                (one) => one.state === "live" && one.address === address,
              ),
            )?.pid ?? null,
        ),
      ),
    );
    return returned;
  }

  terminalKill(address: string) {
    const returned: HerdrEffect<void> = this.onCore((socket) =>
      coreCall(socket, "terminal.kill", { terminal: address }).pipe(Effect.asVoid),
    );
    return returned;
  }
}
