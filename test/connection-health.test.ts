import * as Arr from "effect/Array";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Clock, Duration, Effect, Fiber, FileSystem, Queue, Stream } from "effect";
import type { Path } from "effect";
import { TestClock } from "effect/testing";
import { formatToastBody } from "../desktop/src/bun/machine";
import { CONNECTION_NAMES, connectionCards } from "../desktop/src/shared/connections";
import type { Toasted } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { connectionHealthMonitor, makeConnectionHealth } from "../src/connection-health";
import { ConnectionId } from "../src/connection-model";
import type { ConnectionAlert } from "../src/connection-model";
import { probeDocker } from "../src/connection-probes";
import { connectionProbes, connectionsOnMachine, readConnections } from "../src/connections";
import { foundationLayer } from "../src/engine";
import type { PluginEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import type { Runner } from "../src/mr";
import { newsPath, pending as pendingNews, read as readNews } from "../src/news";
import { NOTIFICATION_KINDS, Notifier, SOUND } from "../src/notify";
import { Host } from "../src/sdk";
import { settingOf } from "../src/settings";
import { sayWhatHappened } from "../src/side-jobs";
import { slackApi } from "../src/slack";
import type { SlackGrant } from "../src/slack-grant";
import { Store } from "../src/store";
import { epochMs } from "../src/time";
import { runEffect } from "./support/effect";
import { openHost, workspace } from "./support/host";
import { Rig } from "./support/recorder";
import { fakeSlack, signedInToSlack } from "./support/slack";

const makeJwt = (payload: { readonly sub: string; readonly exp: number }) =>
  `${Base64Url.encode(stringifyJson({ alg: "HS256", typ: "JWT" }))}.${Base64Url.encode(stringifyJson(payload))}.${Base64Url.encode("sig-secret-material")}`;

const makeAuth = (user: string, password: string) =>
  Buffer.from(`${user}:${password}`, "utf8").toString("base64");

const withTempEnv = <A, E>(
  run: (env: PluginEnv) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  raw: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-docker-probe-" });
    const home = `${root}/home`;
    yield* fs.makeDirectory(home, { recursive: true });
    return yield* run({
      home,
      cwd: root,
      userDir: `${root}/user`,
      stateDir: `${root}/state`,
      pluginRoot: root,
      collieDir: `${home}/.collie`,
      claudeManagedDir: `${home}/.claude`,
      gitlabLogin: null,
      githubLogin: null,
      cwdExplicit: false,
      raw,
    });
  });

test("probeDocker reads DOCKER_CONFIG/config.json offline, detects expired JWTs, and never leaks secrets", () =>
  runEffect(
    withTempEnv((env) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const nowMs = epochMs("2026-12-18T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);

        expect(ConnectionId.literals).toContain("docker");
        expect(CONNECTION_NAMES.docker).toBe("Docker");
        const dockerCard = Option.getOrUndefined(
          Arr.findFirst(
            connectionCards([
              {
                profile: "p1",
                name: "vm-1",
                connections: [],
                workflows: [],
                problem: null,
              },
            ]),
            (card) => card.id === "docker",
          ),
        );
        expect(dockerCard?.primary).toBeNull();

        const missing = yield* probeDocker(env);
        expect(missing.state).toBe("absent");
        if (missing.state !== "ok") {
          expect(missing.fix).toContain("docker login");
        }

        const dockerDir = `${env.home}/.docker`;
        const configFile = `${dockerDir}/config.json`;
        yield* fs.makeDirectory(dockerDir, { recursive: true });
        yield* fs.writeFileString(configFile, stringifyJson({ auths: {} }));
        const empty = yield* probeDocker(env);
        expect(empty.state).toBe("absent");

        yield* fs.writeFileString(configFile, "{not valid json");
        const malformed = yield* probeDocker(env);
        expect(malformed.state).toBe("broken");
        expect(malformed.detail).toContain(configFile);
        if (malformed.state !== "ok") {
          expect(malformed.fix).toContain("docker login");
        }

        const expiredAtIso = "2026-12-15T10:00:00.000Z";
        const expiredJwt = makeJwt({ sub: "mk", exp: Math.floor(epochMs(expiredAtIso) / 1000) });
        const expiredAuth = makeAuth("mk", expiredJwt);
        yield* fs.writeFileString(
          configFile,
          stringifyJson({
            auths: {
              "https://registry.cego.dk/v1/": { auth: expiredAuth },
            },
          }),
        );
        const expired = yield* probeDocker(env);
        expect(expired.state).toBe("broken");
        expect(expired.detail).toContain("registry.cego.dk");
        expect(expired.detail).toContain(expiredAtIso);
        if (expired.state !== "ok") {
          expect(expired.fix).toContain("docker login registry.cego.dk");
          expect(expired.fix).not.toContain(expiredAuth);
          expect(expired.fix).not.toContain(expiredJwt);
        }
        expect(expired.detail).not.toContain(expiredAuth);
        expect(expired.detail).not.toContain(expiredJwt);

        const futureAtIso = "2026-12-25T10:00:00.000Z";
        const validJwt = makeJwt({ sub: "mk", exp: Math.floor(epochMs(futureAtIso) / 1000) });
        const validAuth = makeAuth("mk", validJwt);
        yield* fs.writeFileString(
          configFile,
          stringifyJson({
            auths: {
              "registry.cego.dk": { auth: validAuth },
            },
          }),
        );
        const valid = yield* probeDocker(env);
        expect(valid.state).toBe("ok");
        expect(valid.detail).toContain("registry.cego.dk");
        expect(valid.detail).toContain(futureAtIso);
        expect(valid.detail).not.toContain(validAuth);
        expect(valid.detail).not.toContain(validJwt);

        const plainPassword = "super-secret-registry-password";
        const plainAuth = makeAuth("mk", plainPassword);
        yield* fs.writeFileString(
          configFile,
          stringifyJson({
            auths: {
              "ghcr.io": { auth: plainAuth },
            },
          }),
        );
        const plain = yield* probeDocker(env);
        expect(plain.state).toBe("ok");
        expect(plain.detail).toContain("ghcr.io");
        expect(plain.detail).not.toContain(plainPassword);
        expect(plain.detail).not.toContain(plainAuth);

        yield* fs.writeFileString(
          configFile,
          stringifyJson({
            credsStore: "desktop",
            credHelpers: { "registry.cego.dk": "pass" },
          }),
        );
        const helper = yield* probeDocker(env);
        expect(helper.state).toBe("ok");
        expect(helper.detail).toContain("registry.cego.dk");

        const customDir = `${env.cwd}/custom-docker`;
        yield* fs.makeDirectory(customDir, { recursive: true });
        yield* fs.writeFileString(
          `${customDir}/config.json`,
          stringifyJson({ auths: { "registry.cego.dk": { auth: expiredAuth } } }),
        );
        const customEnv = { ...env, raw: { DOCKER_CONFIG: customDir } };
        const probes = connectionProbes(customEnv, () => Effect.succeed({ code: 127, stdout: "" }));
        const dockerProbe = Arr.filter(probes, (probe) => probe.id === "docker");
        expect(dockerProbe).toHaveLength(1);
        const viaProbes = yield* readConnections(dockerProbe);
        expect(viaProbes[0]?.reading.state).toBe("broken");
        expect(viaProbes[0]?.reading.detail).toContain("registry.cego.dk");
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));

test("ConnectionHealth enforces full transition matrix across all six Connections with TestClock", () =>
  runEffect(
    withTempEnv((env) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(env.stateDir, { recursive: true });
        yield* fs.makeDirectory(env.userDir, { recursive: true });

        const t0 = epochMs("2026-12-18T10:00:00.000Z");
        yield* TestClock.setTime(t0);

        const health = yield* makeConnectionHealth({
          stateDir: env.stateDir,
          userDir: env.userDir,
        });

        for (const id of ["helle", "linear", "slack", "docker"] as const) {
          yield* health.observe(
            id,
            { state: "absent", detail: `${id} not configured`, fix: `configure ${id}` },
            { source: "sweep" },
          );
        }
        expect(yield* health.alerts).toEqual([]);

        yield* health.observe(
          "docker",
          {
            state: "broken",
            detail:
              "Docker registry login expired for registry.cego.dk (expired 2026-12-15T10:00:00.000Z)",
            fix: "docker login registry.cego.dk",
          },
          { source: "sweep" },
        );
        expect(yield* health.alerts).toEqual([
          {
            id: "docker",
            state: "broken",
            detail:
              "Docker registry login expired for registry.cego.dk (expired 2026-12-15T10:00:00.000Z)",
            fix: "docker login registry.cego.dk",
            since: "2026-12-18T10:00:00.000Z",
          },
        ]);

        yield* health.observe("docker", {
          state: "ok",
          account: "registry.cego.dk",
          detail: "registry.cego.dk",
        });
        expect(yield* health.alerts).toEqual([]);

        yield* health.observe("gitlab", {
          state: "ok",
          account: "mk",
          detail: "gitlab.example as mk",
        });
        yield* TestClock.setTime(t0 + 60_000);
        yield* health.observe(
          "gitlab",
          {
            state: "broken",
            detail: "gitlab did not answer within 6s",
            fix: "glab auth login",
          },
          { source: "sweep" },
        );
        expect(yield* health.alerts).toEqual([]);

        yield* TestClock.setTime(t0 + 120_000);
        yield* health.observe(
          "gitlab",
          {
            state: "broken",
            detail: "gitlab did not answer within 6s",
            fix: "glab auth login",
          },
          { source: "sweep" },
        );
        expect(yield* health.alerts).toEqual([
          {
            id: "gitlab",
            state: "broken",
            detail: "gitlab did not answer within 6s",
            fix: "glab auth login",
            since: "2026-12-18T10:02:00.000Z",
          },
        ]);

        yield* TestClock.setTime(t0 + 180_000);
        yield* health.observe(
          "gitlab",
          {
            state: "broken",
            detail: "gitlab did not answer within 6s",
            fix: "glab auth login",
          },
          { source: "sweep" },
        );
        expect((yield* health.alerts)[0]?.since).toBe("2026-12-18T10:02:00.000Z");

        yield* health.observe("gitlab", {
          state: "ok",
          account: "mk",
          detail: "gitlab.example as mk",
        });
        expect(yield* health.alerts).toEqual([]);

        yield* TestClock.setTime(t0 + 240_000);
        yield* health.observe(
          "gitlab",
          {
            state: "broken",
            detail: "HTTP 401 Unauthorized (glpat-secret12345678901234)",
            fix: "glab auth login",
          },
          { source: "sweep" },
        );
        const gitlabAlerts = yield* health.alerts;
        expect(gitlabAlerts).toHaveLength(1);
        expect(gitlabAlerts[0]?.since).toBe("2026-12-18T10:04:00.000Z");
        expect(gitlabAlerts[0]?.detail).not.toContain("glpat-secret12345678901234");
        yield* health.observe("gitlab", { state: "ok", account: "mk", detail: "ok" });

        for (const id of ["github", "helle", "linear"] as const) {
          yield* health.observe(id, { state: "ok", account: "mk", detail: `${id} ok` });
          yield* health.observe(
            id,
            { state: "absent", detail: `${id} disappeared`, fix: `reconfigure ${id}` },
            { source: "sweep" },
          );
        }
        expect(Arr.map(yield* health.alerts, (a) => `${a.id}:${a.state}`)).toEqual([
          "github:absent",
          "linear:absent",
          "helle:absent",
        ]);
        for (const id of ["github", "helle", "linear"] as const) {
          yield* health.observe(id, { state: "ok", account: "mk", detail: `${id} ok` });
        }
        expect(yield* health.alerts).toEqual([]);

        yield* health.observe("slack", { state: "ok", account: "U1", detail: "mk in Co" });
        yield* health.observe(
          "slack",
          { state: "broken", detail: "Slack auth.test: token_expired", fix: "Sign in again" },
          { source: "sweep" },
        );
        expect(Arr.map(yield* health.alerts, (a) => a.id)).toEqual(["slack"]);

        yield* health.clearIntentional("slack");
        expect(yield* health.alerts).toEqual([]);

        yield* health.observe(
          "slack",
          { state: "absent", detail: "no Slack sign-in", fix: "Sign in to Slack" },
          { source: "sweep" },
        );
        expect(yield* health.alerts).toEqual([]);

        yield* TestClock.setTime(t0 + 300_000);
        yield* health.observe(
          "docker",
          {
            state: "absent",
            detail: "Docker config missing when run pulled image",
            fix: "docker login registry.cego.dk",
          },
          { source: "caller", runId: "run-docker-absent" },
        );
        expect(yield* health.alerts).toEqual([
          {
            id: "docker",
            state: "absent",
            detail: "Docker config missing when run pulled image",
            fix: "docker login registry.cego.dk",
            since: "2026-12-18T10:05:00.000Z",
            runId: "run-docker-absent",
          },
        ]);

        yield* TestClock.setTime(t0 + 600_000);
        yield* health.observe(
          "docker",
          {
            state: "absent",
            detail: "no Docker registry logins configured",
            fix: "docker login <host>",
          },
          { source: "sweep" },
        );
        expect(yield* health.alerts).toEqual([
          {
            id: "docker",
            state: "absent",
            detail: "no Docker registry logins configured",
            fix: "docker login <host>",
            since: "2026-12-18T10:05:00.000Z",
            runId: "run-docker-absent",
          },
        ]);

        yield* health.observe("docker", {
          state: "ok",
          account: "registry.cego.dk",
          detail: "registry.cego.dk",
        });
        expect(yield* health.alerts).toEqual([]);

        const probedHealth = yield* makeConnectionHealth({
          stateDir: `${env.stateDir}/probed`,
          userDir: env.userDir,
          probe: (id) =>
            id === "docker"
              ? Effect.succeed({
                  state: "absent" as const,
                  detail: "no Docker registry logins configured",
                  fix: "docker login <host>",
                })
              : Effect.succeed({
                  state: "ok" as const,
                  account: "mk",
                  detail: "ok",
                }),
        });
        yield* probedHealth.reportFailure("docker", "image pull unauthorized", {
          runId: "run-pull-1",
        });
        expect(yield* probedHealth.alerts).toEqual([
          {
            id: "docker",
            state: "absent",
            detail: "no Docker registry logins configured",
            fix: "docker login <host>",
            since: "2026-12-18T10:10:00.000Z",
            runId: "run-pull-1",
          },
        ]);
        yield* TestClock.setTime(t0 + 900_000);
        yield* probedHealth.observe(
          "docker",
          {
            state: "absent",
            detail: "no Docker registry logins configured",
            fix: "docker login <host>",
          },
          { source: "sweep" },
        );
        expect(yield* probedHealth.alerts).toEqual([
          {
            id: "docker",
            state: "absent",
            detail: "no Docker registry logins configured",
            fix: "docker login <host>",
            since: "2026-12-18T10:10:00.000Z",
            runId: "run-pull-1",
          },
        ]);
        yield* probedHealth.clearIntentional("docker");
        expect(yield* probedHealth.alerts).toEqual([]);

        yield* health.reportFailure("helle", "HTTP 401 token rejected", {
          runId: "run-helle-1",
          fix: "Update Helle token",
        });
        expect(yield* health.alerts).toEqual([
          {
            id: "helle",
            state: "broken",
            detail: "HTTP 401 token rejected",
            fix: "Update Helle token",
            since: "2026-12-18T10:15:00.000Z",
            runId: "run-helle-1",
          },
        ]);
        yield* health.observe("helle", { state: "ok", account: "mk", detail: "helle ok" });
        expect(yield* health.alerts).toEqual([]);

        yield* health.observe(
          "github",
          {
            state: "broken",
            detail: "HTTP 401 bad credentials ghp_secret1234567890123456",
            fix: "gh auth login --web",
          },
          { source: "sweep" },
        );
        const persisted = yield* fs.readFileString(`${env.stateDir}/connection-health.json`);
        expect(persisted).not.toContain("ghp_secret1234567890123456");

        const reloaded = yield* makeConnectionHealth({
          stateDir: env.stateDir,
          userDir: env.userDir,
        });
        expect(yield* reloaded.alerts).toEqual([
          {
            id: "github",
            state: "broken",
            detail: "HTTP 401 bad credentials <github token>",
            fix: "gh auth login --web",
            since: "2026-12-18T10:15:00.000Z",
          },
        ]);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));

test("scheduled background sweeps bust the 30s forge probe cache and host.connection ok clears active alerts immediately", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const env = rig.pluginEnv({});
      yield* fs.makeDirectory(env.stateDir, { recursive: true });
      yield* fs.makeDirectory(env.userDir, { recursive: true });

      const t0 = epochMs("2026-12-18T10:00:00.000Z");
      yield* TestClock.setTime(t0);

      let githubRevoked = false;
      const runner: Runner<never> = (cmd, args) => {
        if (cmd === "gh" && args[0] === "auth" && args[1] === "status") {
          return githubRevoked
            ? Effect.succeed({
                code: 1,
                stdout: "HTTP 401 Bad credentials",
              })
            : Effect.succeed({
                code: 0,
                stdout: "github.com\n  ✓ Logged in to github.com account mk (keyring)\n",
              });
        }
        return Effect.succeed({ code: 127, stdout: "" });
      };

      const health = yield* makeConnectionHealth({
        stateDir: env.stateDir,
        userDir: env.userDir,
      });

      const primed = yield* connectionsOnMachine(env, runner);
      const primedGithub = Option.getOrUndefined(
        Arr.findFirst(primed, ({ id }) => id === "github"),
      );
      expect(primedGithub?.reading.state).toBe("ok");

      yield* TestClock.adjust(Duration.seconds(5));
      githubRevoked = true;

      const stillCached = yield* connectionsOnMachine(env, runner);
      expect(
        Option.getOrUndefined(Arr.findFirst(stillCached, ({ id }) => id === "github"))?.reading
          .state,
      ).toBe("ok");

      const monitor = yield* Effect.forkChild(
        connectionHealthMonitor(env, health, { run: runner }),
      );
      const alertsAfterSweep = Option.getOrElse(
        yield* Stream.runHead(
          Stream.filter(health.changes, (alerts) => Arr.some(alerts, (a) => a.id === "github")),
        ),
        () => [],
      );
      expect(Arr.map(alertsAfterSweep, (a) => a.id)).toContain("github");

      const dockerDir = `${env.home}/.docker`;
      yield* fs.makeDirectory(dockerDir, { recursive: true });
      yield* fs.writeFileString(`${dockerDir}/config.json`, "{invalid json");
      yield* health.observe(
        "docker",
        { state: "broken", detail: "config.json invalid", fix: "docker login" },
        { source: "sweep" },
      );
      expect(Arr.map(yield* health.alerts, (a) => a.id)).toContain("docker");

      yield* fs.writeFileString(
        `${dockerDir}/config.json`,
        stringifyJson({ credsStore: "desktop" }),
      );
      const read = yield* Effect.flatMap(Host, (host) => host.connection("docker")).pipe(
        Effect.provide(
          foundationLayer({
            dir: env.stateDir,
            userDir: env.userDir,
            placing: { env, herdr: new Herdr(env) },
            onConnectionReading: (id, reading, runId) =>
              health.observe(id, reading, { source: "read", runId }).pipe(Effect.asVoid),
          }),
        ),
        Effect.scoped,
      );
      expect(read.state).toBe("ok");
      expect(Arr.map(yield* health.alerts, (a) => a.id)).not.toContain("docker");

      yield* Fiber.interrupt(monitor);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("host connectionAlerts RPC emits active snapshot immediately, streams live updates, and clears on connections and setSlackGrant", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const space = yield* workspace("collie-conn-alerts-");
      const dockerDir = `${space.dir}/docker`;
      yield* fs.makeDirectory(dockerDir, { recursive: true });
      const expiredJwt = makeJwt({ sub: "mk", exp: 1_700_000_000 });
      const expiredAuth = makeAuth("mk", expiredJwt);
      yield* fs.writeFileString(
        `${dockerDir}/config.json`,
        stringifyJson({ credsStore: "desktop" }),
      );

      yield* fs.writeFileString(
        `${space.state}/connection-health.json`,
        stringifyJson({
          slack: {
            seenOk: true,
            state: "broken",
            since: "2026-12-18T09:00:00.000Z",
            detail: "Slack auth.test: token_expired",
            fix: "Sign in again to Slack in Desktop Settings › Connections",
            consecutiveTransient: 0,
            notifiedSince: "2026-12-18T09:00:00.000Z",
          },
        }),
      );

      yield* openHost(space.state, {
        env: { DOCKER_CONFIG: dockerDir },
      });

      const door = yield* frontDoor(socketOf(space.state));
      yield* door.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });

      const seen = yield* Queue.unbounded<ReadonlyArray<ConnectionAlert>>();
      const sub = yield* Effect.forkChild(
        Stream.runForEach(door.connectionAlerts(), (snapshot) => Queue.offer(seen, snapshot)),
      );

      const first: ReadonlyArray<ConnectionAlert> = yield* Queue.take(seen).pipe(
        Effect.timeout("5 seconds"),
      );
      expect(Arr.map(first, (a) => a.id)).toEqual(["slack"]);

      yield* fs.writeFileString(
        `${dockerDir}/config.json`,
        stringifyJson({ auths: { "registry.cego.dk": { auth: expiredAuth } } }),
      );
      const conns = yield* door.connections();
      expect(
        Option.getOrUndefined(Arr.findFirst(conns, (c) => c.id === "docker"))?.reading.state,
      ).toBe("broken");
      let withDocker: ReadonlyArray<ConnectionAlert> = first;
      while (!Arr.some(withDocker, (a) => a.id === "docker")) {
        withDocker = yield* Queue.take(seen).pipe(Effect.timeout("5 seconds"));
      }
      expect(Arr.map(withDocker, (a) => a.id)).toContain("docker");
      expect(stringifyJson(withDocker)).not.toContain(expiredAuth);
      expect(stringifyJson(withDocker)).not.toContain(expiredJwt);

      yield* fs.writeFileString(
        `${dockerDir}/config.json`,
        stringifyJson({ credsStore: "desktop" }),
      );
      yield* door.connections();
      let afterDockerFix: ReadonlyArray<ConnectionAlert> = withDocker;
      while (Arr.some(afterDockerFix, (a) => a.id === "docker")) {
        afterDockerFix = yield* Queue.take(seen).pipe(Effect.timeout("5 seconds"));
      }
      expect(Arr.map(afterDockerFix, (a) => a.id)).toEqual(["slack"]);

      const now = yield* Clock.currentTimeMillis;
      const grant: SlackGrant = {
        kind: "grant",
        sessionId: "sess-1",
        signedInAt: now,
        generation: 1,
        updatedAt: now,
        clientId: "client-1",
        accessToken: "xoxe.xoxp-1-secret-access-token",
        refreshToken: "xoxe-1-secret-refresh-token",
        expiresAt: now + 3_600_000,
        userId: "U456",
        userName: "sam",
        teamId: "T123",
        teamName: "Example Co",
        scopes: "chat:write",
      };
      yield* door.setSlackGrant({ record: grant, request: "clear-slack-alert-1" });
      let cleared: ReadonlyArray<ConnectionAlert> = afterDockerFix;
      while (cleared.length > 0) {
        cleared = yield* Queue.take(seen).pipe(Effect.timeout("5 seconds"));
      }
      expect(cleared).toEqual([]);

      yield* Fiber.interrupt(sub);
    }).pipe(Effect.scoped),
  ));

test("connection-broken fires one deduplicated toast per episode, respects setting, never posts broken Slack to Slack, formats empty runId cleanly, and writes self-clearing decision News per live Herd", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (r) => r.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const env = rig.pluginEnv({});
      yield* fs.makeDirectory(env.stateDir, { recursive: true });
      yield* fs.makeDirectory(env.userDir, { recursive: true });

      const t0 = epochMs("2026-12-18T11:00:00.000Z");
      yield* TestClock.setTime(t0);

      expect(NOTIFICATION_KINDS).toContain("connection-broken");
      expect(SOUND["connection-broken"]).toBe("request");
      expect(settingOf("notifications.connection-broken")).toMatchObject({
        kind: "boolean",
        fallback: "true",
      });
      expect(formatToastBody("vm-mk", { runId: "", body: "Docker registry expired" })).toBe(
        "vm-mk\nDocker registry expired",
      );
      expect(formatToastBody("vm-mk", { runId: "run-1", body: "Needs you" })).toBe(
        "vm-mk · run-1\nNeeds you",
      );

      const toasts: Array<Toasted> = [];
      const health = yield* makeConnectionHealth({
        stateDir: env.stateDir,
        userDir: env.userDir,
        onToast: (toast) =>
          Effect.sync(() => {
            toasts.push(toast);
          }),
      });

      yield* health.observe(
        "docker",
        {
          state: "broken",
          detail: "Docker registry login expired for registry.cego.dk",
          fix: "docker login registry.cego.dk",
        },
        { source: "sweep" },
      );
      yield* TestClock.setTime(t0 + 60_000);
      yield* health.observe(
        "docker",
        {
          state: "broken",
          detail: "Docker registry login expired for registry.cego.dk",
          fix: "docker login registry.cego.dk",
        },
        { source: "sweep" },
      );
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({
        runId: "",
        sound: "request",
      });
      expect(toasts[0]?.title).toContain("Docker");
      expect(toasts[0]?.body).toContain("registry.cego.dk");
      expect(toasts[0]?.body).toContain("docker login registry.cego.dk");

      const activeAlerts = yield* health.alerts;
      expect(activeAlerts).toHaveLength(1);
      const alert = activeAlerts[0]!;
      const expectedKey = `connection:docker:${alert.since}`;

      for (const herd of ["herd-1", "herd-2"]) {
        yield* sayWhatHappened(env.stateDir, herd, [], [], new Map(), new Map(), activeAlerts);
        const file = yield* newsPath(env.stateDir, herd);
        const items = pendingNews(yield* readNews(file)).items;
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          key: expectedKey,
          run: "connection:docker",
          significance: "decision",
        });
        expect(items[0]?.text).toContain("Docker");
        expect(items[0]?.text).toContain("docker login registry.cego.dk");
      }

      yield* health.observe("docker", {
        state: "ok",
        account: "registry.cego.dk",
        detail: "registry.cego.dk",
      });
      const recoveredAlerts = yield* health.alerts;
      expect(recoveredAlerts).toEqual([]);
      for (const herd of ["herd-1", "herd-2"]) {
        yield* sayWhatHappened(env.stateDir, herd, [], [], new Map(), new Map(), recoveredAlerts);
        const file = yield* newsPath(env.stateDir, herd);
        expect(pendingNews(yield* readNews(file)).items).toEqual([]);
      }

      yield* TestClock.setTime(t0 + 120_000);
      yield* health.observe(
        "docker",
        {
          state: "broken",
          detail: "Docker registry login expired for registry.cego.dk",
          fix: "docker login registry.cego.dk",
        },
        { source: "sweep" },
      );
      expect(toasts).toHaveLength(2);

      yield* writeConfigValue(env.userDir, "notifications.connection-broken", false);
      yield* health.observe(
        "github",
        {
          state: "broken",
          detail: "HTTP 401 Bad credentials",
          fix: "gh auth login --web",
        },
        { source: "sweep" },
      );
      expect(toasts).toHaveLength(2);

      yield* writeConfigValue(env.userDir, "notifications.connection-broken", true);
      yield* writeConfigValue(env.userDir, "slack.notification_channel", "C123");
      yield* signedInToSlack(env, "U456");
      const slack = fakeSlack();
      yield* Effect.gen(function* () {
        const store = yield* Store;
        yield* store.admit({
          request: "req-slack-1",
          run: "run-slack-1",
          workflow: "plan",
          project: env.cwd,
          input: {},
          provenance: {},
          options: {},
          generation: "g",
          execution: "exec-slack-1",
          task: null,
          parent: null,
          placing: stringifyJson({ from: env.cwd, taskLabel: null }),
        });
        const notifier = yield* Notifier;
        yield* notifier.notify("run-slack-1", "connection-broken", "Slack token expired", {
          key: "connection:slack:2026-12-18T11:02:00.000Z",
          subject: "slack",
        });
        expect(slack.calls).toEqual([]);
        yield* notifier.notify("run-slack-1", "connection-broken", "Docker login expired", {
          key: "connection:docker:2026-12-18T11:02:00.000Z",
          subject: "docker",
        });
      }).pipe(
        Effect.provide(
          foundationLayer({
            dir: env.stateDir,
            userDir: env.userDir,
            placing: { env, herdr: new Herdr(env) },
            slack: (token) => slackApi(token, slack.client),
            toast: (title, body, sound, runId) =>
              Effect.sync(() => {
                toasts.push({ runId, title, body, sound });
              }),
          }),
        ),
        Effect.scoped,
      );
      expect(Arr.filter(slack.calls, (call) => call.method === "chat.postMessage")).toHaveLength(1);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
