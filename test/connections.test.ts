import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import {
  CONNECTION_TIMEOUT_MS,
  FORGE_PROBE_CACHE_TTL_MS,
  clearConnectionProbeCache,
  connectionProbes,
  readConnections,
  connectionsOnMachine,
} from "../src/connections";
import type { Runner } from "../src/mr";
import { Rig } from "./support/recorder";
import { answerLinear, standIn } from "./support/linear-standin";
import { LINEAR_MCP_FIX } from "../src/connection-probes";
import { fastForward, runEffect } from "./support/effect";

test("one broken or stalled Connection leaves the other readings intact, with its own fix", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(
        readConnections([
          {
            id: "gitlab",
            fix: "glab auth login",
            read: Effect.succeed({ state: "ok", account: "mk", detail: "gitlab.example as mk" }),
          },
          { id: "github", fix: "gh auth login --web", read: Effect.die("credentials unreadable") },
          {
            id: "linear",
            fix: "claude mcp add",
            read: Effect.succeed({ state: "absent", detail: "no MCP", fix: "claude mcp add" }),
          },
          { id: "helle", fix: "check Helle's token", read: Effect.never },
        ]),
      );
      yield* TestClock.adjust(CONNECTION_TIMEOUT_MS);
      const found = yield* Fiber.join(reading);
      expect(found).toMatchObject([
        { id: "gitlab", reading: { state: "ok", account: "mk" } },
        { id: "github", reading: { state: "broken", fix: "gh auth login --web" } },
        { id: "linear", reading: { state: "absent", fix: "claude mcp add" } },
        { id: "helle", reading: { state: "broken", fix: "check Helle's token" } },
      ]);
      expect(found[1]?.reading.detail).toContain("credentials unreadable");
      expect(found[3]?.reading.detail).toContain("did not answer");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("Helle's registry entry keeps the token owner's account and the existing absent and broken fixes", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const requests: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch: (request) => {
              requests.push(
                `${new URL(request.url).pathname} ${request.headers.get("authorization")}`,
              );
              return Response.json({ user_id: "user-mk" });
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      );
      const env = rig.pluginEnv({ COLLIE_HELLE_URL: `http://127.0.0.1:${server.port}` });
      const read = () =>
        connectionsOnMachine(env, () => Effect.succeed({ code: 127, stdout: "" })).pipe(
          Effect.map(
            (connections) =>
              Option.getOrUndefined(Arr.findFirst(connections, ({ id }) => id === "helle"))
                ?.reading,
          ),
        );
      const file = `${env.home}/.config/helle/env`;
      expect(yield* read()).toMatchObject({
        state: "absent",
        fix: `write HELLE_API_TOKEN=<token> to ${file}`,
      });
      yield* fs.makeDirectory(`${env.home}/.config/helle`, { recursive: true });
      yield* fs.writeFileString(file, "HELLE_API_URL=https://helle.cego.dk\n");
      expect(yield* read()).toMatchObject({
        state: "broken",
        fix: `add HELLE_API_TOKEN=<token> to ${file}`,
      });
      yield* fs.writeFileString(file, "HELLE_API_TOKEN=fixture-helle-token\n");
      expect(yield* read()).toEqual({
        state: "ok",
        account: "user-mk",
        detail: `http://127.0.0.1:${server.port} as user-mk`,
      });
      expect(requests).toEqual(["/api/v1/me Bearer fixture-helle-token"]);
    }),
  ));

test("Linear reads the API key's identity when this Machine has a key, and Claude's MCP server when it has none", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const fs = yield* FileSystem.FileSystem;
      const linear = standIn();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
        (server) => Effect.promise(() => server.stop(true)),
      );
      const env = rig.pluginEnv({});
      const read = () =>
        connectionsOnMachine(env, () => Effect.succeed({ code: 127, stdout: "" })).pipe(
          Effect.map(
            (connections) =>
              Option.getOrUndefined(Arr.findFirst(connections, ({ id }) => id === "linear"))
                ?.reading,
          ),
        );
      expect(yield* read()).toMatchObject({ state: "absent", fix: LINEAR_MCP_FIX });
      const file = `${env.home}/.config/linear/env`;
      const url = `LINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`;
      yield* fs.makeDirectory(`${env.home}/.config/linear`, { recursive: true });
      yield* fs.writeFileString(file, url);
      const readings = [yield* read()];
      expect(readings[0]).toMatchObject({
        state: "broken",
        fix: `write LINEAR_API_KEY=<a Linear personal API key> to ${file}`,
      });
      yield* fs.writeFileString(
        file,
        `${url}LINEAR_API_KEY=lin_api_revoked00000000000000000000000000\n`,
      );
      readings.push(yield* read());
      expect(readings[1]).toMatchObject({
        state: "broken",
        fix: `replace LINEAR_API_KEY in ${file} with a current personal API key`,
      });
      yield* fs.writeFileString(file, `${url}LINEAR_API_KEY=${linear.key}\n`);
      readings.push(yield* read());
      expect(readings[2]).toEqual({
        state: "ok",
        account: "mk@cego.example",
        detail: "CEGO (cego) as Mads",
      });
      for (const one of readings) {
        expect(`${one?.detail} ${one?.state === "ok" ? one.account : one?.fix}`).not.toContain(
          "lin_api_",
        );
      }
    }),
  ));

test("a fast-forwarded Connection read waits for a probe that takes real time", () =>
  runEffect(
    fastForward(
      readConnections([
        {
          id: "gitlab",
          fix: "glab auth login",
          read: Effect.sleep("1 second").pipe(
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
            Effect.as({ state: "ok" as const, account: "mk", detail: "gitlab.example as mk" }),
          ),
        },
      ]),
    ).pipe(Effect.map((found) => expect(found[0]?.reading).toMatchObject({ state: "ok" }))),
  ));

test("probeGithub and probeGitlab cache results within TTL and re-probe after expiry", () =>
  runEffect(
    Effect.gen(function* () {
      clearConnectionProbeCache();
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      let ghCalls = 0;
      let glabCalls = 0;
      const run: Runner<never> = (cmd, args) =>
        Effect.sync(() => {
          if (cmd === "gh") {
            ghCalls += 1;
            return {
              code: 0,
              stdout: "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n",
            };
          }
          if (cmd === "glab" && args[0] === "config") {
            return { code: 0, stdout: "glpat-test-token\n" };
          }
          if (cmd === "glab" && args[0] === "api") {
            glabCalls += 1;
            return { code: 0, stdout: '{"username":"mk"}' };
          }
          return { code: 127, stdout: "" };
        });

      const envA = rig.pluginEnv();
      const envB = { ...envA, cwd: `${rig.root}/other-dir` };
      const readForge = (env: typeof envA) =>
        readConnections(
          Arr.filter(
            connectionProbes(env, run),
            (probe) => probe.id === "github" || probe.id === "gitlab",
          ),
        );

      const first = yield* readForge(envA);
      expect(first).toMatchObject([
        { id: "gitlab", reading: { state: "ok", account: "mk" } },
        { id: "github", reading: { state: "ok", account: "octocat" } },
      ]);
      expect(ghCalls).toBe(1);
      expect(glabCalls).toBe(1);

      const second = yield* readForge(envB);
      expect(second).toEqual(first);
      expect(ghCalls).toBe(1);
      expect(glabCalls).toBe(1);

      yield* TestClock.adjust(FORGE_PROBE_CACHE_TTL_MS);
      const third = yield* readForge(envA);
      expect(third).toEqual(first);
      expect(ghCalls).toBe(2);
      expect(glabCalls).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("concurrent probeGithub and probeGitlab calls deduplicate in-flight probes", () =>
  runEffect(
    Effect.gen(function* () {
      clearConnectionProbeCache();
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const gate = yield* Deferred.make<void>();
      let ghCalls = 0;
      let glabCalls = 0;
      const run: Runner<never> = (cmd, args) =>
        Effect.gen(function* () {
          if (cmd === "gh") {
            ghCalls += 1;
            yield* Deferred.await(gate);
            return {
              code: 0,
              stdout: "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n",
            };
          }
          if (cmd === "glab" && args[0] === "config") {
            return { code: 0, stdout: "glpat-test-token\n" };
          }
          if (cmd === "glab" && args[0] === "api") {
            glabCalls += 1;
            yield* Deferred.await(gate);
            return { code: 0, stdout: '{"username":"mk"}' };
          }
          return { code: 127, stdout: "" };
        });

      const env = rig.pluginEnv();
      const readForge = () =>
        readConnections(
          Arr.filter(
            connectionProbes(env, run),
            (probe) => probe.id === "github" || probe.id === "gitlab",
          ),
        );

      const f1 = yield* Effect.forkChild(readForge());
      const f2 = yield* Effect.forkChild(readForge());
      const f3 = yield* Effect.forkChild(readForge());
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const [r1, r2, r3] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)]);
      expect(r1).toEqual(r2);
      expect(r2).toEqual(r3);
      expect(ghCalls).toBe(1);
      expect(glabCalls).toBe(1);
    }),
  ));

test("probeGithub does not cache non-ok readings so post-login retries succeed immediately", () =>
  runEffect(
    Effect.gen(function* () {
      clearConnectionProbeCache();
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      let loggedIn = false;
      let ghCalls = 0;
      const run: Runner<never> = (cmd) =>
        Effect.sync(() => {
          if (cmd === "gh") {
            ghCalls += 1;
            return loggedIn
              ? {
                  code: 0,
                  stdout: "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n",
                }
              : { code: 1, stdout: "You are not logged into any GitHub hosts.\n" };
          }
          return { code: 127, stdout: "" };
        });

      const env = rig.pluginEnv();
      const readGithub = () =>
        readConnections(Arr.filter(connectionProbes(env, run), (probe) => probe.id === "github"));

      const first = yield* readGithub();
      expect(first[0]?.reading).toMatchObject({ state: "absent" });
      expect(ghCalls).toBe(1);

      loggedIn = true;
      const second = yield* readGithub();
      expect(second[0]?.reading).toMatchObject({ state: "ok", account: "octocat" });
      expect(ghCalls).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("interrupting the leader forge probe does not interrupt or fail a concurrent waiter", () =>
  runEffect(
    Effect.gen(function* () {
      clearConnectionProbeCache();
      const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => rig.close().pipe(Effect.orDie));
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let ghCalls = 0;
      const run: Runner<never> = (cmd) =>
        Effect.gen(function* () {
          if (cmd === "gh") {
            ghCalls += 1;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            return {
              code: 0,
              stdout: "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n",
            };
          }
          return { code: 127, stdout: "" };
        });

      const env = rig.pluginEnv();
      const readGithub = () =>
        readConnections(Arr.filter(connectionProbes(env, run), (probe) => probe.id === "github"));

      const leader = yield* Effect.forkChild(readGithub());
      yield* Deferred.await(started);

      const waiter = yield* Effect.forkChild(readGithub());
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(leader);
      yield* Deferred.succeed(gate, undefined);

      const result = yield* Fiber.join(waiter);
      expect(result).toMatchObject([
        { id: "github", reading: { state: "ok", account: "octocat" } },
      ]);
      expect(ghCalls).toBe(1);
    }),
  ));
