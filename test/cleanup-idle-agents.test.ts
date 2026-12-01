import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, DateTime, Effect, FileSystem, Schema, flow, Result } from "effect";
import type { Types } from "effect";
import { forgetGone, idleAgentsSweeper, JOURNAL, noteIdle, sweep } from "../src/cleanup";
import type { FinishedSince, IdleSince } from "../src/cleanup";
import { appendCard } from "../src/cards";
import { STOP } from "../src/controls";
import { RunRecords } from "../src/run-records";
import { recordLaunch } from "../src/launches";
import type { Launched } from "../src/launches";
import { keepQueued } from "../src/delivery-queue";
import { Herdr } from "../src/herdr";
import type { AgentInfo } from "../src/herdr";
import type { CompactionPorts, Stopped } from "../src/compaction";
import { appendLine } from "../src/steering";
import { recordDisposition } from "../src/disposition";
import type { RunFacts } from "../src/runs";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { madeRun, runFacts } from "./support/records";

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const TERMINAL = "t1";
const TARGET = "impl of r1";
const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const arranged = (opts: { harness?: string; runId?: string } = {}) =>
  Effect.gen(function* () {
    expect(yield* rig.addAgent("impl")).toBe(TERMINAL);
    yield* launched("impl", opts.runId ?? "r1", TERMINAL, opts.harness);
  });

const reports = (status: string) =>
  Effect.flatMap(rig.startCore(), (core) => core.report("impl", status));

const launched = (
  agent: string,
  runId: string,
  terminalId: string,
  harness = "claude",
  agentSession?: { kind: string; value: string },
) => {
  const launch: Types.Mutable<Launched> = {
    agent,
    output: "out.json",
    reused: false,
    runId,
    operation: "build",
    role: "implementer",
    workflow: "implement",
    harness,
    terminalId,
  };
  if (agentSession !== undefined) {
    launch.agentSession = agentSession;
  }
  return recordLaunch(launch);
};

const ago = (ms: number) => Effect.map(Clock.currentTimeMillis, (now) => now - ms);
const isoAgo = (ms: number) =>
  Effect.map(ago(ms), (at) => DateTime.formatIso(DateTime.makeUnsafe(at)));

const finished = (ms: number, over: Partial<RunFacts> = {}) =>
  Effect.map(isoAgo(ms), (at) => runFacts({ id: "r1", state: "succeeded", finished: at, ...over }));

const idleFor = (ms: number) => Effect.map(ago(ms), (at) => new Map([[TERMINAL, at]]));

const sweeper = (
  runs: ReadonlyArray<RunFacts>,
  idle: IdleSince,
  opts: {
    idleCloseMs?: number;
    ports?: CompactionPorts;
    finishedSince?: FinishedSince;
  } = {},
) =>
  idleAgentsSweeper({
    stateDir: rig.stateDir,
    sessions: [
      {
        herd: null,
        herdr: new Herdr(rig.pluginEnv()),
      },
    ],
    runs,
    idle,
    finishedSince: opts.finishedSince ?? new Map(),
    idleCloseMs: opts.idleCloseMs ?? HOUR_MS,
    ports: opts.ports,
  });

const closes = Effect.map(
  Effect.suspend(() => rig.cmds()),
  (cmds) => Arr.filter(cmds, (cmd) => cmd === "terminal.kill").length,
);

test("idle cleanup keeps an agent with a durable delivery waiting for it", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      yield* keepQueued(`${rig.stateDir}/agents/r1`, {
        runId: "r1",
        request: "comment-1",
        text: "Revise the plan",
        operation: "build",
        result: null,
      });
      const result = yield* sweep(
        [sweeper([yield* finished(2 * HOUR_MS)], yield* idleFor(2 * HOUR_MS))],
        rig.stateDir,
        "host",
      );
      expect(result.keep).toEqual(kept("a Delivery to it is queued"));
      expect(yield* closes).toBe(0);
    }),
  ));

const runLog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(`${rig.stateDir}/agents/r1/agents.log`)
    .pipe(Effect.orElseSucceed(() => ""));
});

const kept = (reason: string) => [{ kind: "idle-agent", target: TARGET, reason }];

const typedInto = (agent: string, msAgo: number, reason = "external") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = `${rig.stateDir}/compaction/${agent}`;
    yield* fs.makeDirectory(dir, { recursive: true });
    const at = yield* ago(msAgo);
    yield* fs.writeFileString(
      `${dir}/events.jsonl`,
      `${asJson({ at, session: "s1", kind: "session" })}\n${asJson({ at, session: "s1", kind: "submit", reason })}\n`,
      { flag: "a" },
    );
  });

test("a finished Run's agent idle for an hour is closed, and the Run's log says so", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const judged = yield* sweep(
        [sweeper([yield* finished(2 * HOUR_MS)], yield* idleFor(61 * MIN_MS))],
        rig.stateDir,
        "host",
      );
      expect(judged.remove).toEqual([
        { kind: "idle-agent", target: TARGET, bytes: 0, reason: "idle for 61 min" },
      ]);
      const calls = yield* rig.calls();
      expect(
        Arr.map(
          Arr.filter(calls, (call) => call.cmd === "terminal.kill"),
          (c) => c.params?.terminal,
        ),
      ).toEqual([TERMINAL]);
      expect(yield* runLog).toContain(
        "impl ended: idle for 61 min; its harness reported no transcript",
      );
      const fs = yield* FileSystem.FileSystem;
      const journal = yield* fs.readFileString(`${rig.stateDir}/${JOURNAL}`);
      expect(journal).toContain('"by":"host"');
      expect(journal).toContain('"kind":"idle-agent"');
      expect(journal).toContain(`"target":"${TARGET}"`);
    }),
  ));

test("the Run's log names the transcript the harness reported into its control record", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const fs = yield* FileSystem.FileSystem;
      const dir = `${rig.stateDir}/compaction/impl`;
      yield* fs.makeDirectory(dir, { recursive: true });
      const at = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(
        `${dir}/events.jsonl`,
        Arr.join(
          [
            asJson({ at, session: "s1", kind: "session" }),
            asJson({
              at,
              session: "s1",
              kind: "usage",
              tokens: 10,
              transcript: "/home/t/s1.jsonl",
            }),
            "",
          ],
          "\n",
        ),
      );
      yield* sweep(
        [sweeper([yield* finished(2 * HOUR_MS)], yield* idleFor(90 * MIN_MS))],
        rig.stateDir,
        "host",
      );
      expect(yield* runLog).toContain(
        "impl ended: idle for 90 min; its transcript is at /home/t/s1.jsonl",
      );
    }),
  ));

test("a builder idle while its Run's review and gate ran has the whole hour after the finish", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const just = yield* sweep(
        [sweeper([yield* finished(0)], yield* idleFor(75 * MIN_MS))],
        rig.stateDir,
        "host",
      );
      expect(just.keep).toEqual(kept("idle 0 of 60 min"));

      const later = yield* sweep(
        [sweeper([yield* finished(37 * MIN_MS)], yield* idleFor(112 * MIN_MS))],
        rig.stateDir,
        "host",
      );
      expect(later.keep).toEqual(kept("idle 37 of 60 min"));
      expect(yield* closes).toBe(0);

      const hour = yield* sweep(
        [sweeper([yield* finished(61 * MIN_MS)], yield* idleFor(136 * MIN_MS))],
        rig.stateDir,
        "host",
      );
      expect(Arr.map(hour.remove, (item) => item.reason)).toEqual(["idle for 61 min"]);
      expect(yield* runLog).toContain("impl ended: idle for 61 min;");
    }),
  ));

test("a Run the host reads with no finish time counts from when the sweep first saw it finished", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const run = runFacts({ id: "r1", state: "succeeded", finished: null });
      const finishedSince: FinishedSince = new Map();
      const just = yield* sweep(
        [sweeper([run], yield* idleFor(75 * MIN_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(just.keep).toEqual(kept("idle 0 of 60 min"));
      expect(yield* closes).toBe(0);

      finishedSince.set("r1", yield* ago(61 * MIN_MS));
      const hour = yield* sweep(
        [sweeper([run], yield* idleFor(136 * MIN_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(Arr.map(hour.remove, (item) => item.reason)).toEqual(["idle for 61 min"]);
    }),
  ));

test("a stopped Run that resumes counts its next finish from when the sweep sees that one", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const finishedSince: FinishedSince = new Map([["r1", yield* ago(80 * MIN_MS)]]);
      const idle = yield* idleFor(80 * MIN_MS);
      const as = (state: RunFacts["state"]) =>
        sweeper([runFacts({ id: "r1", state, finished: null })], idle, { finishedSince });
      yield* sweep([as("running")], rig.stateDir, "host");
      const again = yield* sweep([as("succeeded")], rig.stateDir, "host");
      expect(again.keep).toEqual(kept("idle 0 of 60 min"));
      expect(yield* closes).toBe(0);
    }),
  ));

test("a Run that resumed and finished again between sweeps counts from its final card", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const run = yield* madeRun(rig.stateDir, { state: "succeeded", finished: null });
      yield* appendCard(run.dir, {
        id: "final",
        run: "r1",
        kind: "final",
        at: yield* isoAgo(7 * MIN_MS),
        step: "finish",
        iteration: 1,
        intent_version: 1,
        revision: { branch: "main", head_sha: "abc1234def", fingerprint: "f1", dirty: false },
        changes: { files: [], commits: [] },
        requested: { goal: null, constraints: [] },
        readiness: "claimed",
        verifications: [],
        claims: [],
        missing: [],
        inspect: [],
        links: {},
        drift: [],
        deliveries: [],
        narrative: null,
        aligned: "unverified",
        cross_run: "none",
        significance: "routine",
      });
      const finishedSince: FinishedSince = new Map([["r1", yield* ago(80 * MIN_MS)]]);
      const judged = yield* sweep(
        [sweeper([run], yield* idleFor(80 * MIN_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(judged.keep).toEqual(kept("idle 7 of 60 min"));
    }),
  ));

test("a Run stopped again between sweeps counts from its newest stop", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      yield* (yield* RunRecords).setControl(STOP, "r1", yield* isoAgo(0));
      const run = runFacts({ id: "r1", state: "stopped", finished: null });
      const finishedSince: FinishedSince = new Map([["r1", yield* ago(80 * MIN_MS)]]);
      const judged = yield* sweep(
        [sweeper([run], yield* idleFor(80 * MIN_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(judged.keep).toEqual(kept("idle 0 of 60 min"));
    }),
  ));

test("a turn clears the idle time, so a Reopened Run's agent has its hour again", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const idle = yield* idleFor(2 * HOUR_MS);
      const run = yield* finished(3 * HOUR_MS);
      yield* reports("working");
      const working = yield* sweep([sweeper([run], idle)], rig.stateDir, "host");
      expect(working.keep).toEqual(kept("working"));
      expect(idle.has(TERMINAL)).toBe(false);

      yield* reports("idle");
      const again = yield* sweep([sweeper([run], idle)], rig.stateDir, "host");
      expect(again.keep).toEqual(kept("idle 0 of 60 min"));
      expect(yield* closes).toBe(0);
    }),
  ));

test("blocked is not idle", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const idle = yield* idleFor(2 * HOUR_MS);
      yield* reports("blocked");
      const judged = yield* sweep(
        [sweeper([yield* finished(3 * HOUR_MS)], idle)],
        rig.stateDir,
        "host",
      );
      expect(judged.keep).toEqual(kept("blocked"));
      expect(idle.has(TERMINAL)).toBe(false);
      expect(yield* closes).toBe(0);
    }),
  ));

test("a Delivery queued to it keeps it", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const at = yield* isoAgo(0);
      yield* appendLine({
        id: "d1",
        at,
        run: "r1",
        incarnation: TERMINAL,
        agent: "impl",
        causal_key: "k1",
        request_id: "q1",
        cause: { kind: "steer", ref: "s1" },
        mode: "boundary",
        text_hash: "h",
        intent_version: 1,
        attempt: 1,
        state: "deferred",
      });
      const judged = yield* sweep(
        [sweeper([yield* finished(3 * HOUR_MS)], yield* idleFor(2 * HOUR_MS))],
        rig.stateDir,
        "host",
      );
      expect(judged.keep).toEqual(kept("a Delivery to it is queued"));
      expect(yield* closes).toBe(0);
    }),
  ));

test("a question it asked that is open on its Run keeps it", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const run = yield* finished(3 * HOUR_MS, {
        asking: [{ name: "ask-build-1", prompt: "Which?", options: [] }],
      });
      const judged = yield* sweep(
        [sweeper([run], yield* idleFor(2 * HOUR_MS))],
        rig.stateDir,
        "host",
      );
      expect(judged.keep).toEqual(kept("a question it asked is open"));
      expect(yield* closes).toBe(0);
    }),
  ));

test("a person who typed into it keeps it for the whole idle time after; earlier typing does not", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const run = yield* finished(3 * HOUR_MS);

      yield* typedInto("impl", 3 * HOUR_MS);
      const before = yield* sweeper([run], yield* idleFor(2 * HOUR_MS)).judge;
      expect(Arr.map(before.remove, (item) => item.target)).toEqual([TARGET]);

      yield* typedInto("impl", 5 * MIN_MS);
      const since = yield* sweep(
        [sweeper([run], yield* idleFor(2 * HOUR_MS))],
        rig.stateDir,
        "host",
      );
      expect(since.keep).toEqual(kept("a person typed into it 5 min ago"));
      expect(yield* closes).toBe(0);
    }),
  ));

test("Collie's own prompts and the harness's are not a person typing", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      yield* typedInto("impl", MIN_MS, "collie");
      yield* typedInto("impl", MIN_MS, "harness");
      const judged = yield* sweeper([yield* finished(3 * HOUR_MS)], yield* idleFor(2 * HOUR_MS))
        .judge;
      expect(Arr.map(judged.remove, (item) => item.target)).toEqual([TARGET]);
    }),
  ));

test.each(["succeeded", "ended", "failed", "stopped"] as const)(
  "an idle agent of a %s Run is closed: core not knowing who views it keeps nothing",
  (state) =>
    runEffect(
      Effect.gen(function* () {
        yield* arranged();
        const judged = yield* sweep(
          [sweeper([yield* finished(3 * HOUR_MS, { state })], yield* idleFor(2 * HOUR_MS))],
          rig.stateDir,
          "host",
        );
        expect(Arr.map(judged.remove, (item) => item.reason)).toEqual(["idle for 120 min"]);
        expect(yield* closes).toBe(1);
      }),
    ),
);

test("a parked Run's agents go once a Disposition settles it, and not before", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const run = yield* madeRun(rig.stateDir, { state: "waiting", finished: null });
      const finishedSince: FinishedSince = new Map();
      const parked = yield* sweep(
        [sweeper([run], yield* idleFor(30 * HOUR_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(parked).toEqual({ remove: [], keep: [], bytes: 0 });

      yield* recordDisposition(run.dir, {
        at: yield* isoAgo(0),
        by: "mk",
        kind: "superseded",
        ref: "run-r2",
        note: null,
      });
      const just = yield* sweep(
        [sweeper([run], yield* idleFor(30 * HOUR_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(just.keep).toEqual(kept("idle 0 of 60 min"));

      finishedSince.set("r1", yield* ago(61 * MIN_MS));
      const hour = yield* sweep(
        [sweeper([run], yield* idleFor(30 * HOUR_MS), { finishedSince })],
        rig.stateDir,
        "host",
      );
      expect(Arr.map(hour.remove, (item) => item.reason)).toEqual(["idle for 61 min"]);
      expect(yield* closes).toBe(1);
    }),
  ));

test("a live Run's agent is untouched, even where a finished Run's launch names it too", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      yield* launched("impl", "r2", TERMINAL);
      const idle = yield* idleFor(30 * HOUR_MS);
      for (const state of ["running", "waiting"] as const) {
        const judged = yield* sweep(
          [
            sweeper(
              [yield* finished(3 * HOUR_MS), runFacts({ id: "r2", state, task: null })],
              idle,
            ),
          ],
          rig.stateDir,
          "host",
        );
        expect(judged).toEqual({ remove: [], keep: [], bytes: 0 });
      }
      expect(yield* closes).toBe(0);
    }),
  ));

test("a chat, or any agent no launch record names, is never judged", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const chat = yield* rig.addAgent("collie-chat");
      const idle: IdleSince = new Map([
        [TERMINAL, yield* ago(0)],
        [chat, yield* ago(30 * HOUR_MS)],
      ]);
      const judged = yield* sweep(
        [sweeper([yield* finished(3 * HOUR_MS)], idle)],
        rig.stateDir,
        "host",
      );
      expect(judged.remove).toEqual([]);
      expect(judged.keep).toEqual(kept("idle 0 of 60 min"));
    }),
  ));

test("an agent on another terminal than its launch recorded is not this Run's to judge", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      yield* launched("impl", "r1", "t-older");
      const judged = yield* sweep(
        [
          sweeper(
            [yield* finished(3 * HOUR_MS)],
            new Map([
              ["t-older", 0],
              [TERMINAL, 0],
            ]),
          ),
        ],
        rig.stateDir,
        "host",
      );
      expect(judged).toEqual({ remove: [], keep: [], bytes: 0 });
    }),
  ));

test("with idle_close_ms at 0 nothing is closed or listed", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const judged = yield* sweep(
        [
          sweeper([yield* finished(30 * HOUR_MS)], yield* idleFor(30 * HOUR_MS), {
            idleCloseMs: 0,
          }),
        ],
        rig.stateDir,
        "host",
      );
      expect(judged).toEqual({ remove: [], keep: [], bytes: 0 });
      expect(yield* closes).toBe(0);
    }),
  ));

test("a host that starts with the agent long idle counts from its first read: a restart only delays", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const idle: IdleSince = new Map();
      const run = yield* finished(30 * HOUR_MS);
      const first = yield* sweep([sweeper([run], idle)], rig.stateDir, "host");
      expect(first.keep).toEqual(kept("idle 0 of 60 min"));
      expect(idle.get(TERMINAL)).toBeGreaterThan(yield* ago(MIN_MS));
      expect(yield* closes).toBe(0);
    }),
  ));

test("each close is judged again when it is made: an agent working since the listing is kept", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged();
      const idle = yield* idleFor(2 * HOUR_MS);
      const run = yield* finished(3 * HOUR_MS);
      const listing = yield* sweeper([run], idle).judge;
      expect(Arr.map(listing.remove, (item) => item.target)).toEqual([TARGET]);

      yield* reports("working");
      const outcome = yield* sweeper([run], idle).remove(listing.remove[0]!);
      expect(outcome).toEqual({ kept: "working" });
      expect(yield* closes).toBe(0);
    }),
  ));

test("an agent whose turn does not stop is kept with the reason, and tried again next sweep", () =>
  runEffect(
    Effect.gen(function* () {
      yield* arranged({ harness: "served" });
      const fs = yield* FileSystem.FileSystem;
      const dir = `${rig.stateDir}/compaction/impl`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(
        `${dir}/control.json`,
        asJson({
          agent: "impl",
          harness: "served",
          cwd: "/project",
          dir,
          endpoint: "ws://127.0.0.1:1",
          pid: process.pid,
          command: "bun",
          started: null,
          attempt: null,
        }),
      );
      const stops: Array<string> = [];
      const ports: CompactionPorts = {
        served: {
          gate: Effect.void,
          install: () => Effect.succeed({ args: [] }),
          request: () => Effect.die("unused"),
          poll: () => Effect.die("unused"),
          usage: () => Effect.die("unused"),
          stop: (target) =>
            Effect.sync(() => {
              stops.push(target.agent);
              return {
                state: "acknowledged",
                turns: [{ thread: "th-1", turn: "tu-1", transcript: null }],
                reason: "turn tu-1 still running after 30s",
                signalled: [],
                left: [],
                noted: [],
              } satisfies Stopped;
            }),
        },
      };
      const idle = yield* idleFor(2 * HOUR_MS);
      const run = yield* finished(3 * HOUR_MS);
      for (const _ of [1, 2]) {
        const judged = yield* sweep([sweeper([run], idle, { ports })], rig.stateDir, "host");
        expect(judged.remove).toEqual([]);
        expect(
          Arr.join(
            Arr.map(judged.keep, (one) => one.reason),
            "\n",
          ),
        ).toContain("impl is not stopped");
      }
      expect(stops).toEqual(["impl", "impl"]);
      expect(yield* closes).toBe(0);
    }),
  ));

test("the host keeps when it first saw each agent idle or done, and anything else clears it", () => {
  const agent = (name: string, status: AgentInfo["status"]) => ({
    name,
    paneId: `t-${name}`,
    status,
    terminalId: `t-${name}`,
    cwd: "/project",
    foregroundCwd: null,
  });
  const idle: IdleSince = new Map();
  noteIdle(idle, [agent("a", "idle"), agent("b", "done"), agent("c", "working")], 100);
  expect([...idle]).toEqual([
    ["t-a", 100],
    ["t-b", 100],
  ]);
  noteIdle(idle, [agent("a", "done"), agent("b", "idle"), agent("c", "idle")], 200);
  expect([...idle]).toEqual([
    ["t-a", 100],
    ["t-b", 100],
    ["t-c", 200],
  ]);
  for (const status of ["working", "blocked", "unknown"] as const) {
    noteIdle(idle, [agent("a", status), agent("b", "idle"), agent("c", "idle")], 300);
    expect(idle.has("t-a")).toBe(false);
    idle.set("t-a", 100);
  }
  forgetGone(idle, new Set(["t-b"]));
  expect([...idle]).toEqual([["t-b", 100]]);
});
