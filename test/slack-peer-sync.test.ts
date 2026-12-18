import { expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import * as Arr from "effect/Array";
import {
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Queue,
  Schema,
  Scope,
  flow,
  Result,
} from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { TestClock } from "effect/testing";
import { readAudit } from "../src/audit";
import { connectionRefresh } from "../src/connection-refresh";
import type { PluginEnv } from "../src/env";
import { frontDoor, socketOf } from "../src/host";
import { HostRefused } from "../src/board-model";
import { MachineUnreachable } from "../src/peers-model";
import type { Runner } from "../src/mr";
import { startPeers } from "../src/peers";
import type { PeerClient, Peers } from "../src/peers";
import { slackApi, slackOAuth } from "../src/slack";
import { probeSlack, slackUserEnvPath, slackUserToken } from "../src/slack-credentials";
import {
  decodeSlackGrantRecord,
  readSlackGrantRecord,
  renewSlackGrant,
  writeSlackGrantRecord,
} from "../src/slack-grant";
import type { SlackGrant, SlackGrantRecord } from "../src/slack-grant";
import { memoryRecords, runEffect } from "./support/effect";
import { socketDir } from "./support/fake-ssh";
import { stopHost, until } from "./support/host";
import { twoMachines } from "./support/peers";
import { fakeSlack } from "./support/slack";
import { credentialsFile, giveSlackGrantToHost } from "../desktop/src/bun/credentials";
import { givenCredentials } from "../desktop/src/bun/given";
import { localRoute } from "../desktop/src/bun/machine";
import { ranWith } from "../desktop/src/bun/onboarding";
import { slackUserSession } from "../desktop/src/bun/slack-user";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const makeGrant = (overrides: Partial<SlackGrant> = {}) =>
  ({
    kind: "grant",
    sessionId: "sess-1",
    signedInAt: 1_700_000_000_000,
    generation: 1,
    updatedAt: 1_700_000_000_000,
    clientId: "client-1",
    accessToken: "xoxe.xoxp-1-secret-access-token",
    refreshToken: "xoxe-1-secret-refresh-token",
    expiresAt: 1_700_043_200_000,
    userId: "U456",
    userName: "sam",
    teamId: "T123",
    teamName: "Example Co",
    scopes:
      "chat:write,channels:read,groups:read,reactions:write,reactions:read,channels:history,groups:history,search:read",
    ...overrides,
  }) satisfies SlackGrant;

const makeEnv = (home: string) => {
  const raw: Record<string, string> = {};
  const env: PluginEnv = {
    cwd: home,
    home,
    pluginRoot: home,
    stateDir: `${home}/state`,
    userDir: `${home}/user`,
    collieDir: `${home}/.collie`,
    claudeManagedDir: `${home}/.claude`,
    gitlabLogin: `${home}/.config/glab-cli`,
    githubLogin: `${home}/.config/gh`,
    cwdExplicit: false,
    raw,
  };
  return env;
};

test("slackGrant and setSlackGrant refuse agent, chat, cli, and board actors while admitting desktop and host, and never leak tokens in connections or audit records", () =>
  runEffect(
    twoMachines(
      "collie-slack-auth-",
      (first, second) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);

          const grant = makeGrant();

          for (const actor of ["chat", "cli", "board"] as const) {
            const door = yield* frontDoor(socketOf(first.world.state));
            yield* door.declare({ frontDoor: actor });
            const readRefused = yield* door.slackGrant().pipe(Effect.flip);
            expect(readRefused._tag).toBe("HostRefused");
            const writeRefused = yield* door
              .setSlackGrant({ record: grant, request: `refused-${actor}` })
              .pipe(Effect.flip);
            expect(writeRefused._tag).toBe("HostRefused");
          }

          const agentDoor = yield* frontDoor(socketOf(first.world.state));
          yield* agentDoor.declare({
            frontDoor: "agent",
            project: { installation: "inst", id: "proj" },
          });
          expect((yield* agentDoor.slackGrant().pipe(Effect.flip))._tag).toBe("HostRefused");
          expect(
            (yield* agentDoor
              .setSlackGrant({ record: grant, request: "refused-agent" })
              .pipe(Effect.flip))._tag,
          ).toBe("HostRefused");

          const spoofedHostDoor = yield* frontDoor(socketOf(first.world.state));
          expect(
            (yield* spoofedHostDoor.declare({ frontDoor: "host" }).pipe(Effect.flip))._tag,
          ).toBe("HostRefused");

          const desktopDoor = yield* frontDoor(socketOf(first.world.state));
          yield* desktopDoor.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });
          expect(yield* desktopDoor.slackGrant()).toBeNull();
          expect(
            yield* desktopDoor.setSlackGrant({ record: grant, request: "desktop-grant-1" }),
          ).toEqual(grant);
          expect(yield* desktopDoor.slackGrant()).toEqual(grant);

          const secondEnv = makeEnv(second.world.home);
          const syncedToSecond = yield* until(
            () => readSlackGrantRecord(secondEnv),
            (rec) => rec !== null && rec.kind === "grant" && rec.sessionId === grant.sessionId,
          );
          expect(syncedToSecond).toEqual(grant);

          const secondAuditDir = `${second.world.state}/slack-grant`;
          const secondAuditLines = yield* until(
            () => readAudit(secondAuditDir).pipe(Effect.provide(memoryRecords)),
            (lines) =>
              Arr.some(
                lines,
                (line) => line.operation === "slack_grant" && line.actor.origin === "host",
              ) &&
              Arr.some(
                lines,
                (line) => line.operation === "set_slack_grant" && line.actor.origin === "host",
              ),
          );
          const secondAuditJson = asJson(secondAuditLines);
          expect(secondAuditJson).not.toContain(grant.accessToken);
          expect(secondAuditJson).not.toContain(grant.refreshToken);

          const connections = yield* desktopDoor.connections();
          const connectionsJson = asJson(connections);
          expect(connectionsJson).not.toContain(grant.accessToken);
          expect(connectionsJson).not.toContain(grant.refreshToken);

          const auditDir = `${first.world.state}/slack-grant`;
          const auditLines = yield* readAudit(auditDir).pipe(Effect.provide(memoryRecords));
          expect(auditLines.length).toBeGreaterThan(0);
          const auditJson = asJson(auditLines);
          expect(auditJson).not.toContain(grant.accessToken);
          expect(auditJson).not.toContain(grant.refreshToken);
          const rawAuditFile = `${auditDir}/audit.jsonl`;
          if (yield* fs.exists(rawAuditFile)) {
            const rawAudit = yield* fs.readFileString(rawAuditFile);
            expect(rawAudit).not.toContain(grant.accessToken);
            expect(rawAudit).not.toContain(grant.refreshToken);
          }
        }),
      [],
    ),
  ));

interface PeerNode {
  readonly name: string;
  readonly installation: string;
  readonly env: PluginEnv;
  readonly scope: Scope.Closeable;
  peers: Peers | null;
  online: boolean;
}

const makePeerMesh = (
  prefix: string,
  specs: ReadonlyArray<{ readonly name: string; readonly installation: string }>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const nodes = new Map<string, PeerNode>();
    const list: Array<PeerNode> = [];
    for (const spec of specs) {
      const dir = yield* socketDir(`${prefix}${spec.name}-`);
      const env = makeEnv(dir);
      yield* fs.makeDirectory(env.stateDir, { recursive: true });
      yield* fs.makeDirectory(env.userDir, { recursive: true });
      const nodeScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(nodeScope, Exit.void));
      const node: PeerNode = {
        name: spec.name,
        installation: spec.installation,
        env,
        scope: nodeScope,
        peers: null,
        online: true,
      };
      nodes.set(spec.installation, node);
      list.push(node);
    }

    for (const node of list) {
      node.peers = yield* startPeers({
        reconnected: Effect.void,
        dir: node.env.stateDir,
        userDir: node.env.userDir,
        slackEnv: node.env,
        build: "0.0.0-test",
        installation: node.installation,
        stamp: `stamp-${node.installation}`,
        socket: `${node.env.stateDir}/host.sock`,
        machines: Effect.succeed([]),
        linked: () => Effect.void,
        tell: () => Effect.void,
        connect: (peer) => {
          const target = nodes.get(peer.installation);
          if (target === undefined || !target.online) {
            return Effect.fail(
              new MachineUnreachable({
                machine: peer.name,
                seen: "peer is offline",
              }),
            );
          }
          const client: PeerClient = {
            identity: Effect.succeed({ build: "0.0.0-test" }),
            shell: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
            refresh: () => Effect.succeed(true),
            settings: Effect.succeed({ settings: [], flock: null }),
            setSettings: () => Effect.succeed({ settings: [], flock: null }),
            sharedDefinitions: Effect.succeed([]),
            setSharedDefinitions: () => Effect.succeed([]),
            slackGrant: readSlackGrantRecord(target.env).pipe(
              Effect.mapError((cause) => new HostRefused({ reason: String(cause) })),
              Effect.provideService(FileSystem.FileSystem, fs),
            ),
            setSlackGrant: ({ record }) =>
              writeSlackGrantRecord(target.env, record).pipe(
                Effect.tap((written) =>
                  written.applied && target.peers !== null
                    ? target.peers.pushSlackGrant(written.record, node.installation)
                    : Effect.void,
                ),
                Effect.map((written) => written.record),
                Effect.mapError((cause) => new HostRefused({ reason: String(cause) })),
                Effect.provideService(FileSystem.FileSystem, fs),
              ),
          };
          return Effect.succeed(client);
        },
      }).pipe(
        Scope.provide(node.scope),
        Effect.provide(
          Layer.merge(
            Reactivity.layer,
            ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_PEER_PORT: "0" })),
          ),
        ),
      );
    }

    const pair = (listener: PeerNode, dialler: PeerNode) =>
      Effect.gen(function* () {
        const invited = yield* listener.peers!.invite({
          installation: dialler.installation,
          name: dialler.name,
          address: "127.0.0.1",
        });
        yield* dialler.peers!.add({
          installation: listener.installation,
          name: listener.name,
          dials: "out",
          url: `wss://127.0.0.1:${invited.port}`,
          certificate: invited.certificate,
          secret: invited.secret,
        });
        yield* until(
          () =>
            Effect.all([
              listener.peers!.live(dialler.installation),
              dialler.peers!.live(listener.installation),
            ]),
          ([a, b]) => a && b,
        );
      });

    const takeOffline = (node: PeerNode) =>
      Effect.gen(function* () {
        node.online = false;
        yield* Scope.close(node.scope, Exit.void);
      });

    const slackPeersOf = (node: PeerNode) => ({
      installation: node.installation,
      livePeerInstallations: node.peers!.liveInstallations,
      queryPeers: node.peers!.querySlackGrants,
      pushToPeers: (record: SlackGrantRecord) => node.peers!.pushSlackGrant(record),
    });

    return { list, pair, takeOffline, slackPeersOf };
  });

test("leader host renews at 60m and pushes generation to peer while non-leader stays idle until 25m and takes over when leader is offline", () =>
  runEffect(
    Effect.gen(function* () {
      const mesh = yield* makePeerMesh("slack-ldr-", [
        { name: "leader", installation: "inst-a" },
        { name: "follower", installation: "inst-b" },
      ]);
      const [leader, follower] = mesh.list;
      yield* mesh.pair(leader!, follower!);
      const liveClock = yield* Clock.Clock;

      const fake = fakeSlack();
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);

      yield* Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        const initial = makeGrant({
          signedInAt: start,
          updatedAt: start,
          expiresAt: start + Duration.toMillis("12 hours"),
        });
        yield* writeSlackGrantRecord(leader!.env, initial);
        yield* writeSlackGrantRecord(follower!.env, initial);

        const leaderRounds = yield* Queue.unbounded<number>();
        const followerRounds = yield* Queue.unbounded<number>();
        const leaderNoGitlab: Runner<never> = () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) => Queue.offer(leaderRounds, at)),
            Effect.as({ code: 1, stdout: "" }),
          );
        const followerNoGitlab: Runner<never> = () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) => Queue.offer(followerRounds, at)),
            Effect.as({ code: 1, stdout: "" }),
          );
        const waitForRound = (rounds: Queue.Queue<number>) =>
          Effect.gen(function* () {
            const target = yield* Clock.currentTimeMillis;
            let at = yield* Queue.take(rounds);
            while (at < target) {
              at = yield* Queue.take(rounds);
            }
          });

        const followerFiber = yield* Effect.forkScoped(
          connectionRefresh(follower!.env, {
            run: followerNoGitlab,
            oauth,
            slackPeers: mesh.slackPeersOf(follower!),
          }),
        );
        yield* waitForRound(followerRounds);
        yield* TestClock.adjust("11 hours");
        yield* waitForRound(followerRounds);
        yield* TestClock.adjust("5 minutes");
        yield* waitForRound(followerRounds);
        expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);
        yield* TestClock.adjust("25 minutes");
        yield* waitForRound(followerRounds);
        expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);
        yield* TestClock.adjust("10 minutes");
        yield* waitForRound(followerRounds);
        expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
        const afterFallback = yield* readSlackGrantRecord(follower!.env);
        expect(afterFallback?.kind === "grant" ? afterFallback.generation : 0).toBe(2);
        expect(yield* readSlackGrantRecord(leader!.env)).toEqual(afterFallback);
        yield* Fiber.interrupt(followerFiber);

        fake.calls.length = 0;
        const leaderFiber = yield* Effect.forkScoped(
          connectionRefresh(leader!.env, {
            run: leaderNoGitlab,
            oauth,
            slackPeers: mesh.slackPeersOf(leader!),
          }),
        );
        const followerFiber2 = yield* Effect.forkScoped(
          connectionRefresh(follower!.env, {
            run: followerNoGitlab,
            oauth,
            slackPeers: mesh.slackPeersOf(follower!),
          }),
        );
        yield* waitForRound(leaderRounds);
        yield* waitForRound(followerRounds);
        yield* TestClock.adjust("11 hours");
        yield* waitForRound(leaderRounds);
        yield* waitForRound(followerRounds);
        yield* TestClock.adjust("5 minutes");
        yield* waitForRound(leaderRounds);
        yield* waitForRound(followerRounds);
        expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
        const leaderGen = yield* readSlackGrantRecord(leader!.env);
        const followerGen = yield* readSlackGrantRecord(follower!.env);
        expect(leaderGen?.kind === "grant" ? leaderGen.generation : 0).toBe(3);
        expect(followerGen).toEqual(leaderGen);

        yield* Fiber.interrupt(leaderFiber);
        yield* mesh.takeOffline(leader!);
        yield* until(
          () => follower!.peers!.liveInstallations,
          (live) => !live.includes(leader!.installation),
        ).pipe(Effect.provideService(Clock.Clock, liveClock));
        fake.calls.length = 0;
        yield* TestClock.adjust("11 hours");
        yield* waitForRound(followerRounds);
        yield* TestClock.adjust("5 minutes");
        yield* waitForRound(followerRounds);
        expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
        const takeoverGen = yield* readSlackGrantRecord(follower!.env);
        expect(takeoverGen?.kind === "grant" ? takeoverGen.generation : 0).toBe(4);
        yield* Fiber.interrupt(followerFiber2);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  ));

test("partition race invalid_refresh_token queries live peers, adopts newer active grant, pushes it to other live peers, and succeeds without marking Slack broken", () =>
  runEffect(
    Effect.gen(function* () {
      const mesh = yield* makePeerMesh("slack-prt-", [
        { name: "alpha", installation: "inst-a" },
        { name: "beta", installation: "inst-b" },
        { name: "gamma", installation: "inst-c" },
      ]);
      const [alpha, beta, gamma] = mesh.list;

      const fake = fakeSlack();
      const now = yield* Clock.currentTimeMillis;
      const gen1 = makeGrant({
        signedInAt: now - Duration.toMillis("13 hours"),
        updatedAt: now - Duration.toMillis("13 hours"),
        expiresAt: now - Duration.toMillis("1 hour"),
        generation: 1,
        accessToken: "xoxe.xoxp-1-stale-access",
        refreshToken: "xoxe-1-stale-refresh",
      });
      const gen2 = makeGrant({
        signedInAt: now - Duration.toMillis("13 hours"),
        updatedAt: now - Duration.toMillis("5 minutes"),
        expiresAt: now + Duration.toMillis("11 hours"),
        generation: 2,
        accessToken: "xoxe.xoxp-1-access-2",
        refreshToken: "xoxe-1-refresh-2",
      });
      yield* writeSlackGrantRecord(beta!.env, gen1);
      yield* writeSlackGrantRecord(gamma!.env, gen1);

      yield* mesh.pair(alpha!, beta!);
      yield* mesh.pair(beta!, gamma!);
      yield* writeSlackGrantRecord(alpha!.env, gen2);

      fake.refuse("invalid_refresh_token", "oauth.v2.access");
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);
      const reading = yield* probeSlack(
        beta!.env,
        (token) => slackApi(token, fake.client),
        oauth,
        mesh.slackPeersOf(beta!),
      );
      expect(reading).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      expect(yield* readSlackGrantRecord(beta!.env)).toEqual(gen2);
      expect(yield* readSlackGrantRecord(gamma!.env)).toEqual(gen2);

      const token = yield* slackUserToken(
        beta!.env,
        (t) => slackApi(t, fake.client),
        oauth,
        mesh.slackPeersOf(beta!),
      );
      expect(token).toBe(gen2.accessToken);
    }),
  ));

test("grant writes from RPC and renewal are serialized so a concurrent stale write cannot overwrite a renewed grant", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-lock-" });
      const env = makeEnv(home);
      const now = yield* Clock.currentTimeMillis;
      const gen1 = makeGrant({
        signedInAt: now - Duration.toMillis("12 hours"),
        updatedAt: now - Duration.toMillis("12 hours"),
        expiresAt: now - Duration.toMillis("1 minute"),
        generation: 1,
      });
      yield* writeSlackGrantRecord(env, gen1);

      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fake = fakeSlack();
      const slowOauth = (params: Record<string, string>) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(slackOAuth(params, fake.client)),
        );

      const renewFiber = yield* Effect.forkScoped(
        renewSlackGrant(env, { force: true, oauth: slowOauth }),
      );
      yield* Deferred.await(entered);

      const staleWriteFiber = yield* Effect.forkScoped(
        writeSlackGrantRecord(env, { ...gen1, generation: 1, updatedAt: gen1.updatedAt + 1 }),
      );
      yield* Deferred.succeed(release, undefined);

      const renewed = yield* Fiber.join(renewFiber);
      const stale = yield* Fiber.join(staleWriteFiber);
      expect(renewed?.renewed).toBe(true);
      expect(stale.applied).toBe(false);
      const stored = yield* readSlackGrantRecord(env);
      expect(stored?.kind === "grant" ? stored.generation : 0).toBe(2);
    }),
  ));

test("signed_out tombstone propagates across paired hosts, removes slack-user.env, and is not resurrected when an offline peer with an older grant reconnects", () =>
  runEffect(
    twoMachines(
      "collie-slack-tomb-",
      (first, second) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);

          const firstEnv = makeEnv(first.world.home);
          const secondEnv = makeEnv(second.world.home);
          const grant = makeGrant({ signedInAt: 1_700_000_000_000, generation: 1 });

          const firstDoor = yield* frontDoor(socketOf(first.world.state));
          yield* firstDoor.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });
          yield* firstDoor.setSlackGrant({ record: grant, request: "sign-in-1" });

          const syncedGrant = yield* until(
            () => readSlackGrantRecord(secondEnv),
            (rec) => rec !== null && rec.kind === "grant" && rec.sessionId === grant.sessionId,
          );
          expect(syncedGrant).toEqual(grant);
          expect(yield* fs.exists(slackUserEnvPath(secondEnv))).toBe(true);

          yield* stopHost(second.world.state);

          const tombstone: SlackGrantRecord = {
            kind: "signed_out",
            signedOutAt: 1_700_000_500_000,
          };
          yield* firstDoor.setSlackGrant({ record: tombstone, request: "sign-out-1" });
          expect(yield* readSlackGrantRecord(firstEnv)).toEqual(tombstone);
          expect(yield* fs.exists(slackUserEnvPath(firstEnv))).toBe(false);

          expect((yield* second.cli(["board"])).envelope.ok).toBe(true);

          const secondAfter = yield* until(
            () => readSlackGrantRecord(secondEnv),
            (rec) => rec !== null && rec.kind === "signed_out",
          );
          expect(secondAfter).toEqual(tombstone);
          expect(yield* fs.exists(slackUserEnvPath(secondEnv))).toBe(false);
          expect(yield* readSlackGrantRecord(firstEnv)).toEqual(tombstone);
        }),
      [],
    ),
  ));

test("Desktop sends new grants via setSlackGrant with legacy fallback, has no competing background renewal timer, and adopts newer host generations without pushing stale grants back", () =>
  runEffect(
    twoMachines(
      "collie-slack-desk-",
      (first) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* first.cli(["board"]);
          const hostEnv = makeEnv(first.world.home);
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-desktop-handoff-" });
          const olderHome = `${dir}/older`;
          yield* fs.makeDirectory(olderHome, { recursive: true });

          const fake = fakeSlack();
          let revokedToken: string | null = null;
          const strictClient = HttpClient.make((request) => {
            if (
              revokedToken !== null &&
              request.headers.authorization === `Bearer ${revokedToken}`
            ) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: false, error: "invalid_auth" }),
                ),
              );
            }
            return fake.client.execute(request);
          });
          const keyring = credentialsFile(`${dir}/desktop`, `${dir}/no-keyring`);
          const hostDoor = yield* frontDoor(socketOf(first.world.state));
          yield* hostDoor.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });

          const pushedToHost: Array<SlackGrantRecord> = [];
          const trackedDoor = {
            slackGrant: hostDoor.slackGrant(),
            setSlackGrant: (asked: {
              readonly record: SlackGrantRecord;
              readonly request: string;
            }) =>
              Effect.tap(hostDoor.setSlackGrant(asked), () =>
                Effect.sync(() => {
                  pushedToHost.push(asked.record);
                }),
              ),
          };
          const olderDoor = {
            slackGrant: Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "Unknown request tag: slackGrant",
                  cause: null,
                }),
              }),
            ),
            setSlackGrant: () =>
              Effect.fail(
                new RpcClientError.RpcClientError({
                  reason: new RpcClientError.RpcClientDefect({
                    message: "Unknown request tag: setSlackGrant",
                    cause: null,
                  }),
                }),
              ),
          };

          const hostRoute = {
            ...localRoute([], "host"),
            machine: { profile: "host", name: "host" },
            execute: (script: string, stdin?: Uint8Array) =>
              ranWith(
                ["env", `HOME=${first.world.home}`, "XDG_CONFIG_HOME=", "sh", "-c", script],
                stdin,
              ),
          };
          const olderRoute = {
            ...localRoute([], "older"),
            machine: { profile: "older", name: "older" },
            execute: (script: string, stdin?: Uint8Array) =>
              ranWith(["env", `HOME=${olderHome}`, "XDG_CONFIG_HOME=", "sh", "-c", script], stdin),
          };
          let reqSeq = 0;
          const nextReq = Effect.sync(() => `desk-req-${++reqSeq}`);
          const given = yield* givenCredentials({
            dir: `${dir}/given`,
            keyring,
            skipped: () => Effect.succeed([]),
            tell: () => Effect.void,
            give: {
              gitlab: () => Effect.succeed(null),
              helle: () => Effect.succeed(null),
              linear: () => Effect.succeed(null),
              slack: (route, text) =>
                giveSlackGrantToHost(
                  route,
                  text,
                  route.machine.profile === "host" ? trackedDoor : olderDoor,
                  nextReq,
                ),
            },
          });

          const session = yield* slackUserSession({
            callbackPort: 0,
            keyring,
            give: (text) => given.giveEvery([hostRoute, olderRoute], "slack", text),
            pullFromHosts: trackedDoor.slackGrant.pipe(
              Effect.map((rec) => (rec === null ? [] : [rec])),
              Effect.orElseSucceed(() => []),
            ),
            retireBot: keyring.forgetSlackBot,
            open: (url) => {
              const authorize = new URL(url);
              return HttpClient.get(
                `${authorize.searchParams.get("redirect_uri")!}?${new URLSearchParams([
                  ["code", "the-code"],
                  ["state", authorize.searchParams.get("state")!],
                ]).toString()}`,
              ).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie, Effect.asVoid);
            },
            client: strictClient,
          });

          expect("keepSignedIn" in session).toBe(false);

          yield* session.signIn;
          expect(pushedToHost).toHaveLength(1);
          const onHost = yield* readSlackGrantRecord(hostEnv);
          if (onHost === null || onHost.kind !== "grant") {
            return yield* Effect.die(new Error("expected grant on host"));
          }
          expect(onHost.generation).toBe(1);
          expect(yield* fs.exists(`${olderHome}/.config/collie/slack-user.env`)).toBe(true);

          const now = yield* Clock.currentTimeMillis;
          const renewedOnHost: SlackGrant = {
            ...onHost,
            generation: 4,
            updatedAt: onHost.updatedAt + 10_000,
            expiresAt: now + 12 * 60 * 60_000,
            accessToken: "xoxe.xoxp-1-access-99",
            refreshToken: "xoxe-1-refresh-99",
          };
          yield* hostDoor.setSlackGrant({ record: renewedOnHost, request: "host-renewed-4" });
          revokedToken = onHost.accessToken;
          pushedToHost.length = 0;

          const reconnectedGiven = yield* givenCredentials({
            dir: `${dir}/given-reconnected`,
            keyring,
            skipped: () => Effect.succeed([]),
            tell: () => Effect.void,
            give: {
              gitlab: () => Effect.succeed(null),
              helle: () => Effect.succeed(null),
              linear: () => Effect.succeed(null),
              slack: (route, text) =>
                giveSlackGrantToHost(
                  route,
                  text,
                  route.machine.profile === "host" ? trackedDoor : olderDoor,
                  nextReq,
                ),
            },
          });

          yield* session.adoptFromHosts;
          const storedKeyring = yield* keyring.lookup("slack-user-grant");
          const adoptedRecord =
            storedKeyring === null ? null : decodeSlackGrantRecord(storedKeyring);
          expect(adoptedRecord).toEqual(renewedOnHost);

          yield* reconnectedGiven.giveLacking(hostRoute);
          expect(pushedToHost).toEqual([]);
          expect(yield* readSlackGrantRecord(hostEnv)).toEqual(renewedOnHost);

          fake.calls.length = 0;
          const channels = yield* session.channels;
          expect(channels).toHaveLength(2);
          expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toEqual([]);
        }),
      [],
    ),
  ));

test("Desktop does not fall back to legacy slack-user.env when a host door is not open yet and delivers via setSlackGrant once connected", () =>
  runEffect(
    twoMachines(
      "collie-slack-unopen-",
      (first) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* first.cli(["board"]);
          const hostEnv = makeEnv(first.world.home);
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-desktop-unopen-" });
          const fake = fakeSlack();
          const keyring = credentialsFile(`${dir}/desktop`, `${dir}/no-keyring`);
          const hostDoor = yield* frontDoor(socketOf(first.world.state));
          yield* hostDoor.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });

          const pushedToHost: Array<SlackGrantRecord> = [];
          const trackedDoor = {
            slackGrant: hostDoor.slackGrant(),
            setSlackGrant: (asked: {
              readonly record: SlackGrantRecord;
              readonly request: string;
            }) =>
              Effect.tap(hostDoor.setSlackGrant(asked), () =>
                Effect.sync(() => {
                  pushedToHost.push(asked.record);
                }),
              ),
          };

          const hostRoute = {
            ...localRoute([], "host"),
            machine: { profile: "host", name: "host" },
            execute: (script: string, stdin?: Uint8Array) =>
              ranWith(
                ["env", `HOME=${first.world.home}`, "XDG_CONFIG_HOME=", "sh", "-c", script],
                stdin,
              ),
          };
          let doorOpen = false;
          let reqSeq = 0;
          const nextReq = Effect.sync(() => `desk-unopen-${++reqSeq}`);
          const given = yield* givenCredentials({
            dir: `${dir}/given`,
            keyring,
            skipped: () => Effect.succeed([]),
            tell: () => Effect.void,
            give: {
              gitlab: () => Effect.succeed(null),
              helle: () => Effect.succeed(null),
              linear: () => Effect.succeed(null),
              slack: (route, text) =>
                giveSlackGrantToHost(route, text, doorOpen ? trackedDoor : undefined, nextReq),
            },
          });

          const session = yield* slackUserSession({
            callbackPort: 0,
            keyring,
            give: (text) => given.giveEvery([hostRoute], "slack", text),
            pullFromHosts: Effect.succeed([]),
            retireBot: keyring.forgetSlackBot,
            open: (url) => {
              const authorize = new URL(url);
              return HttpClient.get(
                `${authorize.searchParams.get("redirect_uri")!}?${new URLSearchParams([
                  ["code", "the-code"],
                  ["state", authorize.searchParams.get("state")!],
                ]).toString()}`,
              ).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie, Effect.asVoid);
            },
            client: fake.client,
          });

          const signed = yield* session.signIn;
          expect(signed.given[0]?.failed).not.toBeNull();
          expect(yield* fs.exists(slackUserEnvPath(hostEnv))).toBe(false);
          expect(yield* readSlackGrantRecord(hostEnv)).toBeNull();

          doorOpen = true;
          yield* given.giveLacking(hostRoute);
          expect(pushedToHost).toHaveLength(1);
          const onHost = yield* readSlackGrantRecord(hostEnv);
          expect(onHost?.kind).toBe("grant");
          expect(onHost?.kind === "grant" ? onHost.generation : 0).toBe(1);
          expect(yield* fs.exists(slackUserEnvPath(hostEnv))).toBe(true);

          yield* given.giveLacking(hostRoute);
          expect(pushedToHost).toHaveLength(1);
        }),
      [],
    ),
  ));
