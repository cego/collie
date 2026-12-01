import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { boundInPs } from "../src/agent-leftovers";
import { agentLeftoversSweeper, sweep } from "../src/cleanup";
import { Herdr } from "../src/herdr";
import { signalProcess } from "../src/lock";
import { startedOf, stillRunning } from "../src/processes";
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

const marked = (env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const pid = yield* startDetached([
      "env",
      ...Arr.flatMap(MARKERS, (name) => ["-u", name]),
      ...Arr.map(Rec.toEntries(env), ([name, value]) => `${name}=${value}`),
      "sleep",
      "120",
    ]);
    yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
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

const sweeper = (runs: ReadonlyArray<RunFacts>) =>
  agentLeftoversSweeper({
    stateDir: rig.stateDir,
    runs,
    sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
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
            reason: "sleep 120; its Run succeeded",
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

test("a marker is read from ps's environment words, after any argument that looks like one", () => {
  const line =
    "  4242 Tue Dec  1 09:00:00 2026 bun run dev COLLIE_RUN=from-an-argument TERM=xterm COLLIE_STATE_DIR=/s COLLIE_RUN=r1 COLLIE_AGENT=impl";
  expect(boundInPs(`${line}\n`, MARKERS)).toEqual([
    {
      pid: 4242,
      started: "Tue Dec 1 09:00:00 2026",
      bound: { COLLIE_STATE_DIR: "/s", COLLIE_RUN: "r1", COLLIE_AGENT: "impl" },
    },
  ]);
});
