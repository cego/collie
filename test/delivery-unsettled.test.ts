import * as Struct from "effect/Struct";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Result } from "effect";
import type { PlatformServices } from "../src/platform";
import { Agents, agentsLayer } from "../src/agents";
import type { AgentAsk, AgentHost, Launched } from "../src/agents";
import { COMPACTION_PORTS } from "../src/compactors";
import type { CompactionPorts } from "../src/compaction";
import { controlDir } from "../src/compaction";
import { foundationLayer } from "../src/engine";
import { Herdr } from "../src/herdr";
import { stringifyJson } from "../src/json";
import { stemOf } from "../src/launches";
import { recheckPark } from "../src/park-recheck";
import type { ForgeHttp } from "../src/forge/http";
import type { RunRecords } from "../src/run-records";
import { appendLine, causalKey } from "../src/steering";
import type { Deliveries, Delivery } from "../src/steering";
import { fastForward, runEffect as runLive } from "./support/effect";
import { Rig } from "./support/recorder";

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
  runLive(fastForward(effect));

const CLAUDE_HELP = "  --autocompact <auto|tokens>           Auto-compact window size";

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
      yield* fs.makeDirectory(rig.userDir, { recursive: true });
      yield* fs.writeFileString(
        `${rig.userDir}/config.json`,
        '{ "compact_at_tokens": 0, "trust": "never" }',
      );
      yield* rig.queueOutputs([null, null, null]);
      yield* rig.startCore();
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const dir = () => rig.pluginEnv().stateDir;

const hostOf = (over?: Partial<AgentHost>) =>
  ({
    dir: dir(),
    env: rig.pluginEnv(),
    herdr: new Herdr(rig.pluginEnv()),
    harness: "claude",
    model: "opus",
    permissions: "auto",
    compactAtTokens: 0,
    pollMs: 10,
    collectMs: 400,
    readyMs: 1000,
    help: () => Effect.succeed(CLAUDE_HELP),
    version: () => Effect.succeed("2.1.309 (Claude Code)"),
    self: [process.execPath, `${import.meta.dir}/../src/main.ts`],
    ports: Struct.omit(COMPACTION_PORTS, ["codex"]),
    ...over,
  }) satisfies AgentHost;

const withAgents = <A, E>(
  effect: Effect.Effect<A, E, Agents | Deliveries | RunRecords | ForgeHttp | PlatformServices>,
  over?: Partial<AgentHost>,
) =>
  effect.pipe(
    Effect.provide(
      agentsLayer(hostOf(over)).pipe(Layer.provideMerge(foundationLayer({ dir: dir() }))),
    ),
    Effect.scoped,
  );

const askOf = (runId: string, operation = "review", role = "reviewer") =>
  ({
    runId,
    operation,
    agent: role,
    role,
    workflow: "proof",
    harness: "claude",
    model: "opus",
    effort: null,
    permissions: "auto",
    task: null,
    cwd: rig.projectDir,
    prompt: "Do the step.",
    output: `${dir()}/agents/${runId}/${operation}.json`,
    skill: null,
  }) satisfies AgentAsk;

const deliveryLine = (given: {
  readonly id: string;
  readonly run: string;
  readonly incarnation: string;
  readonly agent: string;
  readonly kind: Delivery["cause"]["kind"];
  readonly ref: string;
  readonly state: Delivery["state"];
  readonly attempt?: number;
  readonly note?: string;
}) =>
  ({
    id: given.id,
    at: "2026-12-18T10:00:00.000Z",
    run: given.run,
    incarnation: given.incarnation,
    agent: given.agent,
    causal_key: causalKey(given.run, { kind: given.kind, ref: given.ref }, 0),
    request_id: `req-${given.id}`,
    cause: { kind: given.kind, ref: given.ref },
    mode: "boundary",
    text_hash: "hash-1",
    intent_version: 0,
    attempt: given.attempt ?? 1,
    state: given.state,
    ...(given.note !== undefined && { note: given.note }),
  }) satisfies Delivery;

const verifyUnsettledParkAndClear = (runId: string, held: Delivery, herdr: Herdr) =>
  Effect.gen(function* () {
    const check = recheckPark(
      {
        runId,
        cwd: rig.projectDir,
        branch: null,
        mr: null,
        park: { cause: "delivery-unsettled", kind: "rechecks" },
      },
      dir(),
      herdr,
      undefined,
      Effect.succeed(new Map()),
    );
    expect(yield* check).toMatchObject({ cleared: false, error: false });
    yield* appendLine({
      ...held,
      at: "2026-12-18T10:00:05.000Z",
      state: "failed",
      note: "reconciled as not-sent",
    });
    expect(yield* check).toMatchObject({ cleared: true, error: false });
  });

for (const state of ["unknown", "reserved"] as const) {
  test(`step launch blocked by a ${state} delivery journals it, parks delivery-unsettled, and clears once settled`, () =>
    runEffect(
      Effect.gen(function* () {
        class SettledHerdr extends Herdr {
          override agentTurn() {
            return Effect.succeed({ status: "idle" as const, turn: 1, since: null });
          }
        }
        const herdr = new SettledHerdr(rig.pluginEnv());
        yield* withAgents(
          Effect.gen(function* () {
            const agents = yield* Agents;
            const first = yield* agents.launch(askOf("r-launch", "step-1"));
            const terminal = first.terminalId!;
            const secondAsk = askOf("r-launch", "step-2");
            const held = deliveryLine({
              id: `del-launch-${state}`,
              run: "r-launch",
              incarnation: terminal,
              agent: first.agent,
              kind: "step",
              ref: stemOf(secondAsk),
              state,
            });
            yield* appendLine(held);

            const parked = yield* agents.launch(secondAsk).pipe(Effect.result);
            expect(Result.isFailure(parked)).toBe(true);
            if (Result.isFailure(parked)) {
              expect(parked.failure._tag).toBe("AgentParked");
              if (parked.failure._tag === "AgentParked") {
                expect(parked.failure.cause).toBe("delivery-unsettled");
              }
            }
            yield* verifyUnsettledParkAndClear("r-launch", held, herdr);
          }),
          { herdr },
        );
      }),
    ));

  test(`hand-off blocked by a ${state} delivery journals it, parks delivery-unsettled, and clears once settled`, () =>
    runEffect(
      withAgents(
        Effect.gen(function* () {
          const agents = yield* Agents;
          const herdr = new Herdr(rig.pluginEnv());
          const parent = yield* agents.launch(askOf("r-parent", "review", "reviewer"));
          const terminal = parent.terminalId!;
          const held = deliveryLine({
            id: `del-handoff-${state}`,
            run: "r-parent",
            incarnation: terminal,
            agent: parent.agent,
            kind: "handoff",
            ref: "r-child",
            state,
          });
          yield* appendLine(held);

          const parked = yield* agents
            .handOff({
              runId: "r-child",
              role: "reviewer",
              lineage: ["r-parent", "r-child"],
              text: "Continue from child run.",
            })
            .pipe(Effect.result);
          expect(Result.isFailure(parked)).toBe(true);
          if (Result.isFailure(parked)) {
            expect(parked.failure._tag).toBe("AgentParked");
            if (parked.failure._tag === "AgentParked") {
              expect(parked.failure.cause).toBe("delivery-unsettled");
            }
          }
          yield* verifyUnsettledParkAndClear("r-child", held, herdr);
        }),
      ),
    ));

  test(`uncertain-step recovery on a ${state} delivery journals it, parks delivery-unsettled, and clears once settled`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ports: CompactionPorts = {
          ...Struct.omit(COMPACTION_PORTS, ["codex"]),
          claude: {
            ...COMPACTION_PORTS.claude!,
            gate: Effect.void,
            ready: () => Effect.succeed(false),
            stop: () =>
              Effect.succeed({
                state: "quiet",
                reason: "stopped",
                signalled: [],
                left: [],
                turns: [],
                noted: [],
              }),
          },
        };
        yield* withAgents(
          Effect.gen(function* () {
            const agents = yield* Agents;
            const herdr = new Herdr(rig.pluginEnv());
            const ask = askOf("r-uncertain", "review");
            const launched = yield* agents.launch(ask);
            const terminal = launched.terminalId!;
            const cdir = yield* controlDir(rig.pluginEnv().stateDir, launched.agent);
            yield* fs.makeDirectory(cdir, { recursive: true });
            yield* fs.writeFileString(
              `${cdir}/control.json`,
              stringifyJson({
                agent: launched.agent,
                harness: "claude",
                cwd: rig.projectDir,
                runLog: `${dir()}/agents/r-uncertain/agents.log`,
                dir: cdir,
                endpoint: "http://127.0.0.1:9",
                pid: 999_999,
                command: "claude",
                started: "2026-12-18T10:00:00Z",
                attempt: null,
                stop: null,
              }),
            );
            const held = deliveryLine({
              id: `del-uncertain-${state}`,
              run: "r-uncertain",
              incarnation: terminal,
              agent: launched.agent,
              kind: "step",
              ref: stemOf(ask),
              state,
            });
            yield* appendLine(held);

            const parked = yield* agents.revive(ask, null, true).pipe(Effect.result);
            expect(Result.isFailure(parked)).toBe(true);
            if (Result.isFailure(parked)) {
              expect(parked.failure._tag).toBe("AgentParked");
              if (parked.failure._tag === "AgentParked") {
                expect(parked.failure.cause).toBe("delivery-unsettled");
              }
            }
            yield* verifyUnsettledParkAndClear("r-uncertain", held, herdr);
          }),
          { ports },
        );
      }),
    ));

  test(`confirmation resend blocked by a ${state} delivery journals it, parks delivery-unsettled, and clears once settled`, () =>
    runEffect(
      withAgents(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const agents = yield* Agents;
          const herdr = new Herdr(rig.pluginEnv());
          const ask = askOf("r-confirm", "review");
          const launched: Launched = yield* agents.launch(ask);
          const terminal = launched.terminalId!;
          yield* fs.writeFileString(
            `${dir()}/agents/r-confirm/${stemOf(launched)}.repair.md`,
            "Please fix your Output JSON.",
          );
          const held = deliveryLine({
            id: `del-confirm-${state}`,
            run: "r-confirm",
            incarnation: terminal,
            agent: launched.agent,
            kind: "repair",
            ref: stemOf(launched),
            state,
            attempt: 1,
          });
          yield* appendLine(held);
          yield* appendLine(
            deliveryLine({
              id: `del-confirm-retry-${state}`,
              run: "r-confirm",
              incarnation: terminal,
              agent: launched.agent,
              kind: "repair",
              ref: stemOf(launched),
              state: "failed",
              attempt: 2,
              note: "reconciled as not-sent",
            }),
          );

          const parked = yield* agents.collect(launched, "{bad}").pipe(Effect.result);
          expect(Result.isFailure(parked)).toBe(true);
          if (Result.isFailure(parked)) {
            expect(parked.failure._tag).toBe("AgentParked");
            if (parked.failure._tag === "AgentParked") {
              expect(parked.failure.cause).toBe("delivery-unsettled");
            }
          }
          yield* verifyUnsettledParkAndClear("r-confirm", held, herdr);
        }),
      ),
    ));

  test(`repair delivery blocked by a ${state} delivery journals it, parks delivery-unsettled, and clears once settled`, () =>
    runEffect(
      withAgents(
        Effect.gen(function* () {
          const agents = yield* Agents;
          const herdr = new Herdr(rig.pluginEnv());
          const ask = askOf("r-repair", "review");
          const launched = yield* agents.launch(ask);
          const terminal = launched.terminalId!;
          const held = deliveryLine({
            id: `del-repair-${state}`,
            run: "r-repair",
            incarnation: terminal,
            agent: launched.agent,
            kind: "repair",
            ref: stemOf(launched),
            state,
          });
          yield* appendLine(held);

          const parked = yield* agents.repair(launched, "bad json", "{bad}", 1).pipe(Effect.result);
          expect(Result.isFailure(parked)).toBe(true);
          if (Result.isFailure(parked)) {
            expect(parked.failure._tag).toBe("AgentParked");
            if (parked.failure._tag === "AgentParked") {
              expect(parked.failure.cause).toBe("delivery-unsettled");
            }
          }
          yield* verifyUnsettledParkAndClear("r-repair", held, herdr);
        }),
      ),
    ));
}
