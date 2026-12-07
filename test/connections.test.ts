import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Clock, Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { CONNECTION_TIMEOUT_MS, readConnections, connectionsOnMachine } from "../src/connections";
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
