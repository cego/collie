import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem } from "effect";
import { runEffect } from "./support/effect";
import { fakeChannel } from "./support/compaction";
import { runFacts } from "./support/records";
import { readMetrics } from "../src/metrics";
import { readUsage, readUsageTotals, recordFrom } from "../src/usage-ledger";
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
  readonly CollieUsage: () => Promise<{
    event: (input: { event: { type: string; properties: JsonObject } }) => Promise<void>;
  }>;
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
      const hooks = yield* Effect.promise(() => plugin.CollieUsage());
      const event = (type: string, properties: JsonObject) =>
        Effect.promise(() => hooks.event({ event: { type, properties } }));
      const tokens = (input: number, output: number, reasoning: number) => ({
        input,
        output,
        reasoning,
        cache: { read: 100, write: 10 },
      });
      yield* event("session.created", { info: { id: "o1" } });
      yield* event("session.created", { info: { id: "o2", parentID: "o1" } });
      yield* event("message.updated", {
        info: {
          id: "m1",
          sessionID: "o1",
          role: "assistant",
          time: { created: 1 },
          tokens: tokens(5, 1, 0),
        },
      });
      yield* event("message.updated", {
        info: {
          id: "m1",
          sessionID: "o1",
          role: "assistant",
          time: { created: 1, completed: 2 },
          tokens: tokens(50, 20, 5),
        },
      });
      yield* event("message.part.updated", {
        part: {
          id: "p1",
          sessionID: "o1",
          messageID: "m1",
          type: "tool",
          callID: "c1",
          state: { status: "completed", output: "twelve chars" },
        },
      });
      yield* event("message.updated", {
        info: {
          id: "m2",
          sessionID: "o2",
          role: "assistant",
          time: { created: 3, completed: 4 },
          tokens: tokens(7, 3, 0),
        },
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
      const root = yield* fs.makeTempDirectoryScoped();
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
      const archived = new Map<string, Archived>([
        ["task-r1", { archived: now - 31 * dayMs, revived: null }],
      ]);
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
    }),
  ));
