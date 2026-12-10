import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { platformLayer } from "../src/platform";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loopbackTools } from "../desktop/src/bun/chat-endpoint";
import { FLOCK_TOOLS } from "../desktop/src/bun/flock-tools";
import type { FlockChat } from "../desktop/src/bun/flock-tools";
import { FILE_TOOLS } from "../desktop/src/bun/file-tools";
import { NO_HUMAN } from "../desktop/src/bun/session";
import type { ChatScope } from "../desktop/src/shared/chat-view";

const PAYMENTS: ChatScope = { installation: "inst-payments", id: "project-payments" };

const questions = {
  questions: [
    { question: "Where?", header: "Place", options: [{ label: "Here" }], multiSelect: false },
  ],
};

test("the loopback tools require their token, list the chat's tools and match a clicked question to its call", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-endpoint-" });
      let said: string | undefined = "Use this computer";
      const flock: FlockChat = {
        machines: () => [],
        conversation: "flock@test",
        scope: PAYMENTS,
        said: () => said,
        attachments: () => undefined,
        uploaded: new Map(),
        machineRule: () => "Here",
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        inSync: () => Effect.succeed("In sync"),
        chatHarness: () => ({ harness: "pi", model: undefined, effort: undefined }),
        chatChoices: Effect.die("not asked"),
        setChatHarness: () => Effect.succeed(null),
      };
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const clicked = yield* Deferred.make<{ readonly Where: string }>();
      const asked = yield* Deferred.make<string>();
      const endpoint = yield* loopbackTools({
        dir,
        cwd: () => dir,
        flock,
        run: Effect.runPromiseWith(services),
        ask: (id, signal) =>
          Effect.runPromiseWith(services)(
            Deferred.succeed(asked, id).pipe(Effect.andThen(Deferred.await(clicked))),
            { signal },
          ),
        noticed: () => undefined,
        focus: () => undefined,
        placement: () => undefined,
      });
      const { url, token } = yield* endpoint.start;
      const refused = new Client({ name: "refused", version: "1" });
      const rejected = yield* Effect.tryPromise(() =>
        refused.connect(new StreamableHTTPClientTransport(new URL(url))),
      ).pipe(Effect.exit);
      expect(rejected._tag).toBe("Failure");
      yield* Effect.promise(() => refused.close());
      const client = new Client({ name: "desktop-test", version: "1" });
      yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
      yield* Effect.promise(() =>
        client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        ),
      );
      const tools = yield* Effect.promise(() => client.listTools());
      expect(Arr.map(tools.tools, ({ name }) => name)).toEqual(
        Arr.map([...FLOCK_TOOLS, ...FILE_TOOLS], ({ name }) => name).concat("AskUserQuestion"),
      );
      expect(
        yield* Effect.promise(() =>
          client.callTool({ name: "collie_machine_rule", arguments: {} }),
        ),
      ).toMatchObject({ content: [{ type: "text", text: 'The Machine rule is: "Here"' }] });
      yield* endpoint.begin;
      const waiting = yield* Effect.promise(() =>
        client.callTool({ name: "AskUserQuestion", arguments: questions }),
      ).pipe(Effect.forkChild);
      yield* endpoint.question("call-question", questions);
      expect(yield* Deferred.await(asked)).toBe("call-question");
      yield* Deferred.succeed(clicked, { Where: "Here" });
      expect(yield* Fiber.join(waiting)).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining("Here") }],
      });
      said = undefined;
      yield* endpoint.begin;
      expect(
        yield* Effect.promise(() =>
          client.callTool({ name: "AskUserQuestion", arguments: questions }),
        ),
      ).toMatchObject({ content: [{ type: "text", text: NO_HUMAN }] });
      expect(yield* endpoint.start).toEqual({ url, token });
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

const offered = (scope: ChatScope | undefined) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-endpoint-" });
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const endpoint = yield* loopbackTools({
        dir,
        cwd: () => dir,
        flock: {
          machines: () => [],
          conversation: "flock@test",
          ...(scope !== undefined && { scope }),
          said: () => undefined,
          attachments: () => undefined,
          uploaded: new Map(),
          machineRule: () => undefined,
          setMachineRule: () => Effect.void,
          standingDirection: () => undefined,
          setStandingDirection: () => Effect.succeed(null),
          inSync: () => Effect.succeed("In sync"),
          chatHarness: () => ({ harness: "pi", model: undefined, effort: undefined }),
          chatChoices: Effect.die("not asked"),
          setChatHarness: () => Effect.succeed(null),
        },
        run: Effect.runPromiseWith(services),
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        focus: () => undefined,
        placement: () => undefined,
      });
      const { url, token } = yield* endpoint.start;
      const client = new Client({ name: "desktop-test", version: "1" });
      yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
      yield* Effect.promise(() =>
        client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        ),
      );
      const listed = yield* Effect.promise(() => client.listTools());
      const written = yield* Effect.promise(() =>
        client.callTool({
          name: "collie_write",
          arguments: { file_path: "vm-mk:/tmp/a", content: "a" },
        }),
      );
      return { names: Arr.map(listed.tools, ({ name }) => name), written };
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  );

test("Collie's tools offered to the Flock chat leave out collie_write and collie_edit, and refuse them, while a Project chat's keep both", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* Effect.promise(() => offered(undefined));
      const project = yield* Effect.promise(() => offered(PAYMENTS));
      for (const name of ["collie_write", "collie_edit"]) {
        expect(flock.names).not.toContain(name);
        expect(project.names).toContain(name);
      }
      expect(flock.names).toContain("collie_read");
      expect(flock.names).toContain("collie_ask_managers");
      expect(flock.written).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining("not offered") }],
      });
    }),
  ));
