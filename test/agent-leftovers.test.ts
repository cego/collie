import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Schedule } from "effect";
import {
  endAgentLeftover,
  endLeftover,
  executableOf,
  withoutOwnMarks,
} from "../src/agent-leftovers";
import type { Eligible } from "../src/agent-leftovers";
import { procArgsOf } from "../src/darwin-processes";
import { recordDisposition } from "../src/disposition";
import { agentLeftoversSweeper, sweep } from "../src/cleanup";
import { Herdr } from "../src/herdr";
import { signalProcess } from "../src/lock";
import { bindingsOf, startedOf, stillRunning } from "../src/processes";
import type { RunFacts } from "../src/runs";
import { startDetached } from "./support/command";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { runFacts } from "./support/records";

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const MARKERS = [
  "COLLIE_STATE_DIR",
  "COLLIE_RUN",
  "COLLIE_AGENT",
  "COLLIE_OWNER_STATE_DIR",
  "COLLIE_OWNER_RUN",
  "COLLIE_OWNER_AGENT",
];

const marked = (
  env: Readonly<Record<string, string>>,
  argv: ReadonlyArray<string> = ["sleep", "120"],
) =>
  Effect.gen(function* () {
    const pid = yield* startDetached([
      "env",
      ...Arr.flatMap(MARKERS, (name) => ["-u", name]),
      ...Arr.map(Rec.toEntries(env), ([name, value]) => `${name}=${value}`),
      ...argv,
    ]);
    yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
    // WARNING: until env has exec'd, the process carries the spawner's environment, not the markers.
    yield* bindingsOf(pid, Rec.keys(env)).pipe(
      Effect.filterOrFail((bound) =>
        Arr.every(Rec.toEntries(env), ([name, value]) => bound?.[name] === value),
      ),
      Effect.retry(Schedule.spaced("10 millis")),
    );
    return { pid, started: (yield* startedOf(pid)) ?? "" };
  });

const agentOf = (stateDir: string, run: string, agent: string) => ({
  COLLIE_STATE_DIR: stateDir,
  COLLIE_RUN: run,
  COLLIE_AGENT: agent,
  COLLIE_OWNER_STATE_DIR: stateDir,
  COLLIE_OWNER_RUN: run,
  COLLIE_OWNER_AGENT: agent,
});

const quick = { grace: 30, tick: 10 };

const sweeper = (runs: ReadonlyArray<RunFacts>, ending?: typeof quick) =>
  agentLeftoversSweeper({
    stateDir: rig.stateDir,
    runs,
    sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
    ending,
  });

const ofKind = <A extends { readonly kind: string }>(items: ReadonlyArray<A>) =>
  Arr.filter(items, (item) => item.kind === "agent-process");

test.skipIf(process.platform !== "linux")(
  "a setsid-detached child of a finished Run's agent is listed, and the sweep ends it",
  () =>
    runEffect(
      Effect.gen(function* () {
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"));
        const runs = [runFacts({ id: "r1", state: "succeeded" })];

        const listed = yield* sweeper(runs).judge;
        expect(ofKind(listed.remove)).toEqual([
          {
            kind: "agent-process",
            target: `pid ${left.pid} of impl of r1`,
            bytes: 0,
            reason: "sleep; its Run succeeded",
          },
        ]);

        const swept = yield* sweep([sweeper(runs)], rig.stateDir, "host");
        expect(Arr.map(ofKind(swept.remove), (item) => item.target)).toEqual([
          `pid ${left.pid} of impl of r1`,
        ]);
        expect(yield* stillRunning(left)).toBe(false);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a nested host, its core and its own agents are swept through the owner marker once the outer agent is closed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const nested = "/tmp/collie-nested-state";
        const outer = agentOf(rig.stateDir, "r1", "impl");
        const host = yield* marked(outer);
        const core = yield* marked(outer);
        const innerAgent = yield* marked({
          ...outer,
          COLLIE_STATE_DIR: nested,
          COLLIE_RUN: "run-inner",
          COLLIE_AGENT: "run-inner-build-r1",
        });
        const innerChild = yield* marked({
          ...outer,
          COLLIE_STATE_DIR: nested,
          COLLIE_RUN: "run-inner",
          COLLIE_AGENT: "run-inner-build-r1",
        });
        const runs = [runFacts({ id: "r1", state: "running" })];

        const listed = yield* sweeper(runs).judge;
        expect(
          Arr.map(ofKind(listed.remove), (item) =>
            Str.endsWith("its agent was closed")(item.reason),
          ),
        ).toEqual([true, true, true, true]);

        yield* sweep([sweeper(runs)], rig.stateDir, "host");
        expect(yield* Effect.forEach([host, core, innerAgent, innerChild], stillRunning)).toEqual([
          false,
          false,
          false,
          false,
        ]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a live agent's detached children are kept, and so are another state directory's and an unknown Run's",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.addAgent("impl");
        const live = yield* marked(agentOf(rig.stateDir, "r1", "impl"));
        const theirs = yield* marked(agentOf("/tmp/another-state", "r2", "gone"));
        const unknown = yield* marked(agentOf(rig.stateDir, "r-forgotten", "gone"));
        const runs = [
          runFacts({ id: "r1", state: "running" }),
          runFacts({ id: "r2", state: "succeeded" }),
        ];

        const listed = yield* sweeper(runs).judge;
        expect(ofKind(listed.remove)).toEqual([]);
        expect(ofKind(listed.keep)).toEqual(
          expect.arrayContaining([
            {
              kind: "agent-process",
              target: "impl of r1",
              reason: "its agent is running; 1 process(es)",
            },
            {
              kind: "agent-process",
              target: "gone of r-forgotten",
              reason: "its Run is not known to this host; 1 process(es)",
            },
          ]),
        );

        yield* sweep([sweeper(runs)], rig.stateDir, "host");
        expect(yield* Effect.forEach([live, theirs, unknown], stillRunning)).toEqual([
          true,
          true,
          true,
        ]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a finished Run's agent whose pane is still open keeps its pane's own process, and loses what it detached",
  () =>
    runEffect(
      Effect.gen(function* () {
        const marks = agentOf(rig.stateDir, "r1", "impl");
        const pane = yield* marked(marks);
        const detached = yield* marked(marks);
        (yield* rig.startCore()).runsAs(pane.pid);
        yield* rig.addAgent("impl");
        const runs = [runFacts({ id: "r1", state: "stopped" })];

        yield* sweep([sweeper(runs)], rig.stateDir, "host");
        expect(yield* Effect.forEach([pane, detached], stillRunning)).toEqual([true, false]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a finished Run's processes are kept while core cannot say which agents are open",
  () =>
    runEffect(
      Effect.gen(function* () {
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"));
        const runs = [runFacts({ id: "r1", state: "succeeded" })];
        const unreachable = agentLeftoversSweeper({
          stateDir: rig.stateDir,
          runs,
          sessions: [
            {
              herdr: new Herdr(rig.pluginEnv({ HC_SOCKET: `${rig.stateDir}/no-core.sock` })),
            },
          ],
        });

        const listed = yield* unreachable.judge;
        expect(ofKind(listed.remove)).toEqual([]);
        expect(ofKind(listed.keep)).toEqual([
          {
            kind: "agent-process",
            target: "impl of r1",
            reason: "core could not say which agents are open; 1 process(es)",
          },
        ]);
        yield* sweep([unreachable], rig.stateDir, "host");
        expect(yield* stillRunning(left)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a Run superseded by another loses what its still-open agent detached",
  () =>
    runEffect(
      Effect.gen(function* () {
        const marks = agentOf(rig.stateDir, "r1", "impl");
        const pane = yield* marked(marks);
        const detached = yield* marked(marks);
        (yield* rig.startCore()).runsAs(pane.pid);
        yield* rig.addAgent("impl");
        const run = runFacts({ id: "r1", state: "running" });
        yield* recordDisposition(run.dir, {
          at: "2026-12-01T09:00:00Z",
          by: "mk",
          kind: "superseded",
          ref: "run-next",
          note: null,
        });

        const listed = yield* sweeper([run]).judge;
        expect(Arr.map(ofKind(listed.remove), (item) => item.reason)).toEqual([
          "sleep; its Run was superseded",
        ]);
        yield* sweep([sweeper([run])], rig.stateDir, "host");
        expect(yield* Effect.forEach([pane, detached], stillRunning)).toEqual([true, false]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a group member that ignores SIGTERM is killed after its leader has gone",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const childFile = `${rig.stateDir}/child.pid`;
        const leader = yield* startDetached([
          "bash",
          "-c",
          `(trap '' TERM; echo $BASHPID > ${childFile}; exec sleep 120) & wait`,
        ]);
        yield* Effect.addFinalizer(() => signalProcess(leader, "SIGKILL"));
        const child = Number(
          Str.trim(
            yield* fs.readFileString(childFile).pipe(
              Effect.filterOrFail((text) => Str.endsWith("\n")(text)),
              Effect.retry(Schedule.spaced("20 millis")),
            ),
          ),
        );
        yield* Effect.addFinalizer(() => signalProcess(child, "SIGKILL"));
        const ignoring = {
          pid: child,
          started: (yield* startedOf(child)) ?? "",
        };

        expect(
          yield* endLeftover(
            {
              pid: leader,
              started: (yield* startedOf(leader)) ?? "",
              marks: [],
            },
            fast,
          ),
        ).toBe("ended");
        expect(yield* stillRunning(ignoring)).toBe(false);
      }),
    ),
);

const anyone: Eligible = () => Effect.succeed(true);
const nobody: Eligible = () => Effect.succeed(false);

const appeared = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(path).pipe(
      Effect.filterOrFail((text) => Str.endsWith("\n")(text)),
      Effect.retry(Schedule.spaced("20 millis")),
      Effect.map((text) => Number(Str.trim(text))),
    ),
  );

const unmarked = (pid: number) =>
  bindingsOf(pid, MARKERS).pipe(
    Effect.filterOrFail((bound) => bound !== null && Rec.keys(bound).length === 0),
    Effect.retry(Schedule.spaced("20 millis")),
  );
const fast = { judging: Effect.succeed(anyone), grace: 30, tick: 10 };

const childOf = (argv: ReadonlyArray<string>, childFile: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const leader = yield* startDetached(argv);
    yield* Effect.addFinalizer(() => signalProcess(leader, "SIGKILL"));
    const started = (yield* startedOf(leader)) ?? "";
    const readChild = fs.readFileString(childFile).pipe(
      Effect.filterOrFail((text) => Str.endsWith("\n")(text)),
      Effect.retry(Schedule.spaced("20 millis")),
      Effect.map((text) => Number(Str.trim(text))),
      Effect.tap((child) => Effect.addFinalizer(() => signalProcess(child, "SIGKILL"))),
    );
    return { leader: { pid: leader, started, marks: [] }, readChild };
  });

test.skipIf(process.platform !== "linux")(
  "a group member born while its leader handles SIGTERM is still killed",
  () =>
    runEffect(
      Effect.gen(function* () {
        const childFile = `${rig.stateDir}/born.pid`;
        const ready = `${rig.stateDir}/born.ready`;
        const { leader, readChild } = yield* childOf(
          [
            "bash",
            "-c",
            `trap '(trap "" TERM; exec sleep 120) & echo $! > ${childFile}; exit' TERM; echo > ${ready}; sleep 120 & wait`,
          ],
          childFile,
        );
        yield* appeared(ready);

        expect(yield* endLeftover(leader, fast)).toBe("ended");
        const child = yield* readChild;
        expect(
          yield* stillRunning({
            pid: child,
            started: (yield* startedOf(child)) ?? "",
          }),
        ).toBe(false);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a protected process in the leftover's group is never signalled",
  () =>
    runEffect(
      Effect.gen(function* () {
        const childFile = `${rig.stateDir}/kept.pid`;
        const { leader, readChild } = yield* childOf(
          ["bash", "-c", `sleep 120 & echo $! > ${childFile}; wait`],
          childFile,
        );
        const child = yield* readChild;
        const protectedOne = {
          pid: child,
          started: (yield* startedOf(child)) ?? "",
        };

        expect(yield* endLeftover(leader, { ...fast, protect: [child] })).toBe("ended");
        expect(yield* stillRunning(protectedOne)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a leftover is named by its executable, never by its arguments",
  () =>
    runEffect(
      Effect.gen(function* () {
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          "exec -a '' sleep 120",
        ]);
        yield* executableOf(left.pid).pipe(
          Effect.filterOrFail((name) => name === "sleep"),
          Effect.retry(Schedule.spaced("10 millis")),
        );
        const listed = yield* sweeper([runFacts({ id: "r1", state: "succeeded" })]).judge;
        expect(Arr.map(ofKind(listed.remove), (item) => item.reason)).toEqual([
          "sleep; its Run succeeded",
        ]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a listed process whose markers now name a running agent is kept when its removal comes",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const go = `${rig.stateDir}/exec-now`;
        const live = "COLLIE_RUN=r2 COLLIE_AGENT=live COLLIE_OWNER_RUN=r2 COLLIE_OWNER_AGENT=live";
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          `while [ ! -e ${go} ]; do sleep 0.05; done; exec env ${live} sleep 120`,
        ]);
        yield* rig.addAgent("live");
        const swept = sweeper([
          runFacts({ id: "r1", state: "succeeded" }),
          runFacts({ id: "r2", state: "running" }),
        ]);
        const [item] = ofKind((yield* swept.judge).remove);

        yield* fs.writeFileString(go, "");
        yield* bindingsOf(left.pid, ["COLLIE_RUN"]).pipe(
          Effect.filterOrFail((bound) => bound?.COLLIE_RUN === "r2"),
          Effect.retry(Schedule.spaced("20 millis")),
        );
        expect(yield* swept.remove(item!)).toEqual({
          kept: "its agent is running",
        });
        expect(yield* stillRunning(left)).toBe(true);
      }),
    ),
);

const procArgs = (argc: number, strings: ReadonlyArray<string>) => {
  const text = new TextEncoder().encode(Arr.join(strings, "\0"));
  const bytes = new Uint8Array(4 + text.length);
  new DataView(bytes.buffer).setInt32(0, argc, true);
  bytes.set(text, 4);
  return bytes;
};

test("macOS markers are read from the kernel's environment strings, whole and never from arguments", () => {
  expect(
    procArgsOf(
      procArgs(2, [
        "/bin/sleep",
        "",
        "",
        "",
        "",
        "",
        "sleep",
        "COLLIE_RUN=from-an-argument",
        "NOTE=a COLLIE_AGENT=evil",
        "COLLIE_STATE_DIR=/Users/m  k/state",
        "COLLIE_RUN=r1",
        "COLLIE_AGENT=impl",
        "",
        "COLLIE_RUN=apple-string",
        "",
      ]),
      MARKERS,
    ),
  ).toEqual({
    executable: "/bin/sleep",
    bound: {
      COLLIE_STATE_DIR: "/Users/m  k/state",
      COLLIE_RUN: "r1",
      COLLIE_AGENT: "impl",
    },
  });
});

test("macOS keeps the first environment entry after an empty argv[0]", () => {
  expect(
    procArgsOf(
      procArgs(2, [
        "/bin/sleep",
        "",
        "",
        "",
        "",
        "",
        "",
        "120",
        "COLLIE_STATE_DIR=/s",
        "COLLIE_RUN=r1",
        "COLLIE_AGENT=impl",
        "",
      ]),
      MARKERS,
    ),
  ).toEqual({
    executable: "/bin/sleep",
    bound: { COLLIE_STATE_DIR: "/s", COLLIE_RUN: "r1", COLLIE_AGENT: "impl" },
  });
});

test.skipIf(process.platform !== "linux")(
  "a process listed for a closed agent is kept when core lists that agent again before its removal",
  () =>
    runEffect(
      Effect.gen(function* () {
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"));
        const swept = sweeper([runFacts({ id: "r1", state: "running" })]);
        const [item] = ofKind((yield* swept.judge).remove);

        yield* rig.addAgent("impl");
        expect(yield* swept.remove(item!)).toEqual({
          kept: "its agent is running",
        });
        expect(yield* stillRunning(left)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a group member Cleanup keeps for a running agent survives the removal of its group's leader",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const childFile = `${rig.stateDir}/live.pid`;
        const live = "COLLIE_RUN=r2 COLLIE_AGENT=live COLLIE_OWNER_RUN=r2 COLLIE_OWNER_AGENT=live";
        const leader = yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          `env ${live} sleep 120 & echo $! > ${childFile}; wait`,
        ]);
        const child = Number(
          Str.trim(
            yield* fs.readFileString(childFile).pipe(
              Effect.filterOrFail((text) => Str.endsWith("\n")(text)),
              Effect.retry(Schedule.spaced("20 millis")),
            ),
          ),
        );
        yield* Effect.addFinalizer(() => signalProcess(child, "SIGKILL"));
        const kept = { pid: child, started: (yield* startedOf(child)) ?? "" };
        yield* bindingsOf(child, ["COLLIE_RUN"]).pipe(
          Effect.filterOrFail((bound) => bound?.COLLIE_RUN === "r2"),
          Effect.retry(Schedule.spaced("20 millis")),
        );
        yield* rig.addAgent("live");

        yield* sweep(
          [
            sweeper(
              [
                runFacts({ id: "r1", state: "succeeded" }),
                runFacts({ id: "r2", state: "running" }),
              ],
              quick,
            ),
          ],
          rig.stateDir,
          "host",
        );
        expect(yield* Effect.forEach([leader, kept], stillRunning)).toEqual([false, true]);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a closed agent's leftover that has since become another agent's is kept",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const go = `${rig.stateDir}/exec-now`;
        const live = "COLLIE_RUN=r2 COLLIE_AGENT=live COLLIE_OWNER_RUN=r2 COLLIE_OWNER_AGENT=live";
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          `while [ ! -e ${go} ]; do sleep 0.05; done; exec env ${live} sleep 120`,
        ]);

        yield* fs.writeFileString(go, "");
        yield* bindingsOf(left.pid, ["COLLIE_RUN"]).pipe(
          Effect.filterOrFail((bound) => bound?.COLLIE_RUN === "r2"),
          Effect.retry(Schedule.spaced("20 millis")),
        );
        expect(
          yield* endAgentLeftover({ stateDir: rig.stateDir, run: "r1", agent: "impl" }, left),
        ).toBe("kept");
        expect(yield* stillRunning(left)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "an unmarked member of a finished Run's group is kept when core stops listing agents before SIGKILL",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const link = `${rig.stateDir}/core-link.sock`;
        const childFile = `${rig.stateDir}/unmarked.pid`;
        yield* fs.symlink((yield* rig.startCore()).socketPath, link);
        const clear = Arr.join(
          Arr.flatMap(MARKERS, (name) => ["-u", name]),
          " ",
        );
        yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          `trap 'rm -f ${link}; exit' TERM; (trap '' TERM; echo $BASHPID > ${childFile}; exec env ${clear} sleep 120) & wait`,
        ]);
        const child = yield* appeared(childFile);
        yield* Effect.addFinalizer(() => signalProcess(child, "SIGKILL"));
        yield* unmarked(child);
        const member = { pid: child, started: (yield* startedOf(child)) ?? "" };
        const swept = agentLeftoversSweeper({
          stateDir: rig.stateDir,
          runs: [runFacts({ id: "r1", state: "succeeded" })],
          sessions: [{ herdr: new Herdr(rig.pluginEnv({ HC_SOCKET: link })) }],
          ending: quick,
        });

        yield* sweep([swept], rig.stateDir, "host");
        expect(yield* stillRunning(member)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a closed agent's leftover that has dropped every marker is kept",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const go = `${rig.stateDir}/exec-now`;
        const clear = Arr.join(
          Arr.flatMap(MARKERS, (name) => ["-u", name]),
          " ",
        );
        const left = yield* marked(agentOf(rig.stateDir, "r1", "impl"), [
          "bash",
          "-c",
          `while [ ! -e ${go} ]; do sleep 0.05; done; exec env ${clear} sleep 120`,
        ]);

        yield* fs.writeFileString(go, "");
        yield* unmarked(left.pid);
        expect(
          yield* endAgentLeftover({ stateDir: rig.stateDir, run: "r1", agent: "impl" }, left),
        ).toBe("kept");
        expect(yield* stillRunning(left)).toBe(true);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a leftover still alive but no longer eligible at SIGKILL is reported kept, never ended",
  () =>
    runEffect(
      Effect.gen(function* () {
        const ready = `${rig.stateDir}/ignoring.ready`;
        const pid = yield* startDetached([
          "bash",
          "-c",
          `trap '' TERM; echo $$ > ${ready}; exec sleep 120`,
        ]);
        yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
        yield* appeared(ready);
        const one = { pid, started: (yield* startedOf(pid)) ?? "", marks: [] };
        let judged = 0;
        const judging = Effect.sync(() => (judged++ === 0 ? anyone : nobody));

        expect(yield* endLeftover(one, { ...fast, judging })).toBe("kept");
        expect(yield* stillRunning(one)).toBe(true);
      }),
    ),
);

test("a host started for an agent's own state directory sheds that agent's marks; a nested host keeps them", () => {
  const agent = {
    PATH: "/usr/bin",
    COLLIE_STATE_DIR: "/state",
    COLLIE_RUN: "run-1",
    COLLIE_AGENT: "run-1-build",
    COLLIE_OWNER_STATE_DIR: "/state",
    COLLIE_OWNER_RUN: "run-1",
    COLLIE_OWNER_AGENT: "run-1-build",
  };
  expect(withoutOwnMarks(agent, ["/state"])).toEqual({
    PATH: "/usr/bin",
    COLLIE_STATE_DIR: "/state",
  });
  expect(withoutOwnMarks(agent, ["/dev/shm/test-host"])).toEqual(agent);
  expect(withoutOwnMarks({ PATH: "/usr/bin" }, ["/state"])).toEqual({ PATH: "/usr/bin" });
});
