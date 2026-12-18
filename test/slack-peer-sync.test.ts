import { expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import * as Arr from "effect/Array";
import { Clock, Duration, Effect, Fiber, FileSystem, Queue, Schema, flow, Result } from "effect";
import { TestClock } from "effect/testing";
import { readAudit } from "../src/audit";
import { connectionRefresh } from "../src/connection-refresh";
import type { PluginEnv } from "../src/env";
import { frontDoor, socketOf } from "../src/host";
import type { Runner } from "../src/mr";
import { slackApi, slackOAuth } from "../src/slack";
import { slackUserEnvPath } from "../src/slack-credentials";
import { probeSlack } from "../src/slack-credentials";
import { readSlackGrantRecord, writeSlackGrantRecord } from "../src/slack-grant";
import type { SlackGrant, SlackGrantRecord } from "../src/slack-grant";
import { memoryRecords, runEffect } from "./support/effect";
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

          const desktopDoor = yield* frontDoor(socketOf(first.world.state));
          yield* desktopDoor.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });
          expect(yield* desktopDoor.slackGrant()).toBeNull();
          expect(
            yield* desktopDoor.setSlackGrant({ record: grant, request: "desktop-grant-1" }),
          ).toEqual(grant);
          expect(yield* desktopDoor.slackGrant()).toEqual(grant);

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

test("leader host renews at 60m and pushes generation to peer while non-leader stays idle until 25m and takes over when leader is offline", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const leaderHome = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-leader-" });
      const followerHome = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-follower-" });
      const leaderEnv = makeEnv(leaderHome);
      const followerEnv = makeEnv(followerHome);

      const fake = fakeSlack();
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);
      const start = yield* Clock.currentTimeMillis;
      const initial = makeGrant({
        signedInAt: start,
        updatedAt: start,
        expiresAt: start + Duration.toMillis("12 hours"),
      });
      yield* writeSlackGrantRecord(leaderEnv, initial);
      yield* writeSlackGrantRecord(followerEnv, initial);

      let leaderOnline = true;
      const leaderPeers = {
        installation: "inst-a",
        livePeerInstallations: Effect.succeed(["inst-b"]),
        queryPeers: readSlackGrantRecord(followerEnv).pipe(
          Effect.map((rec) => (rec === null ? [] : [rec])),
          Effect.orElseSucceed(() => []),
          Effect.provideService(FileSystem.FileSystem, fs),
        ),
        pushToPeers: (record: SlackGrantRecord) =>
          writeSlackGrantRecord(followerEnv, record).pipe(
            Effect.asVoid,
            Effect.ignore,
            Effect.provideService(FileSystem.FileSystem, fs),
          ),
      };
      const followerPeers = {
        installation: "inst-b",
        livePeerInstallations: Effect.sync(() => (leaderOnline ? ["inst-a"] : [])),
        queryPeers: Effect.suspend(() =>
          leaderOnline
            ? readSlackGrantRecord(leaderEnv).pipe(
                Effect.map((rec) => (rec === null ? [] : [rec])),
                Effect.orElseSucceed(() => []),
                Effect.provideService(FileSystem.FileSystem, fs),
              )
            : Effect.succeed([]),
        ),
        pushToPeers: (record: SlackGrantRecord) =>
          leaderOnline
            ? writeSlackGrantRecord(leaderEnv, record).pipe(
                Effect.asVoid,
                Effect.ignore,
                Effect.provideService(FileSystem.FileSystem, fs),
              )
            : Effect.void,
      };

      const leaderRounds = yield* Queue.unbounded<void>();
      const followerRounds = yield* Queue.unbounded<void>();
      const leaderNoGitlab: Runner<never> = () =>
        Queue.offer(leaderRounds, undefined).pipe(Effect.as({ code: 1, stdout: "" }));
      const followerNoGitlab: Runner<never> = () =>
        Queue.offer(followerRounds, undefined).pipe(Effect.as({ code: 1, stdout: "" }));

      const followerFiber = yield* Effect.forkScoped(
        connectionRefresh(followerEnv, {
          run: followerNoGitlab,
          oauth,
          slackPeers: followerPeers,
        }),
      );
      yield* Queue.take(followerRounds);
      yield* TestClock.adjust("11 hours");
      yield* Queue.take(followerRounds);
      yield* TestClock.adjust("5 minutes");
      yield* Queue.take(followerRounds);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);
      yield* TestClock.adjust("25 minutes");
      yield* Queue.take(followerRounds);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);
      yield* TestClock.adjust("10 minutes");
      yield* Queue.take(followerRounds);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
      const afterFallback = yield* readSlackGrantRecord(followerEnv);
      expect(afterFallback?.kind === "grant" ? afterFallback.generation : 0).toBe(2);
      yield* Fiber.interrupt(followerFiber);

      fake.calls.length = 0;
      const leaderFiber = yield* Effect.forkScoped(
        connectionRefresh(leaderEnv, { run: leaderNoGitlab, oauth, slackPeers: leaderPeers }),
      );
      const followerFiber2 = yield* Effect.forkScoped(
        connectionRefresh(followerEnv, {
          run: followerNoGitlab,
          oauth,
          slackPeers: followerPeers,
        }),
      );
      yield* Queue.take(leaderRounds);
      yield* Queue.take(followerRounds);
      yield* TestClock.adjust("11 hours");
      yield* Queue.take(leaderRounds);
      yield* Queue.take(followerRounds);
      yield* TestClock.adjust("5 minutes");
      yield* Queue.take(leaderRounds);
      yield* Queue.take(followerRounds);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
      const leaderGen = yield* readSlackGrantRecord(leaderEnv);
      const followerGen = yield* readSlackGrantRecord(followerEnv);
      expect(leaderGen?.kind === "grant" ? leaderGen.generation : 0).toBe(3);
      expect(followerGen).toEqual(leaderGen);

      yield* Fiber.interrupt(leaderFiber);
      leaderOnline = false;
      fake.calls.length = 0;
      yield* TestClock.adjust("11 hours");
      yield* Queue.take(followerRounds);
      yield* TestClock.adjust("5 minutes");
      yield* Queue.take(followerRounds);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
      const takeoverGen = yield* readSlackGrantRecord(followerEnv);
      expect(takeoverGen?.kind === "grant" ? takeoverGen.generation : 0).toBe(4);
      yield* Fiber.interrupt(followerFiber2);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("partition race invalid_refresh_token queries live peers, adopts newer active grant, and succeeds without marking Slack broken", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const peerAHome = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-part-a-" });
      const peerBHome = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-part-b-" });
      const envA = makeEnv(peerAHome);
      const envB = makeEnv(peerBHome);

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
      yield* writeSlackGrantRecord(envA, gen2);
      yield* writeSlackGrantRecord(envB, gen1);

      fake.refuse("invalid_refresh_token", "oauth.v2.access");
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);
      const reading = yield* probeSlack(envB, (token) => slackApi(token, fake.client), oauth, {
        queryPeers: readSlackGrantRecord(envA).pipe(
          Effect.map((rec) => (rec === null ? [] : [rec])),
          Effect.orElseSucceed(() => []),
          Effect.provideService(FileSystem.FileSystem, fs),
        ),
      });
      expect(reading).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      expect(yield* readSlackGrantRecord(envB)).toEqual(gen2);
    }).pipe(Effect.provide(TestClock.layer())),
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
            client: fake.client,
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
          pushedToHost.length = 0;

          yield* session.adoptFromHosts;
          yield* given.giveLacking(hostRoute);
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
