import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Layer, Schedule } from "effect";
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { Agents, agentsLayer } from "../src/agents";
import { controlDir } from "../src/compaction";
import { foundationLayer, runDir } from "../src/engine";
import { Herdr } from "../src/herdr";
import { readIntent, seedIntent, writeIntent } from "../src/intent";
import type { Authority, Constraint } from "../src/intent";
import { stringifyJson } from "../src/json";
import { recordLaunch } from "../src/launches";
import { measuresOf, outcomeRecordsOf } from "../src/outcomes";
import { Oversight } from "../src/oversight";
import type { PlatformServices } from "../src/platform";
import type { Records } from "../src/records";
import { registerAgent, scopeFor } from "../src/registry";
import { Children } from "../src/sdk";
import type { Host } from "../src/sdk";
import { deliveriesOf, overrideActive, readLedger } from "../src/steering";
import type { Store } from "../src/store";
import { exec } from "./support/command";
import { runEffect as runShared } from "./support/effect";
import { Rig } from "./support/recorder";
import { overHost } from "./support/records";

let rig: Rig;
let dir: string;
const runEffect = <A, E>(effect: Parameters<typeof runShared<A, E>>[0]) =>
  runShared(effect.pipe(overHost(() => dir)));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      dir = `${rig.root}/host`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(dir, { recursive: true });
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const nothing = () => Effect.die("no children here");

const SRC_ONLY: Constraint = {
  id: "src-only",
  kind: "rule",
  text: "only src changes",
  severity: "block",
  source: "human",
  since: 1,
  rule: { kind: "protected_paths", globs: ["src/**"] },
};

const session = <A, E>(
  run: Effect.Effect<
    A,
    E,
    | WorkflowEngine.WorkflowEngine
    | Agents
    | Children
    | Host
    | Oversight
    | Store
    | Records
    | PlatformServices
  >,
) =>
  run.pipe(
    Effect.provide(
      agentsLayer({
        dir,
        env: rig.pluginEnv(),
        herdr: new Herdr(rig.pluginEnv()),
        harness: "claude",
        model: "opus",
        permissions: "auto",
        compactAtTokens: 0,
        observeMs: 25,
        pollMs: 10,
        confirmGraceMs: 10,
      }).pipe(
        Layer.provideMerge(
          Layer.succeed(Children)(
            Children.of({
              start: nothing,
              result: nothing,
            }),
          ),
        ),
        Layer.provideMerge(
          foundationLayer({
            dir,
            toast: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const intended = (
  runId: string,
  constraints: ReadonlyArray<Constraint>,
  authority: Partial<Authority> = {},
) =>
  Effect.gen(function* () {
    const at = runDir(dir, runId);
    yield* (yield* FileSystem.FileSystem).makeDirectory(at, { recursive: true });
    const seeded = seedIntent(runId, { constraints });
    yield* writeIntent(at, { ...seeded, authority: { ...seeded.authority, ...authority } });
  });

const repository = () =>
  Effect.gen(function* () {
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "t@example.com"],
      ["config", "user.name", "t"],
      ["commit", "-q", "--allow-empty", "-m", "first"],
    ]) {
      yield* exec(["git", ...args], { cwd: dir });
    }
    yield* (yield* FileSystem.FileSystem).writeFileString(
      `${dir}/.git/info/exclude`,
      "/*\n!/notes.txt\n!/src/\n",
    );
  });

const waitForTurn = (herdr: Herdr, agent: string, expected: number) =>
  herdr.agentTurn(agent).pipe(
    Effect.map((live) => live.turn),
    Effect.orElseSucceed(() => 0),
    Effect.repeat({
      schedule: Schedule.spaced("20 millis"),
      until: (turn) => turn >= expected,
    }),
    Effect.timeoutOption("2 seconds"),
    Effect.asVoid,
  );

test("a Collie-owned herdr-core incarnation with default authority receives a host-attributed boundary correction while now/interrupt/stop stay off", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* repository();
      yield* intended("r1", [SRC_ONLY]);
      yield* fs.writeFileString(`${dir}/notes.txt`, "outside src\n");

      const terminalId = yield* rig.addAgent("r1-build", dir, { run: "r1" });
      const { deliveries, records } = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r1-build",
            paneId: terminalId,
            workspaceId: null,
            runId: "r1",
            workflow: "implement",
            at: "2026-12-18T10:00:00Z",
            incarnation: { terminalId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r1-build",
            output: `${dir}/agents/r1/build.json`,
            reused: false,
            runId: "r1",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "codex",
            terminalId,
          });
          const active = yield* (yield* Agents).atWork("r1");
          expect(active?.backend).toBe("core");
          yield* (yield* Oversight).drift("r1", "build-1", "boundary");
          return {
            deliveries: yield* deliveriesOf("r1"),
            records: yield* outcomeRecordsOf(dir, "r1"),
          };
        }),
      );

      expect(deliveries.length).toBeGreaterThan(0);
      const correction = Option.getOrUndefined(
        Arr.findFirst(deliveries, (d) => d.cause.kind === "correction"),
      );
      expect(correction).toBeDefined();
      expect(correction!.mode).toBe("boundary");
      expect(correction!.actor).toEqual({ origin: "host" });

      expect(records.steering).toContainEqual({ kind: "correction", origin: "host" });
      const measures = measuresOf([{ runId: "r1", records, metrics: [] }]);
      expect(measures.steering.byOrigin.host.count).toBe(1);

      const intent = (yield* readIntent(runDir(dir, "r1")))!;
      expect(intent.authority.now_allowed).toBe(false);
      expect(intent.authority.interrupt_allowed).toBe(false);
      expect(intent.authority.stop_allowed).toBe(false);
    }),
  ));

test("human input triggers Manual override and suppresses automatic boundary corrections", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* repository();
      yield* intended("r1", [SRC_ONLY]);
      yield* intended("r2", [SRC_ONLY]);
      yield* fs.writeFileString(`${dir}/notes.txt`, "outside src\n");

      const terminalId = yield* rig.addAgent("r1-build", dir, { run: "r1" });
      const ctrl = yield* controlDir(dir, "r1-build");
      yield* fs.makeDirectory(ctrl, { recursive: true });
      const now = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(
        `${ctrl}/events.jsonl`,
        `${stringifyJson({ at: now, session: "s1", kind: "session" })}\n${stringifyJson({ at: now, session: "s1", kind: "submit", reason: "external" })}\n`,
      );
      const { ledger, deliveries } = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r1-build",
            paneId: terminalId,
            workspaceId: null,
            runId: "r1",
            workflow: "implement",
            at: "2026-12-18T10:00:00Z",
            incarnation: { terminalId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r1-build",
            output: `${dir}/agents/r1/build.json`,
            reused: false,
            runId: "r1",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "claude",
            terminalId,
          });
          yield* (yield* Oversight).drift("r1", "build-1", "boundary");
          return {
            ledger: yield* readLedger(terminalId),
            deliveries: yield* deliveriesOf("r1"),
          };
        }),
      );
      expect(overrideActive(ledger)).toBe(true);
      expect(deliveries).toEqual([]);

      const core = yield* rig.startCore();
      const codexTerminalId = yield* rig.addAgent("r2-build", dir, { run: "r2" });
      yield* core.turnEnds("r2-build");
      const codex = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r2-build",
            paneId: codexTerminalId,
            workspaceId: null,
            runId: "r2",
            workflow: "implement",
            at: "2026-12-18T10:00:00Z",
            incarnation: { terminalId: codexTerminalId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r2-build",
            output: `${dir}/agents/r2/build.json`,
            reused: false,
            runId: "r2",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "codex",
            terminalId: codexTerminalId,
          });
          yield* (yield* Oversight).drift("r2", "build-1", "boundary");
          return {
            ledger: yield* readLedger(codexTerminalId),
            deliveries: yield* deliveriesOf("r2"),
          };
        }),
      );
      expect(overrideActive(codex.ledger)).toBe(true);
      expect(codex.deliveries).toEqual([]);
    }),
  ));

test("a Collie-only sequence on core (including pressed submission and restart) stays un-overridden", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* repository();
      yield* intended("r1", [
        SRC_ONLY,
        {
          id: "no-tmp",
          kind: "rule",
          text: "do not leave .tmp files",
          severity: "block",
          source: "human",
          since: 1,
          rule: { kind: "protected_paths", globs: ["src/*.ts", "notes.txt"] },
        },
      ]);
      yield* fs.writeFileString(`${dir}/notes.txt`, "outside src\n");

      const core = yield* rig.startCore();
      const terminalId = yield* rig.addAgent("r1-build", dir, { run: "r1" });
      const herdr = new Herdr(rig.pluginEnv());
      core.stallNextSend();

      const result = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r1-build",
            paneId: terminalId,
            workspaceId: null,
            runId: "r1",
            workflow: "implement",
            at: "2026-12-18T10:00:00Z",
            incarnation: { terminalId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r1-build",
            output: `${dir}/agents/r1/build.json`,
            reused: false,
            runId: "r1",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "codex",
            terminalId,
          });
          yield* (yield* Oversight).drift("r1", "build-1", "boundary");
          yield* waitForTurn(herdr, "r1-build", 1);
          const active = yield* (yield* Agents).atWork("r1");
          yield* fs.makeDirectory(`${dir}/src`, { recursive: true });
          yield* fs.writeFileString(`${dir}/src/scratch.tmp`, "temp\n");
          yield* (yield* Oversight).drift("r1", "build-2", "boundary");
          yield* waitForTurn(herdr, "r1-build", 2);
          return {
            active,
            ledger: yield* readLedger(terminalId),
            deliveries: yield* deliveriesOf("r1"),
          };
        }),
      );

      expect(result.active?.unattributedTurn).toBeUndefined();
      expect(overrideActive(result.ledger)).toBe(false);
      expect(Arr.filter(result.deliveries, (d) => d.cause.kind === "correction").length).toBe(2);

      const restarted = yield* session(
        Effect.gen(function* () {
          return yield* (yield* Agents).atWork("r1");
        }),
      );
      expect(restarted?.unattributedTurn).toBeUndefined();
    }),
  ));

test("human input on a relaunched core incarnation triggers manual_override at a lower turn", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* repository();
      yield* intended("r1", [SRC_ONLY]);
      yield* fs.writeFileString(`${dir}/notes.txt`, "outside src\n");

      const core = yield* rig.startCore();
      const firstId = yield* rig.addAgent("r1-build", dir, { run: "r1" });
      yield* core.turnEnds("r1-build");
      yield* core.turnEnds("r1-build");
      yield* core.turnEnds("r1-build");

      const first = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r1-build",
            paneId: firstId,
            workspaceId: null,
            runId: "r1",
            workflow: "implement",
            at: "2026-12-18T10:00:00Z",
            incarnation: { terminalId: firstId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r1-build",
            output: `${dir}/agents/r1/build.json`,
            reused: false,
            runId: "r1",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "codex",
            terminalId: firstId,
          });
          yield* (yield* Oversight).drift("r1", "build-1", "boundary");
          return yield* readLedger(firstId);
        }),
      );
      expect(overrideActive(first)).toBe(true);

      yield* core.exit("r1-build", 0);
      const secondId = yield* rig.addAgent("r1-build", dir, { run: "r1" });
      yield* core.turnEnds("r1-build");

      const second = yield* session(
        Effect.gen(function* () {
          yield* registerAgent(scopeFor(dir), {
            role: "implementer",
            agent: "r1-build",
            paneId: secondId,
            workspaceId: null,
            runId: "r1",
            workflow: "implement",
            at: "2026-12-18T10:05:00Z",
            incarnation: { terminalId: secondId, agentSession: null, backend: "core" },
          });
          yield* recordLaunch({
            agent: "r1-build",
            output: `${dir}/agents/r1/build.json`,
            reused: false,
            runId: "r1",
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "codex",
            terminalId: secondId,
          });
          yield* (yield* Oversight).drift("r1", "build-2", "boundary");
          return {
            ledger: yield* readLedger(secondId),
            deliveries: yield* deliveriesOf("r1"),
          };
        }),
      );
      expect(overrideActive(second.ledger)).toBe(true);
      expect(second.deliveries).toEqual([]);
    }),
  ));
