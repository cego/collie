import * as Cause from "effect/Cause";

import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { createServer, isIP } from "node:net";
import type { Server, Socket } from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- effect/crypto has no X.509 certificate inspection.
import { X509Certificate } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import type { ServerWebSocket } from "bun";
import type { Path } from "effect";
import {
  Clock,
  Config,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Option,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  flow,
} from "effect";
import type { Scope } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Reactivity from "effect/reactivity/Reactivity";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import { FrontDoor, HostRefused } from "./board-model";
import type {
  BoardSnapshot,
  RequestConflict,
  SharedSettings,
  ShellResult,
  ShellRequest,
} from "./board-model";
import { channelInto } from "./channel";
import { openPeer, REACH_BOUND } from "./peer-transport";
import type { Way } from "./peer-transport";
import { resolvedHost, ride, SOCKET_PATH_MAX, sshConnection } from "./ssh-connection";
import type { SshMachine } from "./ssh-connection";
import { remoteCollie } from "./ssh-argv";
import { shell } from "./mr";
import {
  backoff,
  Invited,
  MachineUnreachable,
  PEER_PORT,
  PeersFile,
  RelayHeaderJson,
  Waits,
  AgentAddress,
  AgentAddressJson,
  Peer,
} from "./peers-model";
import type { HerdrMachine, PeerView } from "./peers-model";
import { reason } from "./naming";
import { sharedSettings, takeShared } from "./config";
import { byKey, latestEdits, takeFrom } from "./flock-settings";
import type { SharedDefinition } from "./definitions-model";
import { byPath, landed, sharedDefinitions, takeDefinitions } from "./shared-definitions";
import { nowIso } from "./time";
import { clearConnectionProbeCache } from "./connections";
import type { PluginEnv } from "./env";
import {
  isNewerSlackGrantRecord,
  readSlackGrantRecord,
  writeSlackGrantRecord,
} from "./slack-grant";
import type { SlackGrantRecord } from "./slack-grant";
import { RELEASE_TAG } from "./release";
import type { HostUnavailable, HostVersionMismatch } from "./host";
import type * as RpcClientError from "effect/rpc/RpcClientError";

export const relayOf = (stateDir: string, name: string) => `${stateDir}/peers/${name}.sock`;
const fileOf = (stateDir: string) => `${stateDir}/peers.json`;
export const certOf = (stateDir: string) => `${stateDir}/peer-cert.pem`;
export const keyOf = (stateDir: string) => `${stateDir}/peer-key.pem`;
const listenerCertOf = (stateDir: string) => `${stateDir}/peer-listener-cert.pem`;

export const machineName = () => hostname();

export const runShell = Effect.fn("Peers.shell")(
  function* (script: string, stdin?: string) {
    const login = yield* Config.String("SHELL").pipe(Config.withDefault("/bin/sh"));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(login, ["-lc", script], {
        stdin: stdin === undefined ? "ignore" : Stream.make(new TextEncoder().encode(stdin)),
        stdout: "pipe",
        stderr: "pipe",
        extendEnv: true,
        forceKillAfter: "1 second",
      }),
    );
    let bytes = 0;
    const text = (stream: typeof child.stdout) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runFoldEffect(
          () => "",
          (all, chunk) => {
            bytes += Buffer.byteLength(chunk);
            return bytes > 1_048_576
              ? Effect.fail(
                  new Cause.IllegalArgumentError("the shell produced more than 1 MiB of output"),
                )
              : Effect.succeed(all + chunk);
          },
        ),
      );
    const [code, stdout, stderr] = yield* Effect.all(
      [child.exitCode, text(child.stdout), text(child.stderr)],
      { concurrency: "unbounded" },
    );
    return { code: Number(code), stdout, stderr };
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
      Effect.timeoutOrElse({
        duration: "10 minutes",
        orElse: () =>
          Effect.fail(new HostRefused({ reason: "the shell did not finish within 10 minutes" })),
      }),
    ),
);

const decodePeers = Schema.decodeUnknownEffect(PeersFile);
const encodePeers = flow(Schema.encodeResult(PeersFile), Result.getOrThrow);

export const peersOf = (stateDir: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(fileOf(stateDir))),
    Effect.flatMap(decodePeers),
    Effect.orElseSucceed(() => []),
  );

const writePeers = Effect.fn("Peers.write")(function* (
  stateDir: string,
  peers: ReadonlyArray<Peer>,
) {
  const fs = yield* FileSystem.FileSystem;
  const tmp = `${fileOf(stateDir)}.${process.pid}.tmp`;
  yield* fs.writeFileString(tmp, `${encodePeers(peers)}\n`, { mode: 0o600 });
  yield* fs.chmod(tmp, 0o600);
  yield* fs.rename(tmp, fileOf(stateDir));
});

const samePeer = Schema.toEquivalence(Peer);

const port = Config.Int("COLLIE_PEER_PORT").pipe(Config.withDefault(PEER_PORT), Effect.orDie);
const bindHost = Config.String("COLLIE_PEER_HOST").pipe(
  Config.withDefault("0.0.0.0"),
  Effect.orDie,
);
const ticketLife = Config.Duration("COLLIE_PEER_TICKET_LIFE").pipe(
  Config.withDefault(Duration.seconds(10)),
  Effect.orDie,
);

// WARNING: compared without saying how much matched: the answer is only match or not.
const sameSecret = (given: string, kept: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(kept);
  if (a.length !== b.length) {
    return false;
  }
  let differ = 0;
  for (let at = 0; at < a.length; at++) {
    differ |= a[at]! ^ b[at]!;
  }
  return differ === 0;
};

const namesFor = (address: string | null) => {
  const ips = Arr.flatMap(Rec.values(networkInterfaces()).flat(), (one) =>
    one === undefined ? [] : [one.address],
  );
  const names = [hostname(), "localhost", ...(address === null ? [] : [address])];
  const ip = /^[\d.]+$|:/;
  return Arr.map([...new Set([...names, ...ips, "127.0.0.1"])], (one) =>
    ip.test(one) ? `IP:${one}` : `DNS:${one}`,
  );
};

export const certificateFor = Effect.fn("Peers.certificateFor")(function* (
  stateDir: string,
  address: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const kept = yield* fs.readFileString(certOf(stateDir)).pipe(Effect.option);
  if (Option.isSome(kept)) {
    return kept.value;
  }
  const made = yield* shell(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      keyOf(stateDir),
      "-out",
      certOf(stateDir),
      "-days",
      "3650",
      "-subj",
      "/CN=collie",
      "-addext",
      `subjectAltName=${Arr.join(namesFor(address), ",")}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    stateDir,
  );
  if (made.code !== 0) {
    return yield* new HostRefused({
      reason: `openssl could not make this Machine's certificate: ${Str.trim(made.stderr ?? "") || `exit ${made.code}`}`,
    });
  }
  yield* fs.chmod(keyOf(stateDir), 0o600);
  yield* fs.chmod(certOf(stateDir), 0o600);
  return yield* fs.readFileString(certOf(stateDir));
});

const listenerCertificateFor = Effect.fn("Peers.listenerCertificateFor")(function* (
  stateDir: string,
  address: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const current = yield* fs
    .readFileString(listenerCertOf(stateDir))
    .pipe(Effect.catch(() => fs.readFileString(certOf(stateDir))));
  const issued = new X509Certificate(current);
  if (
    address === null ||
    (isIP(address) ? issued.checkIP(address) : issued.checkHost(address)) !== undefined
  ) {
    return current;
  }
  const present = Arr.map(Str.split(issued.subjectAltName ?? "", ", "), (name) =>
    pipe(name, Str.replace("IP Address:", "IP:")),
  );
  const needed = namesFor(address);
  const csr = `${stateDir}/peer-listener.csr`;
  const extensions = `${stateDir}/peer-listener.ext`;
  const next = `${listenerCertOf(stateDir)}.next`;
  yield* fs.writeFileString(
    extensions,
    `subjectAltName=${Arr.join([...new Set([...present, ...needed])], ",")}\nbasicConstraints=critical,CA:FALSE\n`,
    { mode: 0o600 },
  );
  const commands = [
    ["req", "-new", "-key", keyOf(stateDir), "-out", csr, "-subj", "/CN=collie-listener"],
    [
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      certOf(stateDir),
      "-CAkey",
      keyOf(stateDir),
      "-set_serial",
      `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`,
      "-out",
      next,
      "-days",
      "3650",
      "-extfile",
      extensions,
    ],
  ];
  for (const args of commands) {
    const made = yield* shell("openssl", args, stateDir);
    if (made.code !== 0) {
      return yield* new HostRefused({
        reason: `openssl could not sign this Machine's listener certificate: ${Str.trim(made.stderr ?? "") || `exit ${made.code}`}`,
      });
    }
  }
  yield* fs.chmod(next, 0o600);
  yield* fs.rename(next, listenerCertOf(stateDir));
  yield* fs.remove(csr);
  yield* fs.remove(extensions);
  return yield* fs.readFileString(listenerCertOf(stateDir));
});

type PeerCallFailure = HostRefused | RequestConflict | RpcClientError.RpcClientError;
export interface PeerClient {
  readonly identity: Effect.Effect<Pick<BoardSnapshot, "build" | "development">, PeerCallFailure>;
  readonly shell: (asked: ShellRequest) => Effect.Effect<ShellResult, PeerCallFailure>;
  readonly refresh: (
    asked: Pick<ShellRequest, "request">,
  ) => Effect.Effect<boolean, PeerCallFailure>;
  readonly settings: Effect.Effect<SharedSettings, PeerCallFailure>;
  readonly setSettings: (
    asked: Pick<SharedSettings, "settings"> & Pick<ShellRequest, "request">,
  ) => Effect.Effect<SharedSettings, PeerCallFailure>;
  readonly sharedDefinitions: Effect.Effect<ReadonlyArray<SharedDefinition>, PeerCallFailure>;
  readonly setSharedDefinitions: (asked: {
    readonly definitions: ReadonlyArray<SharedDefinition>;
    readonly request: string;
  }) => Effect.Effect<ReadonlyArray<SharedDefinition>, PeerCallFailure>;
  readonly slackGrant: Effect.Effect<SlackGrantRecord | null, PeerCallFailure>;
  readonly setSlackGrant: (asked: {
    readonly record: SlackGrantRecord;
    readonly request: string;
  }) => Effect.Effect<SlackGrantRecord, PeerCallFailure>;
}

export interface Link {
  readonly reconnected: Effect.Effect<void>;
  readonly dir: string;
  readonly userDir: string;
  readonly slackEnv?: Pick<PluginEnv, "home" | "raw">;
  readonly build: string;
  readonly development?: string;
  readonly connect: (
    peer: Peer,
  ) => Effect.Effect<
    PeerClient,
    HostUnavailable | HostVersionMismatch | MachineUnreachable,
    Scope.Scope
  >;
  readonly installation: string;
  readonly stamp: string;
  readonly socket: string;
  readonly tell: (peer: Peer) => Effect.Effect<void>;
  readonly machines: Effect.Effect<ReadonlyArray<SshMachine> | null>;
  readonly linked: (peer: Peer) => Effect.Effect<void>;
}

export const levelPeer = Effect.fn("Peers.level")(function* (link: Link, peer: Peer) {
  const door = yield* link.connect(peer);
  const who = yield* door.identity;
  if (
    link.development !== undefined ||
    !RELEASE_TAG.test(link.build) ||
    who.development !== undefined ||
    !RELEASE_TAG.test(who.build) ||
    Bun.semver.order(link.build, who.build) <= 0
  ) {
    return who.development ?? who.build;
  }
  yield* Effect.logInfo(`bringing ${peer.name} from ${who.build} to ${link.build}`);
  const result = yield* door.shell({
    script: Result.getOrThrow(
      CommandLine.join(["collie", "--json", "upgrade", "--to", link.build]),
    ),
    request: `level:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
  });
  if (result.code !== 0) {
    return yield* new HostRefused({
      reason: `upgrade to ${link.build} failed: ${Str.trim(result.stderr) || Str.trim(result.stdout) || `exit ${result.code}`}`,
    });
  }
  yield* door.refresh({
    request: `refresh:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const after = yield* link.connect(peer);
      const now = yield* after.identity;
      if (now.build !== link.build) {
        return yield* new HostRefused({
          reason: `${peer.name} still runs ${now.build} after upgrading to ${link.build}`,
        });
      }
      return now.build;
    }),
  ).pipe(
    Effect.retry({ schedule: Schedule.spaced("500 millis") }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new HostRefused({
            reason: `${peer.name} did not replace its host after upgrading to ${link.build}`,
          }),
        ),
    }),
  );
}, Effect.scoped);

// WARNING: a backstop for an edit nothing told the host of.
const USER_DIR_BACKSTOP = "5 minutes";

export interface Peers {
  readonly invite: (asker: {
    readonly installation: string;
    readonly name: string;
    readonly address: string | null;
  }) => Effect.Effect<Invited, HostRefused>;
  readonly add: (peer: Peer) => Effect.Effect<void, HostRefused>;
  readonly forget: (installation: string) => Effect.Effect<void>;
  readonly unpair: (name: string) => Effect.Effect<void>;
  readonly list: Effect.Effect<ReadonlyArray<PeerView>>;
  readonly wake: (name: string) => Effect.Effect<void>;
  readonly live: (installation: string) => Effect.Effect<boolean>;
  readonly liveInstallations: Effect.Effect<ReadonlyArray<string>>;
  readonly pushSlackGrant: (
    record: SlackGrantRecord,
    excludeInstallation?: string,
  ) => Effect.Effect<void>;
  readonly querySlackGrants: Effect.Effect<ReadonlyArray<SlackGrantRecord>>;
  readonly userDirMoved: Effect.Effect<void>;
}

export const RelayAnswer = Schema.Struct({
  ok: Schema.Boolean,
  refused: Schema.optionalKey(Schema.String),
  unreachable: Schema.optionalKey(Schema.String),
  waits: Schema.optionalKey(Waits),
});
export type RelayAnswer = typeof RelayAnswer.Type;
const encodeAnswer = flow(
  Schema.encodeResult(Schema.fromJsonString(RelayAnswer)),
  Result.getOrThrow,
);
export const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(RelayAnswer));

const firstLine = (conn: Socket, then: (line: string, rest: Buffer) => void) => {
  let seen = Buffer.alloc(0);
  const take = (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const end = seen.indexOf(10);
    if (end === -1) {
      if (seen.length > 64 * 1024) {
        conn.destroy();
      }
      return;
    }
    conn.off("data", take);
    conn.pause();
    then(seen.subarray(0, end).toString("utf8"), seen.subarray(end + 1));
  };
  conn.on("data", take);
};

const BEAT = "15 seconds";
const SILENCE_MS = 15_000;

const ControlMessage = Schema.Union([
  Schema.Struct({
    dial: Schema.String,
    as: FrontDoor,
    client: Schema.String,
    sender: Schema.optionalKey(AgentAddress),
  }),
  Schema.Struct({ beat: Schema.Literal(true) }),
]);
const ControlJson = Schema.fromJsonString(ControlMessage);
const encodeControl = flow(Schema.encodeResult(ControlJson), Result.getOrThrow);
const decodeControl = Schema.decodeUnknownOption(ControlJson);
const BEAT_MESSAGE = encodeControl({ beat: true });

interface Far {
  readonly send: (chunk: Uint8Array) => void;
  readonly close: () => void;
  readonly listen: (deliver: (chunk: Uint8Array) => void, done: () => void) => void;
}

const held = () => {
  const queued: Array<Uint8Array> = [];
  let deliver: (chunk: Uint8Array) => void = (chunk) => void queued.push(chunk);
  let done = () => {};
  let gone = false;
  return {
    arrived: (chunk: Uint8Array) => deliver(chunk),
    hungUp: () => {
      gone = true;
      done();
    },
    listen: (to: (chunk: Uint8Array) => void, then: () => void) => {
      for (const chunk of queued.splice(0)) {
        to(chunk);
      }
      deliver = to;
      done = then;
      if (gone) {
        then();
      }
    },
  };
};

interface Accepted {
  readonly peer: Peer;
  readonly opened: (ws: ServerWebSocket<Accepted>) => void;
  readonly arrived: (chunk: Uint8Array) => void;
  readonly hungUp: (ws: ServerWebSocket<Accepted>) => void;
}

interface Ticket {
  readonly installation: string;
  readonly at: number;
  readonly arrive: (far: Far) => void;
}

type Standing = Pick<
  PeerView,
  "state" | "since" | "failure" | "transport" | "direct" | "ssh" | "waits"
>;
const NO_WAY = { transport: null, direct: null, ssh: null, waits: null } as const;

export const startPeers = Effect.fn("Peers.start")(function* (link: Link) {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const runInHost = yield* FiberSet.makeRuntime();
  const clock = yield* Clock.Clock;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ChildProcessSpawner.ChildProcessSpawner
    | Reactivity.Reactivity
  >();
  // WARNING: port 0 is chosen once and kept, so every later opening binds the same port.
  const keptPort = `${link.dir}/peer-port`;
  let listenPort = yield* port;
  if (listenPort === 0) {
    listenPort = Number(yield* fs.readFileString(keptPort).pipe(Effect.orElseSucceed(() => "0")));
  }
  const listenHost = yield* bindHost;
  const ticketLifeMs = Duration.toMillis(yield* ticketLife);
  const startedAt = DateTime.formatIso(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));
  let peers = [...(yield* peersOf(link.dir))];
  const relays = new Map<string, Server>();
  const diallers = new Map<string, Fiber.Fiber<never>>();
  const controls = new Map<string, ServerWebSocket<Accepted>>();
  const tickets = new Map<string, Ticket>();
  const standings = new Map<string, Standing>();
  const wakers = new Map<string, Deferred.Deferred<void>>();
  const builds = new Map<string, string>();
  const syncing = yield* Semaphore.make(1);
  const pairing = yield* Semaphore.make(1);
  const connections = new Map<Socket, string>();
  let listener: ReturnType<typeof Bun.serve> | null = null;
  let listening: string | null = null;
  let served: string | null = null;

  const stand = (installation: string, standing: Standing) =>
    void standings.set(installation, standing);

  const syncSettings = (peer: Peer) =>
    syncing
      .withPermits(1)(
        Effect.scoped(
          Effect.gen(function* () {
            const door = yield* link.connect(peer);
            const mine = yield* sharedSettings(link.userDir);
            const theirs = yield* door.settings;
            const settings = Rec.fromEntries(
              Arr.map(
                Arr.filter(mine.settings, (one) => one.key !== "gitlab_host"),
                ({ key, value, at }) =>
                  [key, { value, at, from: machineName(), differed: false }] as const,
              ),
            );
            const merged = takeFrom({ settings, synced: [] }, peer.name, theirs.settings);
            const shared = Arr.map(
              Rec.toEntries(merged.flock.settings),
              ([key, { value, at }]) => ({
                key,
                value,
                at,
              }),
            );
            const { take } = latestEdits(mine.settings, shared, byKey);
            if (take.length > 0) {
              yield* takeShared(link.userDir, take, peer.name, yield* nowIso);
            }
            if (merged.give.length > 0) {
              yield* door.setSettings({
                settings: merged.give,
                request: `sync:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
              });
            }
          }),
        ),
      )
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning(`settings not synced with ${peer.name}: ${reason(cause)}`),
        ),
        Effect.provideContext(services),
      );

  const holds = new Map<string, Map<string, string>>();
  const unsynced = (peer: Peer, held: ReadonlyArray<SharedDefinition>) =>
    Arr.some(held, (one) => holds.get(peer.installation)?.get(one.path) !== one.at);

  const syncDefinitions = (peer: Peer) =>
    syncing
      .withPermits(1)(
        Effect.scoped(
          Effect.gen(function* () {
            const door = yield* link.connect(peer);
            const mine = yield* sharedDefinitions(link.userDir, yield* nowIso);
            const { take, give } = latestEdits(mine, yield* door.sharedDefinitions, byPath);
            const held =
              take.length > 0
                ? yield* takeDefinitions(link.userDir, take, peer.name, yield* nowIso)
                : mine;
            if (give.length > 0) {
              yield* door.setSharedDefinitions({
                definitions: give,
                request: `sync:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
              });
            }
            const known = holds.get(peer.installation) ?? new Map<string, string>();
            for (const one of landed([...mine, ...take], held)) {
              known.set(one.path, one.at);
            }
            holds.set(peer.installation, known);
          }),
        ),
      )
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning(`definitions not synced with ${peer.name}: ${reason(cause)}`),
        ),
        Effect.provideContext(services),
      );

  const pushSlackGrant = (record: SlackGrantRecord, excludeInstallation?: string) =>
    Effect.forEach(
      Arr.filter(
        peers,
        (peer) =>
          standings.get(peer.installation)?.state === "live" &&
          peer.installation !== excludeInstallation,
      ),
      (peer) =>
        Effect.scoped(
          Effect.gen(function* () {
            const door = yield* link.connect(peer);
            yield* door.setSlackGrant({
              record,
              request: `push-slack:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
            });
          }),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(`Slack grant not pushed to ${peer.name}: ${reason(cause)}`),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.provideContext(services));

  const syncSlackGrant = (peer: Peer) =>
    link.slackEnv === undefined
      ? Effect.void
      : syncing
          .withPermits(1)(
            Effect.scoped(
              Effect.gen(function* () {
                const slackEnv = link.slackEnv!;
                const door = yield* link.connect(peer);
                const mine = yield* readSlackGrantRecord(slackEnv).pipe(
                  Effect.orElseSucceed(() => null),
                );
                const theirs = yield* door.slackGrant;
                if (theirs !== null && isNewerSlackGrantRecord(theirs, mine)) {
                  const written = yield* writeSlackGrantRecord(slackEnv, theirs).pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  if (written?.applied) {
                    clearConnectionProbeCache();
                    yield* pushSlackGrant(written.record, peer.installation);
                  }
                } else if (mine !== null && isNewerSlackGrantRecord(mine, theirs)) {
                  yield* door.setSlackGrant({
                    record: mine,
                    request: `sync-slack:${link.installation}:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`,
                  });
                }
              }),
            ),
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(`Slack grant not synced with ${peer.name}: ${reason(cause)}`),
            ),
            Effect.provideContext(services),
          );

  const querySlackGrants = Effect.suspend(() =>
    Effect.forEach(
      Arr.filter(peers, (peer) => standings.get(peer.installation)?.state === "live"),
      (peer) =>
        Effect.scoped(link.connect(peer).pipe(Effect.flatMap((door) => door.slackGrant))).pipe(
          Effect.orElseSucceed(() => null),
        ),
      { concurrency: "unbounded" },
    ),
  ).pipe(
    Effect.map((records) =>
      Arr.filter(records, (record): record is SlackGrantRecord => record !== null),
    ),
    Effect.provideContext(services),
  );

  const level = (peer: Peer) =>
    levelPeer(link, peer).pipe(
      Effect.tap((build) => Effect.sync(() => builds.set(peer.installation, build))),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const failure = Schema.is(HostRefused)(cause) ? cause.reason : reason(cause);
          const standing = standings.get(peer.installation);
          if (standing !== undefined) {
            stand(peer.installation, { ...standing, failure });
          }
          yield* Effect.logWarning(`could not level ${peer.name}: ${failure}`);
        }),
      ),
      Effect.provideContext(services),
    );

  const runFork = Effect.runForkWith(services);
  const onLink = (peer: Peer) =>
    void runFork(
      Effect.forkIn(
        link.reconnected.pipe(
          Effect.andThen(() =>
            Arr.some(peers, (one) => one.installation === peer.installation)
              ? link
                  .linked(peer)
                  .pipe(
                    Effect.andThen(level(peer)),
                    Effect.andThen(syncSettings(peer)),
                    Effect.andThen(syncDefinitions(peer)),
                    Effect.andThen(syncSlackGrant(peer)),
                  )
              : Effect.void,
          ),
        ),
        scope,
      ),
    );

  const keep = (next: ReadonlyArray<Peer>) =>
    Effect.gen(function* () {
      const previous = peers;
      yield* writePeers(link.dir, next);
      peers = [...next];
      for (const prior of previous) {
        if (!Arr.some(peers, (peer) => samePeer(peer, prior))) {
          yield* drop(prior.installation);
        }
      }
      yield* settle;
    }).pipe(
      Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
      Effect.provideContext(services),
    );

  const forget = (installation: string) =>
    Effect.suspend(() =>
      keep(Arr.filter(peers, (peer) => peer.installation !== installation)),
    ).pipe(pairing.withPermits(1), Effect.ignore({ log: "Unhandled" }));
  const validateName = (name: string) =>
    Effect.gen(function* () {
      const path = relayOf(link.dir, name);
      if (Buffer.byteLength(path) > SOCKET_PATH_MAX) {
        return yield* new HostRefused({
          reason: `${path} is longer than the ${SOCKET_PATH_MAX} bytes a unix socket path may be`,
        });
      }
      if (/[/\\]/.test(name) || name === "" || pipe(name, Str.startsWith("."))) {
        return yield* new HostRefused({ reason: `"${name}" cannot name a relay socket` });
      }
    });

  const connectionOf = (peer: Peer) =>
    Effect.gen(function* () {
      const machine = Option.getOrUndefined(
        Option.map(Option.fromNullishOr(yield* link.machines), (present_) =>
          Option.getOrUndefined(Arr.findFirst(present_, (one) => one.label === peer.name)),
        ),
      );
      if (machine === undefined) {
        return null;
      }
      return yield* sshConnection(link.dir, machine).pipe(
        Effect.tapError((refused) => Effect.logWarning(refused.reason)),
        Effect.orElseSucceed(() => null),
      );
    }).pipe(Effect.provideContext(services));

  const wayOf = (peer: Peer) => {
    const standing = standings.get(peer.installation);
    return standing?.state === "live" ? (standing.transport ?? undefined) : undefined;
  };

  const dialOut = (peer: Peer, as: FrontDoor, client: string, sender?: AgentAddress) =>
    openPeer(
      peer,
      () =>
        `/channel?as=${encodeURIComponent(as)}&client=${encodeURIComponent(client)}${sender === undefined ? "" : `&sender=${encodeURIComponent(flow(Schema.encodeResult(AgentAddressJson), Result.getOrThrow)(sender))}`}`,
      connectionOf(peer),
      wayOf(peer),
    );

  const dialBack = (peer: Peer, as: FrontDoor, client: string, sender?: AgentAddress) =>
    Effect.gen(function* () {
      const control = controls.get(peer.installation);
      if (control === undefined) {
        return yield* new MachineUnreachable({
          machine: peer.name,
          seen: "no control link from it",
        });
      }
      const now = clock.currentTimeMillisUnsafe();
      for (const [id, ticket] of tickets) {
        if (now - ticket.at > ticketLifeMs) {
          tickets.delete(id);
        }
      }
      const id = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
      let waiting = true;
      const far = yield* Effect.callback<Far>((resume) => {
        tickets.set(id, {
          installation: peer.installation,
          at: now,
          arrive: (far) => (waiting ? resume(Effect.succeed(far)) : far.close()),
        });
        control.send(
          encodeControl(
            sender === undefined ? { dial: id, as, client } : { dial: id, as, client, sender },
          ),
        );
      }).pipe(Effect.timeoutOption(REACH_BOUND));
      waiting = false;
      if (Option.isSome(far)) {
        return far.value;
      }
      return yield* new MachineUnreachable({
        machine: peer.name,
        seen: `no dial-back within ${REACH_BOUND}`,
      });
    });

  const relayed = (peer: Peer, conn: Socket, line: string, rest: Uint8Array) =>
    Effect.gen(function* () {
      const answer = (said: RelayAnswer) => `${encodeAnswer(said)}\n`;
      const header = Schema.decodeOption(RelayHeaderJson)(line);
      if (Option.isNone(header)) {
        return conn.end(answer({ ok: false, refused: `"${line}" is not a relay header` }));
      }
      const { as, client } = header.value;
      if (as === "host" && header.value.stamp !== link.stamp) {
        return conn.end(answer({ ok: false, refused: "only this Machine's host speaks as host" }));
      }
      const reach = peer.dials === "out" ? dialOut : dialBack;
      const far = yield* reach(peer, as, client, header.value.sender).pipe(Effect.result);
      if (far._tag === "Failure") {
        const { seen, waits } = far.failure;
        return conn.end(
          answer(
            waits === undefined
              ? { ok: false, unreachable: seen }
              : { ok: false, unreachable: seen, waits },
          ),
        );
      }
      const ws = far.success;
      conn.write(answer({ ok: true }));
      if (rest.length > 0) {
        ws.send(rest);
      }
      ws.listen(
        (chunk) => void conn.write(chunk),
        () => conn.end(),
      );
      conn.on("data", (chunk: Buffer) => ws.send(new Uint8Array(chunk)));
      conn.on("close", () => ws.close());
      conn.on("error", () => ws.close());
      conn.resume();
      yield* Effect.callback<void>((resume) => {
        if (conn.destroyed) {
          resume(Effect.void);
        } else {
          conn.once("close", () => resume(Effect.void));
        }
      });
    }).pipe(Effect.scoped);

  const intoHost = (peer: Peer, as: FrontDoor, client: string, far: Far, sender?: AgentAddress) =>
    channelInto(
      link.socket,
      {
        frontDoor: as,
        from: { machine: { installation: peer.installation, name: peer.name }, client, ...sender },
        stamp: link.stamp,
      },
      {
        write: far.send,
        end: (done) => {
          far.close();
          done();
        },
        read: far.listen,
      },
    );

  const dialledBack = (
    peer: Peer,
    dial: string,
    as: FrontDoor,
    client: string,
    sender?: AgentAddress,
  ) =>
    openPeer(
      peer,
      () => `/reverse?ticket=${encodeURIComponent(dial)}`,
      connectionOf(peer),
      wayOf(peer),
    ).pipe(
      Effect.flatMap((far) =>
        intoHost(peer, as, client, far, sender).pipe(Effect.catch(() => Effect.sync(far.close))),
      ),
      Effect.ignore({ log: "Warn", message: `dial-back to ${peer.name} failed` }),
      Effect.scoped,
    );

  const controlLink = (peer: Peer) =>
    Effect.gen(function* () {
      const opened = yield* openPeer(
        peer,
        (way, direct) =>
          `/control?transport=${way}${direct === null ? "" : `&direct=${encodeURIComponent(direct)}`}`,
        connectionOf(peer),
      ).pipe(Effect.result);
      if (opened._tag === "Failure") {
        const { seen, direct, ssh, waits } = opened.failure;
        return {
          up: false,
          ended: {
            failure: seen,
            transport: null,
            direct: direct ?? null,
            ssh: ssh ?? null,
            waits: waits ?? null,
          },
        };
      }
      const ws = opened.success;
      const ended = yield* Deferred.make<string>();
      let heard = clock.currentTimeMillisUnsafe();
      stand(peer.installation, {
        state: "live",
        since: null,
        failure: null,
        ...NO_WAY,
        transport: ws.way,
        direct: ws.direct,
      });
      onLink(peer);
      ws.listen(
        (data) => {
          heard = clock.currentTimeMillisUnsafe();
          const said = decodeControl(new TextDecoder().decode(data));
          if (Option.isSome(said) && "dial" in said.value) {
            void runInHost(
              dialledBack(
                peer,
                said.value.dial,
                said.value.as,
                said.value.client,
                said.value.sender,
              ),
            );
          }
        },
        (reason) => Deferred.doneUnsafe(ended, Exit.succeed(reason || "the control link closed")),
      );
      const silent = Effect.sleep("5 seconds").pipe(
        Effect.andThen(Effect.sync(() => clock.currentTimeMillisUnsafe() - heard > SILENCE_MS)),
        Effect.repeat({ until: (quiet) => quiet }),
        Effect.as(`heard nothing for ${SILENCE_MS / 1000} seconds`),
      );
      const failure = yield* Effect.raceFirst(Deferred.await(ended), silent);
      return { up: true, ended: { failure, ...NO_WAY } };
    }).pipe(Effect.scoped);

  const dialling = (peer: Peer) =>
    Effect.gen(function* () {
      let failures = 0;
      stand(peer.installation, { state: "connecting", since: null, failure: null, ...NO_WAY });
      while (true) {
        const woken = yield* Deferred.make<void>();
        wakers.set(peer.installation, woken);
        const { up, ended } = yield* controlLink(peer);
        if (up) {
          failures = 0;
        }
        stand(peer.installation, { state: "connecting", since: null, ...ended });
        yield* Effect.raceFirst(Effect.sleep(backoff(failures)), Deferred.await(woken));
        failures++;
      }
    });

  const relayTo = (peer: Peer) => (conn: Socket) =>
    firstLine(conn, (line, rest) => void runInHost(relayed(peer, conn, line, rest)));

  const openRelay = (peer: Peer) =>
    Effect.gen(function* () {
      const path = relayOf(link.dir, peer.name);
      yield* fs.makeDirectory(`${link.dir}/peers`, { recursive: true });
      yield* fs.remove(path, { force: true });
      const server = createServer(relayTo(peer));
      server.on("connection", (conn) => {
        connections.set(conn, peer.installation);
        conn.once("close", () => connections.delete(conn));
      });
      yield* Effect.callback<void>((resume) => {
        server.once("error", () => resume(Effect.void));
        server.listen(path, () => resume(Effect.void));
      });
      relays.set(peer.installation, server);
    }).pipe(Effect.orDie);

  const drop = (installation: string) =>
    Effect.gen(function* () {
      for (const [conn, owner] of connections) {
        if (owner === installation) {
          conn.destroy();
        }
      }
      const relay = relays.get(installation);
      relays.delete(installation);
      if (relay !== undefined) {
        yield* Effect.callback<void>((resume) => {
          relay.close(() => resume(Effect.void));
        });
      }
      const dialler = diallers.get(installation);
      diallers.delete(installation);
      if (dialler !== undefined) {
        yield* Fiber.interrupt(dialler);
      }
      controls.get(installation)?.close();
      controls.delete(installation);
      standings.delete(installation);
      builds.delete(installation);
    });

  const bearerOf = (request: Request) => {
    const given = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (given === undefined) {
      return undefined;
    }
    return Option.getOrUndefined(
      Arr.findFirst(peers, (peer) => peer.dials === "in" && sameSecret(given, peer.secret)),
    );
  };

  const channelFrom: (
    peer: Peer,
    as: FrontDoor,
    client: string,
    sender?: AgentAddress,
  ) => Accepted = (peer, as, client, sender?) => {
    const inbox = held();
    return {
      peer,
      opened: (ws) =>
        void runInHost(
          intoHost(
            peer,
            as,
            client,
            {
              send: (chunk) => void ws.sendBinary(chunk),
              close: () => ws.close(),
              listen: inbox.listen,
            },
            sender,
          ).pipe(Effect.catch((refused) => Effect.sync(() => ws.close(1011, refused.reason)))),
        ),
      arrived: inbox.arrived,
      hungUp: inbox.hungUp,
    };
  };

  // WARNING: the newest control link an installation opens is the one kept.
  const controlFrom: (peer: Peer, transport: Way, direct: string | null) => Accepted = (
    peer,
    transport,
    direct,
  ) => ({
    peer,
    opened: (ws) => {
      const older = controls.get(peer.installation);
      controls.set(peer.installation, ws);
      older?.close();
      stand(peer.installation, {
        state: "live",
        since: null,
        failure: null,
        ...NO_WAY,
        transport,
        direct: transport === "ssh" ? direct : null,
      });
      onLink(peer);
    },
    arrived: () => {},
    hungUp: (ws) => {
      if (controls.get(peer.installation) !== ws) {
        return;
      }
      controls.delete(peer.installation);
      stand(peer.installation, {
        state: "away",
        since: DateTime.formatIso(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())),
        failure: "its control link closed",
        ...NO_WAY,
      });
    },
  });

  const reverseFrom: (peer: Peer, ticket: Ticket) => Accepted = (peer, ticket) => {
    const inbox = held();
    return {
      peer,
      opened: (ws) =>
        ticket.arrive({
          send: (chunk) => void ws.sendBinary(chunk),
          close: () => ws.close(),
          listen: inbox.listen,
        }),
      arrived: inbox.arrived,
      hungUp: inbox.hungUp,
    };
  };

  const accept = (request: Request) => {
    const url = new URL(request.url);
    const peer = bearerOf(request);
    if (peer === undefined) {
      return new Response("not paired", { status: 401 });
    }
    switch (url.pathname) {
      case "/channel": {
        const as = url.searchParams.get("as") ?? "";
        if (!Schema.is(FrontDoor)(as)) {
          return new Response(`"${as}" is not a front door`, { status: 400 });
        }
        const encoded = url.searchParams.get("sender");
        const sender =
          encoded === null ? undefined : Schema.decodeOption(AgentAddressJson)(encoded);
        if (sender !== undefined && Option.isNone(sender)) {
          return new Response("invalid agent address", { status: 400 });
        }
        return channelFrom(
          peer,
          as,
          url.searchParams.get("client") ?? peer.name,
          sender === undefined ? undefined : sender.value,
        );
      }
      case "/control":
        return controlFrom(
          peer,
          url.searchParams.get("transport") === "ssh" ? "ssh" : "direct",
          url.searchParams.get("direct"),
        );
      case "/reverse": {
        const id = url.searchParams.get("ticket") ?? "";
        const ticket = tickets.get(id);
        if (ticket === undefined) {
          return new Response("no such ticket", { status: 403 });
        }
        if (clock.currentTimeMillisUnsafe() - ticket.at > ticketLifeMs) {
          tickets.delete(id);
          return new Response("the ticket has expired", { status: 403 });
        }
        if (ticket.installation !== peer.installation) {
          return new Response("the ticket was minted for another Machine", { status: 403 });
        }
        tickets.delete(id);
        return reverseFrom(peer, ticket);
      }
      default:
        return new Response("not found", { status: 404 });
    }
  };

  const startListener = Effect.gen(function* () {
    const cert = yield* fs
      .readFileString(listenerCertOf(link.dir))
      .pipe(Effect.catch(() => fs.readFileString(certOf(link.dir))));
    const key = yield* fs.readFileString(keyOf(link.dir));
    served = cert;
    return yield* Effect.try({
      try: () =>
        Bun.serve<Accepted>({
          hostname: listenHost,
          port: listenPort,
          tls: { cert, key },
          fetch: (request, server) => {
            const accepted = accept(request);
            if (accepted instanceof Response) {
              return accepted;
            }
            return server.upgrade(request, { data: accepted })
              ? undefined
              : new Response("", { status: 400 });
          },
          websocket: {
            open: (ws) => ws.data.opened(ws),
            message: (ws, message) =>
              ws.data.arrived(Buffer.isBuffer(message) ? message : Buffer.from(message)),
            close: (ws) => ws.data.hungUp(ws),
          },
        }),
      catch: (cause) => new HostRefused({ reason: reason(cause) }),
    });
  });

  const settle: Effect.Effect<void> = Effect.gen(function* () {
    for (const installation of new Set([...relays.keys(), ...diallers.keys()])) {
      if (!Arr.some(peers, (peer) => peer.installation === installation)) {
        yield* drop(installation);
      }
    }
    for (const peer of peers) {
      if (!relays.has(peer.installation)) {
        yield* openRelay(peer);
      }
      if (peer.dials === "out" && !diallers.has(peer.installation)) {
        diallers.set(peer.installation, yield* Effect.forkIn(dialling(peer), scope));
      }
      if (peer.dials === "in" && !standings.has(peer.installation)) {
        stand(peer.installation, {
          state: "away",
          since: startedAt,
          failure: "no control link from it yet",
          ...NO_WAY,
        });
      }
    }
    const wanted = Arr.some(peers, (peer) => peer.dials === "in");
    if (wanted && listener === null) {
      const started = yield* startListener.pipe(Effect.result);
      if (started._tag === "Success") {
        listener = started.success;
        if (listenPort === 0 && listener.port !== undefined) {
          listenPort = listener.port;
          yield* fs.writeFileString(keptPort, String(listenPort)).pipe(Effect.ignore);
        }
        listening = null;
      } else {
        listening = `could not listen on port ${listenPort}: ${reason(started.failure)}`;
        yield* Effect.logWarning(listening);
      }
    }
    if (!wanted && listener !== null) {
      void listener.stop(true);
      listener = null;
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      void listener?.stop(true);
      for (const conn of connections.keys()) {
        conn.destroy();
      }
      for (const server of relays.values()) {
        server.close();
      }
    }),
  );
  yield* Effect.forkIn(
    Effect.sync(() => {
      for (const control of controls.values()) {
        control.send(BEAT_MESSAGE);
      }
    }).pipe(Effect.repeat(Schedule.spaced(BEAT))),
    scope,
  );
  yield* pairing.withPermits(1)(settle);
  yield* fs.makeDirectory(link.userDir, { recursive: true });
  const definitionKinds = ["workflows", "personas"];
  const syncHeldDefinitions = Effect.gen(function* () {
    const live = Arr.filter(peers, (peer) => standings.get(peer.installation)?.state === "live");
    if (live.length === 0) {
      return;
    }
    const held = yield* sharedDefinitions(link.userDir, yield* nowIso);
    yield* Effect.forEach(
      Arr.filter(live, (peer) => unsynced(peer, held)),
      syncDefinitions,
      { discard: true },
    );
  });
  // WARNING: nothing watches the user directory; the backstop poll catches an edit the host was not told of.
  const userDirMoved = Effect.gen(function* () {
    for (const kind of definitionKinds) {
      if (!(yield* fs.exists(`${link.userDir}/${kind}`))) {
        yield* fs.makeDirectory(`${link.userDir}/${kind}`, { recursive: true });
      }
    }
    yield* Effect.forEach(
      Arr.filter(peers, (peer) => standings.get(peer.installation)?.state === "live"),
      syncSettings,
      { discard: true },
    );
    yield* syncHeldDefinitions;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not offer shared settings and definitions", cause),
    ),
    Effect.provideContext(services),
  );
  yield* Effect.forkIn(userDirMoved.pipe(Effect.repeat(Schedule.spaced(USER_DIR_BACKSTOP))), scope);

  const peersModule: Peers = {
    userDirMoved,
    invite: (asker) =>
      Effect.gen(function* () {
        yield* validateName(asker.name);
        const previous = Option.getOrUndefined(
          Arr.findFirst(peers, (peer) => peer.installation === asker.installation),
        );
        const certificate = yield* certificateFor(link.dir, asker.address).pipe(
          Effect.mapError((cause) =>
            Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
          ),
        );
        if (previous?.dials === "out") {
          return {
            installation: link.installation,
            port: listenPort,
            certificate,
            secret: previous.secret,
            dials: "in",
          } satisfies Invited;
        }
        const serving = yield* listenerCertificateFor(link.dir, asker.address).pipe(
          Effect.mapError((cause) =>
            Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
          ),
        );
        if (listener !== null && served !== serving) {
          void listener.stop(true);
          listener = null;
        }
        const secret =
          (previous?.dials === "in" ? previous.secret : undefined) ??
          Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
        const incoming: Peer = {
          installation: asker.installation,
          name: asker.name,
          dials: "in",
          secret,
        };
        yield* keep([
          ...Arr.filter(peers, (peer) => peer.installation !== asker.installation),
          incoming,
        ]);
        if (listener === null && incoming.dials === "in") {
          return yield* new HostRefused({ reason: listening ?? "the listener did not start" });
        }
        return { installation: link.installation, port: listenPort, certificate, secret };
      }).pipe(pairing.withPermits(1), Effect.provideContext(services)),
    add: (peer) =>
      Effect.gen(function* () {
        yield* validateName(peer.name);
        const previous = Option.getOrUndefined(
          Arr.findFirst(peers, (one) => one.installation === peer.installation),
        );
        // WARNING: simultaneous opposite invitations agree that the higher installation dials.
        const paired =
          peer.dials === "out" &&
          previous?.dials === "in" &&
          (link.installation < peer.installation ||
            controls.has(peer.installation) ||
            standings.get(peer.installation)?.state === "live")
            ? { ...previous, name: peer.name }
            : peer;
        yield* keep([
          ...Arr.filter(
            peers,
            (one) => one.installation !== peer.installation && one.name !== peer.name,
          ),
          paired,
        ]);
      }).pipe(pairing.withPermits(1)),
    forget,
    live: (installation) => Effect.sync(() => standings.get(installation)?.state === "live"),
    liveInstallations: Effect.sync(() =>
      Arr.map(
        Arr.filter(peers, (peer) => standings.get(peer.installation)?.state === "live"),
        (peer) => peer.installation,
      ),
    ),
    pushSlackGrant,
    querySlackGrants,
    list: pairing
      .withPermits(1)(settle)
      .pipe(
        Effect.andThen(() =>
          Effect.forEach(peers, (peer) =>
            Effect.gen(function* () {
              const standing = standings.get(peer.installation) ?? {
                state: "connecting",
                since: null,
                failure: null,
                ...NO_WAY,
              };
              const connection = peer.dials === "out" ? yield* connectionOf(peer) : undefined;
              const returned: PeerView = {
                installation: peer.installation,
                name: peer.name,
                dials: peer.dials,
                url: peer.url ?? null,
                build: builds.get(peer.installation) ?? null,
                ...standing,
                failure: peer.dials === "in" && listening !== null ? listening : standing.failure,
                connection:
                  connection === undefined
                    ? null
                    : connection !== null && (yield* connection.check),
              };
              return returned;
            }),
          ),
        ),
      ),
    unpair: (name) =>
      Effect.gen(function* () {
        for (const peer of Arr.filter(peers, (one) => one.name === name)) {
          const connection = peer.dials === "out" ? yield* connectionOf(peer) : null;
          yield* link.tell(peer);
          yield* forget(peer.installation);
          if (connection !== null) {
            yield* connection.exit;
          }
        }
      }),
    wake: (name) =>
      Effect.sync(() => {
        const peer = Option.getOrUndefined(
          Arr.findFirst(peers, (one) => one.name === name && one.dials === "out"),
        );
        const waker =
          peer === undefined || standings.get(peer.installation)?.state === "live"
            ? undefined
            : wakers.get(peer.installation);
        if (waker !== undefined) {
          Deferred.doneUnsafe(waker, Exit.void);
        }
      }),
  };
  return peersModule;
});

const decodeInvited = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(true), data: Invited })),
);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
);

// WARNING: a dropped connection is a failure, never a login, so only a front door that can show the login calls this.
export const pairWith = Effect.fn("Peers.pairWith")(
  function* (
    machine: HerdrMachine,
    asker: {
      readonly installation: string;
      readonly name: string;
      readonly control: string;
    },
  ) {
    const address =
      (yield* resolvedHost(machine.target)) ?? pipe(machine.target, Str.replace(/^.*@/, ""));
    const { stdout: said, said: ssh } = yield* ride(
      asker.control,
      machine.target,
      remoteCollie([
        "--json",
        "machine",
        "invite",
        "--for",
        asker.installation,
        "--name",
        asker.name,
        "--address",
        address,
      ]),
    );
    const last = Str.split(Str.trim(said), "\n").at(-1) ?? "";
    const invited = decodeInvited(last);
    if (Option.isNone(invited)) {
      return yield* new HostRefused({
        reason: `${machine.label} did not pair: ${Option.match(decodeRefusal(last), {
          onNone: () =>
            last !== ""
              ? last
              : ssh === ""
                ? "its collie answered nothing over ssh"
                : `ssh said: ${ssh}`,
          onSome: (refused) => refused.error.message,
        })}`,
      });
    }
    const { installation, port: at, certificate, secret, dials } = invited.value.data;
    const host = pipe(address, Str.includes(":")) ? `[${address}]` : address;
    const peer: Peer = {
      installation,
      name: machine.label,
      dials: dials ?? "out",
      url: `wss://${host}:${at}`,
      certificate,
      secret,
    };
    return peer;
  },
  (effect, machine) =>
    effect.pipe(
      Effect.timeoutOption("2 minutes"),
      Effect.flatMap(Effect.fromOption),
      Effect.catchTag(
        "NoSuchElementError",
        () =>
          new HostRefused({
            reason: `${machine.label} did not pair: SSH login or SSO approval did not finish within two minutes.`,
          }),
      ),
    ),
);
