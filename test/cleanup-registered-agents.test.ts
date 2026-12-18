import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, DateTime, Effect } from "effect";
import type { Archived } from "../src/card-rows";
import { REGISTERED_AGENT_GRACE_MS, registeredAgentsSweeper, sweep } from "../src/cleanup";
import { HerdrError } from "../src/herdr";
import type { AgentInfo, Herdr } from "../src/herdr";
import { everyRegistered, registerAgent } from "../src/registry";
import type { AgentEntry, RegistryScope } from "../src/registry";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { runFacts } from "./support/records";

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const scope: RegistryScope = { session: "/run/herdr.sock", workspaceId: "w1", cwd: "/project" };

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const entry = (over: Partial<AgentEntry> = {}, omitIncarnation = false) => {
  const base: AgentEntry = {
    role: "implementer",
    agent: "impl-1",
    paneId: "p-1",
    workspaceId: "w1",
    runId: "r1",
    workflow: "implement",
    at: "2026-09-09T09:00:00.000Z",
    ...over,
  };
  if (!omitIncarnation && over.incarnation === undefined) {
    base.incarnation = { terminalId: "term-1", agentSession: null, backend: "core" };
  }
  return base;
};

const sessionWith = (alive: ReadonlyArray<AgentInfo>) => {
  const session: Pick<Herdr, "agentList"> = {
    agentList: () => Effect.succeed([...alive]),
  };
  return session;
};

const failingSession: Pick<Herdr, "agentList"> = {
  agentList: () => Effect.fail(new HerdrError({ message: "core unreachable", detail: "" })),
};

test("registeredAgentsSweeper prunes orphaned rows, settled/archived herdr 1 rows, and dead core rows past grace while preserving live rows", () =>
  runEffect(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const oldIso = isoOf(now - REGISTERED_AGENT_GRACE_MS - 60_000);
      const recentIso = isoOf(now - 60_000);
      const futureIso = isoOf(now + 60_000);

      yield* registerAgent(
        scope,
        entry({ agent: "orphan", runId: "r-gone", paneId: "p-orphan", at: oldIso }),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "legacy-settled",
          runId: "r-settled",
          paneId: "1-1",
          at: recentIso,
          incarnation: { terminalId: "1-1", agentSession: null },
        }),
      );
      yield* registerAgent(
        scope,
        entry(
          {
            agent: "legacy-archived",
            runId: "r-archived",
            paneId: "1-2",
            at: recentIso,
          },
          true,
        ),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-dead-old",
          runId: "r-settled",
          paneId: "p-dead-old",
          at: oldIso,
        }),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-dead-grace",
          runId: "r-settled",
          paneId: "p-dead-grace",
          at: recentIso,
        }),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-race",
          runId: "r-settled",
          paneId: "p-race",
          at: futureIso,
        }),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-live",
          runId: "r-settled",
          paneId: "p-live",
          at: oldIso,
          incarnation: { terminalId: "t-live", agentSession: null, backend: "core" },
        }),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-active-run",
          runId: "r-running",
          paneId: "p-active",
          at: oldIso,
        }),
      );

      const runs = [
        runFacts({ id: "r-settled", task: "t-settled", state: "succeeded", finished: oldIso }),
        runFacts({ id: "r-archived", task: "t-archived", state: "running" }),
        runFacts({ id: "r-running", task: "t-running", state: "running" }),
      ];
      const archived = new Map<string, Archived>([
        ["t-archived", { archived: now - 1000, revived: null }],
      ]);
      const alive: ReadonlyArray<AgentInfo> = [
        {
          name: "core-live",
          paneId: "p-live",
          status: "idle",
          terminalId: "t-live",
          cwd: "/project",
          foregroundCwd: null,
        },
      ];

      const sweeper = registeredAgentsSweeper({
        runs,
        sessions: [sessionWith(alive)],
        archived,
      });

      const report = yield* sweep([sweeper], rig.stateDir, "host");
      expect(Arr.map(report.remove, (one) => one.kind)).toEqual([
        "registered-agent",
        "registered-agent",
        "registered-agent",
        "registered-agent",
      ]);

      const remaining = Arr.map(yield* everyRegistered, (one) => one.agent).sort();
      expect(remaining).toEqual(["core-active-run", "core-dead-grace", "core-live", "core-race"]);
    }),
  ));

test("registeredAgentsSweeper keeps core rows when core fails to answer agentList, while still pruning orphaned and settled herdr 1 rows", () =>
  runEffect(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const oldIso = isoOf(now - REGISTERED_AGENT_GRACE_MS - 60_000);

      yield* registerAgent(
        scope,
        entry({ agent: "orphan", runId: "r-gone", paneId: "p-1", at: oldIso }),
      );
      yield* registerAgent(
        scope,
        entry(
          {
            agent: "legacy",
            runId: "r-settled",
            paneId: "1-1",
            at: oldIso,
          },
          true,
        ),
      );
      yield* registerAgent(
        scope,
        entry({
          agent: "core-unverified",
          runId: "r-settled",
          paneId: "p-2",
          at: oldIso,
        }),
      );

      const sweeper = registeredAgentsSweeper({
        runs: [runFacts({ id: "r-settled", task: "t-1", state: "succeeded", finished: oldIso })],
        sessions: [failingSession],
      });

      yield* sweep([sweeper], rig.stateDir, "host");
      const remaining = Arr.map(yield* everyRegistered, (one) => one.agent);
      expect(remaining).toEqual(["core-unverified"]);
    }),
  ));

test("registeredAgentsSweeper lists core once and batches deletions across many defunct rows", () =>
  runEffect(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const oldIso = isoOf(now - REGISTERED_AGENT_GRACE_MS - 60_000);
      for (let i = 0; i < 20; i += 1) {
        yield* registerAgent(
          scope,
          entry(
            {
              agent: `defunct-${i}`,
              runId: "r-settled",
              paneId: `p-${i}`,
              at: oldIso,
            },
            i % 2 === 0,
          ),
        );
      }

      let listCalls = 0;
      const countingSession: Pick<Herdr, "agentList"> = {
        agentList: () =>
          Effect.sync(() => {
            listCalls += 1;
            return [];
          }),
      };

      const sweeper = registeredAgentsSweeper({
        runs: [runFacts({ id: "r-settled", task: "t-1", state: "succeeded", finished: oldIso })],
        sessions: [countingSession],
      });

      const report = yield* sweep([sweeper], rig.stateDir, "host");
      expect(report.remove.length).toBe(20);
      expect((yield* everyRegistered).length).toBe(0);
      expect(listCalls).toBe(1);
    }),
  ));
