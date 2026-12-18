import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Result } from "effect";
import { CommandLine } from "effect/process";
import { Rig } from "./support/recorder";
import { runEffect } from "./support/effect";
import { COMPACTION_PORTS, servedEndpoint } from "../src/compactors";
import { controlDir, readControl, stopAgent } from "../src/compaction";
import { startedOf } from "../src/processes";
import { stringifyJson } from "../src/json";

let rig: Rig;
let fs: FileSystem.FileSystem;
let path: Path.Path;
let stateDir: string;
let trackedPids: Array<number>;

const AGENT = "build-r1";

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

const spawnStandIn = Effect.fn("test.spawnStandIn")(function* (
  scriptName: string,
  body: string,
  listening: RegExp = /ready/,
) {
  const script = path.join(rig.root, scriptName);
  yield* fs.writeFileString(script, body);
  const bun = Result.getOrThrow(CommandLine.quote(process.execPath));
  const quoted = Result.getOrThrow(CommandLine.quote(script));
  const served = yield* servedEndpoint({
    cwd: rig.projectDir,
    log: path.join(rig.root, `${scriptName}.log`),
    command: `${bun} ${quoted}`,
    listening,
    startMs: 5000,
    what: scriptName,
  });
  trackedPids.push(served.pid);
  return { ...served, match: scriptName };
});

const writeOpencodeControl = Effect.fn("test.writeOpencodeControl")(function* (
  pid: number,
  command: string,
) {
  const dir = yield* controlDir(stateDir, AGENT);
  const started = yield* startedOf(pid);
  expect(started).not.toBeNull();
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, "control.json"),
    `${stringifyJson({
      agent: AGENT,
      harness: "opencode",
      cwd: rig.projectDir,
      dir,
      endpoint: "http://127.0.0.1:1",
      pid,
      command,
      started,
      attempt: null,
      runLog: null,
      stop: null,
    })}\n`,
  );
  return { dir, started: started! };
});

const stopDeps = () => ({
  ports: COMPACTION_PORTS,
  stateDir,
  log: () => Effect.void,
});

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

test("stopAgent settles as quiet and removes controls when the OpenCode server exits promptly on SIGTERM", () =>
  runEffect(
    Effect.gen(function* () {
      const served = yield* spawnStandIn(
        "opencode-prompt-exit.ts",
        `process.on("SIGTERM", () => process.exit(0));
console.log("ready");
setInterval(() => {}, 1000);
`,
      );
      const { dir } = yield* writeOpencodeControl(served.pid, served.match);

      const reached = yield* stopAgent(stopDeps(), AGENT, 2000);

      expect(reached).not.toBeNull();
      expect(reached!.state).toBe("quiet");
      expect(reached!.reason).toBeNull();
      expect(reached!.left).toEqual([]);
      expect(alive(served.pid)).toBe(false);
      expect(yield* fs.exists(dir)).toBe(false);
      expect(yield* readControl(stateDir, AGENT)).toBeNull();
    }),
  ));

test("stopAgent fails closed as submitted with timeout reason when the OpenCode server ignores SIGTERM", () =>
  runEffect(
    Effect.gen(function* () {
      const served = yield* spawnStandIn(
        "opencode-ignore-term.ts",
        `process.on("SIGTERM", () => {});
console.log("ready");
setInterval(() => {}, 1000);
`,
      );
      const { dir, started } = yield* writeOpencodeControl(served.pid, served.match);

      const reached = yield* stopAgent(stopDeps(), AGENT, 250);

      expect(reached).not.toBeNull();
      expect(reached!.state).toBe("submitted");
      expect(reached!.reason).toBe("its server is still up after 0s");
      expect(reached!.signalled).toEqual([{ pid: served.pid, started }]);
      expect(reached!.left).toEqual([{ pid: served.pid, started }]);
      expect(alive(served.pid)).toBe(true);
      expect(yield* fs.exists(path.join(dir, "control.json"))).toBe(true);
      const saved = yield* readControl(stateDir, AGENT);
      expect(saved?.stop?.state).toBe("submitted");
      expect(saved?.stop?.left).toEqual([{ pid: served.pid, started }]);
    }),
  ));

test("stopAgent reaches session-survivor handling when the OpenCode server exits while a noted child survives", () =>
  runEffect(
    Effect.gen(function* () {
      const childSignals = path.join(rig.root, "child.signals");
      const childScript = path.join(rig.root, "opencode-session-child.ts");
      yield* fs.writeFileString(
        childScript,
        `import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => {
  appendFileSync(${stringifyJson(childSignals)}, "SIGTERM\\n");
  process.exit(0);
});
console.log("child-ready");
setInterval(() => {}, 1000);
`,
      );
      const served = yield* spawnStandIn(
        "opencode-server-with-child.ts",
        `const child = Bun.spawn([${stringifyJson(process.execPath)}, ${stringifyJson(childScript)}], {
  stdout: "pipe",
  stderr: "ignore",
});
const reader = child.stdout.getReader();
let seen = "";
while (!seen.includes("child-ready")) {
  const next = await reader.read();
  if (next.done) break;
  seen += new TextDecoder().decode(next.value);
}
process.on("SIGTERM", () => process.exit(0));
console.log("ready:" + child.pid);
setInterval(() => {}, 1000);
`,
        /ready:(\d+)/,
      );
      const childPid = Number(served.found);
      expect(childPid).toBeGreaterThan(0);
      trackedPids.push(childPid);

      const childStarted = yield* startedOf(childPid);
      expect(childStarted).not.toBeNull();
      const { dir, started: serverStarted } = yield* writeOpencodeControl(served.pid, served.match);

      const reached = yield* stopAgent(stopDeps(), AGENT, 2000);

      expect(reached).not.toBeNull();
      expect(reached!.state).toBe("quiet");
      expect(reached!.reason).toBeNull();
      expect(reached!.left).toEqual([]);
      expect(reached!.noted).toContainEqual({ pid: childPid, started: childStarted! });
      expect(reached!.signalled).toEqual([
        { pid: served.pid, started: serverStarted },
        { pid: childPid, started: childStarted! },
      ]);
      expect(alive(served.pid)).toBe(false);
      expect(alive(childPid)).toBe(false);
      expect(yield* fs.exists(dir)).toBe(false);
      const recorded = Str.trim(yield* fs.readFileString(childSignals));
      expect(Arr.filter(Str.split(recorded, "\n"), Boolean)).toEqual(["SIGTERM"]);
    }),
  ));
