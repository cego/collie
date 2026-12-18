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
  PubSub,
  Scope,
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

export const TASK_CHAT_LABEL = "task-chat";

export interface TaskChatTerminal {
  readonly task: string;
  readonly terminal: string;
  readonly harness: string;
  readonly model: string;
  readonly status: AgentStatus;
}

const taskChatOf = (terminal: HcTerminal) => {
  const task = terminal.labels[TASK_CHAT_LABEL];
  if (terminal.state !== "live" || task === undefined || !terminal.name) {
    return [];
  }
  const returned: ReadonlyArray<TaskChatTerminal> = [
    {
      task,
      terminal: terminal.name,
      harness: terminal.labels.harness ?? "",
      model: terminal.labels.model ?? "",
      status: coreStatus(terminal),
    },
  ];
  return returned;
};

export const MANAGER_LABEL = "project-manager";

export interface ManagerTerminal {
  readonly project: string;
  readonly terminal: string;
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
  readonly status: AgentStatus;
}

const managerOf = (terminal: HcTerminal) => {
  const project = terminal.labels[MANAGER_LABEL];
  if (terminal.state !== "live" || project === undefined || !terminal.name) {
    return [];
  }
  const returned: ReadonlyArray<ManagerTerminal> = [
    {
      project,
      terminal: terminal.name,
      harness: terminal.labels.harness ?? "",
      model: terminal.labels.model ?? "",
      effort: terminal.labels.effort ?? "",
      status: coreStatus(terminal),
    },
  ];
  return returned;
};

const sameManagers = Arr.makeEquivalence<ManagerTerminal>(
  (before, after) =>
    before.project === after.project &&
    before.terminal === after.terminal &&
    before.status === after.status,
);

const sameChats = Arr.makeEquivalence<TaskChatTerminal>(
  (before, after) =>
    before.task === after.task &&
    before.terminal === after.terminal &&
    before.status === after.status,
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

const rosterOf = (agents: ReadonlyMap<string, HcTerminal>) =>
  Arr.map([...agents.values()], coreAgent);

export const sameRoster = Arr.makeEquivalence<AgentInfo>(
  (before, after) =>
    before.paneId === after.paneId &&
    before.name === after.name &&
    before.status === after.status &&
    before.cwd === after.cwd,
);

interface Told {
  readonly note: HcNote | null;
  readonly named: HcTerminal["name"] | undefined;
  readonly moved: { readonly pane: string; readonly agent: HcTerminal | undefined } | undefined;
  readonly agents: ReadonlyMap<string, HcTerminal> | undefined;
  readonly view: HcSnapshot | undefined;
}

// WARNING: applyNote and this update the view and agents in place, so a note carries only the agent it moved, and a resync a copy of them all.
export const toldOf = (view: HcSnapshot, agents: Map<string, HcTerminal>, note: HcNote | null) => {
  if (note === null || note.method === "missed") {
    agents.clear();
    for (const [pane, terminal] of view.terminals) {
      if (isAgentTerminal(terminal)) {
        agents.set(pane, terminal);
      }
    }
    const resync: Told = {
      note,
      named: undefined,
      moved: undefined,
      agents: new Map(agents),
      view,
    };
    return resync;
  }
  const pane = note.method === "event" ? note.params.terminal : undefined;
  const seen = pane === undefined ? undefined : view.terminals.get(pane);
  const agent = seen !== undefined && isAgentTerminal(seen) ? seen : undefined;
  const moves =
    pane !== undefined &&
    note.method === "event" &&
    note.params.type !== "size" &&
    agent !== agents.get(pane);
  if (moves) {
    if (agent === undefined) {
      agents.delete(pane);
    } else {
      agents.set(pane, agent);
    }
  }
  const told: Told = {
    note,
    named: seen?.name,
    moved: moves ? { pane, agent } : undefined,
    agents: undefined,
    view,
  };
  return told;
};

interface SharedTold {
  readonly news: PubSub.PubSub<Told>;
  readonly agents: Map<string, HcTerminal>;
  view: HcSnapshot | undefined;
  dropped: Deferred.Deferred<void>;
  readers: number;
  follow: Fiber.Fiber<void> | undefined;
}

// WARNING: subscribed again at once when the stream drops, and backed off only while core cannot be reached; each subscription's snapshot, as a told of null, resyncs what moved while it was down.
const toldBy = (socket: string, shared: SharedTold) => {
  let failures = 0;
  const subscribed = Stream.unwrap(
    Effect.gen(function* () {
      const hc = yield* connectCore(socket);
      let view = snapshotOf(yield* hc.call("events.subscribe", {}));
      failures = 0;
      shared.view = view;
      return Stream.concat(
        Stream.succeed(toldOf(view, shared.agents, null)),
        // WARNING: a closed connection shuts its queue down, which reads as an interruption, not an end.
        Stream.fromQueue(hc.notes).pipe(
          Stream.catchCause(() => Stream.empty),
          Stream.map((note) => {
            view = applyNote(view, note);
            shared.view = view;
            return toldOf(view, shared.agents, note);
          }),
        ),
      );
    }),
  ).pipe(
    Stream.ensuring(
      Effect.sync(() => {
        shared.view = undefined;
        Deferred.doneUnsafe(shared.dropped, Effect.void);
        shared.dropped = Deferred.makeUnsafe<void>();
      }),
    ),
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

const sharing = new Map<string, SharedTold>();

// WARNING: one core subscription per socket, whatever the number of readers and status reads: each reader applying every note itself cost the host a copy of core's whole terminal map per note per reader.
const joinShared = (socket: string) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<PlatformServices>();
    return yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const news = yield* PubSub.unbounded<Told>();
        const joined = Effect.sync(() => {
          const found = sharing.get(socket);
          const one: SharedTold = found ?? {
            news,
            agents: new Map(),
            view: undefined,
            dropped: Deferred.makeUnsafe<void>(),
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
            Stream.runForEach(toldBy(socket, one), (told) => PubSub.publish(one.news, told)).pipe(
              Effect.provideContext(services),
            ),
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
  });

// WARNING: a reader that joins late starts from the current agents, as a told of null; a move it then reads again sets what it already holds.
const sharedTold = (socket: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const shared = yield* joinShared(socket);
      const reading = yield* PubSub.subscribe(shared.news);
      const rest = Stream.fromSubscription(reading);
      if (shared.view === undefined) {
        return rest;
      }
      const resynced: Told = {
        note: null,
        named: undefined,
        moved: undefined,
        agents: new Map(shared.agents),
        view: shared.view,
      };
      return Stream.concat(Stream.succeed(resynced), rest);
    }),
  );

const holding = new Set<string>();

// WARNING: a status read holds the shared subscription until it drops, and reads core's current view; undefined while core cannot be followed.
const liveView = (socket: string) =>
  Effect.gen(function* () {
    const held = sharing.get(socket)?.view;
    if (held !== undefined && holding.has(socket)) {
      return held;
    }
    const scope = yield* Scope.make();
    let kept = false;
    return yield* Effect.gen(function* () {
      const shared = yield* joinShared(socket).pipe(Scope.provide(scope));
      const dropped = shared.dropped;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reading = yield* PubSub.subscribe(shared.news);
          if (shared.view === undefined) {
            yield* Effect.raceFirst(PubSub.take(reading), Deferred.await(dropped));
          }
        }),
      );
      const view = shared.view;
      if (view !== undefined && !holding.has(socket)) {
        yield* Effect.uninterruptible(
          Effect.suspend(() => {
            holding.add(socket);
            kept = true;
            return Effect.forkDetach(
              Deferred.await(shared.dropped).pipe(
                Effect.ensuring(
                  Effect.andThen(
                    Effect.sync(() => holding.delete(socket)),
                    Scope.close(scope, Exit.void),
                  ),
                ),
              ),
            );
          }),
        );
      }
      return view;
    }).pipe(
      Effect.ensuring(Effect.suspend(() => (kept ? Effect.void : Scope.close(scope, Exit.void)))),
    );
  });

export class Herdr {
  private readonly promptedTurns = new Map<string, number>();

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
      let mine: Map<string, HcTerminal> | undefined;
      let roster: ReadonlyArray<AgentInfo> = [];
      const statusOf = (agent: HcTerminal | undefined) =>
        agent === undefined ? undefined : coreStatus(agent);
      return this.told().pipe(
        Stream.map(({ note, moved, agents }) => {
          const at = note?.method === "event" ? (note.params.terminal ?? "") : "";
          const before = agents === undefined ? undefined : mine;
          const was = mine?.get(at);
          if (agents !== undefined) {
            mine = new Map(agents);
            roster = rosterOf(mine);
          } else if (mine !== undefined && moved !== undefined) {
            const after = moved.agent;
            if (after === undefined) {
              mine.delete(moved.pane);
            } else {
              mine.set(moved.pane, after);
            }
            if (
              was === undefined ||
              after === undefined ||
              !sameRoster([coreAgent(was)], [coreAgent(after)])
            ) {
              roster = rosterOf(mine);
            }
          }
          if (onAgentMoved === undefined || mine === undefined) {
            return roster;
          }
          const now = mine.get(at);
          if (
            note?.method === "event" &&
            AGENT_EVENTS.has(note.params.type) &&
            (now !== undefined || was !== undefined) &&
            (note.params.type !== "status" || statusOf(now) !== statusOf(was))
          ) {
            onAgentMoved(now?.name ?? was?.name ?? at, false);
          }
          if (before !== undefined) {
            for (const pane of new Set([...mine.keys(), ...before.keys()])) {
              const after = mine.get(pane);
              const prior = before.get(pane);
              if (statusOf(after) !== statusOf(prior) || after?.turn !== prior?.turn) {
                onAgentMoved(after?.name ?? prior?.name ?? pane, true);
              }
            }
          }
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

  taskChats() {
    const returned: Stream.Stream<
      ReadonlyArray<TaskChatTerminal>,
      never,
      PlatformServices
    > = this.told().pipe(
      Stream.map(({ view }) =>
        view === undefined ? [] : Arr.flatMap([...view.terminals.values()], taskChatOf),
      ),
      Stream.changesWith(sameChats),
    );
    return returned;
  }

  taskChat(task: string) {
    const returned: HerdrEffect<TaskChatTerminal | undefined> = this.onCore((socket) =>
      coreCall(socket, "terminal.list", {}).pipe(
        Effect.map((listed) =>
          Arr.findFirst(Arr.flatMap(listed.terminals, taskChatOf), (one) => one.task === task).pipe(
            Option.getOrUndefined,
          ),
        ),
      ),
    );
    return returned;
  }

  managers() {
    const returned: Stream.Stream<
      ReadonlyArray<ManagerTerminal>,
      never,
      PlatformServices
    > = this.told().pipe(
      Stream.map(({ view }) =>
        view === undefined ? [] : Arr.flatMap([...view.terminals.values()], managerOf),
      ),
      Stream.changesWith(sameManagers),
    );
    return returned;
  }

  manager(project: string) {
    const returned: HerdrEffect<ManagerTerminal | undefined> = this.onCore((socket) =>
      coreCall(socket, "terminal.list", {}).pipe(
        Effect.map((listed) =>
          Arr.findFirst(
            Arr.flatMap(listed.terminals, managerOf),
            (one) => one.project === project,
          ).pipe(Option.getOrUndefined),
        ),
      ),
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

  terminalRead(target: string) {
    const returned: HerdrEffect<string> = this.onCore((socket) =>
      coreCall(socket, "terminal.read", { terminal: target }).pipe(Effect.map((read) => read.text)),
    );
    return returned;
  }

  promptedTurn(target: string) {
    return this.promptedTurns.get(target);
  }

  // WARNING: A send that started no turn gets one Enter, never the text again: the work would run twice.
  agentPrompt(target: string, text: string, handing: Effect.Effect<void> = Effect.void) {
    const promptedTurns = this.promptedTurns;
    const returned: HerdrEffect<Submission> = this.onCore((socket) =>
      Effect.gen(function* () {
        promptedTurns.delete(target);
        const sent = yield* coreCall(
          socket,
          "terminal.send",
          { terminal: target, text },
          handing,
        ).pipe(answeredWithin("terminal.send"));
        if (sent.started === true) {
          promptedTurns.set(target, sent.status === "working" ? sent.turn + 1 : sent.turn);
          return "observed";
        }
        if (sent.started !== false) {
          promptedTurns.set(target, sent.status === "working" ? sent.turn + 1 : sent.turn);
          return "unobserved";
        }
        // WARNING: the text is already typed, so a refused Enter is unanswered: retrying it as a send would type a second copy.
        const pressed = yield* coreCall(socket, "terminal.keys", {
          terminal: target,
          keys: ["enter"],
        }).pipe(
          Effect.mapError(
            (cause) => new HerdrError({ message: cause.message, detail: cause.detail }),
          ),
          answeredWithin("terminal.keys"),
        );
        promptedTurns.set(target, pressed.status === "working" ? pressed.turn + 1 : pressed.turn);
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
        const view = yield* liveView(socket);
        const named = Arr.filter(
          view === undefined ? [] : [...view.terminals.values()],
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
