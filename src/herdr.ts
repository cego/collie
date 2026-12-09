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
  Exit,
  Fiber,
  Option,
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

type Seen = (view: HcSnapshot, note: HcNote | null) => void;

interface Hub {
  view: HcSnapshot | undefined;
  tried: Deferred.Deferred<void>;
  readonly followers: Set<Seen>;
  stop: Effect.Effect<void>;
}

const hubs = new Map<string, Hub>();
const kept: Seen = () => undefined;

const following = (socket: string, hub: Hub) => {
  let failures = 0;
  const subscribed = Stream.unwrap(
    Effect.gen(function* () {
      const hc = yield* connectCore(socket);
      hub.view = snapshotOf(yield* hc.call("events.subscribe", {}));
      Deferred.doneUnsafe(hub.tried, Exit.void);
      failures = 0;
      const unnoted: HcNote | null = null;
      return Stream.concat(
        Stream.succeed(unnoted),
        // WARNING: a closed connection shuts its queue down, which reads as an interruption, not an end.
        Stream.fromQueue(hc.notes).pipe(Stream.catchCause(() => Stream.empty)),
      );
    }),
  ).pipe(
    Stream.catch(() => {
      failures += 1;
      Deferred.doneUnsafe(hub.tried, Exit.void);
      return Stream.empty;
    }),
    Stream.concat(
      Stream.fromEffectDrain(
        Effect.sync(() => {
          hub.view = undefined;
          hub.tried = Deferred.makeUnsafe<void>();
        }),
      ),
    ),
  );
  return resubscribingToCore(subscribed, () => failures).pipe(
    Stream.runForEach((note) =>
      Effect.sync(() => {
        const view = hub.view;
        if (
          view === undefined ||
          note?.method === "heartbeat" ||
          (note?.method === "event" && note.params.seq <= view.seq)
        ) {
          return;
        }
        const seen = note === null ? view : (hub.view = applyNote(view, note));
        for (const follower of hub.followers) {
          follower(seen, note);
        }
      }),
    ),
  );
};

const hubOf = (socket: string) =>
  Effect.suspend(() => {
    const found = hubs.get(socket);
    if (found !== undefined) {
      return Effect.succeed(found);
    }
    const made: Hub = {
      view: undefined,
      tried: Deferred.makeUnsafe<void>(),
      followers: new Set(),
      stop: Effect.void,
    };
    hubs.set(socket, made);
    return Effect.forkDetach(following(socket, made)).pipe(
      Effect.map((fiber) => {
        made.stop = Fiber.interrupt(fiber);
        return made;
      }),
    );
  });

const unfollow = (socket: string, hub: Hub, seen: Seen) =>
  Effect.suspend(() => {
    hub.followers.delete(seen);
    if (hub.followers.size > 0 || hubs.get(socket) !== hub) {
      return Effect.void;
    }
    hubs.delete(socket);
    return hub.stop;
  });

// WARNING: the view is updated in place, so a follower reads it before it returns.
const toldOn = <A>(
  raw: PluginEnv["raw"],
  see: (view: HcSnapshot, note: HcNote | null, emit: (value: A) => void) => void,
) => {
  const returned: Stream.Stream<A, never, PlatformServices> = Stream.callback<
    A,
    never,
    PlatformServices
  >((queue) =>
    Effect.gen(function* () {
      const socket = yield* coreSocket(raw);
      const emit = (value: A) => {
        Queue.offerUnsafe(queue, value);
      };
      const seen: Seen = (view, note) => see(view, note, emit);
      const hub = yield* hubOf(socket);
      if (hub.view !== undefined) {
        seen(hub.view, null);
      }
      hub.followers.add(seen);
      yield* Effect.addFinalizer(() => unfollow(socket, hub, seen));
    }),
  );
  return returned;
};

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

  // WARNING: after core's stream drops, each follower is told the fresh view with a null note, to resync what moved meanwhile.
  private told<A>(see: (view: HcSnapshot, note: HcNote | null, emit: (value: A) => void) => void) {
    return toldOn(this.env.raw, see);
  }

  private followed(counts: (type: string) => boolean) {
    const returned: Stream.Stream<void, never, PlatformServices> = this.told((_, note, emit) => {
      if (
        note === null ||
        note.method === "missed" ||
        (note.method === "event" && counts(note.params.type))
      ) {
        emit(undefined);
      }
    });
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
      const roster: (view: HcSnapshot, note: HcNote | null) => ReadonlyArray<AgentInfo> = (
        view,
        note,
      ) => {
        const roster = rosterOf(view);
        if (onAgentMoved === undefined) {
          return roster;
        }
        const now = new Map(Arr.map(roster, (agent) => [agent.paneId, agent.status] as const));
        const named = new Map(Arr.map(roster, (agent) => [agent.paneId, agent.name] as const));
        const turned = new Map(
          Arr.map(
            roster,
            (agent) => [agent.paneId, view.terminals.get(agent.paneId)?.turn ?? 0] as const,
          ),
        );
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
      };
      return this.told<ReadonlyArray<AgentInfo>>((view, note, emit) =>
        emit(roster(view, note)),
      ).pipe(Stream.changesWith(sameRoster));
    });
    return returned;
  }

  agentTold(name: string) {
    const returned: Stream.Stream<void, never, PlatformServices> = this.told((view, note, emit) => {
      if (
        note === null ||
        note.method === "missed" ||
        (note.method === "event" &&
          (view.terminals.get(note.params.terminal ?? "")?.name ?? name) === name)
      ) {
        emit(undefined);
      }
    });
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
        const hub = yield* hubOf(socket);
        hub.followers.add(kept);
        if (hub.view === undefined) {
          yield* Deferred.await(hub.tried);
        }
        const named = Arr.filter(
          [...(hub.view?.terminals.values() ?? [])],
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
