import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem } from "effect";
import { memoryRecords, runEffect } from "./support/effect";
import { fakeChannel } from "./support/compaction";
import { runFacts } from "./support/records";
import { readMetrics } from "../src/metrics";
import { appendUsage, readUsage, readUsageTotals, recordFrom } from "../src/usage-ledger";
import { CardRows } from "../src/card-rows";
import { Store } from "../src/store";
import { usageOf } from "../src/usage-ledger-model";
import type { Source } from "../src/usage-ledger-model";
import { sweep, usageLedgerSweeper } from "../src/cleanup";
import type { Archived } from "../src/card-rows";
import { RunRecords } from "../src/run-records";
import { COMPACTION_PORTS, writeEvent } from "../src/compactors";
import { opencodeUsage } from "../src/harness";
import type { JsonObject } from "../src/schema";

// WARNING: every figure asserted here was counted by hand from the fixture, never by the reader's own arithmetic.
const FIXTURES = new URL("./fixtures/usage-ledger/", import.meta.url).pathname;

const at: (file: string, parent?: string | null) => Source = (file, parent = null) => ({
  path: `${FIXTURES}${file}`,
  format: Str.startsWith("codex")(file)
    ? "codex"
    : Str.startsWith("pi")(file)
      ? "pi"
      : Str.startsWith("opencode")(file)
        ? "opencode"
        : "claude",
  parent,
});

const recorded = (harness: string, sources: ReadonlyArray<Source>, heal = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* recordFrom(
      { dir: root },
      { run: "r1", agent: "build", heal },
      { harness, cwd: root, dir: `${root}/controls` },
      sources,
    );
    return usageOf(yield* readUsage(`${root}/evidence/r1`));
  });

test("recording usage leaves the metrics journal, which hot paths read whole, as it was", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* recordFrom(
        { dir: root },
        { run: "r1", agent: "build" },
        { harness: "codex", cwd: root, dir: `${root}/controls` },
        [at("codex.jsonl")],
      );
      expect(yield* readMetrics(`${root}/evidence/r1`)).toEqual([]);
    }),
  ));

test("Claude's transcript: a streamed request counts once at its largest, and a resumed session adds only what is new", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("claude", [at("claude.jsonl"), at("claude-resumed.jsonl")]);
      expect(usage.totals).toEqual({
        requests: 3,
        input: 6,
        cacheRead: 2200,
        cacheCreation: 1250,
        output: 150,
        reasoning: 15,
      });
    }),
  ));

test("Codex's events: cached input is not uncached input, and a replayed request counts once", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("codex", [at("codex.jsonl")]);
      expect(usage.totals).toEqual({
        requests: 3,
        input: 750,
        cacheRead: 3600,
        cacheCreation: 150,
        output: 600,
        reasoning: 170,
      });
    }),
  ));

test("Pi's session: a repeated entry and a resumed session's copy count once", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("pi", [at("pi.jsonl")]);
      expect(usage.totals).toEqual({
        requests: 3,
        input: 115,
        cacheRead: 1240,
        cacheCreation: 550,
        output: 65,
        reasoning: 8,
      });
    }),
  ));

test("OpenCode's reporter: a message updated as it streams counts once, with reasoning inside output", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("opencode", [at("opencode.jsonl")]);
      expect(usage.totals).toEqual({
        requests: 3,
        input: 225,
        cacheRead: 2100,
        cacheCreation: 900,
        output: 124,
        reasoning: 14,
      });
    }),
  ));

test("a harness that reports no cache creation has it unavailable, and its reasoning stays inside output", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("codex", [at("codex-no-cache-write.jsonl")]);
      expect(usage.totals).toEqual({
        requests: 1,
        input: 400,
        cacheRead: 100,
        cacheCreation: null,
        output: 300,
        reasoning: 200,
      });
      expect(usage.sessions[0]?.cacheCreation).toBeNull();
    }),
  ));

test("Claude's sub-agents are read beside their parent, keyed to it, and counted in the Run", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const controls = `${root}/controls`;
      yield* writeEvent(controls, {
        session: "par",
        kind: "usage",
        tokens: 110,
        transcript: `${FIXTURES}claude-parent.jsonl`,
      });
      const sources = yield* COMPACTION_PORTS.claude!.records!({
        agent: "build",
        run: "r1",
        harness: "claude",
        cwd: root,
        dir: controls,
        endpoint: null,
        channel: fakeChannel([]),
      });
      yield* recordFrom(
        { dir: root },
        { run: "r1", agent: "build" },
        { harness: "claude", cwd: root, dir: controls },
        sources,
      );
      const usage = usageOf(yield* readUsage(`${root}/evidence/r1`));
      expect(usage.totals).toEqual({
        requests: 4,
        input: 23,
        cacheRead: 50,
        cacheCreation: 220,
        output: 49,
        reasoning: null,
      });
      expect(Arr.map(usage.sessions, (one) => [one.session, one.requests])).toEqual([["par", 1]]);
      expect(
        Arr.map(usage.sessions[0]!.subagents, (one) => [one.session, one.requests, one.output]),
      ).toEqual([
        ["a1", 2, 15],
        ["a2", 1, 14],
      ]);
    }),
  ));

test("a session's start, peak, compactions, tool payload and retries are its own figures", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("claude", [at("claude-session.jsonl")]);
      const [session] = usage.sessions;
      expect(session).toMatchObject({
        agent: "build",
        session: "s1",
        initialContext: 9004,
        peakContext: 10_001,
        compactions: 2,
        toolResultChars: 150,
        reminders: 1,
        repairs: 1,
        recovery: false,
      });
      // WARNING: m4 follows the reminder and m5 the repair, so their turns are recovery, not the session.
      expect(usage.recovery).toMatchObject({ requests: 2, output: 30 });
    }),
  ));

test("a Heal's session is recovery, and its tokens are the Run's recovery cost", () =>
  runEffect(
    Effect.gen(function* () {
      const usage = yield* recorded("claude", [at("claude-heal.jsonl")], true);
      expect(usage.sessions[0]?.recovery).toBe(true);
      expect(usage.recovery).toEqual({
        requests: 2,
        input: 9,
        cacheRead: 5000,
        cacheCreation: 5400,
        output: 390,
        reasoning: null,
      });
    }),
  ));

interface UsagePlugin {
  readonly handleEvent: (event: { type: string; created?: number; data: JsonObject }) => void;
}

test("OpenCode's usage plugin writes what the reader counts: finished messages, tool payloads and a sub-agent's parent", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = `${root}/controls/usage.jsonl`;
      yield* fs.writeFileString(`${root}/usage.js`, opencodeUsage(file));
      const plugin = yield* Effect.promise(() => {
        const loaded: Promise<UsagePlugin> = import(`${root}/usage.js`);
        return loaded;
      });
      const event = (type: string, data: JsonObject, created?: number) =>
        Effect.sync(() =>
          plugin.handleEvent(created === undefined ? { type, data } : { type, created, data }),
        );
      const tokens = (input: number, output: number, reasoning: number) => ({
        input,
        output,
        reasoning,
        cache: { read: 100, write: 10 },
      });
      yield* event("session.created", { sessionID: "o1" });
      yield* event("session.created", { sessionID: "o2", parentID: "o1" });
      yield* event("session.step.started", {
        sessionID: "o1",
        assistantMessageID: "m1",
        started: 1,
      });
      yield* event("session.step.ended", {
        sessionID: "o1",
        assistantMessageID: "m1",
        finish: "stop",
        tokens: tokens(50, 20, 5),
      });
      yield* event("session.tool.success", {
        sessionID: "o1",
        assistantMessageID: "m1",
        id: "c1",
        content: [{ type: "text", text: "twelve chars" }],
        executed: true,
      });
      yield* event("session.step.started", {
        sessionID: "o2",
        assistantMessageID: "m2",
        started: 3,
      });
      yield* event("session.step.ended", {
        sessionID: "o2",
        assistantMessageID: "m2",
        finish: "stop",
        tokens: tokens(7, 3, 0),
      });
      yield* recordFrom(
        { dir: root },
        { run: "r1", agent: "build" },
        { harness: "opencode", cwd: root, dir: `${root}/controls` },
        [{ path: file, format: "opencode", parent: null }],
      );
      const usage = usageOf(yield* readUsage(`${root}/evidence/r1`));
      expect(usage.totals).toEqual({
        requests: 2,
        input: 57,
        cacheRead: 200,
        cacheCreation: 20,
        output: 28,
        reasoning: 5,
      });
      expect(Arr.map(usage.sessions, (one) => [one.session, one.toolResultChars])).toEqual([
        ["o1", 12],
      ]);
      expect(Arr.map(usage.sessions[0]!.subagents, (one) => one.session)).toEqual(["o2"]);
    }),
  ));

test("token ledger totals survive 30-day raw event pruning and readUsage falls back gracefully", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* Store;
      const cardRows = yield* CardRows;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* store.admit({
        request: "req-r1",
        run: "r1",
        workflow: "implement",
        project: "/project",
        input: {},
        provenance: {},
        options: {},
        generation: "implement@1",
        execution: "exec-r1",
        task: "task-r1",
        parent: null,
      });
      yield* store.accepted("r1");
      yield* recordFrom(
        { dir: root },
        { run: "r1", agent: "build" },
        { harness: "codex", cwd: root, dir: `${root}/controls` },
        [at("codex.jsonl")],
      );
      const before = usageOf(yield* readUsage(`${root}/evidence/r1`));
      const totals = yield* readUsageTotals(`${root}/evidence/r1`);
      expect(totals.length).toBeGreaterThan(0);
      expect(Arr.reduce(totals, 0, (sum, row) => sum + row.requests)).toBe(before.totals.requests);

      const now = yield* Clock.currentTimeMillis;
      const dayMs = 24 * 60 * 60_000;
      yield* cardRows.write([], [], [{ task: "task-r1", at: now - 31 * dayMs }]);
      const archived = yield* cardRows.archive;
      const report = yield* sweep(
        [
          usageLedgerSweeper({
            facts: Effect.succeed({
              archived,
              runs: [runFacts({ id: "r1", task: "task-r1", state: "succeeded" })],
            }),
          }),
        ],
        root,
        "host",
      );
      expect(Arr.map(report.remove, (one) => one.target)).toEqual(["r1"]);
      expect(
        yield* RunRecords.use((records) => records.usageEvents?.("r1") ?? Effect.succeed([])),
      ).toEqual([]);
      const after = usageOf(yield* readUsage(`${root}/evidence/r1`));
      expect(after.totals).toEqual(before.totals);
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("readUsage merges preserved totals with post-prune raw usage events after a pruned Run runs again", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* Store;
      const cardRows = yield* CardRows;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* store.admit({
        request: "req-r1",
        run: "r1",
        workflow: "implement",
        project: "/project",
        input: {},
        provenance: {},
        options: {},
        generation: "implement@1",
        execution: "exec-r1",
        task: "task-r1",
        parent: null,
      });
      yield* store.accepted("r1");
      yield* recordFrom(
        { dir: root },
        { run: "r1", agent: "build" },
        { harness: "codex", cwd: root, dir: `${root}/controls` },
        [at("codex.jsonl")],
      );

      const now = yield* Clock.currentTimeMillis;
      const dayMs = 24 * 60 * 60_000;
      yield* cardRows.write([], [], [{ task: "task-r1", at: now - 31 * dayMs }]);
      const archived = yield* cardRows.archive;
      yield* sweep(
        [
          usageLedgerSweeper({
            facts: Effect.succeed({
              archived,
              runs: [runFacts({ id: "r1", task: "task-r1", state: "succeeded" })],
            }),
          }),
        ],
        root,
        "host",
      );
      expect(
        yield* RunRecords.use((records) => records.usageEvents?.("r1") ?? Effect.succeed([])),
      ).toEqual([]);

      // Steered follow-up turn records new raw events on the same Run after pruning.
      yield* appendUsage(`${root}/evidence/r1`, {
        what: "request",
        key: "post-prune-1",
        at: "2026-10-01T00:00:00.000Z",
        agent: "build",
        session: "s-follow",
        parent: null,
        step: "build",
        harness: "codex",
        model: "gpt-5.4",
        effort: null,
        head: null,
        input: 100,
        cacheRead: 400,
        cacheCreation: 50,
        output: 200,
        reasoning: 30,
      });

      const merged = usageOf(yield* readUsage(`${root}/evidence/r1`));
      // codex.jsonl (3 reqs, 750 in, 3600 cacheRead, 150 cacheCreation, 600 out, 170 reasoning)
      // + post-prune-1 (1 req, 100 in, 400 cacheRead, 50 cacheCreation, 200 out, 30 reasoning)
      expect(merged.totals).toEqual({
        requests: 4,
        input: 850,
        cacheRead: 4000,
        cacheCreation: 200,
        output: 800,
        reasoning: 200,
      });
    }).pipe(Effect.provide(memoryRecords)),
  ));
