import * as Arr from "effect/Array";
import { Cause, Clock, Context, Deferred, Duration, Effect } from "effect";
import type { FileSystem, Path, PlatformError } from "effect";
import type { ConnectionId, ConnectionReading } from "./connection-model";
import type { PluginEnv } from "./env";
import {
  DOCKER_LOGIN_FIX,
  helleEnvPath,
  LINEAR_MCP_FIX,
  probeDocker,
  probeGitlab,
  probeGithub,
  probeHelle,
  probeLinear,
} from "./connection-probes";
import { shell } from "./mr";
import type { Runner } from "./mr";
import type { ChildProcessSpawner } from "effect/process";
import { redact } from "./redact";
import { probeSlack, SLACK_FIX } from "./slack-credentials";
import type { SlackPeerLookup } from "./slack-credentials";
import { slackApi } from "./slack";
import { GLAB_RELOGIN } from "./forge/gitlab";
import { ghLogin } from "./forge/github";

export const CONNECTION_TIMEOUT_MS = 6000;

export const FORGE_PROBE_CACHE_TTL_MS = 30_000;

export const ConnectionDeadline = Context.Reference<Duration.Duration>(
  "collie/ConnectionDeadline",
  {
    defaultValue: () => Duration.millis(CONNECTION_TIMEOUT_MS),
  },
);

export interface ConnectionProbe<R = never, E = never> {
  readonly id: ConnectionId;
  readonly fix: string;
  readonly read: Effect.Effect<ConnectionReading, E, R>;
}

interface ForgeProbeCacheEntry {
  readonly value: ConnectionReading;
  readonly expiresAt: number;
}

interface ForgeProbeCacheBucket {
  generation: number;
  readonly entries: Map<string, ForgeProbeCacheEntry>;
  readonly inFlight: Map<
    string,
    Deferred.Deferred<ConnectionReading, Error | PlatformError.PlatformError>
  >;
}

let forgeProbeCacheGeneration = 0;
const forgeProbeCaches = new WeakMap<
  Runner<ChildProcessSpawner.ChildProcessSpawner>,
  ForgeProbeCacheBucket
>();

export const clearConnectionProbeCache = () => {
  forgeProbeCacheGeneration += 1;
};

const bucketForRunner = (run: Runner<ChildProcessSpawner.ChildProcessSpawner>) => {
  let bucket = forgeProbeCaches.get(run);
  if (bucket === undefined) {
    bucket = {
      generation: forgeProbeCacheGeneration,
      entries: new Map(),
      inFlight: new Map(),
    };
    forgeProbeCaches.set(run, bucket);
  } else if (bucket.generation !== forgeProbeCacheGeneration) {
    bucket.generation = forgeProbeCacheGeneration;
    bucket.entries.clear();
    bucket.inFlight.clear();
  }
  return bucket;
};

const githubProbeKey = (env: PluginEnv) =>
  Arr.join(
    [
      "github",
      env.home,
      env.raw["GH_CONFIG_DIR"] ?? "",
      env.raw["GH_TOKEN"] ?? "",
      env.raw["GITHUB_TOKEN"] ?? "",
      env.raw["GH_ENTERPRISE_TOKEN"] ?? "",
      env.raw["PATH"] ?? "",
    ],
    "\0",
  );

const gitlabProbeKey = (env: PluginEnv) =>
  Arr.join(
    [
      "gitlab",
      env.home,
      env.userDir,
      env.raw["GITLAB_HOST"] ?? "",
      env.raw["GITLAB_TOKEN"] ?? "",
      env.raw["GITLAB_ACCESS_TOKEN"] ?? "",
      env.raw["OAUTH_TOKEN"] ?? "",
      env.raw["GLAB_CONFIG_DIR"] ?? "",
      env.raw["XDG_CONFIG_HOME"] ?? "",
      env.raw["PATH"] ?? "",
    ],
    "\0",
  );

const cachedForgeProbe = <R>(
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  key: string,
  probe: Effect.Effect<ConnectionReading, Error | PlatformError.PlatformError, R>,
) =>
  Effect.gen(function* () {
    const bucket = bucketForRunner(run);
    const generation = bucket.generation;
    const now = yield* Clock.currentTimeMillis;
    const cached = bucket.entries.get(key);
    if (cached !== undefined && now < cached.expiresAt) {
      return cached.value;
    }

    const existing = bucket.inFlight.get(key);
    if (existing !== undefined) {
      return yield* Deferred.await(existing);
    }

    const deferred = yield* Deferred.make<ConnectionReading, Error | PlatformError.PlatformError>();
    bucket.inFlight.set(key, deferred);
    return yield* probe.pipe(
      Effect.tap((value) =>
        value.state === "ok"
          ? Clock.currentTimeMillis.pipe(
              Effect.map((doneAt) => {
                if (bucket.generation === generation && forgeProbeCacheGeneration === generation) {
                  bucket.entries.set(key, {
                    value,
                    expiresAt: doneAt + FORGE_PROBE_CACHE_TTL_MS,
                  });
                }
              }),
            )
          : Effect.void,
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (bucket.inFlight.get(key) === deferred) {
            bucket.inFlight.delete(key);
          }
        }).pipe(Effect.andThen(Deferred.done(deferred, exit)), Effect.ignore),
      ),
    );
  });

export const readConnections = <R, E>(probes: ReadonlyArray<ConnectionProbe<R, E>>) =>
  Effect.gen(function* () {
    const deadline = yield* ConnectionDeadline;
    return yield* Effect.forEach(
      probes,
      ({ id, fix, read }) =>
        read.pipe(
          Effect.timeoutOrElse({
            duration: deadline,
            orElse: () => Effect.fail(`${id} did not answer within ${Duration.format(deadline)}`),
          }),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed<ConnectionReading>({
                  state: "broken",
                  detail: redact(Cause.pretty(cause)),
                  fix,
                }),
          ),
          Effect.map((reading) => ({ id, reading })),
        ),
      { concurrency: "unbounded" },
    );
  });

export const connectionProbes = (
  env: PluginEnv,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner> = shell,
  slack = slackApi,
  slackPeers?: SlackPeerLookup,
) =>
  [
    {
      id: "gitlab",
      read: cachedForgeProbe(run, gitlabProbeKey(env), probeGitlab(env, run)),
      fix: GLAB_RELOGIN,
    },
    {
      id: "github",
      read: cachedForgeProbe(run, githubProbeKey(env), probeGithub(env, run)),
      fix: `${ghLogin.relogin} --web`,
    },
    { id: "helle", read: probeHelle(env), fix: `check HELLE_API_TOKEN in ${helleEnvPath(env)}` },
    { id: "linear", read: probeLinear(env), fix: LINEAR_MCP_FIX },
    { id: "slack", read: probeSlack(env, slack, undefined, slackPeers), fix: SLACK_FIX },
    { id: "docker", read: probeDocker(env), fix: DOCKER_LOGIN_FIX },
  ] satisfies ReadonlyArray<
    ConnectionProbe<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner,
      Error | PlatformError.PlatformError
    >
  >;

export const connectionsOnMachine = (
  env: PluginEnv,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner> = shell,
  slackPeers?: SlackPeerLookup,
) => readConnections(connectionProbes(env, run, undefined, slackPeers));

export const connectionOnMachine = (
  env: PluginEnv,
  id: ConnectionId,
  slack = slackApi,
  slackPeers?: SlackPeerLookup,
) =>
  readConnections(
    Arr.filter(connectionProbes(env, shell, slack, slackPeers), (probe) => probe.id === id),
  ).pipe(
    Effect.map(
      (read) =>
        read[0]?.reading ?? {
          state: "absent" as const,
          detail: `${id} has no probe on this host`,
          fix: "upgrade Collie on this Machine",
        },
    ),
  );
