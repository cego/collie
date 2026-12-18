import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Cause, Clock, Effect, Exit, Fiber, FileSystem, Option, Schema, Stream } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { platformLayer } from "../src/platform";
import { BRIDGE_READY } from "../src/board-model";
import { stringifyJson } from "../src/json";
import { appServer, codexDriver } from "../desktop/src/bun/codex-driver";
import { loopbackTools } from "../desktop/src/bun/chat-endpoint";
import type { DriverContext } from "../desktop/src/bun/driver";
import { childEnv } from "../desktop/src/bun/login-env";
import { afterReady } from "../desktop/src/bun/machine";
import type { UserMcpServers } from "../desktop/src/bun/session";
import { ends } from "../desktop/src/shared/agui";
import { fastForward } from "./support/effect";

setDefaultTimeout(30_000);

const FIXTURE = ["bun", `${import.meta.dir}/fixtures/codex-app-server.ts`];

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const forceKill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
};

const waitFor = (check: () => boolean, limitMs = 2000) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + limitMs;
    while (!check() && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep("15 millis");
    }
    return check();
  });

const makeContext = (dir: string, run: DriverContext["run"]) =>
  ({
    dir,
    cwd: () => dir,
    run,
    flock: {
      machines: () => [],
      conversation: "flock@test",
      said: () => "Hi",
      attachments: () => undefined,
      uploaded: new Map(),
      machineRule: () => "",
      setMachineRule: () => Effect.void,
      standingDirection: () => undefined,
      setStandingDirection: () => Effect.succeed(null),
      inSync: () => Effect.succeed(""),
      chatHarness: () => ({ harness: "codex", model: undefined, effort: undefined }),
      chatChoices: Effect.die("not asked"),
      setChatHarness: () => Effect.succeed(null),
    },
    ask: () => Promise.resolve(null),
    noticed: () => undefined,
    focus: () => undefined,
    placement: () => undefined,
  }) satisfies DriverContext;

const turn = (session: Effect.Success<ReturnType<ReturnType<typeof codexDriver>["open"]>>) =>
  Stream.runCollect(session.events.pipe(Stream.takeUntil(ends)));

const writeFakeServer = (fs: FileSystem.FileSystem, path: string, body: string) =>
  fs.writeFileString(path, body);

const ThreadMap = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

test("mid-connect failure closes connect sub-scope and kills codex app-server with SIGTERM escalating to SIGKILL", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-connect-teardown-" });
      const script = `${dir}/fake-codex.ts`;
      const pidFile = `${dir}/child.pid`;
      const sigtermFile = `${dir}/got-sigterm`;
      yield* writeFakeServer(
        fs,
        script,
        `import { writeFileSync } from "node:fs";
writeFileSync(${stringifyJson(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {
  writeFileSync(${stringifyJson(sigtermFile)}, "1");
});
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } }) + "\\n");
    }
  }
}
`,
      );
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context = makeContext(dir, Effect.runPromiseWith(services));
      const endpoint = yield* loopbackTools(context);
      const driver = codexDriver(context, endpoint, () => Promise.resolve({}), [
        process.execPath,
        script,
      ]);

      const session = yield* driver.open("mid-connect-fail", "default", null);
      const ended = yield* session.events.pipe(Stream.runDrain, Effect.flip);
      expect(String(ended)).toContain("Codex is not signed in");

      const pid = Number(Str.trim(yield* fs.readFileString(pidFile)));
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      const gotSigterm = yield* fs.exists(sigtermFile);
      expect(gotSigterm).toBe(true);
      const dead = yield* waitFor(() => !isAlive(pid), 3000);
      if (!dead) {
        forceKill(pid);
      }
      expect(dead).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("excessive stderr from codex app-server is bounded to the tail limit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-stderr-bound-" });
      const script = `${dir}/noisy-codex.ts`;
      yield* writeFakeServer(
        fs,
        script,
        `let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stderr.write("X".repeat(100_000) + "\\nTAIL-MARKER-END\\n");
      process.exit(3);
    }
  }
}
`,
      );
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context = makeContext(dir, Effect.runPromiseWith(services));
      const endpoint = yield* loopbackTools(context);
      const driver = codexDriver(context, endpoint, () => Promise.resolve({}), [
        process.execPath,
        script,
      ]);

      const session = yield* driver.open("noisy-stderr", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      const ended = yield* session.events.pipe(Stream.runDrain, Effect.flip);
      const text = String(ended);
      expect(text).toContain("TAIL-MARKER-END");
      expect(text.length).toBeLessThanOrEqual(4000);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("interrupting an in-flight appServer request removes its pending entry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-pending-int-" });
      const script = `${dir}/slow-rpc.ts`;
      yield* writeFakeServer(
        fs,
        script,
        `let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    }
  }
}
`,
      );
      const server = yield* appServer([process.execPath, script], dir, [], childEnv());
      const req = yield* Effect.forkScoped(server.call("slow/never", {}));
      const sawPending = yield* waitFor(() => server.pendingCount() === 1, 2000);
      expect(sawPending).toBe(true);
      yield* Fiber.interrupt(req);
      expect(server.pendingCount()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("a stalled MCP server in offer() times out cleanly instead of hanging", () =>
  Effect.runPromise(
    fastForward(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-stalled-mcp-" });
        const held: Array<(answer: Response) => void> = [];
        const stalled = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: () => {
                const answer = Promise.withResolvers<Response>();
                held.push(answer.resolve);
                return answer.promise;
              },
            }),
          ),
          (server) =>
            Effect.promise(() => {
              for (const resolve of held.splice(0)) {
                resolve(new Response("Service Unavailable", { status: 503 }));
              }
              return server.stop(true);
            }),
        );
        const home = "codex-home";
        yield* fs.makeDirectory(`${dir}/${home}`);
        yield* fs.writeFileString(`${dir}/${home}/config.toml`, "");
        const before = Bun.env.CODEX_HOME;
        Bun.env.CODEX_HOME = home;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (before === undefined) {
              delete Bun.env.CODEX_HOME;
            } else {
              Bun.env.CODEX_HOME = before;
            }
          }),
        );
        const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
        const context = makeContext(dir, Effect.runPromiseWith(services));
        const endpoint = yield* loopbackTools(context);
        const servers: UserMcpServers = {
          slow: { type: "http", url: `http://127.0.0.1:${stalled.port}/mcp` },
        };
        const driver = codexDriver(context, endpoint, () => Promise.resolve(servers), FIXTURE);
        const session = yield* driver.open("codex-stalled-timeout", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        const offered = yield* session.offer("hello").pipe(Effect.timeoutOption("5 minutes"));
        expect(Option.isSome(offered)).toBe(true);
        if (Option.isSome(offered)) {
          const events = yield* turn(session);
          expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
        }
      }).pipe(Effect.scoped, Effect.provide(platformLayer)),
      100,
    ),
  ));

test("concurrent remember() calls serialize cleanly and write codex-threads.json atomically without losing entries", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "codex-remember-race-" });
      const script = `${dir}/fast-threads.ts`;
      yield* writeFakeServer(
        realFs,
        script,
        `let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true } }) + "\\n");
    } else if (msg.method === "thread/resume") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "no rollout found for thread" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      const tid = "thread-" + process.pid + "-" + Math.random().toString(36).slice(2);
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "t1", status: "completed", error: null } } }) + "\\n");
    }
  }
}
`,
      );
      const mapping = `${dir}/codex-threads.json`;
      const writes: Array<string> = [];
      const renames: Array<{ readonly from: string; readonly to: string }> = [];
      const delayedFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (path, encoding) =>
          Effect.sleep("20 millis").pipe(Effect.andThen(realFs.readFileString(path, encoding))),
        writeFileString: (path, data, options) =>
          Effect.sync(() => {
            writes.push(path);
          }).pipe(Effect.andThen(realFs.writeFileString(path, data, options))),
        rename: (oldPath, newPath) =>
          Effect.sync(() => {
            renames.push({ from: oldPath, to: newPath });
          }).pipe(Effect.andThen(realFs.rename(oldPath, newPath))),
      };
      const services = yield* Effect.context<
        SecureRandom.SecureRandom | FileSystem.FileSystem
      >().pipe(Effect.provideService(FileSystem.FileSystem, delayedFs));
      const context = makeContext(dir, Effect.runPromiseWith(services));
      const endpoint = yield* loopbackTools(context);
      const driver = codexDriver(context, endpoint, () => Promise.resolve({}), [
        process.execPath,
        script,
      ]);

      const ids = ["conv-1", "conv-2", "conv-3", "conv-4", "conv-5", "conv-6"];
      yield* Effect.all(
        Arr.map(ids, (convId) =>
          Effect.gen(function* () {
            const session = yield* driver.open(convId, "default", null);
            yield* Effect.addFinalizer(() => session.close);
            yield* session.offer("hi");
            const events = yield* turn(session);
            expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
          }),
        ),
        { concurrency: "unbounded" },
      );

      expect(writes).toHaveLength(ids.length);
      expect(writes).not.toContain(mapping);
      expect(renames).toHaveLength(ids.length);
      for (const move of renames) {
        expect(move.to).toBe(mapping);
        expect(move.from).not.toBe(mapping);
        expect(writes).toContain(move.from);
      }

      const entries = yield* realFs.readDirectory(dir);
      expect(Arr.filter(entries, Str.endsWith(".tmp"))).toEqual([]);

      const raw = yield* realFs.readFileString(mapping);
      const parsed = yield* Schema.decodeEffect(ThreadMap)(raw);
      expect(Rec.keys(parsed).sort()).toEqual(ids);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("remember() preserves existing codex-threads.json and removes temp file when rename fails", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "codex-remember-atomic-fail-" });
      const mapping = `${dir}/codex-threads.json`;
      const script = `${dir}/fast-threads.ts`;
      yield* writeFakeServer(
        realFs,
        script,
        `let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true } }) + "\\n");
    } else if (msg.method === "thread/resume") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "no rollout found for thread" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      const tid = "thread-" + process.pid + "-" + Math.random().toString(36).slice(2);
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "t1", status: "completed", error: null } } }) + "\\n");
    }
  }
}
`,
      );
      let failRename = false;
      let secondTempPath: string | undefined;
      let failedRenameFrom: string | undefined;
      const faultyFs: FileSystem.FileSystem = {
        ...realFs,
        writeFileString: (path, data, options) =>
          Effect.sync(() => {
            if (failRename) {
              secondTempPath = path;
            }
          }).pipe(Effect.andThen(realFs.writeFileString(path, data, options))),
        rename: (oldPath, newPath) =>
          failRename
            ? Effect.sync(() => {
                failedRenameFrom = oldPath;
              }).pipe(Effect.andThen(realFs.rename(`${oldPath}.missing`, newPath)))
            : realFs.rename(oldPath, newPath),
      };
      const services = yield* Effect.context<
        SecureRandom.SecureRandom | FileSystem.FileSystem
      >().pipe(Effect.provideService(FileSystem.FileSystem, faultyFs));
      const context = makeContext(dir, Effect.runPromiseWith(services));
      const endpoint = yield* loopbackTools(context);
      const driver = codexDriver(context, endpoint, () => Promise.resolve({}), [
        process.execPath,
        script,
      ]);

      const first = yield* driver.open("conv-first", "default", null);
      yield* Effect.addFinalizer(() => first.close);
      yield* first.offer("hi");
      const firstEvents = yield* turn(first);
      expect(firstEvents.at(-1)).toMatchObject({ type: "RUN_FINISHED" });

      failRename = true;
      const second = yield* driver.open("conv-second", "default", null);
      yield* Effect.addFinalizer(() => second.close);
      const outcome = yield* second.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption("5 seconds"),
      );
      expect(Option.isSome(outcome)).toBe(true);
      if (Option.isSome(outcome)) {
        expect(Exit.isFailure(outcome.value)).toBe(true);
        if (Exit.isFailure(outcome.value)) {
          expect(Cause.hasDies(outcome.value.cause)).toBe(false);
        }
      }

      expect(secondTempPath).toBeDefined();
      expect(secondTempPath).not.toBe(mapping);
      expect(failedRenameFrom).toBe(secondTempPath);

      const raw = yield* realFs.readFileString(mapping);
      const parsed = yield* Schema.decodeEffect(ThreadMap)(raw);
      expect(Rec.keys(parsed)).toEqual(["conv-first"]);

      const entries = yield* realFs.readDirectory(dir);
      expect(Arr.filter(entries, Str.endsWith(".tmp"))).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("remember() surfaces persistence failures as typed CodexError instead of crashing with a defect", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-remember-fail-" });
      yield* fs.makeDirectory(`${dir}/codex-threads.json`);
      const script = `${dir}/fast-threads.ts`;
      yield* writeFakeServer(
        fs,
        script,
        `let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true } }) + "\\n");
    } else if (msg.method === "thread/resume") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "no rollout found for thread" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-eisdir" } } }) + "\\n");
    }
  }
}
`,
      );
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context = makeContext(dir, Effect.runPromiseWith(services));
      const endpoint = yield* loopbackTools(context);
      const driver = codexDriver(context, endpoint, () => Promise.resolve({}), [
        process.execPath,
        script,
      ]);

      const session = yield* driver.open("conv-eisdir", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      const outcome = yield* session.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption("5 seconds"),
      );
      expect(Option.isSome(outcome)).toBe(true);
      if (Option.isSome(outcome)) {
        expect(Exit.isFailure(outcome.value)).toBe(true);
        if (Exit.isFailure(outcome.value)) {
          expect(Cause.hasDies(outcome.value.cause)).toBe(false);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("afterReady rejects pre-ready streams exceeding its byte cap", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let readyCalled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(8192).fill(65);
          for (let i = 0; i < 12; i++) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      const output = afterReady(stream, () => {
        readyCalled = true;
      });
      const failed = yield* Stream.fromReadableStream({
        evaluate: () => output,
        onError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Stream.runDrain, Effect.flip);
      expect(readyCalled).toBe(false);
      expect(failed).toContain("bytes");
    }),
  ));

test("afterReady forwards post-ready tail via standalone Buffer.from copy without retaining pre-ready buffer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let readyCalled = false;
      const marker = `${BRIDGE_READY}\n`;
      const splitAt = Math.floor(marker.length / 2);
      const preReady = new Uint8Array(32 * 1024).fill(66);
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(preReady);
          controller.enqueue(enc.encode(pipe(marker, Str.slice(0, splitAt))));
          controller.enqueue(enc.encode(`${pipe(marker, Str.slice(splitAt))}hello-after`));
          controller.enqueue(enc.encode("-more"));
          controller.close();
        },
      });
      const output = afterReady(stream, () => {
        readyCalled = true;
      });
      const chunks = yield* Stream.fromReadableStream({
        evaluate: () => output,
        onError: String,
      }).pipe(Stream.runCollect);
      expect(readyCalled).toBe(true);
      expect(chunks.length).toBe(2);
      const first = chunks[0]!;
      const second = chunks[1]!;
      expect(new TextDecoder().decode(first)).toBe("hello-after");
      expect(first.buffer.byteLength).toBeLessThan(32 * 1024);
      expect(new TextDecoder().decode(second)).toBe("-more");
    }),
  ));
