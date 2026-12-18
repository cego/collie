import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Str from "effect/String";
import { createConnection } from "node:net";
import type { Socket as NetSocket } from "node:net";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import {
  Cause,
  Clock,
  Config,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
  flow as Schemaflow,
} from "effect";
import type { Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Socket from "effect/socket/Socket";
import { withoutOwnMarks } from "./agent-leftovers";
import { FrontDoorRpcs, HostRefused } from "./board-model";
import { currentEnv, withoutHerdrOne, withoutLauncher } from "./env";
import { rotateInPlace } from "./host-log";
import {
  AllRpcs,
  BUILD,
  HostRecord,
  HostUnavailable,
  HostVersionMismatch,
  askHandOver,
  atLeast,
  handOverAskedOf,
  lockOf,
  newer,
  newerHostSaid,
  outputOf,
  recordOf,
  serialization,
  socketOf,
} from "./host-rpcs";
import type { HostClient } from "./host-rpcs";
import { holderLives, lockHolder, signalProcess, withLock } from "./lock";
import type { LockHolder } from "./lock";
import { reason } from "./naming";
import { LADDER_BOUND } from "./peer-transport";
import { decodeAnswer, relayOf } from "./peers";
import { MachineUnreachable, RelayHeaderJson } from "./peers-model";
import type { RelayHeader } from "./peers-model";
import { RELEASE_TAG } from "./release";
import { reconnectingToHost, retryingOnHost, untilHost } from "./syncers/host-process";
import type { VerifyEvent } from "./verify-model";

export const stopGrace = Config.Duration("COLLIE_HOST_STOP_GRACE").pipe(
  Config.withDefault(Duration.seconds(5)),
  Effect.orDie,
);

// WARNING: A newer host is reported, not replaced: the client is what is stale.
export const connect: (
  dir: string,
  options?: {
    readonly build?: string;
    readonly hostEnv?: Readonly<Record<string, string>>;
    readonly pingTimeout?: Duration.Input;
  },
) => Effect.Effect<
  HostClient,
  HostUnavailable | HostVersionMismatch,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> = (dir, options?) =>
  Effect.gen(function* () {
    const build = options?.build ?? BUILD;
    const hostEnv = options?.hostEnv ?? {};
    let who = yield* ensureRunning(dir, hostEnv, build);
    // WARNING: Only a newer copy of the same installation upgrades the host; a dev checkout is not one.
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    const ours = who.root === undefined || sameInstallation(who.root, install);
    const replaced = ours && newer(build, who.build);
    if (replaced) {
      yield* replaceOwner(dir, who.pid, build);
      who = yield* ensureRunning(dir, hostEnv, build);
    }
    if (who.build !== build) {
      return yield* new HostVersionMismatch({
        dir,
        host: who.build,
        client: build,
        pid: who.pid,
        restart: newer(who.build, build)
          ? newerHostSaid(dir, who.build, build)
          : ours
            ? `the host for ${dir} is collie ${who.build} and this is ${build}: run \`collie host restart\` and run this again`
            : `the host for ${dir} serves ${who.root} and this is collie ${build} from ${install}: point COLLIE_STATE_DIR at a directory of its own`,
      });
    }
    return yield* open(dir, options?.pingTimeout);
  });

export interface HostSeen {
  readonly pid: number;
  readonly build: string | null;
}

const restartingOf = (dir: string) => `${dir}/host.restarting`;
const RESTART_TURN = Duration.minutes(2);

type RestartOptions = {
  readonly build?: string;
  readonly hostEnv?: Readonly<Record<string, string>>;
};

// WARNING: Held until the started host answers, so no other client spawns a host in the gap.
export const restartHost = Effect.fn("Host.restart")(function* (
  dir: string,
  options?: RestartOptions,
) {
  const marker = restartingOf(dir);
  const busy = Effect.flatMap(lockHolder(marker), (holder) =>
    Effect.fail(
      unavailable(
        dir,
        `pid ${holder?.pid ?? "unknown"} is restarting the host and did not finish within ${Duration.format(RESTART_TURN)}`,
      ),
    ),
  );
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(withLock(marker, busy, restarting(dir, options), RESTART_TURN)),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(unavailable(dir, String(cause))),
      SchemaError: (cause) => Effect.fail(unavailable(dir, String(cause))),
    }),
  );
});

const restarting = Effect.fn("Host.restarting")(function* (dir: string, options?: RestartOptions) {
  const owner = yield* liveOwner(dir);
  const build = options?.build ?? BUILD;
  let before: HostSeen | null = null;
  if (owner !== null) {
    const answered = yield* ask(dir).pipe(Effect.option);
    const seen =
      Option.match(answered, {
        onNone: () => null,
        onSome: (who) => ({ build: who.build, root: who.root }),
      }) ?? (yield* recordedOwnerWithin(dir, owner));
    before = { pid: owner.pid, build: seen?.build ?? null };
    if (seen === null) {
      return yield* unavailable(
        dir,
        `pid ${owner.pid} owns the directory and has not said which build it is`,
      );
    }
    if (newer(seen.build, build)) {
      return yield* new HostVersionMismatch({
        dir,
        host: seen.build,
        client: build,
        pid: owner.pid,
        restart: newerHostSaid(dir, seen.build, build),
      });
    }
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    const ours = seen.root === undefined || sameInstallation(seen.root, install);
    const upgrades = newer(build, seen.build);
    if (atLeast(build, seen.build) && (ours || upgrades)) {
      yield* replaceOwner(dir, owner.pid, build);
    } else {
      yield* stopOwner(dir, owner.pid);
    }
  }
  const who = yield* startOwn(dir, options?.hostEnv ?? {});
  return { before, after: { pid: who.pid, build: who.build } };
});

const answeringOwner = Effect.fn("Host.answeringOwner")(function* (dir: string) {
  const who = yield* ask(dir);
  const owner = yield* liveOwner(dir);
  if (owner?.pid !== who.pid) {
    return yield* unavailable(
      dir,
      `pid ${who.pid} answers on ${socketOf(dir)} but does not own the directory`,
    );
  }
  return who;
});

const startOwn = Effect.fn("Host.startOwn")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
) {
  const { spawned, who } = yield* Effect.scoped(
    Effect.gen(function* () {
      const host = yield* spawnHost(dir, hostEnv);
      const coming = Effect.all([
        host.isRunning.pipe(Effect.orElseSucceed(() => true)),
        liveOwner(dir),
      ]).pipe(Effect.map(([running, owner]) => running || owner !== null));
      const who = yield* answeringOwner(dir).pipe(
        retryingOnHost("20 millis", { while: () => coming }),
      );
      return { spawned: host.pid, who };
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: HOST_START_TIMEOUT,
      orElse: () => diagnose(dir),
    }),
    Effect.catch(() => diagnose(dir)),
  );
  if (who.pid !== spawned) {
    return yield* unavailable(
      dir,
      `pid ${who.pid} answers for ${dir} but did not start with this restart's environment: this restart started pid ${spawned}`,
    );
  }
  return who;
});

export const restartSaid = (
  dir: string,
  restarted: { readonly before: HostSeen | null; readonly after: HostSeen },
) => {
  const named = (host: HostSeen) =>
    `pid ${host.pid} (${host.build === null ? "build unknown" : `collie ${host.build}`})`;
  return restarted.before === null
    ? `No host was running for ${dir}; started ${named(restarted.after)}.`
    : `Restarted the host for ${dir}: ${named(restarted.before)} → ${named(restarted.after)}.`;
};

const STOP_SLACK = Duration.seconds(5);

// WARNING: Waits by the clock, not a poll count, so load cannot stretch it.
const stopOwner = Effect.fn("Host.stopOwner")(function* (dir: string, pid: number) {
  const goneWithin = (duration: Duration.Input) =>
    untilHost(liveOwner(dir), (owner) => owner?.pid !== pid, "100 millis").pipe(
      Effect.timeoutOption(duration),
      Effect.map(Option.isSome),
    );
  yield* signalProcess(pid, "SIGTERM");
  if (yield* goneWithin(Duration.sum(yield* stopGrace, STOP_SLACK))) {
    return;
  }
  yield* signalProcess(pid, "SIGKILL");
  if (yield* goneWithin(STOP_SLACK)) {
    return;
  }
  return yield* unavailable(dir, `pid ${pid} owns the directory and did not stop`);
});

const replaceOwner = (dir: string, pid: number, build: string) =>
  askHandOver(dir, pid, build).pipe(
    Effect.andThen(stopOwner(dir, pid)),
    Effect.ensuring(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(handOverAskedOf(dir), { force: true })),
        Effect.ignore,
      ),
    ),
  );

const FOLLOW_FOR = "2 minutes";

type VerifyEventOf = typeof VerifyEvent.Type;
type Followed<E, D> = E | D | HostRefused | HostUnavailable | RpcClientError.RpcClientError;

export const followVerify: <E, R, D>(
  dir: string,
  events: Stream.Stream<VerifyEventOf, E, R>,
  declare: (client: HostClient) => Effect.Effect<unknown, D>,
) => Stream.Stream<VerifyEventOf, Followed<E, D>, R> = <E, R, D>(
  dir: string,
  events: Stream.Stream<VerifyEventOf, E, R>,
  declare: (client: HostClient) => Effect.Effect<unknown, D>,
) =>
  Stream.suspend(() => {
    let check: string | null = null;
    return events.pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event._tag === "Started") {
            check = event.check;
          }
        }),
      ),
      Stream.catchCause((cause) => {
        const taken = check;
        const returned: Stream.Stream<VerifyEventOf, Followed<E, D>> = taken === null ||
        Option.exists(Cause.findErrorOption(cause), Schema.is(HostRefused))
          ? Stream.failCause(cause)
          : Stream.unwrap(
              open(dir).pipe(
                Effect.tap(declare),
                Effect.map((client) => client.verifyFollow({ check: taken })),
              ),
            ).pipe(Stream.retry(reconnectingToHost("500 millis", FOLLOW_FOR)));
        return returned;
      }),
    );
  });

const openGroup = <Rpcs extends Rpc.Any>(
  socket: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  through: Layer.Layer<Socket.Socket, Socket.SocketError> = BunSocket.layerNet({
    path: socket,
  }),
  pingTimeout?: Duration.Input,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      RpcClient.layerProtocolSocket({ pingTimeout }).pipe(
        Layer.provide(through),
        Layer.provide(serialization),
      ),
    );
    return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
  }).pipe(Effect.mapError((cause) => unavailable(socket, String(cause))));

const open = (dir: string, pingTimeout?: Duration.Input) =>
  openGroup(socketOf(dir), AllRpcs, undefined, pingTimeout);

// WARNING: Nothing is started or stopped from here, so a remote client cannot reach a process of its own.
export const frontDoor = (socket: string) => openGroup(socket, FrontDoorRpcs);

export const peerChannel = (stateDir: string, name: string, header: RelayHeader) =>
  Effect.uninterruptibleMask((restore) =>
    restore(
      Effect.callback<NetSocket, HostUnavailable | MachineUnreachable>((resume) => {
        const path = relayOf(stateDir, name);
        const conn = createConnection(path);
        let seen = Buffer.alloc(0);
        const take = (chunk: Buffer) => {
          seen = Buffer.concat([seen, chunk]);
          const end = seen.indexOf(10);
          if (end === -1) {
            return;
          }
          conn.off("data", take);
          conn.pause();
          const line = seen.subarray(0, end).toString("utf8");
          const answer = decodeAnswer(line);
          if (
            Option.isNone(answer) ||
            (!answer.value.ok && answer.value.unreachable === undefined)
          ) {
            conn.destroy();
            const said = Option.isSome(answer) ? (answer.value.refused ?? line) : line;
            return resume(Effect.fail(unavailable(path, `the relay to ${name} refused: ${said}`)));
          }
          if (!answer.value.ok) {
            conn.destroy();
            const { unreachable, waits } = answer.value;
            return resume(
              Effect.fail(
                waits === undefined
                  ? new MachineUnreachable({
                      machine: name,
                      seen: unreachable!,
                    })
                  : new MachineUnreachable({
                      machine: name,
                      seen: unreachable!,
                      waits,
                    }),
              ),
            );
          }
          const rest = seen.subarray(end + 1);
          if (rest.length > 0) {
            conn.unshift(rest);
          }
          resume(Effect.succeed(conn));
        };
        conn.on("data", take);
        conn.once("connect", () => conn.write(`${encodeHeader(header)}\n`));
        conn.once("error", (cause) =>
          resume(
            Effect.fail(
              unavailable(path, `${name} is not paired with this Machine: ${cause.message}`),
            ),
          ),
        );
        conn.once("close", () =>
          resume(Effect.fail(unavailable(path, `the relay to ${name} hung up`))),
        );
        return Effect.sync(() => conn.destroy());
      }),
    ).pipe(Effect.tap((conn) => Effect.addFinalizer(() => Effect.sync(() => conn.destroy())))),
  );

const encodeHeader = Schemaflow(Schema.encodeResult(RelayHeaderJson), Result.getOrThrow);

export const connectPeer: (
  stateDir: string,
  name: string,
  header: RelayHeader,
  options?: { readonly build?: string; readonly pingTimeout?: Duration.Input },
) => Effect.Effect<
  HostClient,
  HostUnavailable | HostVersionMismatch | MachineUnreachable,
  Scope.Scope
> = (stateDir, name, header, options?) => {
  const build = options?.build ?? BUILD;
  let mismatch: HostVersionMismatch | undefined;
  let hereIsRelease: boolean | undefined;
  return Effect.gen(function* () {
    const conn = yield* peerChannel(stateDir, name, header);
    const socket = yield* BunSocket.fromDuplex(Effect.succeed(conn));
    const client = yield* openGroup(
      relayOf(stateDir, name),
      AllRpcs,
      Layer.succeed(Socket.Socket, socket),
      options?.pingTimeout,
    );
    const who = yield* client.identity().pipe(
      Effect.timeoutOrElse({
        duration: ASK_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new MachineUnreachable({
              machine: name,
              seen: `no answer within ${ASK_TIMEOUT}`,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        Schema.is(MachineUnreachable)(cause) ? cause : unavailable(stateDir, reason(cause)),
      ),
    );
    if (who.build !== build && header.as !== "host") {
      return yield* new HostVersionMismatch({
        development: who.development,
        dir: who.dir,
        host: who.build,
        client: build,
        pid: who.pid,
        restart:
          who.development !== undefined
            ? `${name} runs a development checkout of collie (${who.development}) and this is ${build}; nothing upgrades a development checkout`
            : `${name} runs collie ${who.build} and this is ${build}`,
      });
    }
    return client;
  }).pipe(
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        if (cause instanceof HostVersionMismatch) {
          mismatch = cause;
          hereIsRelease ??= yield* isRelease(stateDir);
        }
      }),
    ),
    // WARNING: Only a release's host upgrades the far one (levelPeer), so only then is a wait rewarded.
    retryingOnHost("200 millis", {
      while: () =>
        hereIsRelease === true &&
        mismatch !== undefined &&
        mismatch.development === undefined &&
        RELEASE_TAG.test(build) &&
        RELEASE_TAG.test(mismatch.host) &&
        newer(build, mismatch.host),
    }),
    Effect.timeoutOrElse({
      duration: REACH_TIMEOUT,
      orElse: () =>
        Effect.fail(
          mismatch ??
            new MachineUnreachable({
              machine: name,
              seen: `no answer within ${Duration.format(REACH_TIMEOUT)}`,
            }),
        ),
    }),
  );
};

const unavailable = (dir: string, reason: string) => new HostUnavailable({ dir, reason });

const isRelease = (dir: string) =>
  Effect.scoped(open(dir).pipe(Effect.flatMap((client) => client.identity()))).pipe(
    Effect.map((who) => who.development === undefined),
    Effect.orElseSucceed(() => true),
  );

export const herdOfHost = Effect.fn("Host.herdOfHost")(function* (dir: string) {
  const owner = yield* liveOwner(dir);
  if (owner === null) {
    return undefined;
  }
  const recorded = yield* (yield* FileSystem.FileSystem)
    .readFileString(recordOf(dir))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HostRecord)), Effect.option);
  return Option.isSome(recorded) && recorded.value.pid === owner.pid
    ? recorded.value.herd
    : undefined;
});

export const ownerOf: (
  dir: string,
) => Effect.Effect<LockHolder | null, never, FileSystem.FileSystem> = (dir) =>
  lockHolder(lockOf(dir));

const liveOwner = (dir: string) =>
  ownerOf(dir).pipe(
    Effect.flatMap((owner) =>
      owner === null
        ? Effect.succeed(null)
        : Effect.map(holderLives(owner), (lives) => (lives ? owner : null)),
    ),
  );

const HOST_START_TIMEOUT = "30 seconds";
export const ASK_TIMEOUT = "5 seconds";
const REACH_TIMEOUT = Duration.sum(
  Duration.fromInputUnsafe(LADDER_BOUND),
  Duration.fromInputUnsafe(ASK_TIMEOUT),
);

const recordedOwnerOf = Effect.fn("Host.recordedOwner")(function* (dir: string, owner: LockHolder) {
  const fs = yield* FileSystem.FileSystem;
  const recorded = yield* fs
    .readFileString(recordOf(dir))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HostRecord)), Effect.option);
  if (Option.isNone(recorded)) {
    return null;
  }
  const { pid, build, root, started } = recorded.value;
  const identified = started !== null && started !== undefined && started === owner.start;
  return pid === owner.pid && identified ? { build, root } : null;
});

// WARNING: A successor takes the lock before it writes its record, and may already have adopted a check.
const recordedOwnerWithin = (dir: string, owner: LockHolder) =>
  untilHost(recordedOwnerOf(dir, owner), (seen) => seen !== null, "20 millis").pipe(
    Effect.timeoutOption(ASK_TIMEOUT),
    Effect.map(Option.getOrNull),
  );

const sameInstallation = (served: string, install: string) =>
  served === install || install === `${served}/release`;

// WARNING: Asking is the whole probe: a socket that opens proves a file, and only an answer proves a host.
const ensureRunning = Effect.fn("Host.ensureRunning")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
  build: string,
) {
  const first = yield* ask(dir).pipe(Effect.result);
  if (first._tag === "Success") {
    return first.success;
  }
  const marker = restartingOf(dir);
  const fs = yield* FileSystem.FileSystem;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(HOST_START_TIMEOUT);
  // WARNING: The marker is claimed before deciding to spawn, so a restart never races a client's host.
  for (;;) {
    const started = yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.andThen(
        withLock(
          marker,
          awaitStarter(dir, marker, deadline),
          startRunning(dir, hostEnv, build).pipe(Effect.asSome),
          1,
        ),
      ),
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(unavailable(dir, String(cause))),
        SchemaError: (cause) => Effect.fail(unavailable(dir, String(cause))),
      }),
    );
    if (Option.isSome(started)) {
      return started.value;
    }
  }
});

const awaitStarter = Effect.fn("Host.awaitStarter")(function* (
  dir: string,
  marker: string,
  deadline: number,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.readFileString(marker).pipe(
    Effect.asVoid,
    Effect.catchTag("PlatformError", (cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.fail(unavailable(dir, `${marker} cannot be read: ${cause.message}`)),
    ),
  );
  const holder = yield* lockHolder(marker);
  const held = Effect.flatMap(lockHolder(marker), (now) =>
    now === null ? Effect.succeed(false) : holderLives(now),
  );
  const left = deadline - (yield* Clock.currentTimeMillis);
  // WARNING: A released marker is none, to be claimed again; only the deadline is a timeout.
  const answered =
    left > 0
      ? yield* ask(dir).pipe(
          retryingOnHost("100 millis", { while: () => held }),
          Effect.option,
          Effect.timeoutOption(Duration.millis(left)),
        )
      : Option.none();
  if (Option.isSome(answered)) {
    return answered.value;
  }
  return yield* unavailable(
    dir,
    `pid ${holder?.pid ?? "unknown"} is starting the host, and none answered within ${HOST_START_TIMEOUT}`,
  );
});

const startRunning = Effect.fn("Host.startRunning")(function* (
  dir: string,
  hostEnv: Readonly<Record<string, string>>,
  build: string,
) {
  const answered = yield* ask(dir).pipe(Effect.result);
  if (answered._tag === "Success") {
    return answered.success;
  }
  const owner = yield* liveOwner(dir);
  const silent = owner === null ? null : yield* recordedOwnerOf(dir, owner);
  if (owner !== null && silent !== null) {
    if (newer(silent.build, build)) {
      return yield* new HostVersionMismatch({
        dir,
        host: silent.build,
        client: build,
        pid: owner.pid,
        restart: newerHostSaid(dir, silent.build, build),
      });
    }
    const install = (yield* currentEnv.pipe(Effect.orDie)).pluginRoot;
    if (newer(build, silent.build) && sameInstallation(silent.root, install)) {
      // WARNING: Too slow to answer is not gone: it still hears its signal and hands its checks over.
      yield* replaceOwner(dir, owner.pid, build);
    }
  }
  const started = Effect.scoped(
    Effect.gen(function* () {
      const host = yield* spawnHost(dir, hostEnv);
      const coming = Effect.all([
        host.isRunning.pipe(Effect.orElseSucceed(() => true)),
        liveOwner(dir),
      ]).pipe(Effect.map(([running, owner]) => running || owner !== null));
      return yield* ask(dir).pipe(retryingOnHost("20 millis", { while: () => coming }));
    }),
  );
  return yield* started.pipe(
    Effect.retry({
      times: 2,
      while: () => Effect.map(liveOwner(dir), (owner) => owner === null),
    }),
    Effect.timeoutOrElse({
      duration: HOST_START_TIMEOUT,
      orElse: () => diagnose(dir),
    }),
    Effect.catch(() => diagnose(dir)),
  );
});

const ask = (dir: string) =>
  Effect.scoped(open(dir).pipe(Effect.flatMap((client) => client.identity()))).pipe(
    Effect.timeoutOrElse({
      duration: ASK_TIMEOUT,
      orElse: () => unavailable(dir, `no answer on ${socketOf(dir)} within ${ASK_TIMEOUT}`),
    }),
  );

const diagnose = Effect.fn("Host.diagnose")(function* (dir: string) {
  const owner = yield* liveOwner(dir);
  return yield* unavailable(
    dir,
    owner === null
      ? "no host started, and nothing owns the directory"
      : `pid ${owner.pid} owns the directory and is not answering on ${socketOf(dir)}`,
  );
});

const UNSUPPORTED_LOGIN_SHELLS = new Set([
  "fish",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "pwsh",
  "elvish",
  "xonsh",
  "ion",
  "nologin",
  "false",
]);

const hostLauncher = Effect.fn("Host.launcher")(function* (shell: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  if (shell !== undefined && Str.startsWith("/")(shell)) {
    const name = Option.getOrElse(Arr.last(Arr.filter(Str.split(shell, "/"), Boolean)), () => "");
    if (name.length > 0 && !UNSUPPORTED_LOGIN_SHELLS.has(name)) {
      const info = yield* fs.stat(shell).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "File" && (info.value.mode & 0o111) !== 0) {
        return { shell, flag: "-lc" as const };
      }
    }
  }
  return { shell: "/bin/sh", flag: "-c" as const };
});

// WARNING: Detached and unreferenced: the host must outlive whoever started it.
const spawnHost = Effect.fn("Host.spawn")(function* (
  named: string,
  hostEnv: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const command = yield* hostCommand;
  const env = yield* currentEnv.pipe(Effect.orDie);
  const { pluginRoot, userDir } = env;
  return yield* Effect.gen(function* () {
    yield* fs.makeDirectory(named, { recursive: true });
    // WARNING: Resolved before the host starts in it, so a relative path would name somewhere else.
    const dir = yield* fs.realPath(named);
    yield* rotateInPlace(outputOf(dir));
    // WARNING: A client started by Desktop may carry its launcher's LD_PRELOAD.
    const spawnEnv = withoutLauncher(
      withoutHerdrOne(
        withoutOwnMarks(
          {
            ...process.env,
            ...hostEnv,
            COLLIE_ROOT: pluginRoot,
            COLLIE_USER_DIR: userDir,
          },
          [named, dir],
        ),
      ),
    );
    const launcher = yield* hostLauncher(spawnEnv.SHELL);
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        launcher.shell,
        [
          launcher.flag,
          'out=$1; shift; exec "$@" >>"$out" 2>&1',
          "sh",
          outputOf(dir),
          ...command,
          "host",
          "--dir",
          dir,
        ],
        {
          cwd: dir,
          env: spawnEnv,
          extendEnv: false,
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      ),
    );
    // WARNING: Unreferenced before the caller's scope closes, or the spawner's finalizer kills the host.
    yield* Effect.asVoid(handle.unref);
    return handle;
  }).pipe(Effect.catch((cause) => unavailable(named, String(cause))));
});

const CommandJson = Schema.fromJsonString(Schema.Array(Schema.String));

export const hostCommand: Effect.Effect<ReadonlyArray<string>> = Effect.gen(function* () {
  const override = yield* Config.option(Config.String("COLLIE_HOST"));
  if (override._tag === "Some") {
    const value = override.value;
    if (!pipe(Str.trimStart(value), Str.startsWith("["))) {
      return [value];
    }
    return yield* Schema.decodeEffect(CommandJson)(value).pipe(Effect.orElseSucceed(() => [value]));
  }
  // WARNING: A compiled binary's entry lives under /$bunfs: passing that path would be read as a subcommand.
  return pipe(Bun.main, Str.startsWith("/$bunfs/"))
    ? [process.execPath]
    : [process.execPath, Bun.main];
}).pipe(Effect.orDie);
