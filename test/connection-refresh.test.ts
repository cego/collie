import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Queue } from "effect";
import { TestClock } from "effect/testing";
import {
  compareSlackGrantRecords,
  readSlackGrantRecord,
  slackGrantPath,
  writeSlackGrantRecord,
} from "../src/slack-grant";
import type { SlackGrant, SlackSignedOut } from "../src/slack-grant";
import { SLACK_FIX, probeSlack, slackUserEnvPath, slackUserToken } from "../src/slack-credentials";
import { slackApi, slackOAuth } from "../src/slack";
import { connectionRefresh } from "../src/connection-refresh";
import { clearConnectionProbeCache, connectionProbes, readConnections } from "../src/connections";
import type { Runner } from "../src/mr";
import { epochMs } from "../src/time";
import { fakeSlack } from "./support/slack";
import { Rig } from "./support/recorder";
import { runEffect } from "./support/effect";

const makeGrant = (overrides: Partial<SlackGrant> = {}) =>
  ({
    kind: "grant",
    sessionId: "sess-1",
    signedInAt: 1_700_000_000_000,
    generation: 1,
    updatedAt: 1_700_000_000_000,
    clientId: "client-1",
    accessToken: "xoxe.xoxp-1-access-initial",
    refreshToken: "xoxe-1-refresh-initial",
    expiresAt: 1_700_043_200_000,
    userId: "U456",
    userName: "sam",
    teamId: "T123",
    teamName: "Example Co",
    scopes:
      "chat:write,channels:read,groups:read,reactions:write,reactions:read,channels:history,groups:history,search:read",
    ...overrides,
  }) satisfies SlackGrant;

const makeSignedOut = (signedOutAt: number) =>
  ({
    kind: "signed_out",
    signedOutAt,
  }) satisfies SlackSignedOut;

const tempEnv = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "collie-slack-grant-" });
  const raw: Record<string, string> = {};
  return { home, raw };
});

test("SlackGrantRecord precedence is deterministic and persists atomically with 0600 permissions", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = yield* tempEnv;

      const gen1 = makeGrant({
        sessionId: "sess-a",
        signedInAt: 1000,
        generation: 1,
        updatedAt: 1000,
        expiresAt: 50_000,
      });
      const gen2 = makeGrant({
        sessionId: "sess-a",
        signedInAt: 1000,
        generation: 2,
        updatedAt: 2000,
        expiresAt: 90_000,
        accessToken: "xoxe.xoxp-1-access-gen2",
        refreshToken: "xoxe-1-refresh-gen2",
      });
      const gen2Longer = makeGrant({
        ...gen2,
        expiresAt: 100_000,
      });
      const gen2NewerWrite = makeGrant({
        ...gen2Longer,
        updatedAt: 3000,
      });
      const signedOutSameTime = makeSignedOut(1000);
      const signedOutNewer = makeSignedOut(2000);
      const reSignedIn = makeGrant({
        sessionId: "sess-b",
        signedInAt: 3000,
        generation: 1,
        updatedAt: 3000,
        expiresAt: 120_000,
        accessToken: "xoxe.xoxp-1-access-resigned",
        refreshToken: "xoxe-1-refresh-resigned",
      });

      expect(compareSlackGrantRecords(gen2, gen1)).toBe(1);
      expect(compareSlackGrantRecords(gen1, gen2)).toBe(-1);
      expect(compareSlackGrantRecords(gen2Longer, gen2)).toBe(1);
      expect(compareSlackGrantRecords(gen2NewerWrite, gen2Longer)).toBe(1);
      expect(compareSlackGrantRecords(signedOutSameTime, gen2)).toBe(1);
      expect(compareSlackGrantRecords(gen2, signedOutSameTime)).toBe(-1);
      expect(compareSlackGrantRecords(signedOutNewer, gen2)).toBe(1);
      expect(compareSlackGrantRecords(reSignedIn, signedOutNewer)).toBe(1);
      expect(compareSlackGrantRecords(signedOutNewer, reSignedIn)).toBe(-1);
      expect(compareSlackGrantRecords(gen1, gen1)).toBe(0);

      const firstWrite = yield* writeSlackGrantRecord(env, gen1);
      expect(firstWrite).toEqual({ applied: true, record: gen1 });
      expect((yield* fs.stat(slackGrantPath(env))).mode & 0o777).toBe(0o600);
      expect((yield* fs.stat(slackUserEnvPath(env))).mode & 0o777).toBe(0o600);
      expect(yield* fs.readFileString(slackUserEnvPath(env))).toContain(
        `SLACK_USER_TOKEN=${gen1.accessToken}`,
      );
      expect(yield* readSlackGrantRecord(env)).toEqual(gen1);

      const secondWrite = yield* writeSlackGrantRecord(env, gen2);
      expect(secondWrite).toEqual({ applied: true, record: gen2 });
      expect(yield* fs.readFileString(slackUserEnvPath(env))).toContain(
        `SLACK_USER_TOKEN=${gen2.accessToken}`,
      );

      const staleWrite = yield* writeSlackGrantRecord(env, gen1);
      expect(staleWrite).toEqual({ applied: false, record: gen2 });
      expect(yield* readSlackGrantRecord(env)).toEqual(gen2);

      const equalSignOut = yield* writeSlackGrantRecord(env, signedOutSameTime);
      expect(equalSignOut).toEqual({ applied: true, record: signedOutSameTime });
      expect(yield* fs.exists(slackUserEnvPath(env))).toBe(false);
      expect(yield* fs.exists(slackGrantPath(env))).toBe(true);
      expect((yield* fs.stat(slackGrantPath(env))).mode & 0o777).toBe(0o600);
      expect(yield* readSlackGrantRecord(env)).toEqual(signedOutSameTime);

      const newerSignOut = yield* writeSlackGrantRecord(env, signedOutNewer);
      expect(newerSignOut).toEqual({ applied: true, record: signedOutNewer });
      expect(yield* fs.exists(slackUserEnvPath(env))).toBe(false);

      const resurrect = yield* writeSlackGrantRecord(env, gen2);
      expect(resurrect).toEqual({ applied: false, record: signedOutNewer });
      expect(yield* fs.exists(slackUserEnvPath(env))).toBe(false);

      const reSignInWrite = yield* writeSlackGrantRecord(env, reSignedIn);
      expect(reSignInWrite).toEqual({ applied: true, record: reSignedIn });
      expect(yield* fs.exists(slackUserEnvPath(env))).toBe(true);
      expect(yield* fs.readFileString(slackUserEnvPath(env))).toContain(
        `SLACK_USER_TOKEN=${reSignedIn.accessToken}`,
      );
      expect(yield* readSlackGrantRecord(env)).toEqual(reSignedIn);

      const sameTimeOtherSession = makeGrant({
        sessionId: "sess-c",
        signedInAt: 3000,
        generation: 1,
        updatedAt: 3000,
      });
      expect(compareSlackGrantRecords(sameTimeOtherSession, reSignedIn)).toBe(1);
      expect(compareSlackGrantRecords(reSignedIn, sameTimeOtherSession)).toBe(-1);

      const finalSignOut = makeSignedOut(4000);
      expect(yield* writeSlackGrantRecord(env, finalSignOut)).toEqual({
        applied: true,
        record: finalSignOut,
      });
      const fake = fakeSlack();
      expect(
        yield* probeSlack(
          env,
          (token) => slackApi(token, fake.client),
          (params) => slackOAuth(params, fake.client),
        ),
      ).toMatchObject({ state: "absent" });
    }),
  ));

test("on-demand Slack token reading and probing renew expired grants and token_expired once, serialize concurrent callers, and redact tokens on error", () =>
  runEffect(
    Effect.gen(function* () {
      const env = yield* tempEnv;
      const now = yield* Clock.currentTimeMillis;

      const expired = makeGrant({
        signedInAt: now - 50_000,
        updatedAt: now - 50_000,
        expiresAt: now - 1000,
        accessToken: "xoxe.xoxp-1-stale-access",
        refreshToken: "xoxe-1-single-use-refresh",
      });
      yield* writeSlackGrantRecord(env, expired);

      const fake = fakeSlack();
      const gate = yield* Deferred.make<void>();
      let oauthStarted = 0;
      fake.after((method) =>
        method === "oauth.v2.access"
          ? Effect.sync(() => {
              oauthStarted += 1;
            }).pipe(Effect.andThen(Deferred.await(gate)))
          : Effect.void,
      );
      const api = (token: string) => slackApi(token, fake.client);
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);

      const f1 = yield* Effect.forkChild(slackUserToken(env, api, oauth));
      const f2 = yield* Effect.forkChild(slackUserToken(env, api, oauth));
      const f3 = yield* Effect.forkChild(probeSlack(env, api, oauth));
      const f4 = yield* Effect.forkChild(slackUserToken(env, api, oauth));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const [t1, t2, p3, t4] = yield* Effect.all([
        Fiber.join(f1),
        Fiber.join(f2),
        Fiber.join(f3),
        Fiber.join(f4),
      ]);
      expect(oauthStarted).toBe(1);
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);
      expect(t1).toBe("xoxe.xoxp-1-access-1");
      expect(t2).toBe("xoxe.xoxp-1-access-1");
      expect(t4).toBe("xoxe.xoxp-1-access-1");
      expect(p3).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      const afterConcurrent = yield* readSlackGrantRecord(env);
      expect(afterConcurrent).toMatchObject({
        kind: "grant",
        generation: 2,
        accessToken: "xoxe.xoxp-1-access-1",
        refreshToken: "xoxe-1-refresh-1",
      });

      const fake2 = fakeSlack();
      let authCalls = 0;
      const api2 = (token: string) => {
        const inner = slackApi(token, fake2.client);
        return {
          ...inner,
          tokenOwner: () =>
            Effect.suspend(() => {
              authCalls += 1;
              if (authCalls === 1) {
                return Effect.fail("Slack auth.test: token_expired");
              }
              return inner.tokenOwner();
            }),
        };
      };
      const oauth2 = (params: Record<string, string>) => slackOAuth(params, fake2.client);
      const probed = yield* probeSlack(env, api2, oauth2);
      expect(probed).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      expect(Arr.filter(fake2.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);

      const fake3 = fakeSlack();
      const alwaysExpiredApi = (token: string) => ({
        ...slackApi(token, fake3.client),
        tokenOwner: () => Effect.fail("Slack auth.test: token_expired"),
      });
      const oauth3 = (params: Record<string, string>) => slackOAuth(params, fake3.client);
      const stillBroken = yield* probeSlack(env, alwaysExpiredApi, oauth3);
      expect(stillBroken).toMatchObject({
        state: "broken",
        detail: "Slack auth.test: token_expired",
      });
      expect(Arr.filter(fake3.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);

      const secretAccess = "opaque-access-secret-999";
      const secretRefresh = "opaque-refresh-secret-888";
      const env2 = yield* tempEnv;
      yield* writeSlackGrantRecord(
        env2,
        makeGrant({
          signedInAt: now - 50_000,
          updatedAt: now - 50_000,
          expiresAt: now - 1000,
          accessToken: secretAccess,
          refreshToken: secretRefresh,
        }),
      );
      const leakyOAuth = () => Effect.fail(`oauth failed for ${secretRefresh} and ${secretAccess}`);
      const tokenErr = yield* slackUserToken(env2, api, leakyOAuth).pipe(Effect.flip);
      expect(tokenErr).not.toContain(secretAccess);
      expect(tokenErr).not.toContain(secretRefresh);
      const probeErr = yield* probeSlack(env2, api, leakyOAuth);
      expect(probeErr).toMatchObject({ state: "broken" });
      expect(probeErr.detail).not.toContain(secretAccess);
      expect(probeErr.detail).not.toContain(secretRefresh);

      const env3 = yield* tempEnv;
      yield* writeSlackGrantRecord(
        env3,
        makeGrant({
          signedInAt: now,
          updatedAt: now,
          expiresAt: now + 3_600_000,
          accessToken: secretAccess,
          refreshToken: secretRefresh,
        }),
      );
      const leakyApi = (token: string) => ({
        ...slackApi(token, fake.client),
        tokenOwner: () => Effect.fail(`api failed for ${secretAccess} and ${secretRefresh}`),
      });
      const apiErr = yield* slackUserToken(env3, leakyApi, oauth).pipe(Effect.flip);
      expect(apiErr).not.toContain(secretAccess);
      expect(apiErr).not.toContain(secretRefresh);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("legacy slack-user.env-only Machines stay readable as non-refreshable and Slack fix text does not claim Desktop must be opened to renew", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = yield* tempEnv;
      const legacyFile = slackUserEnvPath(env);
      yield* fs.makeDirectory(`${env.home}/.config/collie`, { recursive: true });
      yield* fs.writeFileString(
        legacyFile,
        "SLACK_USER_TOKEN=xoxe.xoxp-1-legacy-token\nSLACK_USER_ID=U456\nSLACK_TEAM_ID=T123\nSLACK_USER_SCOPES=chat:write,channels:read,groups:read,reactions:write,reactions:read,channels:history,groups:history,search:read\n",
        { mode: 0o600 },
      );

      const fake = fakeSlack();
      const api = (token: string) => slackApi(token, fake.client);
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);

      expect(yield* probeSlack(env, api, oauth)).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      expect(yield* slackUserToken(env, api, oauth)).toBe("xoxe.xoxp-1-legacy-token");

      fake.refuse("token_expired");
      const broken = yield* probeSlack(env, api, oauth);
      expect(broken).toEqual({
        state: "broken",
        detail: "Slack auth.test: token_expired",
        fix: SLACK_FIX,
      });
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);
      expect(SLACK_FIX).not.toMatch(/open desktop to renew/i);
      expect(broken.state === "broken" ? broken.fix : "").not.toMatch(/open desktop to renew/i);
    }),
  ));

test("host background refresher proactively renews expiring Slack grants with Desktop absent and keeps Slack usable past original expiry", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const startMs = epochMs("2026-12-18T08:00:00Z");
      yield* TestClock.setTime(startMs);

      const env = rig.pluginEnv();
      const originalExpiry = startMs + 90 * 60_000;
      const initial = makeGrant({
        signedInAt: startMs,
        updatedAt: startMs,
        generation: 1,
        expiresAt: originalExpiry,
        accessToken: "xoxe.xoxp-1-initial-bg",
        refreshToken: "xoxe-1-refresh-bg-1",
      });
      yield* writeSlackGrantRecord(env, initial);

      const fake = fakeSlack();
      const api = (token: string) => slackApi(token, fake.client);
      const oauth = (params: Record<string, string>) => slackOAuth(params, fake.client);
      const rounds = yield* Queue.unbounded<void>();
      const noGitlab: Runner<never> = () =>
        Queue.offer(rounds, undefined).pipe(Effect.as({ code: 1, stdout: "" }));

      const fiber = yield* Effect.forkScoped(connectionRefresh(env, { run: noGitlab, oauth }));

      yield* Queue.take(rounds);
      yield* Effect.yieldNow;
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(0);

      for (let i = 0; i < 7; i += 1) {
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Queue.take(rounds);
      }
      yield* Effect.yieldNow;
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);

      const renewed = yield* readSlackGrantRecord(env);
      expect(renewed).toMatchObject({
        kind: "grant",
        generation: 2,
        accessToken: "xoxe.xoxp-1-access-1",
        refreshToken: "xoxe-1-refresh-1",
      });
      expect((yield* fs.stat(slackGrantPath(env))).mode & 0o777).toBe(0o600);
      expect((yield* fs.stat(slackUserEnvPath(env))).mode & 0o777).toBe(0o600);
      expect(yield* fs.readFileString(slackUserEnvPath(env))).toContain(
        "SLACK_USER_TOKEN=xoxe.xoxp-1-access-1",
      );

      yield* TestClock.adjust(Duration.minutes(60));
      expect(yield* probeSlack(env, api, oauth)).toEqual({
        state: "ok",
        account: "Example Co",
        detail: "Posts as sam in Example Co",
      });
      expect(yield* slackUserToken(env, api, oauth)).toBe("xoxe.xoxp-1-access-1");
      expect(Arr.filter(fake.calls, (c) => c.method === "oauth.v2.access")).toHaveLength(1);

      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("host background refresher renews GitLab OAuth2 logins within 30 minutes of expiry, invalidates forge probe cache, and leaves PATs untouched", () =>
  runEffect(
    Effect.gen(function* () {
      clearConnectionProbeCache();
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const startMs = epochMs("2026-12-18T08:00:00Z");
      yield* TestClock.setTime(startMs);
      const env = rig.pluginEnv();

      let oauthExpiry = "18 Dec 26 09:00 UTC";
      let refreshCalls = 0;
      let apiUserCalls = 0;
      const rounds = yield* Queue.unbounded<void>();
      const oauthRun: Runner<never> = (cmd, args) =>
        Effect.gen(function* () {
          if (cmd === "glab" && args[0] === "config" && args[2] === "oauth2_expiry_date") {
            const out = { code: 0, stdout: `${oauthExpiry}\n` };
            yield* Queue.offer(rounds, undefined);
            return out;
          }
          if (cmd === "glab" && args[0] === "config" && args[2] === "token") {
            return { code: 0, stdout: "gl-oauth-token\n" };
          }
          if (cmd === "glab" && args[0] === "auth" && args[1] === "status") {
            refreshCalls += 1;
            oauthExpiry = "18 Dec 26 11:00 UTC";
            return { code: 0, stdout: "Logged in\n" };
          }
          if (cmd === "glab" && args[0] === "api" && args[3] === "user") {
            apiUserCalls += 1;
            return { code: 0, stdout: '{"username":"mk"}' };
          }
          return { code: 1, stdout: "" };
        });

      const readGitlab = () =>
        readConnections(Arr.filter(connectionProbes(env, oauthRun), (p) => p.id === "gitlab"));

      const fiber = yield* Effect.forkScoped(connectionRefresh(env, { run: oauthRun }));

      yield* Queue.take(rounds);
      yield* Effect.yieldNow;
      expect(refreshCalls).toBe(0);

      for (let i = 0; i < 5; i += 1) {
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Queue.take(rounds);
        yield* Effect.yieldNow;
      }
      expect(refreshCalls).toBe(0);

      yield* TestClock.adjust(Duration.seconds(4 * 60 + 50));
      expect(yield* readGitlab()).toMatchObject([{ id: "gitlab", reading: { state: "ok" } }]);
      expect(apiUserCalls).toBe(1);
      expect(yield* readGitlab()).toMatchObject([{ id: "gitlab", reading: { state: "ok" } }]);
      expect(apiUserCalls).toBe(1);

      yield* TestClock.adjust(Duration.seconds(10));
      yield* Queue.take(rounds);
      yield* Effect.yieldNow;
      expect(refreshCalls).toBe(1);

      expect(yield* readGitlab()).toMatchObject([{ id: "gitlab", reading: { state: "ok" } }]);
      expect(apiUserCalls).toBe(2);

      yield* Fiber.interrupt(fiber);

      let patRefreshCalls = 0;
      const patRounds = yield* Queue.unbounded<void>();
      const patRun: Runner<never> = (cmd, args) =>
        Effect.gen(function* () {
          if (cmd === "glab" && args[0] === "config" && args[2] === "oauth2_expiry_date") {
            yield* Queue.offer(patRounds, undefined);
            return { code: 1, stdout: "" };
          }
          if (cmd === "glab" && args[0] === "config" && args[2] === "token") {
            return { code: 0, stdout: "glpat-static-token\n" };
          }
          if (cmd === "glab" && args[0] === "auth" && args[1] === "status") {
            patRefreshCalls += 1;
            return { code: 0, stdout: "Logged in\n" };
          }
          return { code: 1, stdout: "" };
        });

      const patFiber = yield* Effect.forkScoped(connectionRefresh(env, { run: patRun }));
      yield* Queue.take(patRounds);
      yield* Effect.yieldNow;
      for (let i = 0; i < 3; i += 1) {
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Queue.take(patRounds);
        yield* Effect.yieldNow;
      }
      expect(patRefreshCalls).toBe(0);
      yield* Fiber.interrupt(patFiber);

      let expiredRefreshCalls = 0;
      const expiredRounds = yield* Queue.unbounded<void>();
      const expiredRun: Runner<never> = (cmd, args) =>
        Effect.gen(function* () {
          if (cmd === "glab" && args[0] === "config" && args[2] === "oauth2_expiry_date") {
            yield* Queue.offer(expiredRounds, undefined);
            return { code: 0, stdout: "18 Dec 26 07:30 UTC\n" };
          }
          if (cmd === "glab" && args[0] === "config" && args[2] === "token") {
            return { code: 0, stdout: "gl-expired-oauth-token\n" };
          }
          if (cmd === "glab" && args[0] === "auth" && args[1] === "status") {
            expiredRefreshCalls += 1;
            return { code: 0, stdout: "Logged in\n" };
          }
          return { code: 1, stdout: "" };
        });

      const expiredFiber = yield* Effect.forkScoped(connectionRefresh(env, { run: expiredRun }));
      yield* Queue.take(expiredRounds);
      yield* Effect.yieldNow;
      expect(expiredRefreshCalls).toBe(1);
      yield* Fiber.interrupt(expiredFiber);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
