import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
} from "effect";
import * as Arr from "effect/Array";
import { flow } from "effect/Function";
import * as Str from "effect/String";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { TestClock } from "effect/testing";
import { agentStartRefusal } from "../src/agent-start";
import { readIssues } from "../src/backlog";
import { writeConfigValue } from "../src/config";
import { makeConnectionHealth } from "../src/connection-health";
import { connectionRefresh } from "../src/connection-refresh";
import { foundationLayer, PARK_CAUSE, PARKED, registryLayer } from "../src/engine";
import { ForgeHttp, forgeHttpTest } from "../src/forge/http";
import type { ForgeLogin } from "../src/forge/http";
import { Notifier } from "../src/notify";
import { passedOver } from "../src/heal";
import { reconcileReviewSlack, reviewSlackTrouble } from "../src/review-slack";
import { RunRecords } from "../src/run-records";
import { Agents, agentsLayer } from "../src/agents";
import { contentOf, Host, Run, WorkflowError } from "../src/sdk";
import { slackApi } from "../src/slack";
import { SLACK_FIX } from "../src/slack-credentials";
import { writeSlackGrantRecord } from "../src/slack-grant";
import { Store } from "../src/store";
import { Herdr } from "../src/herdr";
import { deliver } from "../workflows/delivering";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { FORGE_HOST, forgeOnPath, serveForges } from "./support/forge";
import { Rig } from "./support/recorder";
import { fakeSlack, signedInToSlack } from "./support/slack";

const encodeJson = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

test("ForgeHttp persistent 401 after retry raises a host ConnectionAlert for gitlab and github naming host and re-login", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (b) => b.restore());
      const gitlab = yield* forgeOnPath(bin, "gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "mk",
        revoked: true,
        mrs: [],
      });
      const github = yield* forgeOnPath(bin, "github", {
        installed: true,
        loggedIn: [FORGE_HOST.github],
        login: "mk",
        revoked: true,
        mrs: [],
      });
      const api = yield* serveForges(gitlab, github);
      const env = rig.pluginEnv();
      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
        probe: (id) =>
          Effect.succeed({
            state: "ok" as const,
            account: "mk",
            detail: `${id} cached ok`,
          }),
      });

      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
        onConnectionReading: (id, reading, runId) =>
          health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
        onConnectionFailure: (id, reason, opts) =>
          health.reportFailure(id, reason, opts).pipe(Effect.asVoid),
      }).pipe(
        Layer.provide(
          ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
        ),
      );

      yield* exec(["git", "init", "--quiet", rig.projectDir]);
      yield* exec([
        "git",
        "-C",
        rig.projectDir,
        "remote",
        "add",
        "origin",
        `https://${FORGE_HOST.gitlab}/owner/repo.git`,
      ]);

      const glAnswer = yield* Effect.gen(function* () {
        const host = yield* Host;
        return yield* host.readMergeRequest({
          cwd: rig.projectDir,
          mr: `https://${FORGE_HOST.gitlab}/owner/repo/-/merge_requests/1`,
        });
      }).pipe(Effect.provide(layer));
      expect(glAnswer._tag).toBe("Unreadable");

      const glAlerts = yield* health.alerts;
      const glAlert = Option.getOrUndefined(Arr.findFirst(glAlerts, (a) => a.id === "gitlab"));
      expect(glAlert).toBeDefined();
      expect(glAlert?.state).toBe("broken");
      expect(glAlert?.detail).toContain(FORGE_HOST.gitlab);
      expect(glAlert?.fix).toContain("glab auth login");

      yield* exec([
        "git",
        "-C",
        rig.projectDir,
        "remote",
        "set-url",
        "origin",
        `https://${FORGE_HOST.github}/owner/repo.git`,
      ]);
      const ghAnswer = yield* Effect.gen(function* () {
        const host = yield* Host;
        return yield* host.readMergeRequest({
          cwd: rig.projectDir,
          mr: `https://${FORGE_HOST.github}/owner/repo/pull/1`,
        });
      }).pipe(Effect.provide(layer));
      expect(ghAnswer._tag).toBe("Unreadable");

      const ghAlerts = yield* health.alerts;
      const ghAlert = Option.getOrUndefined(Arr.findFirst(ghAlerts, (a) => a.id === "github"));
      expect(ghAlert).toBeDefined();
      expect(ghAlert?.state).toBe("broken");
      expect(ghAlert?.detail).toContain(FORGE_HOST.github);
      expect(ghAlert?.fix).toContain("gh auth login");
    }).pipe(Effect.scoped),
  ));

test("ForgeHttp reports missing token after a previously ready login", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const failures: Array<{ forge: string; host: string; reason: string; fix: string }> = [];
      let currentToken: string | null = "glpat-valid";
      const login: ForgeLogin = {
        forge: "gitlab",
        host: "gitlab.example.com",
        key: "gitlab:gitlab.example.com",
        display: "GitLab",
        cli: "glab",
        notReady: "no GitLab login on this Machine",
        relogin: "glab auth login --hostname gitlab.example.com",
        token: () => Effect.succeed(currentToken),
        expiry: () => Effect.succeed(null),
        refresh: () => Effect.succeed(false),
      };
      const httpLayer = forgeHttpTest(
        () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
        globalThis.fetch,
        (failure) =>
          Effect.sync(() => {
            failures.push(failure);
          }),
      );
      const result = yield* Effect.gen(function* () {
        const http = yield* ForgeHttp;
        const ok = yield* http.ask(login, rig.projectDir, () => Promise.resolve("ok"));
        expect(ok.ok).toBe(true);
        currentToken = null;
        yield* http.recheck(login, rig.projectDir);
        return yield* http.ask(login, rig.projectDir, () => Promise.resolve("ok"));
      }).pipe(Effect.provide(httpLayer));
      expect(result.ok).toBe(false);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.forge).toBe("gitlab");
      expect(failures[0]?.host).toBe("gitlab.example.com");
      expect(failures[0]?.fix).toContain("glab auth login");
    }).pipe(Effect.scoped),
  ));

test("backlog readIssues and agentStartRefusal inherit the host ForgeHttp auth-failure hook", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (b) => b.restore());
      const gitlab = yield* forgeOnPath(bin, "gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "mk",
        revoked: true,
        mrs: [],
      });
      const github = yield* forgeOnPath(bin, "github", {
        installed: true,
        loggedIn: [FORGE_HOST.github],
        login: "mk",
        revoked: true,
        mrs: [],
      });
      const api = yield* serveForges(gitlab, github);
      const env = rig.pluginEnv();
      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
        probe: (id) =>
          Effect.succeed({
            state: "ok" as const,
            account: "mk",
            detail: `${id} cached ok`,
          }),
      });

      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
        onConnectionReading: (id, reading, runId) =>
          health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
        onConnectionFailure: (id, reason, opts) =>
          health.reportFailure(id, reason, opts).pipe(Effect.asVoid),
      }).pipe(
        Layer.provide(
          ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
        ),
      );

      const read = yield* readIssues(env, `${FORGE_HOST.gitlab}/owner/repo`, [1]).pipe(
        Effect.provide(layer),
      );
      expect(read.ok).toBe(false);

      const glAlert = Option.getOrUndefined(
        Arr.findFirst(yield* health.alerts, (a) => a.id === "gitlab"),
      );
      expect(glAlert).toBeDefined();
      expect(glAlert?.state).toBe("broken");
      expect(glAlert?.detail).toContain(FORGE_HOST.gitlab);
      expect(glAlert?.fix).toContain("glab auth login");

      yield* exec(["git", "init", "--quiet", rig.projectDir]);
      yield* exec(["git", "-C", rig.projectDir, "config", "user.email", "mk@cego.dk"]);
      yield* exec(["git", "-C", rig.projectDir, "config", "user.name", "MK"]);
      yield* exec([
        "git",
        "-C",
        rig.projectDir,
        "commit",
        "--allow-empty",
        "-m",
        "init",
        "--quiet",
      ]);
      yield* exec([
        "git",
        "-C",
        rig.projectDir,
        "remote",
        "add",
        "origin",
        `https://${FORGE_HOST.github}/owner/repo.git`,
      ]);

      const refusal = yield* agentStartRefusal(
        env,
        {
          id: "review",
          title: "Review",
          description: "Review a change",
          layer: "shipped",
          path: `${rig.projectDir}/review.workflow.ts`,
          revision: "rev-1",
          outcome: null,
          inputs: [
            {
              name: "target",
              required: true,
              strategy: "diff-target",
              schema: { type: "string" },
              limits: [],
            },
          ],
        },
        { text: {}, json: {} },
        { named: rig.projectDir, fix: "" },
      ).pipe(Effect.provide(layer));
      expect(refusal).not.toBeNull();

      const ghAlert = Option.getOrUndefined(
        Arr.findFirst(yield* health.alerts, (a) => a.id === "github"),
      );
      expect(ghAlert).toBeDefined();
      expect(ghAlert?.state).toBe("broken");
      expect(ghAlert?.detail).toContain(FORGE_HOST.github);
      expect(ghAlert?.fix).toContain("gh auth login");
    }).pipe(Effect.scoped),
  ));

test("reconcileReviewSlack auth/scope failures raise a Slack ConnectionAlert without tucking onto waiting status, while correlation misses do not alert", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
        probe: () =>
          Effect.succeed({
            state: "ok" as const,
            account: "Example Co",
            detail: "Posts as sam in Example Co",
          }),
      });
      const target = "https://gitlab.cego.dk/mk/collie/-/merge_requests/7";

      for (const count of [0, 2]) {
        const fake = fakeSlack();
        fake.messages(
          Array.from({ length: count }, (_, index) => ({
            channel: "C456",
            ts: `1794474000.00000${index}`,
            text: `Review ${target}`,
          })),
        );
        const file = `${yield* fs.makeTempDirectoryScoped()}/slack-${count}.json`;
        const said = yield* reconcileReviewSlack({
          file,
          url: target,
          created: Effect.succeed("2026-11-11T08:00:00Z"),
          wanted: ["eyes"],
          api: Effect.succeed(slackApi("xoxp-fixture", fake.client)),
          onConnectionFailure: (reason) =>
            health
              .reportFailure("slack", reason, { runId: "run-corr", fix: SLACK_FIX })
              .pipe(Effect.asVoid),
        });
        expect(said).toBe(count === 0 ? "no Slack message found" : "2 messages mention it");
        expect(yield* health.alerts).toEqual([]);
      }

      for (const errorCode of ["token_expired", "invalid_auth", "missing_scope"] as const) {
        yield* health.clearIntentional("slack");
        const fake = fakeSlack();
        fake.messages([{ channel: "C456", ts: "1794474000.000001", text: `Review ${target}` }]);
        fake.refuse(errorCode, "reactions.add");
        const file = `${yield* fs.makeTempDirectoryScoped()}/slack-${errorCode}.json`;
        const said = yield* reconcileReviewSlack({
          file,
          url: target,
          created: Effect.succeed("2026-11-11T08:00:00Z"),
          wanted: ["eyes"],
          api: Effect.succeed(slackApi("xoxp-fixture", fake.client)),
          onConnectionFailure: (reason) =>
            health
              .reportFailure("slack", reason, { runId: `run-${errorCode}`, fix: SLACK_FIX })
              .pipe(Effect.asVoid),
        });
        expect(said).toContain(errorCode);
        expect(yield* reviewSlackTrouble(file)).toBeUndefined();
        const alerts = yield* health.alerts;
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.id).toBe("slack");
        expect(alerts[0]?.state).toBe("broken");
        expect(alerts[0]?.detail).toContain(errorCode);
        expect(alerts[0]?.fix).toBe(SLACK_FIX);
      }
    }).pipe(Effect.scoped),
  ));

test("notify, shareForApproval, and slackTarget raise Slack ConnectionAlerts on absent/broken/auth failures", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const env = rig.pluginEnv();
      yield* writeConfigValue(env.userDir, "slack.notification_channel", "C456");

      const fake = fakeSlack();
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (b) => b.restore());
      const gitlab = yield* forgeOnPath(bin, "gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "mk",
        mrs: [
          {
            project: `${FORGE_HOST.gitlab}/owner/repo`,
            iid: "9",
            title: "Ship it",
            sourceBranch: "feat",
            targetBranch: "main",
            state: "open",
          },
        ],
      });
      const api = yield* serveForges(gitlab);
      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
      });
      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
        slack: (token) => slackApi(token, fake.client),
        onConnectionReading: (id, reading, runId) =>
          health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
        onConnectionFailure: (id, reason, opts) =>
          health.reportFailure(id, reason, opts).pipe(Effect.asVoid),
      }).pipe(
        Layer.provide(
          ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: api })),
        ),
      );

      yield* Effect.gen(function* () {
        const store = yield* Store;
        const notifier = yield* Notifier;
        const host = yield* Host;

        yield* store.admit({
          request: "req-absent",
          run: "run-slack-absent",
          workflow: "plan",
          project: env.cwd,
          input: {},
          provenance: {},
          options: {},
          generation: "g",
          execution: "exec-absent",
          task: null,
          parent: null,
          placing: encodeJson({ from: env.cwd, taskLabel: null }),
        });
        yield* notifier.notify("run-slack-absent", "run-done", "finished");
        const absentAlerts = yield* health.alerts;
        expect(Arr.some(absentAlerts, (a) => a.id === "slack")).toBe(true);

        yield* health.clearIntentional("slack");
        yield* signedInToSlack(env, "U456");
        fake.refuse("missing_scope", "chat.postMessage");
        yield* store.admit({
          request: "req-scope",
          run: "run-slack-scope",
          workflow: "plan",
          project: env.cwd,
          input: {},
          provenance: {},
          options: {},
          generation: "g",
          execution: "exec-scope",
          task: null,
          parent: null,
          placing: encodeJson({ from: env.cwd, taskLabel: null }),
        });
        yield* notifier.notify("run-slack-scope", "run-done", "finished");
        const scopeAlerts = yield* health.alerts;
        expect(
          Arr.some(scopeAlerts, (a) => a.id === "slack" && Str.includes("missing_scope")(a.detail)),
        ).toBe(true);

        yield* health.clearIntentional("slack");
        fake.refuse("token_expired", "auth.test");
        const targetErr = yield* host
          .slackTarget("https://example.slack.com/archives/C456/p1794474000000001")
          .pipe(Effect.flip);
        expect(targetErr.reason).toContain("token_expired");
        expect(Arr.some(yield* health.alerts, (a) => a.id === "slack")).toBe(true);

        yield* health.clearIntentional("slack");
        fake.refuse(null);
        const badLink = yield* host.slackTarget("not-a-permalink").pipe(Effect.flip);
        expect(badLink.reason).toContain("not a Slack message permalink");
        expect(yield* health.alerts).toEqual([]);

        yield* health.clearIntentional("slack");
        yield* store.admit({
          request: "req-share",
          run: "run-slack-share",
          workflow: "release",
          project: env.cwd,
          input: {},
          provenance: {},
          options: {},
          generation: "g",
          execution: "exec-share",
          task: null,
          parent: null,
          placing: encodeJson({ from: env.cwd, taskLabel: null }),
        });
        yield* host.mergeRequest(
          "run-slack-share",
          `https://${FORGE_HOST.gitlab}/owner/repo/-/merge_requests/9`,
        );
        fake.refuse("invalid_auth", "chat.postMessage");
        const shared = yield* host.shareForApproval({
          runId: "run-slack-share",
          cwd: rig.projectDir,
          channel: "C456",
        });
        expect(shared.posted).toBe(false);
        expect(shared.why).toContain("invalid_auth");
        expect(Arr.some(yield* health.alerts, (a) => a.id === "slack")).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("terminal Slack refresh failure (invalid_refresh_token with no newer peer grant) raises a Slack ConnectionAlert", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const env = rig.pluginEnv();
      const t0 = 1_797_595_200_000;
      yield* TestClock.setTime(t0);
      yield* writeSlackGrantRecord(env, {
        kind: "grant",
        sessionId: "sess-1",
        signedInAt: t0 - 10_000,
        generation: 1,
        updatedAt: t0 - 10_000,
        clientId: "client-1",
        accessToken: "xoxe.xoxp-old",
        refreshToken: "xoxe-1-revoked",
        expiresAt: t0 + 10 * 60_000,
        userId: "U456",
        userName: "sam",
        teamId: "T123",
        teamName: "Example Co",
        scopes: "chat:write",
      });
      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
      });
      const rounds = yield* Queue.unbounded<void>();
      const fiber = yield* Effect.forkScoped(
        connectionRefresh(env, {
          run: () => Queue.offer(rounds, undefined).pipe(Effect.as({ code: 1, stdout: "" })),
          oauth: () => Effect.fail("Slack oauth.v2.access: invalid_refresh_token"),
          slackPeers: {
            installation: "a-host",
            livePeerInstallations: Effect.succeed(["b-host"]),
            queryPeers: Effect.succeed([]),
            pushToPeers: () => Effect.void,
          },
          connectionHealth: health,
        }),
      );
      yield* Queue.take(rounds);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);

      const alerts = yield* health.alerts;
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.id).toBe("slack");
      expect(alerts[0]?.state).toBe("broken");
      expect(alerts[0]?.detail).toContain("invalid_refresh_token");
      expect(alerts[0]?.fix).toBe(SLACK_FIX);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("Helle 401, 403, and missing/invalid credentials during claim, holders, and release raise a host ConnectionAlert for helle", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const env = rig.pluginEnv();
      let status = 401;
      let holder: { user_id: string } | null = null;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch: (request) => {
              const url = new URL(request.url);
              if (status !== 200) {
                return Response.json({ detail: "auth rejected" }, { status });
              }
              if (url.pathname === "/api/v1/me") {
                return Response.json({ user_id: "mk" });
              }
              if (url.pathname === "/api/v1/projects") {
                return Response.json([{ slug: "collie", group: "cego", holder, queue: [] }]);
              }
              if (url.pathname === "/api/v1/projects/collie") {
                return Response.json({ slug: "collie", group: "cego", holder, queue: [] });
              }
              if (url.pathname === "/api/v1/projects/collie/claim") {
                holder = { user_id: "mk" };
                return Response.json({ position: 0, already_queued: false });
              }
              if (url.pathname === "/api/v1/projects/collie/release") {
                holder = null;
                return Response.json({ ok: true });
              }
              return new Response("not found", { status: 404 });
            },
          }),
        ),
        (s) => Effect.promise(() => s.stop(true)),
      );
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const helleEnvFile = `${rig.root}/helle.env`;

      yield* exec(["git", "init", "--quiet", rig.projectDir]);
      yield* exec([
        "git",
        "-C",
        rig.projectDir,
        "remote",
        "add",
        "origin",
        "https://gitlab.cego.dk/cego/collie.git",
      ]);

      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
      });
      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
        onConnectionReading: (id, reading, runId) =>
          health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
        onConnectionFailure: (id, reason, opts) =>
          health.reportFailure(id, reason, opts).pipe(Effect.asVoid),
      }).pipe(
        Layer.provide(
          ConfigProvider.layerAdd(
            ConfigProvider.fromUnknown({
              HOME: rig.root,
              HELLE_ENV_FILE: helleEnvFile,
              COLLIE_HELLE_URL: baseUrl,
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const host = yield* Host;

        const missingErr = yield* host
          .holders({ runId: "run-helle-missing", cwd: rig.projectDir })
          .pipe(Effect.flip);
        expect(missingErr.reason).toContain("helle credentials");
        expect(Arr.some(yield* health.alerts, (a) => a.id === "helle")).toBe(true);

        yield* health.clearIntentional("helle");
        yield* fs.writeFileString(helleEnvFile, "HELLE_API_TOKEN=secret-token\n");
        status = 401;
        const claimErr = yield* host
          .claim({
            runId: "run-helle-401",
            cwd: rig.projectDir,
            adopting: Effect.succeed(false),
            say: () => Effect.void,
          })
          .pipe(Effect.flip);
        expect(claimErr.reason).toContain("401");
        expect(
          Arr.some(yield* health.alerts, (a) => a.id === "helle" && Str.includes("401")(a.detail)),
        ).toBe(true);

        yield* health.clearIntentional("helle");
        status = 403;
        const holdersErr = yield* host
          .holders({ runId: "run-helle-403", cwd: rig.projectDir })
          .pipe(Effect.flip);
        expect(holdersErr.reason).toContain("403");
        expect(
          Arr.some(yield* health.alerts, (a) => a.id === "helle" && Str.includes("403")(a.detail)),
        ).toBe(true);

        yield* health.clearIntentional("helle");
        status = 200;
        const claimed = yield* host.claim({
          runId: "run-helle-release",
          cwd: rig.projectDir,
          adopting: Effect.succeed(false),
          say: () => Effect.void,
        });
        expect("slugs" in claimed && claimed.slugs).toEqual(["collie"]);
        status = 401;
        const remaining = yield* host.release("run-helle-release");
        expect(remaining).toEqual(["collie"]);
        expect(
          Arr.some(yield* health.alerts, (a) => a.id === "helle" && Str.includes("401")(a.detail)),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("host.verify raises a docker ConnectionAlert on container registry auth errors and ignores ordinary failures", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const env = rig.pluginEnv();

      yield* exec(["git", "init", "--quiet", rig.projectDir]);
      yield* exec(["git", "-C", rig.projectDir, "config", "user.email", "mk@cego.dk"]);
      yield* exec(["git", "-C", rig.projectDir, "config", "user.name", "MK"]);
      yield* fs.writeFileString(`${rig.projectDir}/README.md`, "hello\n");
      yield* exec(["git", "-C", rig.projectDir, "add", "."]);
      yield* exec(["git", "-C", rig.projectDir, "commit", "-m", "init", "--quiet"]);

      const health = yield* makeConnectionHealth({
        stateDir: rig.stateDir,
        userDir: rig.userDir,
        probe: () =>
          Effect.succeed({
            state: "absent" as const,
            detail: "no Docker config",
            fix: "run docker login <registry>",
          }),
      });
      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
        onConnectionReading: (id, reading, runId) =>
          health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
        onConnectionFailure: (id, reason, opts) =>
          health.reportFailure(id, reason, opts).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const store = yield* Store;
        const host = yield* Host;
        const records = yield* RunRecords;
        const runId = "run-docker-verify";
        yield* store.admit({
          request: "req-docker-verify",
          run: runId,
          workflow: "implement",
          project: rig.projectDir,
          input: {},
          provenance: {},
          options: { cwd: rig.projectDir },
          generation: "g",
          execution: "exec-docker-verify",
          task: null,
          parent: null,
          placing: encodeJson({ from: rig.projectDir, taskLabel: null }),
        });
        yield* records.put(
          runId,
          "evidence/approved.json",
          encodeJson([
            {
              name: "ordinary-unit",
              executable: "sh",
              argv: [
                "-c",
                'echo "FAIL test/auth.test.ts: expected 200, received 401 unauthorized: authentication required" >&2; exit 1',
              ],
              cwd: rig.projectDir,
            },
            {
              name: "registry-cli-password",
              executable: "sh",
              argv: [
                "-c",
                "echo 'docker: Error response from daemon: Head \"https://registry.cego.dk/v2/cego/app/manifests/latest\": unknown: Go to https://registry.cego.dk to get your CLI password' >&2; exit 125",
              ],
              cwd: rig.projectDir,
            },
            {
              name: "registry-unauthorized",
              executable: "sh",
              argv: [
                "-c",
                "echo 'Error response from daemon: Head \"https://ghcr.io/v2/acme/svc/manifests/latest\": unauthorized: authentication required' >&2; exit 1",
              ],
              cwd: rig.projectDir,
            },
          ]),
        );

        const ordinary = yield* host.verify({
          runId,
          name: "ordinary-unit",
          cwd: rig.projectDir,
          pass: "gate",
        });
        expect(ordinary.result).toBe("fail");
        expect(yield* health.alerts).toEqual([]);

        const cego = yield* host.verify({
          runId,
          name: "registry-cli-password",
          cwd: rig.projectDir,
          pass: "gate",
        });
        expect(cego.result).toBe("fail");
        const cegoAlert = Option.getOrUndefined(
          Arr.findFirst(yield* health.alerts, (a) => a.id === "docker"),
        );
        expect(cegoAlert).toBeDefined();
        expect(cegoAlert?.detail).toContain("registry.cego.dk");
        expect(cegoAlert?.fix).toBe("docker login registry.cego.dk");

        yield* health.clearIntentional("docker");
        const ghcr = yield* host.verify({
          runId,
          name: "registry-unauthorized",
          cwd: rig.projectDir,
          pass: "gate",
        });
        expect(ghcr.result).toBe("fail");
        const ghcrAlert = Option.getOrUndefined(
          Arr.findFirst(yield* health.alerts, (a) => a.id === "docker"),
        );
        expect(ghcrAlert).toBeDefined();
        expect(ghcrAlert?.detail).toContain("ghcr.io");
        expect(ghcrAlert?.fix).toBe("docker login ghcr.io");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

const runDeliverCheckCase = (runId: string, script: string) =>
  Effect.gen(function* () {
    const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
    const fs = yield* FileSystem.FileSystem;
    const env = rig.pluginEnv();

    yield* exec(["git", "init", "--quiet", rig.projectDir]);
    yield* exec(["git", "-C", rig.projectDir, "config", "user.email", "mk@cego.dk"]);
    yield* exec(["git", "-C", rig.projectDir, "config", "user.name", "MK"]);
    yield* fs.writeFileString(`${rig.projectDir}/README.md`, "hello\n");
    yield* exec(["git", "-C", rig.projectDir, "add", "."]);
    yield* exec(["git", "-C", rig.projectDir, "commit", "-m", "init", "--quiet"]);

    const deliverContent = contentOf("## fix\nFix it.\n\n## cifix\nFix CI.\n\n## mr\nOpen MR.\n");
    const deliverFields = Schema.Struct({
      inputs: Schema.Struct({ outcome: Schema.String }),
      verify: Schema.String,
      iteration: Schema.String,
      max_iterations: Schema.String,
      findings: Schema.String,
      outcome: Schema.String,
      evidence: Schema.String,
      unreviewed: Schema.String,
      unsettled: Schema.String,
      mr: Schema.Struct({
        forge: Schema.String,
        noun: Schema.String,
        assignee: Schema.String,
        template: Schema.String,
        issues: Schema.String,
        existing: Schema.String,
        publish: Schema.String,
      }),
      target_repo: Schema.String,
    }).fields;
    const runDeliverCase = (runId: string, script: string) =>
      Effect.gen(function* () {
        const launched: Array<string> = [];
        const stateDir = `${rig.stateDir}/${runId}`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const layer = foundationLayer({
          dir: stateDir,
          userDir: rig.userDir,
          placing: { herdr: new Herdr(env), env },
        });
        const realAgents = agentsLayer({
          dir: stateDir,
          env,
          herdr: new Herdr(env),
          harness: "claude",
          model: "opus",
          permissions: "auto",
          compactAtTokens: 0,
          help: () => Effect.succeed(""),
        }).pipe(Layer.provide(layer));
        const agentsStub = Layer.effect(
          Agents,
          Effect.map(Agents, (real) => ({
            ...real,
            launch: (asked) =>
              Effect.sync(() => {
                launched.push(asked.operation);
              }).pipe(Effect.andThen(Effect.die(new Error(`fix-entered:${asked.operation}`)))),
          })),
        ).pipe(Layer.provide(realAgents));

        const wf = Workflow.make(`deliver-test-${runId}`, {
          payload: { runId: Schema.String },
          success: Schema.Void,
          error: WorkflowError,
          idempotencyKey: ({ runId: id }) => id,
        });
        const wfLayer = wf.toLayer(() =>
          Effect.gen(function* () {
            const host = yield* Host;
            const { final } = yield* host.evidence(runId, rig.projectDir);
            yield* deliver({
              cwd: rig.projectDir,
              source: { value: "test", kind: "work" },
              agent: "builder",
              role: "builder",
              input: { inputs: { outcome: "feature" }, verify: "" },
              checksNow: Effect.succeed(""),
              prompts: {
                fix: deliverContent.template("fix", deliverFields),
                ciFix: deliverContent.template("cifix", deliverFields),
                mr: deliverContent.template("mr", deliverFields),
              },
              opened: Schema.Struct({
                verdict: Schema.Literals(["clean", "findings"]),
                pushed: Schema.Boolean,
                mr_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
              }),
              outcome: Effect.succeed("feature"),
              outcomeJournaled: Effect.succeed("feature"),
              outputs: () => ({}),
              roots: [rig.projectDir],
              rallied: {
                on: final,
                reviewed: {
                  findings: [],
                  disputed: [],
                  dropped: [],
                  fixed: [],
                  summary: "clean",
                  verdict: "clean",
                },
                unreviewed: "",
                unsettled: [],
                disputes: [],
              },
              integrate: () => Effect.void,
              review: Effect.succeed(() =>
                Effect.succeed({
                  findings: [],
                  disputed: [],
                  dropped: [],
                  fixed: [],
                  summary: "clean",
                  verdict: "clean" as const,
                }),
              ),
            });
          }).pipe(Effect.provideService(Run, { id: runId, workflow: "implement" })),
        );

        return yield* Effect.gen(function* () {
          const store = yield* Store;
          const records = yield* RunRecords;
          const host = yield* Host;
          const { dir: rDir } = yield* host.place(runId);
          yield* fs.makeDirectory(rDir, { recursive: true });
          yield* store.admit({
            request: `req-${runId}`,
            run: runId,
            workflow: "implement",
            project: rig.projectDir,
            input: {},
            provenance: {},
            options: { cwd: rig.projectDir },
            generation: "g",
            execution: `exec-${runId}`,
            task: null,
            parent: null,
            placing: encodeJson({ from: rig.projectDir, taskLabel: null }),
          });
          yield* records.put(
            runId,
            "evidence/approved.json",
            encodeJson([
              {
                name: "docker-check",
                executable: "sh",
                argv: ["-c", script],
                cwd: rig.projectDir,
              },
            ]),
          );
          const engine = yield* WorkflowEngine.WorkflowEngine;
          let done = false;
          const fiber = yield* Effect.forkScoped(
            engine
              .execute(wf, {
                executionId: runId,
                payload: { runId },
              })
              .pipe(
                Effect.exit,
                Effect.ensuring(
                  Effect.sync(() => {
                    done = true;
                  }),
                ),
              ),
          );
          for (let i = 0; i < 400; i += 1) {
            const park = yield* records.control(PARKED, runId);
            if (park !== null || done) {
              yield* Fiber.interrupt(fiber);
              return {
                park,
                cause: yield* records.control(PARK_CAUSE, runId),
                launched,
              };
            }
            yield* Effect.sleep("25 millis");
          }
          yield* Fiber.interrupt(fiber);
          return {
            park: yield* records.control(PARKED, runId),
            cause: yield* records.control(PARK_CAUSE, runId),
            launched,
          };
        }).pipe(
          Effect.provide(wfLayer.pipe(Layer.provideMerge(agentsStub), Layer.provideMerge(layer))),
        );
      });

    return yield* runDeliverCase(runId, script);
  }).pipe(Effect.scoped);

test("delivering gate checks park immediately with login-missing on container registry auth errors (zero fix rounds, no Heal Run)", () =>
  runEffect(
    Effect.gen(function* () {
      const authCase = yield* runDeliverCheckCase(
        "run-deliver-docker-auth",
        "echo 'docker: Error response from daemon: Head \"https://registry.cego.dk/v2/cego/app/manifests/latest\": unknown: Go to https://registry.cego.dk to get your CLI password' >&2; exit 125",
      );
      expect(authCase.launched).toEqual([]);
      expect(authCase.cause).toBe("login-missing");
      expect(authCase.park).toContain("docker login registry.cego.dk");
      expect(
        passedOver({
          cause: "login-missing",
          isHeal: false,
          slices: false,
          on: true,
          waitsOnYou: false,
          recoveries: [],
        }),
      ).not.toBeNull();
    }),
  ));

test("delivering gate checks enter fix rounds on ordinary check failures", () =>
  runEffect(
    Effect.gen(function* () {
      const ordinaryCase = yield* runDeliverCheckCase(
        "run-deliver-ordinary",
        'echo "FAIL test/unit.test.ts: expected 1 to be 2" >&2; exit 1',
      );
      expect(ordinaryCase.launched.length).toBeGreaterThanOrEqual(1);
      expect(ordinaryCase.park).toBeNull();
    }),
  ));

const runReleaseCheckCase = (runId: string, script: string) =>
  Effect.gen(function* () {
    const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
    const fs = yield* FileSystem.FileSystem;
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (b) => b.restore());
    const env = rig.pluginEnv();

    yield* exec(["git", "init", "--quiet", "-b", "main", rig.projectDir]);
    yield* exec(["git", "-C", rig.projectDir, "config", "user.email", "mk@cego.dk"]);
    yield* exec(["git", "-C", rig.projectDir, "config", "user.name", "MK"]);
    yield* fs.writeFileString(`${rig.projectDir}/README.md`, "hello\n");
    yield* exec(["git", "-C", rig.projectDir, "add", "."]);
    yield* exec(["git", "-C", rig.projectDir, "commit", "-m", "init", "--quiet"]);
    const originDir = `${rig.root}/origin.git`;
    yield* exec(["git", "init", "--bare", "--quiet", originDir]);
    yield* exec(["git", "-C", rig.projectDir, "remote", "add", "origin", originDir]);
    yield* exec(["git", "-C", rig.projectDir, "push", "-u", "origin", "main", "--quiet"]);
    yield* exec(["git", "-C", rig.projectDir, "checkout", "-b", "feature", "--quiet"]);
    yield* fs.writeFileString(`${rig.projectDir}/feat.txt`, "feat\n");
    yield* exec(["git", "-C", rig.projectDir, "add", "."]);
    yield* exec(["git", "-C", rig.projectDir, "commit", "-m", "feat", "--quiet"]);
    yield* exec(["git", "-C", rig.projectDir, "push", "-u", "origin", "feature", "--quiet"]);
    const head = Str.trim((yield* exec(["git", "-C", rig.projectDir, "rev-parse", "HEAD"])).stdout);
    yield* exec([
      "git",
      "-C",
      rig.projectDir,
      "remote",
      "add",
      "upstream",
      `https://${FORGE_HOST.gitlab}/owner/repo.git`,
    ]);

    const gitlab = yield* forgeOnPath(bin, "gitlab", {
      installed: true,
      loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
      login: "mk",
      mrs: [
        {
          project: `${FORGE_HOST.gitlab}/owner/repo`,
          iid: "30",
          state: "open",
          head,
          sourceBranch: "feature",
          targetBranch: "main",
          approved: true,
          mergeable: "yes",
        },
      ],
    });
    const api = yield* serveForges(gitlab);
    const helleServer = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          fetch: (request) => {
            const url = new URL(request.url);
            if (url.pathname === "/api/v1/me") {
              return Response.json({ user_id: "mk" });
            }
            if (url.pathname === "/api/v1/projects") {
              return Response.json([]);
            }
            return new Response("not found", { status: 404 });
          },
        }),
      ),
      (s) => Effect.promise(() => s.stop(true)),
    );
    const helleEnvFile = `${rig.root}/.config/helle/env`;
    yield* fs.makeDirectory(`${rig.root}/.config/helle`, { recursive: true });
    yield* fs.writeFileString(helleEnvFile, "HELLE_API_TOKEN=ok\n");
    const releaseEnv = {
      ...env,
      raw: {
        ...env.raw,
        HELLE_ENV_FILE: helleEnvFile,
        COLLIE_HELLE_URL: `http://127.0.0.1:${helleServer.port}`,
      },
    };

    const runReleaseCase = (runId: string, script: string) =>
      Effect.gen(function* () {
        const launched: Array<string> = [];
        const stateDir = `${rig.stateDir}/${runId}`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const baseLayer = foundationLayer({
          dir: stateDir,
          userDir: rig.userDir,
          placing: { herdr: new Herdr(releaseEnv), env: releaseEnv },
        }).pipe(
          Layer.provide(
            ConfigProvider.layerAdd(
              ConfigProvider.fromUnknown({
                COLLIE_FORGE_API: api,
                HELLE_ENV_FILE: helleEnvFile,
                COLLIE_HELLE_URL: `http://127.0.0.1:${helleServer.port}`,
              }),
            ),
          ),
        );
        const realAgents = agentsLayer({
          dir: stateDir,
          env: releaseEnv,
          herdr: new Herdr(releaseEnv),
          harness: "claude",
          model: "opus",
          permissions: "auto",
          compactAtTokens: 0,
          help: () => Effect.succeed(""),
        }).pipe(Layer.provide(baseLayer));
        const agentsStub = Layer.effect(
          Agents,
          Effect.map(Agents, (real) => ({
            ...real,
            launch: (asked) =>
              Effect.sync(() => {
                launched.push(asked.operation);
              }).pipe(
                Effect.andThen(
                  asked.operation === "assess"
                    ? Effect.succeed({
                        agent: "assess-agent",
                        output: `${stateDir}/assess.out`,
                        reused: false,
                        runId,
                        operation: asked.operation,
                        role: asked.role,
                        workflow: asked.workflow,
                        harness: "claude",
                        model: "opus",
                      })
                    : Effect.die(new Error(`fix-entered:${asked.operation}`)),
                ),
              ),
            collectedDuring: (_launched, waiting) => waiting,
            collect: () =>
              Effect.succeed(
                encodeJson({
                  verdict: "clean",
                  is_package: true,
                  kind_evidence: "a publish job on tags, and no deploy",
                }),
              ),
            peekOutput: () => Effect.succeed(null),
            accepted: () => Effect.void,
            closeAccepted: () => Effect.void,
            usageWaiting: () => Effect.void,
            usageIncident: () => Effect.succeed(null),
            account: () => Effect.void,
          })),
        ).pipe(Layer.provide(realAgents));
        const regLayer = registryLayer(stateDir, {
          userDir: rig.userDir,
          placing: { herdr: new Herdr(releaseEnv), env: releaseEnv },
        }).pipe(Layer.provideMerge(agentsStub), Layer.provideMerge(baseLayer));

        return yield* Effect.gen(function* () {
          const { Registry } = yield* Effect.promise(() => import("../src/engine"));
          const registry = yield* Registry;
          const store = yield* Store;
          const records = yield* RunRecords;
          const host = yield* Host;
          const { dir: rDir } = yield* host.place(runId);
          yield* fs.makeDirectory(rDir, { recursive: true });
          yield* records.put(
            runId,
            "evidence/approved.json",
            encodeJson([
              {
                name: "docker-check",
                executable: "sh",
                argv: ["-c", script],
                cwd: rig.projectDir,
              },
            ]),
          );
          const loaded = yield* registry.load(
            new URL("../workflows/release.workflow.ts", import.meta.url).pathname,
          );
          const started = yield* registry.start({
            generation: loaded,
            request: `req-${runId}`,
            runId,
            project: rig.projectDir,
            input: {
              mr: `https://${FORGE_HOST.gitlab}/owner/repo/-/merge_requests/30`,
              ship: "merge",
            },
            text: {},
            task: null,
          });
          for (let i = 0; i < 200; i += 1) {
            const asked = yield* store.asked(started.runId);
            const go = Option.getOrUndefined(
              Arr.findFirst(asked, (q) => q.decision === "go-1" && q.answer === null),
            );
            if (go !== undefined) {
              yield* registry.answer({
                runId: started.runId,
                decision: go.decision,
                value: "yes",
                request: `ans-${runId}-${i}`,
              });
            }
            const park = yield* records.control(PARKED, started.runId);
            const status = yield* registry.status(started.runId);
            if (
              (park !== null && status.status === "suspended") ||
              status.status === "failed" ||
              status.status === "complete"
            ) {
              return {
                park,
                cause: yield* records.control(PARK_CAUSE, started.runId),
                status,
                launched,
              };
            }
            yield* Effect.sleep("50 millis");
          }
          return {
            park: yield* records.control(PARKED, started.runId),
            cause: yield* records.control(PARK_CAUSE, started.runId),
            status: yield* registry.status(started.runId),
            launched,
          };
        }).pipe(Effect.provide(regLayer));
      });

    return yield* runReleaseCase(runId, script);
  }).pipe(Effect.scoped);

test("release checksAt parks immediately with login-missing on container registry auth errors (zero fix rounds)", () =>
  runEffect(
    Effect.gen(function* () {
      const authCase = yield* runReleaseCheckCase(
        "run-release-docker-auth",
        "echo 'docker: Error response from daemon: Head \"https://registry.cego.dk/v2/cego/app/manifests/latest\": unknown: Go to https://registry.cego.dk to get your CLI password' >&2; exit 125",
      );
      expect(Arr.filter(authCase.launched, Str.startsWith("fix-"))).toEqual([]);
      expect(authCase.status).toMatchObject({ status: "suspended" });
      expect(authCase.cause).toBe("login-missing");
      expect(authCase.park).toContain("docker login registry.cego.dk");
    }),
  ));

test("release checksAt enters fix rounds on ordinary check failures", () =>
  runEffect(
    Effect.gen(function* () {
      const ordinaryCase = yield* runReleaseCheckCase(
        "run-release-ordinary",
        'echo "FAIL test/unit.test.ts: expected 1 to be 2" >&2; exit 1',
      );
      expect(Arr.some(ordinaryCase.launched, Str.startsWith("fix-"))).toBe(true);
    }),
  ));
