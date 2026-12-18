import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  PlatformError,
  Result,
  Schema,
  flow,
} from "effect";
import { CommandLine } from "effect/process";
import { Rig } from "./support/recorder";
import { runEffect } from "./support/effect";
import { fixtureBinary } from "./support/bin";
import { COMPACTION_PORTS, codexPort, servedEndpoint } from "../src/compactors";
import { controlDir, installControls, stopAgent } from "../src/compaction";
import { startedOf } from "../src/processes";
import { stringifyJson } from "../src/json";

let rig: Rig;
let fs: FileSystem.FileSystem;
let path: Path.Path;
let stateDir: string;
let trackedPids: Array<number>;

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKill(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

const waitUntil = (check: () => boolean, timeoutMs = 2000) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      if (check()) {
        return true;
      }
      yield* Effect.sleep(Duration.millis(25));
    }
    return check();
  });

const readPidFile = (file: string, timeoutMs = 3000) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
      const pid = Number(Str.trim(text));
      if (Number.isInteger(pid) && pid > 0) {
        trackedPids.push(pid);
        return pid;
      }
      yield* Effect.sleep(Duration.millis(25));
    }
    throw new Error(`pid file ${file} was not written within ${timeoutMs}ms`);
  });

const Event = Schema.Struct({
  signal: Schema.optionalKey(Schema.String),
  method: Schema.optionalKey(Schema.String),
  pid: Schema.optionalKey(Schema.Finite),
});
const decodeEvent = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(Event)),
  Result.getOrThrow,
);

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      fs = yield* FileSystem.FileSystem;
      path = yield* Path.Path;
      rig = yield* Rig.make();
      stateDir = path.join(rig.root, "state");
      trackedPids = [];
      yield* fs.makeDirectory(stateDir, { recursive: true });
    }),
  ),
);

afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      for (const pid of trackedPids) {
        forceKill(pid);
      }
      yield* rig.close();
    }),
  ),
);

test("servedEndpoint terminates the spawned daemon on startup timeout", () =>
  runEffect(
    Effect.gen(function* () {
      const pidFile = path.join(rig.root, "timeout.pid");
      const script = path.join(rig.root, "never-ready.ts");
      yield* fs.writeFileString(
        script,
        `import { writeFileSync } from "node:fs";
writeFileSync(${stringifyJson(pidFile)}, String(process.pid));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
      );
      const bun = Result.getOrThrow(CommandLine.quote(process.execPath));
      const quoted = Result.getOrThrow(CommandLine.quote(script));

      const exit = yield* Effect.exit(
        servedEndpoint({
          cwd: rig.projectDir,
          log: path.join(rig.root, "never-ready.log"),
          command: `${bun} ${quoted}`,
          listening: /ready/,
          startMs: 300,
          what: "never-ready",
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      const pid = yield* readPidFile(pidFile);
      expect(yield* waitUntil(() => !alive(pid))).toBe(true);
    }),
  ));

test("servedEndpoint terminates the spawned daemon when interrupted while waiting", () =>
  runEffect(
    Effect.gen(function* () {
      const pidFile = path.join(rig.root, "interrupt.pid");
      const script = path.join(rig.root, "slow-ready.ts");
      yield* fs.writeFileString(
        script,
        `import { writeFileSync } from "node:fs";
writeFileSync(${stringifyJson(pidFile)}, String(process.pid));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
      );
      const bun = Result.getOrThrow(CommandLine.quote(process.execPath));
      const quoted = Result.getOrThrow(CommandLine.quote(script));

      const fiber = yield* Effect.forkDetach(
        servedEndpoint({
          cwd: rig.projectDir,
          log: path.join(rig.root, "slow-ready.log"),
          command: `${bun} ${quoted}`,
          listening: /ready/,
          startMs: 10_000,
          what: "slow-ready",
        }),
      );

      const pid = yield* readPidFile(pidFile);
      expect(alive(pid)).toBe(true);
      yield* Fiber.interrupt(fiber);
      expect(yield* waitUntil(() => !alive(pid))).toBe(true);
    }),
  ));

test("opencodeLaunch terminates the spawned server if post-spawn telemetry write fails", () =>
  runEffect(
    Effect.gen(function* () {
      const binDir = path.join(rig.root, "fake-bin");
      const pidFile = path.join(rig.root, "opencode.pid");
      const dir = path.join(stateDir, "compaction", "opencode-fail");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(dir, { recursive: true });

      const fakeOpencode = path.join(binDir, "opencode");
      yield* fs.writeFileString(
        fakeOpencode,
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${stringifyJson(pidFile)}, String(process.pid));
process.on("SIGTERM", () => process.exit(0));
console.log("http://127.0.0.1:41234");
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );

      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (file, data, options) =>
          Str.endsWith("events.jsonl")(file)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                  pathOrDescriptor: file,
                  description: "injected failure writing events.jsonl",
                }),
              )
            : fs.writeFileString(file, data, options),
      });

      const quotedBin = Result.getOrThrow(CommandLine.quote(binDir));
      const exit = yield* COMPACTION_PORTS.opencode!.install({
        agent: "opencode-fail",
        harness: "opencode",
        cwd: rig.projectDir,
        dir,
        env: [`export PATH=${quotedBin}:"$PATH"`],
        session: "ses_existing",
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      const pid = yield* readPidFile(pidFile);
      expect(yield* waitUntil(() => !alive(pid))).toBe(true);
    }),
  ));

test("installControls terminates the spawned daemon when writing control.json fails", () =>
  runEffect(
    Effect.gen(function* () {
      const script = path.join(rig.root, "install-fail-server.ts");
      yield* fs.writeFileString(
        script,
        `process.on("SIGTERM", () => process.exit(0));
console.log("ready");
setInterval(() => {}, 1000);
`,
      );
      const bun = Result.getOrThrow(CommandLine.quote(process.execPath));
      const quoted = Result.getOrThrow(CommandLine.quote(script));

      let spawnedPid = 0;
      const fakePort = {
        ...COMPACTION_PORTS.opencode!,
        gate: Effect.void,
        install: (ctx: { dir: string; cwd: string }) =>
          servedEndpoint({
            cwd: ctx.cwd,
            log: path.join(ctx.dir, "server.log"),
            command: `${bun} ${quoted}`,
            listening: /ready/,
            startMs: 5000,
            what: "install-fail-server",
          }).pipe(
            Effect.map((served) => {
              spawnedPid = served.pid;
              trackedPids.push(served.pid);
              return {
                args: [],
                endpoint: "http://127.0.0.1:1",
                pid: served.pid,
                command: "install-fail-server.ts",
              };
            }),
          ),
      };

      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (file, data, options) =>
          Str.endsWith("control.json")(file)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                  pathOrDescriptor: file,
                  description: "injected failure writing control.json",
                }),
              )
            : fs.writeFileString(file, data, options),
      });

      const exit = yield* installControls(
        {
          ports: { opencode: fakePort },
          stateDir,
          configured: 1000,
          log: () => Effect.void,
          herdr: { agentList: () => Effect.succeed([]) },
        },
        {
          agent: "install-fail-r1",
          harness: "opencode",
          cwd: rig.projectDir,
          runLog: path.join(rig.root, "run.log"),
        },
      ).pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(spawnedPid).toBeGreaterThan(0);
      expect(yield* waitUntil(() => !alive(spawnedPid))).toBe(true);
    }),
  ));

test("stopCodex interrupts running turns before sending SIGTERM to the app-server", () =>
  runEffect(
    Effect.gen(function* () {
      const serverBinary = yield* fixtureBinary("codex");
      const configFile = path.join(rig.root, "codex-order.json");
      const eventsFile = path.join(rig.root, "codex-order.events");
      yield* fs.writeFileString(
        configFile,
        stringifyJson({
          events: eventsFile,
          threads: [
            {
              id: "01a134f2-e3e2-7242-9620-c2121348e1b8",
              cwd: rig.projectDir,
              path: path.join(rig.root, "rollout.jsonl"),
              turn: { id: "01a134f4-044f-7053-93f6-1db57d18653a" },
            },
          ],
        }),
      );

      const serverCmd = `${Result.getOrThrow(CommandLine.quote(serverBinary))} ${Result.getOrThrow(CommandLine.quote(configFile))}`;
      const port = { ...codexPort(serverCmd), gate: Effect.void };
      const agent = "codex-order-r1";
      const dir = yield* controlDir(stateDir, agent);
      yield* fs.makeDirectory(dir, { recursive: true });
      const installed = yield* port.install({
        agent,
        harness: "codex",
        cwd: rig.projectDir,
        dir,
      });
      expect(installed.pid).toBeDefined();
      trackedPids.push(installed.pid!);
      const started = yield* startedOf(installed.pid!);
      yield* fs.writeFileString(
        path.join(dir, "control.json"),
        `${stringifyJson({
          agent,
          harness: "codex",
          cwd: rig.projectDir,
          dir,
          endpoint: installed.endpoint ?? null,
          pid: installed.pid ?? null,
          command: installed.command ?? null,
          started,
          attempt: null,
          runLog: null,
          stop: null,
        })}\n`,
      );

      const reached = yield* stopAgent(
        { ports: { codex: port }, stateDir, log: () => Effect.void },
        agent,
        5000,
      );

      expect(reached?.state).toBe("quiet");
      const text = yield* fs.readFileString(eventsFile);
      const recorded = Arr.map(
        Arr.filter(Str.split(text, "\n"), (line) => line !== ""),
        (line) => decodeEvent(line),
      );
      const interruptAt = Option.getOrElse(
        Arr.findFirstIndex(recorded, (one) => one.method === "turn/interrupt"),
        () => -1,
      );
      const sigtermAt = Option.getOrElse(
        Arr.findFirstIndex(recorded, (one) => one.signal === "SIGTERM"),
        () => -1,
      );
      expect(interruptAt).toBeGreaterThanOrEqual(0);
      expect(sigtermAt).toBeGreaterThanOrEqual(0);
      expect(interruptAt).toBeLessThan(sigtermAt);
    }),
  ));

test("stopOpencode does not report quiet when sessionOf(target.pid) fails", () =>
  runEffect(
    Effect.gen(function* () {
      const script = path.join(rig.root, "opencode-session-fail.ts");
      yield* fs.writeFileString(
        script,
        `process.on("SIGTERM", () => process.exit(0));
console.log("ready");
setInterval(() => {}, 1000);
`,
      );
      const bun = Result.getOrThrow(CommandLine.quote(process.execPath));
      const quoted = Result.getOrThrow(CommandLine.quote(script));
      const served = yield* servedEndpoint({
        cwd: rig.projectDir,
        log: path.join(rig.root, "opencode-session-fail.log"),
        command: `${bun} ${quoted}`,
        listening: /ready/,
        startMs: 5000,
        what: "opencode-session-fail",
      });
      trackedPids.push(served.pid);

      const agent = "opencode-inspect-r1";
      const dir = yield* controlDir(stateDir, agent);
      const started = yield* startedOf(served.pid);
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(
        path.join(dir, "control.json"),
        `${stringifyJson({
          agent,
          harness: "opencode",
          cwd: rig.projectDir,
          dir,
          endpoint: "http://127.0.0.1:1",
          pid: served.pid,
          command: "opencode-session-fail.ts",
          started,
          attempt: null,
          runLog: null,
          stop: null,
        })}\n`,
      );

      let failedOnce = false;
      const failingProcFs = FileSystem.FileSystem.of({
        ...fs,
        readDirectory: (target, options) => {
          if (target === "/proc" && !failedOnce) {
            failedOnce = true;
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readDirectory",
                pathOrDescriptor: target,
                description: "injected failure reading /proc",
              }),
            );
          }
          return fs.readDirectory(target, options);
        },
      });

      const reached = yield* stopAgent(
        { ports: COMPACTION_PORTS, stateDir, log: () => Effect.void },
        agent,
        2000,
      ).pipe(Effect.provideService(FileSystem.FileSystem, failingProcFs));

      expect(reached).not.toBeNull();
      expect(reached!.state).not.toBe("quiet");
      expect(reached!.state).toBe("failed");
    }),
  ));
