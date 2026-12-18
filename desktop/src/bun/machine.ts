// WARNING: never Collie's host client: over a channel it would start a host here or signal a foreign pid.
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { uploadArtefact, withArtefacts } from "../../../src/artefact-client";
import type {
  ArtefactMatches,
  ArtefactSearch,
  RegisterArtefact,
} from "../../../src/artefact-model";
import { Away, awayFrom, runOwner, searchFlock } from "../../../src/artefact-search";
import type { AmbiguousRun } from "../../../src/artefact-search";
import type { FlockSearch, SearchDoor } from "../../../src/artefact-search";
import type { TaskRunEvidence } from "../../../src/task-context-model";
import type { ConnectionAlert } from "../../../src/connection-model";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Predicate,
  Queue,
  Ref,
  Result,
  Schedule,
  Schema,
  SchemaIssue,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { CommandLine } from "effect/process";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { BunCrypto } from "@effect/platform-bun";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import {
  BRIDGE_READY,
  PROTOCOL,
  FrontDoorRpcs,
  IdentityRpc,
  HostRefused,
  choiceSaid,
  leftSaid,
} from "../../../src/board-model";
import type {
  BoardMessage,
  CleanupReport,
  BoardSnapshot,
  ProposalRefused,
  RequestConflict,
  RunAgent,
  RunDetail,
  RunRevision,
  StaleAct,
  Toasted,
} from "../../../src/board-model";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import { HerdrMachine, PeerView as PeerSchema } from "../../../src/peers-model";
import type { PeerView } from "../../../src/peers-model";
import { MUX_BOUND, muxArgv, remoteCollie, riderArgv } from "../../../src/ssh-argv";
import { ActionFailed, QUEUE_KIND, queueRefusal, queueUnsupported } from "../shared/flock";
import type { TaskChatAnswer, TaskStartAnswer } from "../shared/flock";
import type {
  Credential,
  DesktopAction,
  FlockItem,
  KnownMachine,
  MachineMerged,
  MachineMessage,
  MachineOwnRead,
  NotLive,
} from "../shared/flock";
import { CREDENTIAL_SAID } from "../shared/in-sync";
import type { Lag } from "../shared/in-sync";
import { UPGRADE_SAID } from "../shared/usage";
import { SCHEDULES_UPGRADE_SAID } from "../shared/schedules";
import { GUIDANCE_UPGRADE_SAID } from "../shared/flock";
import { CLEANUP_UPGRADE_SAID } from "../shared/machine-cleanup";
import type { ScheduleChange } from "../../../src/schedule-model";
import type { Action, ActionSchema } from "../../../src/actions";
import type { ActionResult, ThreadWrite } from "../../../src/board-model";
import type { Mutable } from "effect/Types";
import { moveSchedule } from "../../../src/schedule-move";
import type { ScheduleDoor } from "../../../src/schedule-move";
import { CHILD_CWD, childEnv } from "./login-env";
import { backoff } from "../shared/retrying";
import { addressOf } from "../shared/record-terminal";
import { withNotice } from "../../../src/redact";
import { markFirst } from "../../../src/record-marks";
import { confirmed, reasonOf, unlogged, withheldOf } from "./sent";
import type { ActionsLog, Attempted, Unconfirmed } from "./sent";
import { NO_BROWSER, needsKsshLogin } from "./kssh";

const children = new Set<Bun.Subprocess>();
export const formatToastBody = (machineName: string, toast: Pick<Toasted, "runId" | "body">) =>
  toast.runId.length > 0
    ? `${machineName} · ${toast.runId}\n${toast.body}`
    : `${machineName}\n${toast.body}`;

export const endChildren = () => {
  for (const child of children) {
    child.kill();
  }
};

export const spawned = <C extends Bun.Subprocess>(start: () => C) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = start();
      children.add(child);
      return child;
    }),
    (child) =>
      Effect.sync(() => {
        children.delete(child);
        child.kill();
      }).pipe(
        Effect.andThen(Effect.promise(() => child.exited)),
        Effect.timeoutOrElse({
          duration: "1 second",
          orElse: () =>
            Effect.sync(() => child.kill("SIGKILL")).pipe(
              Effect.andThen(Effect.promise(() => child.exited)),
            ),
        }),
      ),
  );

export type Bridged = "desktop" | "chat";

export const bridgeCommand = (
  collie: ReadonlyArray<string>,
  client: string,
  as: Bridged = "desktop",
) => [...collie, "bridge", "--as", as, "--client", client];

export const stderrTail = Effect.fnUntraced(function* (
  from: ReadableStream<Uint8Array>,
  echo: (chunk: Uint8Array, said: string) => Effect.Effect<void> = () => Effect.void,
) {
  let text = "";
  const decoder = new TextDecoder();
  yield* Stream.fromReadableStream({
    evaluate: () => from,
    onError: () => undefined,
  }).pipe(
    Stream.runForEach((chunk: Uint8Array) =>
      Effect.suspend(() => {
        text = pipe_(text + decoder.decode(chunk, { stream: true }), Str.slice(-4000));
        return echo(chunk, Str.trim(text));
      }),
    ),
    Effect.ignore,
    Effect.forkDetach,
  );
  return () => Str.trim(text);
});

export type WaitingOnSso = (said: string) => Effect.Effect<void>;

// WARNING: matches the SSO prompt sshd prints before a login waits.
const SSO = /\bSSO\b/;

export interface RouteFailure {
  readonly state: Exclude<NotLive, "sso"> | "reopen";
  readonly reason: string;
}

const unreachable: (reason: string) => RouteFailure = (reason) => ({
  state: "unreachable",
  reason,
});

const failedSaying: (reason: string) => RouteFailure = (reason) =>
  needsKsshLogin(reason) ? { state: "ssh-login", reason } : unreachable(reason);

const NOT_FOUND = 127;

const afterReady = (from: ReadableStream<Uint8Array>, onReady: () => void) => {
  const marker = new TextEncoder().encode(`${BRIDGE_READY}\n`);
  let seen = Buffer.alloc(0);
  let ready = false;
  return from.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>(
      {
        transform: (chunk, out) => {
          if (ready) {
            return out.enqueue(chunk);
          }
          // WARNING: searched as bytes, so a character split across chunks reaches the host whole.
          seen = Buffer.concat([seen, chunk]);
          const at = seen.indexOf(marker);
          if (at === -1) {
            return;
          }
          ready = true;
          onReady();
          const rest = seen.subarray(at + marker.length);
          if (rest.length > 0) {
            out.enqueue(rest);
          }
        },
      },
      undefined,
      // WARNING: read without a reader, so the marker is found before the client that reads it starts.
      { highWaterMark: Number.MAX_SAFE_INTEGER },
    ),
  );
};

const openingScope = <A, E, R>(effect: Effect.Effect<A, E, R | Scope.Scope>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* effect.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });

// WARNING: a bridge that ends first was never a host; the Machine has no collie.
export const openBridge = Effect.fn("Desktop.openBridge")(function* (
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = childEnv(),
  waitingOnSso: WaitingOnSso = () => Effect.void,
) {
  const child = yield* spawned(() =>
    Bun.spawn([...command], {
      env: { ...env, ...NO_BROWSER },
      cwd: CHILD_CWD,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  let isReady = false;
  let signingIn = false;
  const said = yield* stderrTail(child.stderr, (chunk, said) =>
    Effect.sync(() => process.stderr.write(chunk)).pipe(
      Effect.andThen(
        !isReady && SSO.test(said)
          ? Effect.sync(() => void (signingIn = true)).pipe(Effect.andThen(waitingOnSso(said)))
          : Effect.void,
      ),
    ),
  );
  const ready = Promise.withResolvers<void>();
  const readable = afterReady(child.stdout, () => {
    isReady = true;
    ready.resolve();
  });
  const ended = Effect.promise(() => child.exited).pipe(
    Effect.flatMap((code) => {
      const reason = said() || `${CommandLine.display(command)} exited ${code}`;
      return Effect.fail<RouteFailure>(
        code === NOT_FOUND ? { state: "no-collie", reason } : failedSaying(reason),
      );
    }),
  );
  const started = Effect.raceFirst(
    Effect.promise(() => ready.promise),
    ended,
  );
  // WARNING: the client starts after this: its pings would time out a bridge still starting.
  yield* started.pipe(
    Effect.timeoutOrElse({
      duration: "2 minutes",
      // WARNING: an SSO login takes as long as its human does.
      orElse: () =>
        signingIn
          ? started
          : Effect.fail(unreachable("the bridge did not become ready within 2 minutes")),
    }),
  );
  const broken = yield* Deferred.make<never, RouteFailure>();
  const failed = (reason: string) => Deferred.fail(broken, unreachable(reason));
  const socket = yield* Socket.fromTransformStream(
    Effect.succeed({
      readable,
      writable: new WritableStream<Uint8Array>({
        write: (chunk) =>
          Promise.resolve(child.stdin.write(chunk))
            .then(() => child.stdin.flush())
            .then(() => undefined),
        close: () => {
          void child.stdin.end();
        },
      }),
    }),
  );
  const observed: Socket.Socket = {
    ...socket,
    reader: socket.reader.pipe(
      Effect.map((reader) => ({
        ...reader,
        pull: reader.pull.pipe(Effect.tapCause((cause) => failed(Cause.pretty(cause)))),
      })),
    ),
    writer: socket.writer.pipe(
      Effect.map((writer) => ({
        write: (chunk) =>
          writer.write(chunk).pipe(Effect.tapCause((cause) => failed(Cause.pretty(cause)))),
        writeAll: (chunks) =>
          writer.writeAll(chunks).pipe(Effect.tapCause((cause) => failed(Cause.pretty(cause)))),
      })),
    ),
  };
  const protocol = yield* RpcClient.makeProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
    Effect.provideService(Socket.Socket, observed),
    Effect.provide(RpcSerialization.layerNdjson),
  );
  const door = yield* RpcClient.make(FrontDoorRpcs.add(IdentityRpc)).pipe(
    Effect.provideService(RpcClient.Protocol, {
      ...protocol,
      run: (id, receive) =>
        protocol.run(id, (message) =>
          receive(message).pipe(
            Effect.andThen(
              message._tag === "ClientProtocolError" ? failed(message.error.message) : Effect.void,
            ),
          ),
        ),
      send: (id, request, transferables) =>
        protocol
          .send(id, request, transferables)
          .pipe(
            Effect.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : failed(Cause.pretty(cause)),
            ),
          ),
    }),
  );
  // WARNING: kill before RPC finalizers wait for the bridge's streams.
  yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()));
  const closed = Effect.raceFirst(ended, Deferred.await(broken));
  return Object.assign(door, { closed });
}, openingScope);

export type Door = Omit<Effect.Success<ReturnType<typeof openBridge>>, "identity" | "closed">;

// WARNING: a record has its own channel, since a client reads one channel's messages in order.
export interface Doors extends BoardSource {
  readonly machine: KnownMachine;
  readonly desktop: Door;
  readonly record: Door;
  readonly chat: Door;
}

export const openDoors = (
  machine: KnownMachine,
  command: (as: Bridged) => ReadonlyArray<string>,
  env = childEnv(),
  waitingOnSso?: WaitingOnSso,
) =>
  Effect.all(
    [
      openBridge(command("desktop"), env, waitingOnSso),
      openBridge(command("desktop"), env, waitingOnSso),
      openBridge(command("chat"), env, waitingOnSso),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.flatMap(([desktop, record, chat]) =>
      chat.identity().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.fail(unreachable(Str.split(Cause.pretty(cause), "\n")[0])),
        ),
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () =>
            Effect.fail(unreachable("the host did not identify itself within 5 seconds")),
        }),
        Effect.map((identity) => ({
          machine,
          identity,
          desktop,
          record,
          chat,
          closed: Effect.raceAllFirst([desktop.closed, record.closed, chat.closed]),
          board: identity.faces === true ? desktop.faces() : desktop.board(),
          connectionAlerts: desktop.connectionAlerts(),
          toasts: desktop.toasts(),
        })),
      ),
    ),
    openingScope,
  );

export interface BoardSource {
  readonly identity?: Pick<
    typeof IdentityRpc.successSchema.Type,
    "installation" | "protocol" | "build"
  >;
  readonly machine?: KnownMachine;
  readonly closed?: Effect.Effect<never, RouteFailure>;
  readonly board: Stream.Stream<BoardMessage, { readonly message: string }>;
  readonly connectionAlerts?: Stream.Stream<ReadonlyArray<ConnectionAlert>, unknown>;
  readonly toasts?: Stream.Stream<Toasted, unknown>;
}

export interface Notification {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
}

const defectSaid = (cause: Cause.Cause<unknown>) => {
  const defect = Cause.squash(cause);
  return pipe_(
    Predicate.isError(defect) ? defect.message : String(defect),
    Str.replaceAll(/\s+/g, " "),
    Str.trim,
  );
};

// WARNING: a defect from one Machine's board ends only that Machine's route, never the Flock.
export const machineBoard = (known: KnownMachine, door: BoardSource) =>
  door.board.pipe(
    Stream.mapError((error) => error.message),
    Stream.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Stream.failCause(cause)
        : Stream.fail(
            Option.match(Cause.findErrorOption(cause), {
              onSome: (message) => message,
              onNone: () => defectSaid(cause),
            }),
          ),
    ),
    Stream.mapAccum(
      () => ({ ...known, installation: "" }),
      (machine, message) => {
        const now =
          message._tag === "Snapshot"
            ? { ...machine, installation: message.installation }
            : machine;
        return [now, [{ machine: now, message }]] as const;
      },
    ),
  );

const ran = (command: ReadonlyArray<string>, stdin?: Uint8Array) =>
  Effect.gen(function* () {
    const child = yield* Effect.try({
      try: () =>
        Bun.spawn([...command], {
          env: childEnv(),
          cwd: CHILD_CWD,
          stdin: stdin ?? "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: String,
    });
    const [out, err, code] = yield* Effect.promise(() =>
      Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]),
    ).pipe(Effect.onInterrupt(() => Effect.sync(() => child.kill())));
    return { out, err, code };
  });

export type Ran = Effect.Success<ReturnType<typeof ran>>;

export const output = (command: ReadonlyArray<string>) =>
  ran(command).pipe(
    Effect.flatMap(({ out, err, code }) =>
      code === 0
        ? Effect.succeed(out)
        : Effect.fail(Str.trim(err) || `${CommandLine.display(command)} exited ${code}`),
    ),
  );

export type { HerdrMachine } from "../../../src/peers-model";

const Answered = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), data: Schema.Json }),
    Schema.Struct({ ok: Schema.Literal(false), error: Schema.Struct({ message: Schema.String }) }),
  ]),
);

export const collieSaid = (collie: ReadonlyArray<string>, args: ReadonlyArray<string>) =>
  ran([...collie, "--json", ...args]).pipe(
    Effect.flatMap(({ out, err, code }) =>
      Option.match(Schema.decodeOption(Answered)(Str.trim(out)), {
        onSome: (answer) =>
          answer.ok ? Effect.succeed(answer.data) : Effect.fail(answer.error.message),
        onNone: () =>
          Effect.fail(
            Str.trim(err) || `${CommandLine.display([...collie, ...args])} exited ${code}`,
          ),
      }),
    ),
  );

const Roster = Schema.Struct({
  backend: Schema.Literal("core"),
  roster: Schema.NullOr(Schema.Array(HerdrMachine)),
  rosterFailure: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const rosterOf = (collie: ReadonlyArray<string>) =>
  collieSaid(collie, ["machine", "list"]).pipe(
    Effect.flatMap((data) =>
      Schema.decodeUnknownEffect(Roster)(data).pipe(Effect.mapError((e) => e.message)),
    ),
    Effect.flatMap(({ roster, rosterFailure }) =>
      roster === null
        ? Effect.fail(rosterFailure ?? "core's machine list could not be read")
        : Effect.succeed({ backend: "core" as const, roster }),
    ),
  );

export const forgetMachine = (collie: ReadonlyArray<string>, name: string) =>
  collieSaid(collie, ["machine", "forget", name]).pipe(Effect.asVoid);

export interface Route<D extends BoardSource = Doors> {
  readonly machine: KnownMachine;
  readonly open: (waitingOnSso: WaitingOnSso) => Effect.Effect<D, RouteFailure, Scope.Scope>;
  readonly collie: (args: ReadonlyArray<string>) => Effect.Effect<Ran, string>;
}

export interface ShellRoute extends Route {
  readonly sh: (script: string) => Effect.Effect<ReadonlyArray<string>, string>;
  readonly forward: (port: number) => Effect.Effect<void, string, Scope.Scope>;
  readonly execute?: (script: string, stdin?: Uint8Array) => Effect.Effect<Ran, string>;
  readonly pair?: Effect.Effect<string | null>;
}

const Connected = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      ok: Schema.Literal(true),
      data: Schema.Struct({ path: Schema.String }),
    }),
    Schema.Struct({
      ok: Schema.Literal(false),
      error: Schema.Struct({ message: Schema.String }),
    }),
  ]),
);

export const machineConnect = Effect.fn("Desktop.machineConnect")(function* (
  collie: ReadonlyArray<string>,
  machine: HerdrMachine,
  waitingOnSso: WaitingOnSso,
) {
  const command = [
    ...collie,
    "--json",
    "machine",
    "connect",
    machine.label,
    "--target",
    machine.target,
  ];
  const child = yield* spawned(() =>
    Bun.spawn(command, {
      env: { ...childEnv(), ...NO_BROWSER },
      cwd: CHILD_CWD,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const said = yield* stderrTail(child.stderr, (_, said) =>
    SSO.test(said) ? waitingOnSso(said) : Effect.void,
  );
  const [out, code] = yield* Effect.promise(() =>
    Promise.all([new Response(child.stdout).text(), child.exited]),
  );
  const answer = Schema.decodeOption(Connected)(Str.trim(out));
  if (Option.isSome(answer)) {
    return answer.value.ok
      ? answer.value.data.path
      : yield* Effect.fail(failedSaying(answer.value.error.message));
  }
  return yield* Effect.fail(
    failedSaying(said() || `${CommandLine.display(command)} exited ${code}`),
  );
}, Effect.scoped);

export const remoteRoute = Effect.fn("Desktop.remoteRoute")(function* (
  ssh: string,
  collie: ReadonlyArray<string>,
  machine: HerdrMachine,
  client: string,
  lazy = false,
  pairs = false,
  answerWithin: Duration.Input = MUX_BOUND,
) {
  // WARNING: an SSO login's text is kept until it ends, for a route opened while it waits.
  let waiting: WaitingOnSso | undefined;
  let unheard: string | undefined;
  const heard: WaitingOnSso = (said) =>
    waiting === undefined ? Effect.sync(() => void (unheard = said)) : waiting(said);
  let path: string | undefined;
  const asked = (argv: ReadonlyArray<string>) =>
    output(argv).pipe(
      Effect.timeoutOrElse({
        duration: answerWithin,
        orElse: () =>
          Effect.fail(
            `the SSH connection did not answer within ${Duration.format(Duration.fromInputUnsafe(answerWithin))}`,
          ),
      }),
    );
  const connecting = yield* Semaphore.make(1);
  const connected = connecting.withPermits(1)(
    Effect.gen(function* () {
      if (path !== undefined) {
        const checked = yield* asked(muxArgv(ssh, path, "check", machine.target)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (checked) {
          return path;
        }
      }
      path = yield* machineConnect(collie, machine, heard).pipe(
        Effect.ensuring(Effect.sync(() => void (unheard = undefined))),
      );
      return path;
    }),
  );
  if (!lazy) {
    yield* connected.pipe(Effect.ignore, Effect.forkScoped);
  }
  const riding = (remote: string) =>
    connected.pipe(Effect.map((at) => riderArgv(at, machine.target, remote, ssh)));
  const used = <A>(effect: Effect.Effect<A, RouteFailure>) =>
    effect.pipe(Effect.mapError(({ reason }) => reason));
  const route: ShellRoute = {
    machine: {
      profile: machine.id,
      name: machine.label,
      target: machine.target,
      route: "ssh",
    },
    open: (waitingOnSso) =>
      Effect.gen(function* () {
        let told = false;
        waiting = (said) =>
          told ? Effect.void : Effect.suspend(() => ((told = true), waitingOnSso(said)));
        if (unheard !== undefined) {
          yield* waiting(unheard);
        }
        const at = yield* connected;
        return yield* openDoors(route.machine, (as) =>
          riderArgv(at, machine.target, remoteCollie(bridgeCommand([], client, as)), ssh),
        );
      }),
    collie: (args) => used(riding(remoteCollie(args))).pipe(Effect.flatMap((argv) => ran(argv))),
    sh: (script) =>
      used(riding(`exec "\${SHELL:-/bin/sh}" -lc ${Result.getOrThrow(CommandLine.quote(script))}`)),
    forward: (port) => {
      const spec = ["-L", `${port}:127.0.0.1:${port}`];
      return used(connected).pipe(
        Effect.flatMap((at) =>
          Effect.acquireRelease(asked(muxArgv(ssh, at, "forward", machine.target, ...spec)), () =>
            asked(muxArgv(ssh, at, "cancel", machine.target, ...spec)).pipe(Effect.ignore),
          ),
        ),
        Effect.asVoid,
      );
    },
  };
  if (!pairs) {
    return route;
  }
  let paired = false;
  const pairing = yield* Semaphore.make(1);
  return {
    ...route,
    pair: pairing.withPermits(1)(
      Effect.suspend(() =>
        paired
          ? Effect.succeed(null)
          : used(connected).pipe(
              Effect.andThen(ran([...collie, "--json", "--machine", machine.label, "board"])),
              Effect.flatMap(({ code, out, err }) =>
                code === 0
                  ? Effect.sync(() => {
                      paired = true;
                      return null;
                    })
                  : Effect.fail(Str.trim(err || out)),
              ),
              Effect.catch((reason) =>
                Effect.succeed(`Could not pair ${machine.label}: ${reason}`),
              ),
            ),
      ),
    ),
  } satisfies ShellRoute;
});

export const localRoute: (
  collie: ReadonlyArray<string>,
  name: string,
  shell?: ReadonlyArray<string>,
) => ShellRoute = (collie, name, shell = [Bun.env.SHELL ?? "/bin/sh", "-lc"]) => {
  const machine = { profile: "local", name };
  return {
    machine,
    open: () => openDoors(machine, (as) => bridgeCommand(collie, name, as)),
    collie: (args) => ran([...collie, ...args]),
    sh: (script) => Effect.succeed([...shell, script]),
    forward: () => Effect.void,
  };
};

export const pairedMachines = (collie: ReadonlyArray<string>) =>
  output([...collie, "--json", "machine", "list"]).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            ok: Schema.Literal(true),
            data: Schema.Struct({ machines: Schema.Array(PeerSchema) }),
          }),
        ),
      ),
    ),
    Effect.map(({ data }) => data.machines),
    Effect.orElseSucceed(() => []),
  );

export const linkRoute = (
  collie: ReadonlyArray<string>,
  peer: Pick<PeerView, "name">,
  fallback: ShellRoute,
  client: string,
  env = childEnv(),
  initiallyPaired = true,
) => {
  let paired = initiallyPaired;
  const machine: KnownMachine = { ...fallback.machine, route: "link" };
  let doors: Doors | undefined;
  let usingSsh = !paired;
  const execute = (script: string, stdin?: Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* () {
        const text =
          stdin === undefined
            ? undefined
            : yield* Effect.try({
                try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdin),
                catch: () => `${peer.name}'s link carries stdin as text, and this is not UTF-8`,
              });
        const door =
          doors?.desktop ??
          (yield* openBridge(bridgeCommand([...collie, "--machine", peer.name], client), env).pipe(
            Effect.mapError(({ reason }) => reason),
          ));
        const asked = {
          script,
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
        };
        const payload = text === undefined ? asked : { ...asked, stdin: text };
        const { code, stdout, stderr } = yield* door
          .shell(payload)
          .pipe(Effect.mapError((cause) => refusal()(cause).reason));
        return { code, out: stdout, err: stderr };
      }).pipe(Effect.provide(BunCrypto.layerSecureRandom)),
    );
  const returned: ShellRoute = {
    machine,
    open: (waiting) =>
      (paired
        ? openDoors(
            machine,
            (as) => bridgeCommand([...collie, "--machine", peer.name], client, as),
            env,
            waiting,
          )
        : Effect.fail<RouteFailure>({
            state: "unreachable",
            reason: "not paired yet",
          })
      ).pipe(
        Effect.tap((opened) =>
          Effect.sync(() => {
            doors = opened;
            usingSsh = false;
          }),
        ),
        Effect.catch(() =>
          fallback.open(waiting).pipe(
            Effect.tap((opened) =>
              Effect.sync(() => {
                doors = opened;
                usingSsh = true;
              }),
            ),
            Effect.map((opened) => ({
              ...opened,
              machine: { ...fallback.machine, route: "ssh" as const },
            })),
          ),
        ),
      ),
    collie: (args) =>
      (usingSsh ? fallback.collie(args) : execute(remoteCollie(args))).pipe(
        Effect.tap((result) => {
          const upgraded = args[0] === "upgrade" || (args[0] === "--json" && args[1] === "upgrade");
          return usingSsh || result.code !== 0 || !upgraded
            ? Effect.void
            : Effect.scoped(
                Effect.gen(function* () {
                  const door =
                    doors?.desktop ??
                    (yield* openBridge(
                      bridgeCommand([...collie, "--machine", peer.name], client),
                      env,
                    ));
                  const request = yield* (yield* SecureRandom.SecureRandom).uuidV4();
                  yield* door.refresh({ request: `refresh:${request}` });
                }).pipe(
                  Effect.provide(BunCrypto.layerSecureRandom),
                  Effect.mapError((cause) =>
                    "reason" in cause ? String(cause.reason) : String(cause),
                  ),
                ),
              );
        }),
      ),
    execute: (script, stdin) =>
      usingSsh
        ? Effect.flatMap(fallback.sh(script), (command) => ran(command, stdin))
        : execute(script, stdin),
    sh: fallback.sh,
    forward: fallback.forward,
    pair: fallback.pair?.pipe(
      Effect.tap((failure) =>
        Effect.sync(() => {
          if (failure === null) {
            paired = true;
          }
        }),
      ),
    ),
  };
  return returned;
};

const RELEASE = /^\d+\.\d+\.\d+$/;

// WARNING: a development checkout is never upgraded, and a host in the protocol window is read as it is.
export const buildVerdict = (snapshot: BoardSnapshot, version: string) =>
  snapshot.protocol > PROTOCOL + 1
    ? "update-desktop"
    : snapshot.development === undefined &&
        RELEASE.test(snapshot.build) &&
        RELEASE.test(version) &&
        Bun.semver.order(snapshot.build, version) < 0
      ? "upgrade"
      : "as-is";

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
  }),
);

const upgradeTo = (route: Route<BoardSource>, version: string) =>
  route.collie(["--json", "upgrade", "--to", version]).pipe(
    Effect.flatMap(({ out, err, code }) =>
      code === 0
        ? Effect.void
        : Effect.fail(
            Schema.decodeOption(Envelope)(Str.trim(out)).pipe(
              Option.flatMap(({ error }) => Option.fromNullishOr(error?.message)),
              Option.getOrElse(() => Str.trim(err) || `collie upgrade exited ${code}`),
            ),
          ),
    ),
  );

export interface Routed {
  readonly profiles: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
}

// WARNING: the lookup and the reservation are one synchronous step, or two callers both open the thing.
export const openedOnce = <A, E>(opening: Map<string, Deferred.Deferred<A, E>>) => {
  const returned: <R>(
    key: string,
    held: () => A | undefined,
    start: () => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R> = (key, held, start) =>
    Effect.suspend(() => {
      const already = held();
      if (already !== undefined) {
        return Effect.succeed(already);
      }
      const found = opening.get(key);
      if (found !== undefined) {
        return Deferred.await(found);
      }
      const mine = Deferred.makeUnsafe<A, E>();
      opening.set(key, mine);
      return start().pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => void opening.delete(key)).pipe(
            Effect.andThen(Deferred.done(mine, exit)),
          ),
        ),
      );
    });
  return returned;
};

const ROSTER_EVERY = "15 seconds";

const placeholderOf = (name: string) => {
  const returned: KnownMachine = { profile: `paired:${name}`, name, route: "link" };
  return returned;
};

const absent = (wanted: ReadonlyArray<KnownMachine>, before: ReadonlyArray<KnownMachine>) =>
  Arr.filter(before, (machine) => !Arr.some(wanted, (one) => one.profile === machine.profile));

const routedOf = (machine: KnownMachine) => {
  const returned: FlockItem = { _tag: "Routed", machine };
  return returned;
};

const lostOf = (machine: KnownMachine, reason: string, at: number) => {
  const returned: FlockItem = { _tag: "Lost", machine, state: "unreachable", reason, at };
  return returned;
};

const removedOf = (machine: KnownMachine) => {
  const returned: FlockItem = { _tag: "Removed", machine };
  return returned;
};

export const staleRouted = (item: FlockItem, dropped: (profile: string) => boolean) =>
  "machine" in item && "_tag" in item && item._tag === "Routed" && dropped(item.machine.profile);

interface RosterRound {
  readonly failures: number;
  readonly shown: ReadonlyArray<KnownMachine>;
  readonly wait: Duration.Duration;
}

export const rosterFollowed = <D extends BoardSource>(
  roster: Effect.Effect<ReadonlyArray<HerdrMachine>, string>,
  routed: Effect.Effect<Routed, never>,
  paired: Effect.Effect<ReadonlyArray<string>, never>,
  open: (machine: HerdrMachine) => Effect.Effect<Route<D>, never>,
) => {
  const unknown = (held: Routed, id: string) =>
    !Arr.contains(held.profiles, id) && !Arr.contains(held.dropped, id);
  const round = ({ failures, shown }: RosterRound) =>
    Effect.gen(function* () {
      const read = yield* roster.pipe(Effect.result);
      if (Result.isFailure(read)) {
        const names = yield* paired;
        // WARNING: read after the waits above, since a removal can land while they are out.
        const held = yield* routed;
        const placeholders = Arr.map(
          Arr.filter(names, (id) => unknown(held, id)),
          placeholderOf,
        );
        const at = yield* Clock.currentTimeMillis;
        const items: ReadonlyArray<FlockItem> = [
          ...Arr.map(placeholders, routedOf),
          ...Arr.map(placeholders, (machine) => lostOf(machine, read.failure, at)),
          ...Arr.map(absent(placeholders, shown), removedOf),
        ];
        const next: RosterRound = {
          failures: failures + 1,
          shown: placeholders,
          wait: Duration.millis(backoff(failures)),
        };
        return { items, next };
      }
      const items: Array<FlockItem> = Arr.map(shown, removedOf);
      for (const machine of read.success) {
        const before = yield* routed;
        if (!unknown(before, machine.id)) {
          continue;
        }
        const route = yield* open(machine);
        items.push({ _tag: "Routed", machine: route.machine });
      }
      const held = yield* routed;
      const kept = Arr.filter(
        items,
        (item) => !staleRouted(item, (profile) => Arr.contains(held.dropped, profile)),
      );
      const next: RosterRound = {
        failures: 0,
        shown: [],
        wait: Duration.fromInputUnsafe(ROSTER_EVERY),
      };
      return { items: kept, next };
    });
  const start: RosterRound = { failures: 0, shown: [], wait: Duration.zero };
  return Stream.paginate(start, (state) =>
    Effect.andThen(
      Effect.sleep(state.wait),
      round(state).pipe(Effect.map(({ items, next }) => [items, Option.some(next)] as const)),
    ),
  );
};

export type RouteChange<D extends BoardSource = Doors> =
  | { readonly _tag: "Add"; readonly route: Route<D> }
  | {
      readonly _tag: "Remove";
      readonly profile: string;
      readonly done: Deferred.Deferred<void>;
    }
  | { readonly _tag: "Wake"; readonly profile: string }
  | { readonly _tag: "Reopen"; readonly profile: string };

// WARNING: a Machine reached two ways is shown through its first route; a route added later ranks below a link and above SSH.
export const flockStream = <D extends BoardSource>(
  routes: ReadonlyArray<Route<D>>,
  doors: Map<string, D>,
  version: string,
  changes: Stream.Stream<RouteChange<D>> = Stream.empty,
  show: (notification: Notification) => void = () => {},
  readDoors?: Map<string, D>,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const owners = yield* Ref.make(
        new Map<string, { readonly at: number; readonly route: KnownMachine["route"] }>(),
      );
      const displaced: Array<Deferred.Deferred<void>> = [];
      const removed: Array<Deferred.Deferred<void>> = [];
      const ended: Array<Deferred.Deferred<void>> = [];
      const wakes: Array<Queue.Queue<void>> = [];
      const reopens: Array<Queue.Queue<void>> = [];
      const places = new Map<string, number>();
      const routeAt: Array<Route<D>> = [];
      const done = new Set<number>();
      const merged = new Map<number, string>();
      const alerting = new Set<number>();
      // WARNING: asked to upgrade at most once per connection; a failed one is asked again when it next connects.
      const upgrading = new Set<string>();
      // WARNING: upgrading now, which a reopen would cut off; the upgrade reopens by itself.
      const upgradingNow = new Set<string>();
      const owns = (at: number, { machine, message }: MachineMessage) =>
        Effect.gen(function* () {
          const [owner, before] = yield* Ref.modify(owners, (now) => {
            const held = now.get(machine.installation);
            const owner = held?.at;
            const takes =
              message._tag === "Snapshot" &&
              (owner === undefined ||
                owner === at ||
                (machine.route === "link" && held?.route !== "link") ||
                ((machine.route === "link") === (held?.route === "link") && at < owner));
            const after = takes
              ? new Map(now).set(machine.installation, {
                  at,
                  route: machine.route,
                })
              : now;
            return [[after.get(machine.installation)?.at, owner] as const, after] as const;
          });
          const lost = before === undefined || before === owner ? undefined : displaced[before];
          let cleared: FlockItem | undefined;
          if (lost !== undefined) {
            merged.set(before!, machine.installation);
            if (alerting.delete(before!)) {
              const old = routeAt[before!];
              if (
                old !== undefined &&
                (old.machine.profile !== routeAt[at]!.machine.profile || !alerting.has(at))
              ) {
                const item: FlockItem = {
                  _tag: "ConnectionAlerts",
                  machine: old.machine,
                  alerts: [],
                };
                cleared = item;
              }
            }
            yield* Deferred.succeed(lost, undefined);
          }
          if (owner !== at) {
            done.add(at);
            merged.set(at, machine.installation);
          }
          return { mine: owner === at, cleared };
        });
      const tooNew: (route: Route<D>, build: string) => RouteFailure = (route, build) => ({
        state: "update-desktop",
        reason: `${route.machine.name} runs collie ${build}, whose board this Desktop (${version}) cannot read.`,
      });
      const unreadable = (route: Route<D>, reason: string) =>
        route.collie(["--version"]).pipe(
          Effect.map(({ out }) => /\d+\.\d+\.\d+/.exec(out)?.[0]),
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((build) =>
            Effect.fail(
              build !== undefined && RELEASE.test(version) && Bun.semver.order(build, version) > 0
                ? tooNew(route, build)
                : unreachable(reason),
            ),
          ),
        );
      const live = (route: Route<D>, at: number, waitingOnSso: WaitingOnSso, reached: () => void) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Queue.clear(reopens[at]!);
            const door = yield* route.open(waitingOnSso);
            const identity = door.identity;
            if (identity?.protocol !== undefined && identity.protocol > PROTOCOL + 1) {
              return yield* Effect.fail(tooNew(route, identity.build));
            }
            if (
              readDoors !== undefined &&
              identity?.installation !== undefined &&
              identity.protocol !== undefined
            ) {
              const profile = route.machine.profile;
              readDoors.set(profile, door);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  if (readDoors.get(profile) === door) {
                    readDoors.delete(profile);
                  }
                }),
              );
            }
            const due = yield* Deferred.make<{
              readonly installation: string;
              readonly from: string;
            }>();
            let shown = false;
            const board = machineBoard(door.machine ?? route.machine, door).pipe(
              Stream.mapEffect((item) =>
                identity?.installation !== undefined &&
                item.message._tag === "Snapshot" &&
                item.message.installation !== identity.installation
                  ? Effect.fail("the board named a different installation than its host identity")
                  : Effect.succeed(item),
              ),
              Stream.tap(() =>
                Effect.sync(() => {
                  shown = true;
                  reached();
                }),
              ),
              Stream.catch((reason) =>
                Stream.fromEffect(
                  shown ? Effect.fail(unreachable(reason)) : unreadable(route, reason),
                ),
              ),
              Stream.mapEffect((item) =>
                item.message._tag === "Snapshot" &&
                buildVerdict(item.message, version) === "update-desktop"
                  ? Effect.fail(tooNew(route, item.message.build))
                  : Effect.succeed(item),
              ),
              Stream.mapEffect((item) =>
                Effect.map(owns(at, item), ({ mine, cleared }) => {
                  const main: MachineMessage | MachineMerged | FlockItem = mine
                    ? item
                    : { _tag: "Merged", machine: route.machine };
                  const returned: ReadonlyArray<MachineMessage | MachineMerged | FlockItem> =
                    cleared === undefined ? [main] : [cleared, main];
                  return returned;
                }),
              ),
              Stream.flatMap((items) => Stream.fromIterable(items)),
              Stream.takeUntil((item) => "_tag" in item && item._tag === "Merged"),
              Stream.tap((item) =>
                Effect.gen(function* () {
                  if ("_tag" in item) {
                    return;
                  }
                  const { machine, message } = item;
                  doors.set(machine.installation, door);
                  if (
                    message._tag !== "Snapshot" ||
                    buildVerdict(message, version) !== "upgrade" ||
                    upgrading.has(machine.installation) ||
                    (yield* Deferred.isDone(due))
                  ) {
                    return;
                  }
                  upgrading.add(machine.installation);
                  yield* Deferred.succeed(due, {
                    installation: machine.installation,
                    from: message.build,
                  });
                }),
              ),
              Stream.ensuring(
                Effect.sync(() => {
                  for (const [installation, held] of doors) {
                    if (held === door) {
                      doors.delete(installation);
                    }
                  }
                }),
              ),
            );
            const upgrade = Stream.unwrap(
              Effect.map(Deferred.await(due), ({ installation, from }) =>
                upgradeThenReopen(route, installation, from),
              ),
            );
            const noAlerts: ReadonlyArray<ConnectionAlert> = [];
            const raised = (alerts: ReadonlyArray<ConnectionAlert>) =>
              Stream.fromEffect(
                Effect.sync(() => {
                  if (alerts.length === 0) {
                    alerting.delete(at);
                  } else {
                    alerting.add(at);
                  }
                  const item: FlockItem = {
                    _tag: "ConnectionAlerts",
                    machine: route.machine,
                    alerts,
                  };
                  return item;
                }),
              );
            const cleared = () =>
              Stream.unwrap(
                Effect.sync(() => {
                  if (!alerting.delete(at)) {
                    return Stream.empty;
                  }
                  return Stream.fromEffect(
                    Effect.sync(() => {
                      const item: FlockItem = {
                        _tag: "ConnectionAlerts",
                        machine: route.machine,
                        alerts: noAlerts,
                      };
                      return item;
                    }),
                  );
                }),
              );
            const alerts =
              door.connectionAlerts === undefined
                ? cleared()
                : Stream.concat(
                    door.connectionAlerts.pipe(
                      Stream.flatMap((values) => raised(values)),
                      Stream.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Stream.fromEffect(Effect.interrupt)
                          : cleared(),
                      ),
                    ),
                    cleared(),
                  );
            // WARNING: a route merged into another may toast in the moment before it ends.
            const toasts = (door.toasts ?? Stream.empty).pipe(
              Stream.tap((toast) =>
                Effect.sync(() =>
                  show({
                    title: toast.title,
                    body: formatToastBody(route.machine.name, toast),
                    silent: toast.sound === "none",
                  }),
                ),
              ),
              Stream.drain,
              // WARNING: a host too old to send toasts still shows its board.
              Stream.ignoreCause,
            );
            return Stream.merge(
              Stream.merge(Stream.merge(board, upgrade, { haltStrategy: "left" }), alerts, {
                haltStrategy: "left",
              }),
              toasts,
              { haltStrategy: "left" },
            ).pipe(
              Stream.interruptWhen(door.closed ?? Effect.never),
              Stream.interruptWhen(
                Queue.take(reopens[at]!).pipe(
                  Effect.andThen(
                    Effect.fail<RouteFailure>({
                      state: "reopen",
                      reason: "asked",
                    }),
                  ),
                ),
              ),
            );
          }),
        );
      const notice: (route: Route<D>, text: string) => FlockItem = (route, text) => ({
        _tag: "Notice",
        machine: route.machine,
        text,
      });
      const upgradeThenReopen = (route: Route<D>, installation: string, from: string) =>
        Stream.unwrap(
          Effect.sync(() => upgradingNow.add(installation)).pipe(
            Effect.andThen(upgradeTo(route, version)),
            Effect.ensuring(Effect.sync(() => upgradingNow.delete(installation))),
            // WARNING: a failed or cut-off upgrade is asked again when the Machine next connects.
            Effect.onError(() => Effect.sync(() => upgrading.delete(installation))),
            Effect.match({
              onSuccess: () =>
                Stream.make(
                  notice(route, `${route.machine.name} upgraded ${from} → ${version}`),
                ).pipe(
                  Stream.concat(
                    Stream.fail<RouteFailure>({
                      state: "reopen",
                      reason: "upgraded",
                    }),
                  ),
                ),
              onFailure: (reason) =>
                Stream.make(
                  notice(route, `Could not upgrade ${route.machine.name} to ${version}: ${reason}`),
                ),
            }),
          ),
        );
      const lostItem = (route: Route<D>, state: NotLive, reason: string) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const returned: FlockItem = {
            _tag: "Lost",
            machine: route.machine,
            state,
            reason,
            at: now,
          };
          return returned;
        });
      const tries = (route: Route<D>, at: number, notices: Queue.Queue<FlockItem>) => {
        const waitingOnSso = (reason: string) =>
          Effect.flatMap(lostItem(route, "sso", reason), (item) => Queue.offer(notices, item));
        const afterFailures: (failures: number) => Stream.Stream<FlockItem> = (failures) =>
          Stream.suspend(() => {
            let reached = false;
            return live(route, at, waitingOnSso, () => {
              reached = true;
            }).pipe(
              Stream.concat(
                Stream.fail(unreachable(`${route.machine.name} closed the connection`)),
              ),
              Stream.catch((failure) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    if (done.has(at) || (yield* Deferred.isDone(displaced[at]!))) {
                      return Stream.empty;
                    }
                    if (failure.state === "reopen") {
                      return Stream.unwrap(
                        Effect.as(Queue.clear(wakes[at]!), afterFailures(0)),
                      ).pipe(
                        Stream.prepend<FlockItem>([
                          {
                            _tag: "Reconnecting",
                            machine: route.machine,
                            at: yield* Clock.currentTimeMillis,
                          },
                        ]),
                      );
                    }
                    const lost = Stream.fromEffect(lostItem(route, failure.state, failure.reason));
                    if (failure.state === "update-desktop") {
                      done.add(at);
                      return lost;
                    }
                    const again = reached ? 0 : failures;
                    const waited = Effect.raceFirst(
                      Effect.sleep(backoff(again)),
                      Queue.take(wakes[at]!),
                    );
                    return lost.pipe(
                      Stream.concat(Stream.fromEffectDrain(waited)),
                      Stream.concat(afterFailures(again + 1)),
                    );
                  }),
                ),
              ),
            );
          });
        return afterFailures(0);
      };
      const added = (route: Route<D>) =>
        Effect.gen(function* () {
          const at = displaced.length;
          displaced.push(yield* Deferred.make<void>());
          removed.push(yield* Deferred.make<void>());
          ended.push(yield* Deferred.make<void>());
          wakes.push(yield* Queue.sliding<void>(1));
          reopens.push(yield* Queue.sliding<void>(1));
          places.set(route.machine.profile, at);
          routeAt.push(route);
          const notices = yield* Queue.unbounded<FlockItem>();
          return Stream.merge(Stream.fromQueue(notices), tries(route, at, notices), {
            haltStrategy: "right",
          }).pipe(
            Stream.interruptWhen(
              Effect.raceFirst(Deferred.await(displaced[at]!), Deferred.await(removed[at]!)),
            ),
            Stream.ensuring(Deferred.succeed(ended[at]!, undefined)),
          );
        });
      const removedAt = (place: number) => places.get(routeAt[place]!.machine.profile) !== place;
      const moved = (change: Exclude<RouteChange<D>, { readonly _tag: "Add" }>) => {
        const at = places.get(change.profile);
        if (change._tag === "Wake") {
          return at === undefined
            ? Stream.empty
            : Stream.fromEffectDrain(Queue.offer(wakes[at]!, undefined));
        }
        if (change._tag === "Reopen") {
          return at === undefined
            ? Stream.empty
            : Stream.fromEffectDrain(
                Effect.gen(function* () {
                  const owned = Arr.map(
                    Arr.filter([...(yield* Ref.get(owners))], ([, owner]) => owner.at === at),
                    ([installation]) => installation,
                  );
                  if (Arr.some(owned, (installation) => upgradingNow.has(installation))) {
                    return;
                  }
                  // WARNING: asked again even where the last upgrade succeeded and did not move.
                  for (const installation of owned) {
                    upgrading.delete(installation);
                  }
                  yield* Queue.offer(reopens[at]!, undefined);
                  yield* Queue.offer(wakes[at]!, undefined);
                }),
              );
        }
        if (at === undefined) {
          return Stream.fromEffectDrain(Deferred.succeed(change.done, undefined));
        }
        places.delete(change.profile);
        done.add(at);
        alerting.delete(at);
        const shown = new Set<string>();
        const removal = Stream.fromEffect(
          Effect.gen(function* () {
            yield* Ref.update(owners, (now) => {
              const kept = new Map(now);
              for (const [installation, owner] of now) {
                if (owner.at === at) {
                  shown.add(installation);
                  kept.delete(installation);
                }
              }
              return kept;
            });
            yield* Deferred.succeed(removed[at]!, undefined);
            yield* Deferred.await(ended[at]!);
            const returned: FlockItem = {
              _tag: "Removed",
              machine: routeAt[at]!.machine,
            };
            return returned;
          }),
        ).pipe(Stream.ensuring(Deferred.succeed(change.done, undefined)));
        const again = Stream.suspend(() =>
          Stream.mergeAll(
            Arr.map(
              Arr.filter(
                [...merged],
                ([place, installation]) => shown.has(installation) && !removedAt(place),
              ),
              ([place]) => {
                merged.delete(place);
                const route = routeAt[place]!;
                places.delete(route.machine.profile);
                return Stream.unwrap(added(route));
              },
            ),
            { concurrency: "unbounded" },
          ),
        );
        return removal.pipe(Stream.concat(again));
      };
      const changed = (change: RouteChange<D>) =>
        change._tag === "Add"
          ? places.has(change.route.machine.profile)
            ? Effect.succeed(Stream.empty)
            : added(change.route)
          : Effect.sync(() => moved(change));
      return Stream.fromIterable(routes).pipe(
        Stream.map((route) => {
          const returned: RouteChange<D> = { _tag: "Add", route };
          return returned;
        }),
        Stream.concat(changes),
        // WARNING: one change at a time, so a queued Add has claimed its place before a later Remove looks for it.
        Stream.mapEffect(changed, { concurrency: 1 }),
        Stream.flatten({ concurrency: "unbounded" }),
      );
    }),
  );

type Refused =
  | HostRefused
  | StaleAct
  | ProposalRefused
  | RequestConflict
  | RpcClientError.RpcClientError
  | Unsteered
  | Unreached
  | Unconfirmed;

const refusal = (request?: string) => (error: Refused) =>
  new ActionFailed({
    request,
    reason:
      error._tag === "HostRefused" ||
      error._tag === "StaleAct" ||
      error._tag === "RequestConflict" ||
      error._tag === "Unconfirmed"
        ? error.reason
        : error._tag === "ProposalRefused"
          ? error.detail
          : error.message,
    step: error._tag === "StaleAct" ? error.step : undefined,
    refused:
      error._tag === "Unconfirmed" || error._tag === "RpcClientError" || error._tag === "Unreached"
        ? undefined
        : true,
  });

export type Reached = Pick<Doors, "machine" | "desktop">;

const formatIssue = SchemaIssue.makeFormatterDefault();

const over = <A, R>({ machine }: Reached, call: Effect.Effect<A, Refused, R>, request?: string) =>
  call.pipe(
    Effect.mapError(refusal(request)),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.fail(
          new ActionFailed({
            request,
            reason: `${machine.name}'s connection was renewed before this finished`,
          }),
        );
      }
      const misfit = Option.getOrUndefined(Arr.findFirst(cause.reasons, Cause.isDieReason))?.defect;
      // WARNING: the RPC client dies on a misfit, with its schema issue as the defect's cause.
      return Predicate.isError(misfit) && SchemaIssue.isIssue(misfit.cause)
        ? Effect.fail(
            new ActionFailed({
              request,
              reason: `The call to ${machine.name} did not fit its schema: ${pipe_(formatIssue(misfit.cause), Str.replaceAll(/\s+/g, " "))}`,
            }),
          )
        : Effect.failCause(cause);
    }),
  );

const ProposedGuidance = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});

interface Unsteered {
  readonly _tag: "Unsteered";
  readonly message: string;
}

// WARNING: an entry whose Project could not be reached is worth sending again, so it is no refusal.
interface Unreached {
  readonly _tag: "Unreached";
  readonly message: string;
}

const filedSaid = (filed: ActionResult["filed"]) =>
  Arr.join(
    Arr.map(filed ?? [], (one) => {
      const where = one.membership.project?.id ?? "no Project";
      return one.result === "filed" || one.result === "already" || one.result === "stale"
        ? `${one.task}: ${one.result}, in ${where} at membership ${one.membership.seq}`
        : `${one.task}: ${one.result}`;
    }),
    "; ",
  );

const collieAction = (
  action:
    | Extract<DesktopAction, { _tag: "ProjectCreate" }>
    | Extract<DesktopAction, { _tag: "ProjectSuggestionDismiss" }>
    | Extract<DesktopAction, { _tag: "LinearIntake" }>
    | Extract<DesktopAction, { _tag: "IssueIntake" }>
    | Extract<DesktopAction, { _tag: "LinearMoveBack" }>
    | Extract<DesktopAction, { _tag: "ProjectStar" }>
    | Extract<DesktopAction, { _tag: "ProjectUnstar" }>
    | Extract<DesktopAction, { _tag: "ProjectArchive" }>
    | Extract<DesktopAction, { _tag: "ProjectRestore" }>
    | Extract<DesktopAction, { _tag: "ProjectSetRepository" }>
    | Extract<DesktopAction, { _tag: "ProjectLinkLinear" }>
    | Extract<DesktopAction, { _tag: "ProjectSharedBranch" }>
    | Extract<DesktopAction, { _tag: "ProjectDescribe" }>
    | Extract<DesktopAction, { _tag: "ProjectArtefactRemove" }>
    | Extract<DesktopAction, { _tag: "ProjectArtefactRestore" }>
    | Extract<DesktopAction, { _tag: "TaskFile" }>
    | Extract<DesktopAction, { _tag: "Start" }>
    | Extract<DesktopAction, { _tag: "TaskFollow" }>
    | Extract<DesktopAction, { _tag: "CriterionTick" }>
    | Extract<DesktopAction, { _tag: "TaskUnfollow" }>
    | Extract<DesktopAction, { _tag: "TaskArchive" }>
    | Extract<DesktopAction, { _tag: "TaskRestore" }>
    | Extract<DesktopAction, { _tag: "ManagerOpen" }>
    | Extract<DesktopAction, { _tag: "ManagerTell" }>
    | Extract<DesktopAction, { _tag: "ManagerSet" }>
    | Extract<DesktopAction, { _tag: "ManagerUndo" }>
    | Extract<DesktopAction, { _tag: "ManagerRotate" }>,
) => {
  const returned: Action = (() => {
    switch (action._tag) {
      case "ProjectCreate": {
        const { _tag, ...fields } = action;
        return { kind: "project_create", ...fields };
      }
      case "ProjectSuggestionDismiss":
        return { kind: "project_suggestion_dismiss", key: action.key };
      case "LinearIntake":
        return { kind: "linear_intake", issue: action.issue, project: action.project };
      case "IssueIntake":
        return { kind: "issue_intake", issue: action.issue, project: action.project };
      case "LinearMoveBack":
        return { kind: "linear_move_back", issue: action.issue };
      case "ProjectStar":
        return { kind: "project_star", project: action.project };
      case "ProjectUnstar":
        return { kind: "project_unstar", project: action.project };
      case "ProjectArchive":
        return { kind: "project_archive", project: action.project };
      case "ProjectRestore":
        return { kind: "project_restore", project: action.project };
      case "ProjectSetRepository":
        return {
          kind: "project_set_repository",
          project: action.project,
          repository: action.repository,
        };
      case "ProjectLinkLinear":
        return { kind: "project_link_linear", project: action.project, linear: action.linear };
      case "ProjectSharedBranch": {
        const { _tag, ...fields } = action;
        return { kind: "project_shared_branch", ...fields };
      }
      case "ProjectDescribe": {
        const describe: Mutable<Extract<Action, { kind: "project_describe" }>> = {
          kind: "project_describe",
          project: action.project,
          text: action.text,
          base: action.base,
        };
        if (action.source !== undefined) {
          describe.source = action.source;
        }
        return describe;
      }
      case "ProjectArtefactRemove":
        return { kind: "project_artefact_remove", project: action.project, id: action.id };
      case "ProjectArtefactRestore":
        return { kind: "project_artefact_restore", project: action.project, id: action.id };
      case "TaskFile":
        return { kind: "task_file", filings: action.filings };
      case "Start":
        return action.task === undefined
          ? { kind: "start", workflow: action.workflow, inputs: action.input }
          : { kind: "start", workflow: action.workflow, task: action.task, inputs: action.input };
      case "TaskFollow":
        return { kind: "task_follow", task: action.task };
      case "TaskUnfollow":
        return { kind: "task_unfollow", task: action.task };
      case "CriterionTick":
        return {
          kind: "criterion_tick",
          task: action.task,
          ticket: action.ticket,
          criterion: action.criterion,
          ticked: action.ticked,
        };
      case "TaskArchive":
        return { kind: "task_archive", task: action.task };
      case "TaskRestore":
        return { kind: "task_restore", task: action.task };
      case "ManagerOpen":
        return { kind: "manager_open", project: action.project };
      case "ManagerTell":
        return action.words === undefined
          ? { kind: "manager_tell", project: action.project }
          : { kind: "manager_tell", project: action.project, words: action.words };
      case "ManagerSet": {
        const { _tag, default: back, ...fields } = action;
        return back === true
          ? { kind: "manager_set", ...fields, default: true }
          : { kind: "manager_set", ...fields };
      }
      case "ManagerUndo":
        return { kind: "manager_undo", project: action.project, entry: action.entry };
      case "ManagerRotate":
        return { kind: "manager_rotate", project: action.project };
    }
  })();
  return returned;
};
const aboutOf = (action: DesktopAction) => {
  switch (action._tag) {
    case "Confirm":
      return {
        about: action.proposal,
        what: `the confirmation of ${action.proposal}`,
      };
    case "Decline":
      return {
        about: action.proposal,
        what: `the decline of ${action.proposal}`,
      };
    case "Guidance":
      return { about: action.project, what: `guidance for ${action.project}` };
    case "Control":
      return {
        about: action.runId,
        what: `the ${action.control} of ${action.runId}`,
      };
    case "ProjectCreate":
      return { about: action.name, what: `a Project called ${action.name}` };
    case "ProjectSuggestionDismiss":
      return { about: action.key, what: `dismissing the suggestion ${action.key}` };
    case "LinearIntake":
    case "IssueIntake":
      return {
        about: action.issue,
        what: `taking ${action.issue} in as a Task of ${action.project}`,
      };
    case "LinearMoveBack":
      return { about: action.issue, what: `moving ${action.issue} back` };
    case "ProjectStar":
    case "ProjectUnstar":
    case "ProjectArchive":
    case "ProjectRestore":
      return {
        about: action.project,
        what: `${pipe_(Str.replace(/^Project/, "")(action._tag), Str.toLowerCase)} ${action.project}`,
      };
    case "ProjectDescribe":
      return { about: action.project, what: `the description of ${action.project}` };
    case "ProjectSetRepository":
      return { about: action.project, what: `the repository of ${action.project}` };
    case "ProjectLinkLinear":
      return { about: action.project, what: `the Linear link of ${action.project}` };
    case "ProjectSharedBranch":
      return {
        about: action.project,
        what: `the shared branch ${action.name} of ${action.project}`,
      };
    case "ProjectArtefactRemove":
      return { about: action.project, what: `removing ${action.id} from ${action.project}` };
    case "ProjectArtefactRestore":
      return { about: action.project, what: `restoring ${action.id} to ${action.project}` };
    case "TaskFile":
      return {
        about: Arr.join(
          Arr.map(action.filings, (one) => one.task),
          ", ",
        ),
        what: "filing a Task",
      };
    case "Start":
      return action.task === undefined
        ? { about: action.workflow, what: `starting ${action.workflow}` }
        : { about: action.task, what: `starting ${action.workflow} in ${action.task}` };
    case "TaskFollow":
    case "TaskUnfollow":
    case "TaskArchive":
    case "TaskRestore":
      return { about: action.task, what: `${Str.toLowerCase(action._tag)} ${action.task}` };
    case "TaskPost":
      return { about: action.task, what: `a post to ${action.task}` };
    case "CriterionTick":
      return { about: action.task, what: `a criterion tick on ${action.task}` };
    case "ManagerOpen":
      return { about: action.project, what: `opening the Manager of ${action.project}` };
    case "ManagerTell":
      return { about: action.project, what: `waking the Manager of ${action.project}` };
    case "ManagerSet":
      return { about: action.project, what: `the Manager settings of ${action.project}` };
    case "ManagerUndo":
      return { about: action.project, what: `undoing ${action.entry} on ${action.project}` };
    case "ManagerRotate":
      return { about: action.project, what: `rotating the Manager of ${action.project}` };
    default:
      return {
        about: action.runId,
        what: `the ${action._tag === "FollowUp" ? "follow-up" : Str.toLowerCase(action._tag)} to ${action.runId}`,
      };
  }
};

export const act = (
  reached: Reached,
  request: string,
  action: DesktopAction,
  log: ActionsLog = unlogged,
) => {
  const door = reached.desktop;
  let fresh = true;
  const freshly = <T extends { readonly fresh: boolean }>(reply: T) => {
    fresh = reply.fresh;
    return reply;
  };
  const said: Effect.Effect<string, Exclude<Refused, Unconfirmed>> = (() => {
    switch (action._tag) {
      case "Answer":
        return door
          .answer({
            runId: action.runId,
            decision: action.decision,
            value: action.value,
            request,
          })
          .pipe(
            Effect.map(freshly),
            Effect.map((done) => withNotice(`Answered ${action.runId}`, done.redacted, ". ")),
          );
      case "Control": {
        const verb = action.control === "stop" ? "Stopped" : action.set ? "Held" : "Released";
        return door
          .control({
            runId: action.runId,
            control: action.control,
            set: action.set,
            request,
            reason: action.reason,
            before: action.before,
            shown: action.shown,
          })
          .pipe(
            Effect.flatMap((done) => {
              const left = leftSaid(done);
              return left === null
                ? Effect.succeed(done.detail || `${verb} ${action.runId}`)
                : Effect.fail(new HostRefused({ reason: left }));
            }),
          );
      }
      case "Resume":
        return door
          .resume({ runId: action.runId, request })
          .pipe(
            Effect.flatMap((done) =>
              done.applied
                ? Effect.succeed(done.detail || `Resumed ${action.runId}`)
                : Effect.fail(new HostRefused({ reason: done.detail })),
            ),
          );
      case "Confirm": {
        const confirm: Mutable<Parameters<Door["confirm"]>[0]> = {
          proposal: action.proposal,
          hash: action.hash,
          request,
        };
        if (action.option !== undefined) {
          confirm.option = action.option;
        }
        if (action.words !== undefined) {
          confirm.words = action.words;
        }
        if (action.text !== undefined) {
          confirm.text = action.text;
        }
        if (action.skip !== undefined) {
          confirm.skip = action.skip;
        }
        const left = new Set(action.skip);
        return door.confirm(confirm).pipe(
          Effect.flatMap(({ results }) => {
            const notDone = Arr.filter(
              results,
              (one) => one.state !== "applied" && !(one.state === "skipped" && left.has(one.index)),
            );
            return notDone.length === 0
              ? Effect.succeed("Confirmed")
              : Effect.fail<Unsteered>({
                  _tag: "Unsteered",
                  message: Arr.join(
                    Arr.map(notDone, (one) => one.note),
                    "; ",
                  ),
                });
          }),
        );
      }
      case "Decline":
        return door
          .decline({ proposal: action.proposal, hash: action.hash, request })
          .pipe(Effect.as("Declined"));
      case "Guidance":
        return door
          .propose({
            herd: null,
            interpretation: "Written by the operator",
            actions: [{ kind: "guidance", project: action.project, text: action.text }],
            request,
          })
          .pipe(
            Effect.flatMap((outcome) => {
              const proposed = Schema.decodeUnknownOption(ProposedGuidance)(outcome.data);
              return outcome.ok && Option.isSome(proposed)
                ? door
                    .confirm({
                      proposal: proposed.value.proposal.id,
                      hash: proposed.value.proposal.hash,
                      request: `${request}-confirm`,
                      text: action.text,
                    })
                    .pipe(Effect.as("Guidance added"))
                : Effect.fail(new HostRefused({ reason: outcome.human }));
            }),
          );
      case "SetFinding":
        return door
          .setFinding({
            runId: action.runId,
            id: action.id,
            status: action.reason === null ? "open" : "dismissed",
            reason: action.reason,
            request,
          })
          .pipe(Effect.as(action.reason === null ? "Reopened" : "Dismissed"));
      case "Dispose":
        return door
          .dispose({
            runId: action.runId,
            kind: action.kind,
            ref: action.ref,
            note: null,
            request,
          })
          .pipe(Effect.as(`Marked ${action.kind}`));
      case "Seen":
        return door.seen({ runId: action.runId, request }).pipe(Effect.as("Seen"));
      case "Steer":
        return door
          .steerAbout({
            runId: action.runId,
            text: action.text,
            from: null,
            dryRun: false,
            request,
          })
          .pipe(
            Effect.flatMap((outcome) =>
              outcome.ok
                ? Effect.succeed(outcome.human)
                : Effect.fail<Unsteered>({
                    _tag: "Unsteered",
                    message: outcome.human,
                  }),
            ),
          );
      case "WithdrawNote":
        return door
          .withdrawNote({ runId: action.runId, note: action.note, request })
          .pipe(Effect.as("Note removed"));
      case "Deliver": {
        const deliver: Mutable<Extract<typeof ActionSchema.Encoded, { kind: "deliver" }>> = {
          kind: "deliver",
          run: action.runId,
          ...addressOf(action),
          text: action.text,
        };
        // WARNING: JSON has no undefined, so an absent step is left out.
        if (action.step !== undefined) {
          deliver.step = action.step;
        }
        if (action.plan !== undefined) {
          deliver.plan = action.plan;
        }
        return door
          .act({
            actions: [deliver],
            request,
            shown: action.shown,
          })
          .pipe(
            Effect.flatMap(([done]) =>
              done?.state === "applied"
                ? Effect.succeed(done.note || "Sent")
                : Effect.fail<Unsteered>({
                    _tag: "Unsteered",
                    message: done?.note || "the host said nothing about it",
                  }),
            ),
          );
      }
      case "FollowUp":
        return door.followUp({ runId: action.runId, text: action.text, request }).pipe(
          Effect.map(freshly),
          Effect.map((started) => withNotice(`Started ${started.runId}`, started.redacted, ". ")),
        );
      case "Invoke":
        return door
          .invoke({
            runId: action.runId,
            offer: action.offer,
            input: action.input,
            head: action.head,
            reviewed: action.reviewed,
            request,
          })
          .pipe(
            Effect.map(freshly),
            Effect.map((started) => withNotice(`Started ${started.runId}`, started.redacted, ". ")),
          );
      case "Start":
      case "ProjectCreate":
      case "ProjectSuggestionDismiss":
      case "LinearIntake":
      case "IssueIntake":
      case "LinearMoveBack":
      case "ProjectStar":
      case "ProjectUnstar":
      case "ProjectArchive":
      case "ProjectRestore":
      case "ProjectSetRepository":
      case "ProjectLinkLinear":
      case "ProjectSharedBranch":
      case "ProjectDescribe":
      case "ProjectArtefactRemove":
      case "ProjectArtefactRestore":
      case "TaskFollow":
      case "TaskUnfollow":
      case "CriterionTick":
      case "TaskArchive":
      case "TaskRestore":
      case "ManagerOpen":
      case "ManagerTell":
      case "ManagerSet":
      case "ManagerUndo":
      case "ManagerRotate":
        return door.act({ actions: [collieAction(action)], request }).pipe(
          Effect.flatMap(([done]) =>
            done?.state === "applied"
              ? Effect.succeed(done.note || "Done")
              : Effect.fail<Unsteered>({
                  _tag: "Unsteered",
                  message: done?.note || "the host said nothing about it",
                }),
          ),
        );
      case "TaskPost":
        return door
          .act({ actions: [{ kind: "task_post", task: action.task, text: action.text }], request })
          .pipe(
            Effect.flatMap(([done]) =>
              done?.state === "applied"
                ? Effect.succeed("Posted")
                : Effect.fail<Unsteered>({
                    _tag: "Unsteered",
                    message: done?.note || "the host said nothing about it",
                  }),
            ),
          );
      case "TaskFile":
        return door.act({ actions: [collieAction(action)], request }).pipe(
          Effect.flatMap(([done]) => {
            const said = filedSaid(done?.filed) || done?.note || "Done";
            const away = Arr.some(done?.filed ?? [], (one) => one.result === "unavailable");
            const refused: Unreached | Unsteered = away
              ? { _tag: "Unreached", message: said }
              : { _tag: "Unsteered", message: said };
            return away || done?.state !== "applied" ? Effect.fail(refused) : Effect.succeed(said);
          }),
        );
    }
  })();
  const sending = {
    log,
    door: "board" as const,
    machine: reached.machine.name,
    request,
    kind: action._tag,
    withheld: withheldOf(action),
  };
  return over(
    reached,
    confirmed({ ...sending, ...aboutOf(action) }, said, () => !fresh),
    request,
  );
};

export const actOn = (
  doors: ReadonlyMap<string, Reached>,
  installation: string,
  request: string,
  action: DesktopAction,
  log: ActionsLog,
  unsent?: string,
) => {
  const door = doors.get(installation);
  const why = unsent ?? (door === undefined ? "that Machine is not connected" : undefined);
  if (why === undefined) {
    return act(door!, request, action, log);
  }
  const machine = door?.machine.name ?? installation;
  const { about } = aboutOf(action);
  return log({
    door: "board",
    machine,
    request,
    kind: action._tag,
    about,
    attempt: 0,
    ended: "not-sent",
    reason: why,
  }).pipe(
    Effect.andThen(
      Effect.fail(
        new ActionFailed({
          request,
          reason: `Not sent to ${machine}: ${why}.`,
        }),
      ),
    ),
  );
};

export const doorTo: <D>(
  doors: ReadonlyMap<string, D>,
  installation: string,
) => Effect.Effect<D, ActionFailed> = <D>(doors: ReadonlyMap<string, D>, installation: string) => {
  const door = doors.get(installation);
  return door === undefined
    ? Effect.fail(new ActionFailed({ reason: "that Machine is not connected" }))
    : Effect.succeed(door);
};

const UNKNOWN_TASK_CHAT = 'has kind "task_chat"';
const REFUSED_TASK_CHAT = '(kind "task_chat")';

// WARNING: a host older than a field refuses it, so Desktop answers not offered and the board asks again without it.
const taskChatRefused = (reason: string) =>
  Str.includes(UNKNOWN_TASK_CHAT)(reason) ||
  (Str.includes(REFUSED_TASK_CHAT)(reason) &&
    (Str.includes("workspace")(reason) || Str.includes('"text"')(reason)));

export const taskChatOver =
  <D extends Reached>(doors: ReadonlyMap<string, D>, uuid: Effect.Effect<string>) =>
  ({
    installation,
    ...asked
  }: {
    readonly installation: string;
    readonly task: string;
    readonly workspace?: string;
    readonly text?: string;
  }) =>
    Effect.gen(function* () {
      const door = yield* doorTo(doors, installation);
      return yield* taskChatOn(door, yield* uuid, asked);
    });

export const taskChatOn = (
  door: Reached,
  request: string,
  asked: { readonly task: string; readonly workspace?: string; readonly text?: string },
) =>
  over(
    door,
    door.desktop.act({ actions: [{ kind: "task_chat", ...asked }], request }),
    request,
  ).pipe(
    Effect.flatMap(([done]) => {
      if (done?.state === "applied" && done.chat !== undefined) {
        const opened: TaskChatAnswer = { _tag: "Opened", chat: done.chat };
        return Effect.succeed(opened);
      }
      return Effect.fail(
        new ActionFailed({ request, reason: done?.note || "the host said nothing about it" }),
      );
    }),
    Effect.catchIf(
      (failed) => failed.refused === true && taskChatRefused(failed.reason),
      () => {
        const offered: TaskChatAnswer = { _tag: "NotOffered" };
        return Effect.succeed(offered);
      },
    ),
  );

export const taskStartOver =
  <D extends Reached>(doors: ReadonlyMap<string, D>, uuid: Effect.Effect<string>) =>
  ({
    installation,
    ...asked
  }: {
    readonly installation: string;
    readonly task: string;
    readonly revision: number;
    readonly workflow?: string;
    readonly inputs?: Readonly<Record<string, string>>;
    readonly workspace?: string;
  }) =>
    Effect.gen(function* () {
      const door = yield* doorTo(doors, installation);
      const request = yield* uuid;
      return yield* over(
        door,
        door.desktop.act({ actions: [{ kind: "task_start", ...asked }], request }),
        request,
      ).pipe(
        Effect.flatMap(([done]) => {
          if (done?.state === "applied" && done.run !== undefined) {
            const started: TaskStartAnswer = { _tag: "Started", run: done.run };
            return Effect.succeed(started);
          }
          return Effect.fail(
            new ActionFailed({ request, reason: done?.note || "the host said nothing about it" }),
          );
        }),
        Effect.catchIf(
          (failed) =>
            failed.refused === true && Str.includes('has kind "task_start"')(failed.reason),
          () => {
            const offered: TaskStartAnswer = { _tag: "NotOffered" };
            return Effect.succeed(offered);
          },
        ),
      );
    });

export const createTaskOver =
  <D extends Reached>(doors: ReadonlyMap<string, D>, uuid: Effect.Effect<string>) =>
  ({
    installation,
    instruction,
    project,
  }: {
    readonly installation: string;
    readonly instruction: string;
    readonly project?: string;
  }) =>
    Effect.gen(function* () {
      const door = yield* doorTo(doors, installation);
      const request = yield* uuid;
      const [done] = yield* over(
        door,
        door.desktop.act({
          actions: [
            project === undefined
              ? { kind: QUEUE_KIND, instruction }
              : { kind: QUEUE_KIND, instruction, project },
          ],
          request,
        }),
        request,
      ).pipe(
        Effect.mapError((failed) =>
          failed.refused === true && queueRefusal(failed.reason)
            ? new ActionFailed({ request, reason: queueUnsupported(door.machine.name) })
            : failed,
        ),
      );
      if (done?.state === "applied" && done.task !== undefined) {
        return { task: done.task };
      }
      return yield* new ActionFailed({
        request,
        reason: done?.note || "the host said nothing about it",
      });
    });

export const focusOn = (door: Reached, request: string, runId: string, agent?: string) =>
  over(
    door,
    door.desktop.focus(agent === undefined ? { runId, request } : { runId, agent, request }),
    request,
  );

export const offersOn = (door: Reached, runId: string) =>
  over(door, door.desktop.offers({ runId }));

export const cardDetailOn = (door: Reached, task: string) =>
  over(
    door,
    door.desktop
      .cardDetail({ task })
      .pipe(Effect.map((read) => (read === null || "_tag" in read ? null : read))),
  );

export const taskContextOn = (door: Reached, task: string, before?: number) =>
  over(door, door.desktop.taskContext(before === undefined ? { task } : { task, before }));

export const taskRunsOn = (door: Reached, task: string, before: string | undefined) =>
  over(door, door.desktop.taskRuns({ task, before }));

export const taskChangesOn = (door: Reached, task: string) =>
  over(door, door.desktop.taskChanges({ task }));

export const checkoutsOn = (door: Reached) => over(door, door.desktop.projectRepositories());

export const projectAboutOn = (door: Reached, project: string) =>
  over(door, door.desktop.projectAbout({ project }));
export const projectSourcesOn = (
  door: Reached,
  about: { readonly project?: string; readonly repository?: string },
) => over(door, door.desktop.projectDescriptionSources(about));
export const managerOn = (door: Reached, project: string, before?: string, limit?: number) => {
  if (before !== undefined && limit !== undefined) {
    return over(door, door.desktop.manager({ project, before, limit }));
  }
  if (before !== undefined) {
    return over(door, door.desktop.manager({ project, before }));
  }
  if (limit !== undefined) {
    return over(door, door.desktop.manager({ project, limit }));
  }
  return over(door, door.desktop.manager({ project }));
};
export const projectHandoverOn = (door: Reached, project: string) =>
  over(door, door.desktop.read({ tool: "collie_handover", input: { project } }));
export const projectRepositoriesOn = (door: Reached) =>
  over(door, door.desktop.projectRepositories());
export const projectBacklogOn = (door: Reached, project: string, after: string | undefined) =>
  over(door, door.desktop.projectBacklog(after === undefined ? { project } : { project, after }));
export const sharedBranchesOn = (door: Reached, project: string) =>
  over(door, door.desktop.sharedBranches({ project }));
export const capabilitiesOn = (door: Reached) =>
  door.desktop.capabilities().pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const failed = Cause.findErrorOption(cause);
      const defect = Cause.findDefect(cause);
      // WARNING: a host from before the capabilities read has none of them.
      return Option.isNone(failed) &&
        defect._tag === "Success" &&
        pipe_(String(defect.success), Str.startsWith("Unknown request tag"))
        ? Effect.succeed({ files: false, artefacts: false, faces: false })
        : Effect.fail(
            new ActionFailed({
              reason: Option.isSome(failed)
                ? `${door.machine.name}: ${failed.value.message}`
                : Str.split(Cause.pretty(cause), "\n")[0],
            }),
          );
    }),
  );
export const finishedTasksOn = (
  door: Reached,
  project: { readonly installation: string; readonly id: string } | undefined,
  q: string | undefined,
  before: string | undefined,
) => over(door, door.desktop.finishedTasks({ project, q, before }));

export const definitionsIn = (doors: ReadonlyMap<string, Reached>, installation: string) =>
  doorTo(doors, installation).pipe(
    Effect.flatMap((door) =>
      over(door, door.desktop.definitions()).pipe(
        Effect.mapError(
          (failed) =>
            new ActionFailed({
              reason: `${door.machine.name}: ${failed.reason}`,
              request: failed.request,
            }),
        ),
      ),
    ),
  );

export const workflowsIn = (
  doors: ReadonlyMap<string, Reached>,
  installation: string,
  project: string,
) =>
  doorTo(doors, installation).pipe(
    Effect.flatMap((door) =>
      over(door, door.desktop.workflows({ project })).pipe(
        Effect.mapError(
          (failed) =>
            new ActionFailed({
              reason: `${door.machine.name}: ${failed.reason}`,
              request: failed.request,
            }),
        ),
      ),
    ),
  );

export class DoorMap<D> extends Map<string, D> {
  #changed = Deferred.makeUnsafe<void>();
  get changed() {
    return this.#changed;
  }
  override set(installation: string, door: D) {
    if (this.get(installation) === door) {
      return this;
    }
    super.set(installation, door);
    return this.#wake();
  }
  override delete(installation: string) {
    if (!super.delete(installation)) {
      return false;
    }
    this.#wake();
    return true;
  }
  #wake() {
    Deferred.doneUnsafe(this.#changed, Exit.void);
    this.#changed = Deferred.makeUnsafe<void>();
    return this;
  }
}

const nextDoor: <D>(doors: DoorMap<D>, installation: string, last?: D) => Effect.Effect<D> = <D>(
  doors: DoorMap<D>,
  installation: string,
  last?: D,
) =>
  Effect.suspend(() => {
    const changed = doors.changed;
    const door = doors.get(installation);
    return door !== undefined && door !== last
      ? Effect.succeed(door)
      : Deferred.await(changed).pipe(Effect.andThen(nextDoor(doors, installation, last)));
  });

export const taskRunEvidenceIn = (
  doors: DoorMap<Reached>,
  installation: string,
  runs: ReadonlyArray<string>,
) => {
  const follow = (last?: Reached): Stream.Stream<ReadonlyArray<TaskRunEvidence>, ActionFailed> =>
    Stream.unwrap(
      Effect.map(nextDoor(doors, installation, last), (door) =>
        door.desktop.taskRunEvidence({ runs }).pipe(
          Stream.catchTag("RpcClientError", () => Stream.empty),
          Stream.mapError(refusal()),
          Stream.concat(Stream.suspend(() => follow(door))),
        ),
      ),
    );
  return follow();
};

export type RecordDoor = Pick<Doors, "record">;
export type RecordEvent =
  | { readonly _tag: "Frame"; readonly detail: RunDetail | null }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Lost" };
const LOST: RecordEvent = { _tag: "Lost" };
const UNCHANGED: RecordEvent = { _tag: "Unchanged" };

export const recordEvents = (
  doors: DoorMap<RecordDoor>,
  installation: string,
  runId: string,
  held: Effect.Effect<RunRevision | undefined> = Effect.undefined,
) => {
  const after: (last?: RecordDoor) => Stream.Stream<RecordEvent, ActionFailed> = (last?) =>
    Stream.unwrap(
      Effect.flatMap(nextDoor(doors, installation, last), (door) =>
        Effect.map(held, (revision) => {
          const asked = { runId, tail: true, pages: 1, refreshMr: false, parts: true };
          return door.record
            .runDetail(revision === undefined ? asked : { ...asked, held: revision })
            .pipe(
              markFirst("desktop:read", runId),
              Stream.map((value) => {
                const returned: RecordEvent =
                  value !== null && "_tag" in value ? UNCHANGED : { _tag: "Frame", detail: value };
                return returned;
              }),
              Stream.catchTag("RpcClientError", (error) =>
                Stream.concat(
                  Stream.make(LOST),
                  Stream.fromEffectDrain(
                    nextDoor(doors, installation, door).pipe(
                      Effect.timeoutOrElse({
                        duration: "5 seconds",
                        orElse: () => Effect.fail(error),
                      }),
                    ),
                  ),
                ),
              ),
              Stream.mapError(refusal()),
              Stream.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
              ),
              Stream.concat(
                Stream.suspend(() =>
                  doors.get(installation) === door
                    ? after(door)
                    : Stream.concat(Stream.make(LOST), after(door)),
                ),
              ),
            );
        }),
      ),
    );
  return after();
};

export const runFileOn = (door: Reached, runId: string, ref: string, offset?: number) =>
  over(door, door.desktop.runFile({ runId, ref, offset }));

export const changeDiffOn = (door: Reached, runId: string, mr: string, head: string | null) =>
  over(door, door.desktop.changeDiff({ runId, mr, head }));

export const changeThreadsOn = (door: Reached, runId: string, mr: string) =>
  over(door, door.desktop.changeThreads({ runId, mr }));

// WARNING: a write is not retried here; the client retries with the same key once it has decided to.
export const changeThreadWriteOn = (door: Reached, runId: string, mr: string, write: ThreadWrite) =>
  over(door, door.desktop.changeThreadWrite({ runId, mr, write }));

interface ArtefactOwned {
  readonly runId?: string;
  readonly project?: string;
}

export const artefactsOn = (
  door: Reached,
  supported: boolean,
  owner: ArtefactOwned,
  refresh?: boolean,
) =>
  supported
    ? over(door, door.desktop.artefacts({ ...owner, refresh }))
    : Effect.fail(
        new ActionFailed({
          reason:
            "Upgrade this Machine's Collie host to use Artefacts. Legacy Plan and Evidence remain available.",
        }),
      );
interface Searched {
  readonly machine: { readonly profile: string; readonly name: string };
  readonly desktop: {
    readonly artefactSearch: (
      asked: ArtefactSearch,
    ) => Effect.Effect<
      ArtefactMatches,
      HostRefused | RpcClientError.RpcClientError | RpcClientError.RpcClientDefect
    >;
    readonly progress: (asked: {
      readonly runId: string;
    }) => Effect.Effect<unknown, RpcClientError.RpcClientError | RpcClientError.RpcClientDefect>;
  };
}

export const searchDoorOn: (installation: string, door: Searched) => SearchDoor = (
  installation,
  door,
) => ({
  installation,
  search: (asked) => awayFrom(door.desktop.artefactSearch(asked)),
  has: (run) =>
    awayFrom(door.desktop.progress({ runId: run })).pipe(
      Effect.map((progress) => progress !== null),
    ),
});

const searchSources = (
  doors: ReadonlyMap<string, Searched>,
  known: ReadonlyArray<{ readonly profile: string; readonly name: string }>,
) => {
  const connected = new Set(Arr.map([...doors.values()], (door) => door.machine.profile));
  return [
    ...Arr.map([...doors.entries()], ([installation, door]) => ({
      machine: door.machine.name,
      reach: Effect.succeed(searchDoorOn(installation, door)),
    })),
    ...Arr.map(
      Arr.filter(known, (machine) => !connected.has(machine.profile)),
      (machine) => ({
        machine: machine.name,
        reach: Effect.fail(
          new Away({ state: "unreachable", reason: "Desktop is not connected to it" }),
        ),
      }),
    ),
  ];
};

const failedAction = (error: AmbiguousRun | HostRefused) =>
  new ActionFailed({ reason: error._tag === "AmbiguousRun" ? error.message : error.reason });

export const searchMachines = (
  doors: ReadonlyMap<string, Searched>,
  known: ReadonlyArray<{ readonly profile: string; readonly name: string }>,
  asked: FlockSearch,
) => searchFlock(searchSources(doors, known), asked).pipe(Effect.mapError(failedAction));

export const runOwnerOn = (
  doors: ReadonlyMap<string, Searched>,
  known: ReadonlyArray<{ readonly profile: string; readonly name: string }>,
  named: string,
) => runOwner(searchSources(doors, known), named).pipe(Effect.mapError(failedAction));
export const artefactReadOn = (
  door: Reached,
  owner: ArtefactOwned,
  id: string,
  revision: number,
  offset: number,
) =>
  over(
    door,
    withArtefacts(
      door.desktop.capabilities(),
      door.desktop.board(),
      door.desktop.artefactRead({ ...owner, id, revision, offset }),
    ),
  );
export const artefactRegisterOn = (
  door: Reached,
  asked: RegisterArtefact & ArtefactOwned & { readonly request: string },
) =>
  over(
    door,
    withArtefacts(
      door.desktop.capabilities(),
      door.desktop.board(),
      door.desktop.artefactRegister(asked),
    ),
    asked.request,
  );
export const artefactImportOn = (
  door: Reached,
  owner: ArtefactOwned,
  path: string,
  request: string,
) =>
  door.machine.profile === "local"
    ? artefactRegisterOn(door, { ...owner, request, path })
    : over(
        door,
        withArtefacts(
          door.desktop.capabilities(),
          door.desktop.board(),
          uploadArtefact(door.desktop, path).pipe(
            Effect.flatMap((uploaded) =>
              door.desktop.artefactRegister({ ...owner, request, path: uploaded, snapshot: true }),
            ),
          ),
        ),
        request,
      );
export const artefactSeenOn = (
  door: Reached,
  owner: ArtefactOwned,
  id: string,
  revision: number | null,
  request: string,
) =>
  over(
    door,
    withArtefacts(
      door.desktop.capabilities(),
      door.desktop.board(),
      door.desktop.artefactSeen({ ...owner, id, revision, request }),
    ),
    request,
  );

const answeredOr = <A, Answered, Unanswered>(
  ask: Effect.Effect<A, ActionFailed>,
  answered: (value: A) => Answered,
  unanswered: (problem: string) => Unanswered,
) =>
  ask.pipe(
    Effect.map(answered),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new ActionFailed({ reason: "its host did not answer in time" })),
    }),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const failed = Cause.findErrorOption(cause);
      const defect = Cause.findDefect(cause);
      const problem = Option.isSome(failed)
        ? failed.value.reason
        : defect._tag === "Success" &&
            pipe_(String(defect.success), Str.startsWith("Unknown request tag"))
          ? UPGRADE_SAID
          : Str.split(Cause.pretty(cause), "\n")[0];
      return Effect.succeed(unanswered(problem ?? ""));
    }),
  );

export const usageOn = ({ profile, name }: KnownMachine, door: Pick<Door, "usage">) =>
  answeredOr(
    door.usage().pipe(Effect.mapError(refusal())),
    (readings) => ({ profile, name, readings, problem: null }),
    (problem) => ({ profile, name, readings: [], problem }),
  );

export const fellBackOf = (
  run: string,
  launches: ReadonlyArray<RunAgent>,
  live: ReadonlyArray<string>,
) => {
  const latest = new Map<string, RunAgent>();
  for (const one of launches) {
    if (live.includes(one.agent)) {
      latest.set(one.agent, one);
    }
  }
  return Arr.flatMap([...latest.values()], (one) =>
    one.from === null
      ? []
      : [{ run, agent: one.agent, on: choiceSaid(one), from: choiceSaid(one.from) }],
  );
};

export const launchesOn = (door: Pick<Door, "runDetail">) => (run: string) =>
  door.runDetail({ runId: run, tail: false, pages: 1, refreshMr: false, parts: true }).pipe(
    Stream.runHead,
    Effect.map((read) =>
      Option.isSome(read) && read.value !== null && !("_tag" in read.value)
        ? (read.value.agents ?? [])
        : [],
    ),
    Effect.mapError(refusal()),
  );

export const fallbacksOn = (
  { profile, name }: KnownMachine,
  launches: (run: string) => Effect.Effect<ReadonlyArray<RunAgent>, ActionFailed>,
  live: ReadonlyArray<{ readonly run: string; readonly agents: ReadonlyArray<string> }>,
) =>
  Effect.forEach(
    live,
    ({ run, agents }) =>
      answeredOr(
        launches(run),
        (read) => ({ fallbacks: fellBackOf(run, read, agents), problem: null }),
        (problem) => ({ fallbacks: [], problem: `${run}: ${problem}` }),
      ),
    { concurrency: 4 },
  ).pipe(
    Effect.map((reads) => {
      const problems = Arr.filterMap(reads, (one) =>
        one.problem === null ? Result.failVoid : Result.succeed(one.problem),
      );
      return {
        profile,
        name,
        fallbacks: Arr.flatMap(reads, (one) => one.fallbacks),
        problem: problems.length === 0 ? null : Arr.join(problems, "; "),
      };
    }),
  );

export const cataloguesOn = (
  { profile, name }: Pick<KnownMachine, "profile" | "name">,
  door: Pick<Door, "models">,
) =>
  door.models().pipe(
    Effect.map((catalogues) => ({ profile, name, catalogues, problem: null })),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.die("its host did not answer in time"),
    }),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const detail = Str.split(Cause.pretty(cause), "\n")[0];
      return Effect.succeed({
        profile,
        name,
        catalogues: [],
        problem: pipe_(detail, Str.includes("Unknown request tag"))
          ? "Can't read its catalogues; upgrade this Machine."
          : detail,
      });
    }),
  );

export const machineOwnOn: (
  machine: KnownMachine,
  door: Pick<Door, "machineOwn">,
) => Effect.Effect<MachineOwnRead> = (machine, door) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    const reading = yield* door.machineOwn().pipe(
      Effect.map((values) => ({
        values,
        at,
        problem: null,
        unsupported: false,
      })),
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.die("its host did not answer in time"),
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        const failed = Cause.findErrorOption(cause);
        const problem = Option.isSome(failed)
          ? reasonOf(failed.value)
          : Str.split(Cause.pretty(cause), "\n")[0];
        return Effect.succeed({
          values: null,
          at,
          problem,
          unsupported: pipe_(problem, Str.includes("Unknown request tag")),
        });
      }),
    );
    return { _tag: "OwnRead", machine, reading };
  });

interface Listed<A> {
  readonly installation: string;
  readonly profile: string;
  readonly name: string;
  readonly items: ReadonlyArray<A>;
  readonly problem: string | null;
  readonly unreachable: boolean;
}

// WARNING: a Machine that cannot answer still gets its row saying why, so a page never drops it.
const listedOn = <A>(
  { installation, profile, name }: KnownMachine & { readonly installation: string },
  asked: Effect.Effect<ReadonlyArray<A>, HostRefused | RpcClientError.RpcClientError>,
  upgrade: string,
) => {
  const none: Listed<A> = {
    installation,
    profile,
    name,
    items: [],
    problem: null,
    unreachable: false,
  };
  const read = (over: Partial<Listed<A>>) => ({ ...none, ...over });
  return asked.pipe(
    Effect.map((items) => read({ items })),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        Effect.succeed(
          read({
            unreachable: true,
            problem: "its host did not answer in time",
          }),
        ),
    }),
    Effect.catch((error) =>
      Effect.succeed(
        error._tag === "HostRefused"
          ? read({ problem: error.reason })
          : read({ unreachable: true, problem: error.message }),
      ),
    ),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const defect = Cause.findDefect(cause);
      return Effect.succeed(
        defect._tag === "Success" &&
          pipe_(String(defect.success), Str.startsWith("Unknown request tag"))
          ? read({ problem: upgrade })
          : read({
              unreachable: true,
              problem: Str.split(Cause.pretty(cause), "\n")[0],
            }),
      );
    }),
  );
};

export const schedulesOn = (
  machine: KnownMachine & { readonly installation: string },
  door: Pick<Door, "schedules">,
) =>
  listedOn(
    machine,
    Effect.map(door.schedules(), ({ schedules }) => schedules),
    SCHEDULES_UPGRADE_SAID,
  ).pipe(Effect.map(({ items, ...listed }) => ({ ...listed, schedules: items })));

export const guidanceOn = (
  machine: KnownMachine & { readonly installation: string },
  door: Pick<Door, "guidance">,
) =>
  listedOn(machine, door.guidance({}), GUIDANCE_UPGRADE_SAID).pipe(
    Effect.map(({ items, ...listed }) => ({ ...listed, guidance: items })),
  );

export const cleanupOn = (doors: DoorMap<Reached>, profile: string) =>
  Effect.suspend(() => {
    const failed = (reason: string) => Effect.fail(new ActionFailed({ reason }));
    const found = Option.getOrUndefined(
      Arr.findFirst([...doors], ([, door]) => door.machine.profile === profile),
    );
    if (found === undefined) {
      return failed("That Machine isn't connected.");
    }
    const [installation, first] = found;
    let waiting = false;
    const askOver: (door: Reached) => Effect.Effect<CleanupReport, ActionFailed> = (door) =>
      Effect.suspend(() => {
        waiting = false;
        return Effect.exit(door.desktop.cleanup());
      }).pipe(
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit)) {
            return Effect.succeed(exit.value);
          }
          const error = Cause.findErrorOption(exit.cause);
          if (
            Cause.hasInterruptsOnly(exit.cause) ||
            (Option.isSome(error) && error.value._tag === "RpcClientError")
          ) {
            return Effect.suspend(() => {
              waiting = true;
              return nextDoor(doors, installation, door);
            }).pipe(Effect.flatMap(askOver));
          }
          if (Option.isSome(error)) {
            return failed(
              error.value._tag === "HostRefused" ? error.value.reason : error.value.message,
            );
          }
          const defect = Cause.findDefect(exit.cause);
          return failed(
            defect._tag === "Success" &&
              pipe_(String(defect.success), Str.startsWith("Unknown request tag"))
              ? CLEANUP_UPGRADE_SAID
              : Str.split(Cause.pretty(exit.cause), "\n")[0],
          );
        }),
      );
    return askOver(first).pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () =>
          failed(
            waiting
              ? "its connection did not come back within 2 minutes"
              : "its host did not answer within 2 minutes",
          ),
      }),
      Effect.map((report) => ({ installation, report })),
    );
  });

// WARNING: a retry reuses the request, and the host sweeps once per request.
export const sweepOn = (
  doors: DoorMap<Reached>,
  { installation, machine }: { readonly installation: string; readonly machine: string },
  request: string,
  log: ActionsLog,
) =>
  Effect.suspend(() => {
    const door = doors.get(installation);
    const name = door?.machine.name ?? machine;
    const sending = {
      door: "board",
      machine: name,
      request,
      kind: "cleanup",
      about: null,
    } as const;
    const note = (attempt: number, ended: Attempted["ended"], reason?: string) =>
      log(
        reason === undefined
          ? { ...sending, attempt, ended }
          : { ...sending, attempt, ended, reason },
      );
    const failed = (attempt: number, ended: Attempted["ended"], reason: string, logged = reason) =>
      note(attempt, ended, logged).pipe(
        Effect.andThen(Effect.fail(new ActionFailed({ request, reason }))),
      );
    if (door === undefined) {
      return failed(
        0,
        "not-sent",
        `Not sent to ${name}: that Machine is not connected.`,
        "that Machine is not connected",
      );
    }
    let attempt = 0;
    let waiting = false;
    const sendOver: (door: Reached) => Effect.Effect<CleanupReport, ActionFailed> = (door) =>
      Effect.suspend(() => {
        attempt += 1;
        waiting = false;
        return Effect.exit(door.desktop.sweep({ request }));
      }).pipe(
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit)) {
            return note(attempt, "accepted").pipe(Effect.as(exit.value));
          }
          const error = Cause.findErrorOption(exit.cause);
          const lost = Cause.hasInterruptsOnly(exit.cause)
            ? "the connection was renewed before this finished"
            : Option.isSome(error) && error.value._tag === "RpcClientError"
              ? reasonOf(error.value)
              : undefined;
          if (lost !== undefined) {
            return note(attempt, "failed", lost).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  waiting = true;
                  return nextDoor(doors, installation, door);
                }),
              ),
              Effect.flatMap(sendOver),
            );
          }
          return Option.isSome(error)
            ? failed(attempt, "refused", reasonOf(error.value))
            : // WARNING: with no error in it, the cause holds only defects and interrupts.
              Effect.failCause(exit.cause as Cause.Cause<never>);
        }),
      );
    const timedOut = `${name} did not finish cleaning up within 10 minutes. It may still be sweeping; Try again asks for the same sweep.`;
    return sendOver(door).pipe(
      Effect.timeoutOrElse({
        duration: "10 minutes",
        orElse: () =>
          waiting
            ? failed(attempt + 1, "not-sent", timedOut, "it did not reconnect within 10 minutes")
            : failed(attempt, "timed-out", timedOut),
      }),
    );
  });

export const changeScheduleOn = (door: Reached, change: ScheduleChange, request: string) =>
  over(door, door.desktop.changeSchedule({ change, request }), request);

const scheduleDoor: (door: Reached) => ScheduleDoor = (door) => ({
  name: door.machine.name,
  schedules: door.desktop.schedules(),
  changeSchedule: (asked) => door.desktop.changeSchedule(asked),
});

export const moveScheduleOn = (
  asked: {
    readonly from: Reached;
    readonly to: Reached;
    readonly name: string;
    readonly checkout: string | undefined;
  },
  request: string,
) =>
  moveSchedule({
    from: scheduleDoor(asked.from),
    to: scheduleDoor(asked.to),
    name: asked.name,
    request,
    checkout: asked.checkout,
  }).pipe(
    Effect.flatMap((moved) =>
      moved.ok
        ? Effect.succeed(moved.said)
        : Effect.fail(
            new ActionFailed({
              request,
              reason: `${moved.code}: ${moved.message}`,
            }),
          ),
    ),
  );

export const syncNow = (
  machine: KnownMachine,
  behind: ReadonlyArray<Lag["part"]>,
  steps: {
    readonly reopen: Effect.Effect<unknown>;
    readonly sync: Effect.Effect<string | null>;
    readonly syncDefinitions: Effect.Effect<string | null>;
    readonly give: Effect.Effect<
      ReadonlyArray<{
        readonly credential: Credential;
        readonly failed: string | null;
      }>
    >;
  },
) =>
  Effect.gen(function* () {
    if (behind.includes("version")) {
      yield* steps.reopen;
      return {
        said: `Reopening ${machine.name} to upgrade it; its settings, definitions and credentials follow once it connects`,
        failed: false,
      };
    }
    const failed = yield* steps.sync;
    const unshared = yield* steps.syncDefinitions;
    const gave = yield* steps.give;
    yield* steps.reopen;
    const said = Arr.join(
      [
        `${machine.name}: ${failed === null ? "settings synced" : `settings didn't sync: ${failed}`}`,
        unshared === null ? "definitions synced" : `definitions didn't sync: ${unshared}`,
        ...Arr.map(gave, ({ credential, failed: why }) =>
          why === null
            ? `${CREDENTIAL_SAID[credential].lacks} given`
            : `${CREDENTIAL_SAID[credential].lacks} not given: ${why}`,
        ),
      ],
      "; ",
    );
    return {
      said: `${said}; reopening its connection`,
      failed:
        failed !== null || unshared !== null || Arr.some(gave, ({ failed: why }) => why !== null),
    };
  });
