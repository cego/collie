import { Herdr } from "../src/herdr";
import { launchesAt } from "./support/records";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Layer, Result, Schema, flow, pipe } from "effect";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import type { SqlClient } from "effect/sql";
import type { PlatformServices } from "../src/platform";
import { Rig } from "./support/recorder";
import type { Call } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { fixtures } from "./support/host";
import { TestClock } from "effect/testing";
import { Agents, agentsLayer } from "../src/agents";
import type { AgentHost, RunNow } from "../src/agents";
import { endAgent } from "../src/agent-end";
import { readControl } from "../src/compaction";
import { processAbsent } from "../src/processes";
import { launchDir, readLaunches, recordLaunch, stemOf } from "../src/launches";
import { PARKED, PARK_CAUSE, Registry, foundationLayer, registryLayer } from "../src/engine";
import type { Generation, HostServices } from "../src/engine";
import type { Store } from "../src/store";
import { agentName } from "../src/naming";
import { deliveredTo, hostRecords, hostRunRecords, recordsAt } from "./support/records";
import { RELAUNCH, RunRecords } from "../src/run-records";
import { appendLine } from "../src/steering";
import { registerAgent, scopeFor } from "../src/registry";
import { COMPACT_AT_TOKENS } from "../src/settings";
import { COMPACTION_PORTS, codexPort } from "../src/compactors";
import { isString } from "../src/schema";
import { readStepLines } from "../src/steps";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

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
      yield* fs.writeFileString(
        standIn(),
        asJson({
          events: `${rig.root}/codex-server.events`,
          threads: [{ id: THREAD, cwd: rig.projectDir }],
        }),
      );
    }),
  ),
);

const Started = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Finite, argv: Schema.Array(Schema.String) }),
);
afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      const events = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.readFileString(`${rig.root}/codex-server.events`)),
        Effect.orElseSucceed(() => ""),
      );
      for (const line of Str.split(events, "\n")) {
        const one = Schema.decodeOption(Started)(line);
        if (Option.isSome(one)) {
          yield* Effect.ignore(Effect.try(() => process.kill(one.value.pid, "SIGKILL")));
        }
      }
      yield* rig.close();
    }),
  ),
);

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
  runLive(fastForward(effect));

const until = <A, E, R>(read: () => Effect.Effect<A, E, R>, wanted: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; ; tries++) {
      const value = yield* read();
      if (wanted(value)) {
        return value;
      }
      if (tries === 3000) {
        return yield* Effect.die(new Error(`never got there: ${Bun.inspect(value)}`));
      }
      yield* TestClock.withLive(Effect.sleep("20 millis"));
    }
  });

const remindersSpent = (runId: string) =>
  until(
    () =>
      hostRecords(
        dir(),
        RunRecords.use((records) => records.control(PARK_CAUSE, runId)),
      ).pipe(Effect.orElseSucceed(() => null)),
    (cause) => cause === "output-absent",
  );

const THREAD = "019a0000-0000-7000-8000-00000000c0de";
const standIn = () => `${rig.root}/codex-server.json`;
const env = () => rig.pluginEnv({ HC_SOCKET: `${rig.root}/hc.sock` });
const dir = () => env().stateDir;

const hostOf: () => AgentHost = () => ({
  dir: dir(),
  env: env(),
  herdr: new Herdr(env()),
  harness: "claude",
  model: "opus",
  permissions: "auto",
  compactAtTokens: 0,
  pollMs: 20,
  collectMs: 60_000,
  help: () => Effect.succeed("  --autocompact <auto|tokens>"),
  version: () => Effect.succeed("2.1.309 (Claude Code)"),
  self: [process.execPath, `${import.meta.dir}/../src/main.ts`],
  ports: {
    codex: {
      ...codexPort(`bun ${import.meta.dir}/support/codex-server.ts ${standIn()}`),
      gate: Effect.void,
    },
    opencode: {
      ...COMPACTION_PORTS.opencode!,
      gate: Effect.void,
      install: (ctx) =>
        COMPACTION_PORTS.opencode!.install({ ...ctx, session: ctx.session ?? "ses_notes" }),
    },
  },
});

const hosted = <A, E>(
  run: Effect.Effect<
    A,
    E,
    | Registry
    | Store
    | HostServices
    | MessageStorage.MessageStorage
    | SqlClient.SqlClient
    | PlatformServices
  >,
  host: AgentHost = hostOf(),
) =>
  run.pipe(
    Effect.provide(
      registryLayer(dir(), {
        placing: { herdr: new Herdr(env()), env: env() },
        userDir: rig.userDir,
      }).pipe(
        Layer.provideMerge(agentsLayer(host)),
        Layer.provideMerge(
          foundationLayer({
            dir: dir(),
            userDir: rig.userDir,
            placing: { herdr: new Herdr(env()), env: env() },
          }),
        ),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const started = (harnesses: string, request: string, asks?: string) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const generation: Generation = yield* registry.load(`${fixtures}/relaunched.workflow.ts`);
    const run = yield* registry.start({
      generation,
      request,
      project: rig.projectDir,
      input: {},
      text: asks === undefined ? { harnesses } : { harnesses, asks },
      task: null,
    });
    return run.runId;
  });

const finished = (runId: string) =>
  Effect.flatMap(Registry, (registry) =>
    until(
      () => registry.view(runId),
      (view) => view?.status.status === "complete" || view?.status.status === "failed",
    ),
  );

const coreCalls = (calls: ReadonlyArray<Call>) =>
  Arr.filter(calls, (call) => call.transport === "core");

const idleAfterItsStep = (agent: string, given: "sent" | "at launch" = "sent") =>
  until(
    () => Effect.map(rig.calls(), coreCalls),
    (calls) => {
      const sent = Arr.findFirstIndex(calls, (call) =>
        given === "sent"
          ? call.cmd === "terminal.send" && call.params?.terminal === agent
          : call.cmd === "terminal.run" && call.params?.name === agent,
      ).pipe(Option.getOrElse(() => Infinity));
      return Arr.some(
        calls,
        (call, at) =>
          at > sent &&
          call.cmd === "reported" &&
          call.params?.terminal === agent &&
          call.params?.state === "idle",
      );
    },
  );

const recordedSession = (runId: string, operation: string) =>
  until(
    () =>
      launchesAt(dir(), runId).pipe(
        Effect.map((launches) =>
          Option.flatMapNullishOr(
            Arr.findFirst(launches, (one) => one.operation === operation),
            (one) => one.agentSession,
          ),
        ),
      ),
    Option.isSome,
  ).pipe(Effect.map(Option.getOrThrow));

const Launch = Schema.Struct({
  name: Schema.String,
  cwd: Schema.String,
  argv: Schema.Array(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const launchesSince = (calls: ReadonlyArray<Call>, from: number) =>
  Effect.forEach(
    Arr.filter(coreCalls(calls).slice(from), (call) => call.cmd === "terminal.run"),
    (call) => Schema.decodeUnknownEffect(Launch)(call.params),
  ).pipe(Effect.orDie);

const sendsSince = (calls: ReadonlyArray<Call>, from: number, cmd = "terminal.send") =>
  Arr.map(
    Arr.filter(coreCalls(calls).slice(from), (call) => call.cmd === cmd),
    (call) => ({
      terminal: call.params?.terminal,
      text: isString(call.params?.text) ? call.params.text : "",
    }),
  );

const after = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1];

const claudeWrote = (session: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.andThen(
      fs.makeDirectory(`${rig.root}/.claude/projects/-elsewhere`, { recursive: true }),
      fs.writeFileString(`${rig.root}/.claude/projects/-elsewhere/${session}.jsonl`, "{}\n"),
    ),
  ).pipe(Effect.orDie);

test("a dead owned server on core resumes its conversation once despite competing recovery, and later stop reaches its replacement", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* rig.startCore();
      yield* rig.queueOutputs([null, null, null, null, null, null]);
      let agents: typeof Agents.Service | undefined;
      let recovering: string | null = null;
      const competitions: Array<Fiber.Fiber<void>> = [];
      class CompetingRecovery extends Herdr {
        override terminalKill(address: string) {
          return super.terminalKill(address).pipe(
            Effect.tap(() => {
              if (agents === undefined || recovering === null) {
                return Effect.void;
              }
              // WARNING: Detached: recovery interrupts the fiber closing the pane, and a child would end with it.
              return Effect.forkDetach(agents.resumeLost(recovering, runningNow)).pipe(
                Effect.tap((fiber) => Effect.sync(() => competitions.push(fiber))),
                Effect.asVoid,
              );
            }),
          );
        }
      }
      const result = yield* hosted(
        Effect.gen(function* () {
          agents = yield* Agents;
          const runId = yield* started("codex", "dead-owned-core");
          const agent = agentName(runId, "codex", null, 1);
          const session = yield* recordedSession(runId, "codex");
          const old = (yield* readLaunches(runId))[0]!;
          const control = (yield* readControl(dir(), agent))!;
          const before = coreCalls(yield* rig.calls()).length;
          recovering = runId;
          process.kill(control.pid!, "SIGKILL");
          yield* until(() => processAbsent(control.pid!), Boolean);
          const again = yield* until(
            () => Effect.flatMap(rig.calls(), (calls) => launchesSince(calls, before)),
            (launches) => launches.length > 0,
          );
          yield* Fiber.joinAll(competitions);
          yield* until(
            () => deliveredTo(dir(), runId),
            (receipts) => Arr.filter(receipts, (one) => one.cause.kind === "step").length === 2,
          );
          const now = (yield* readLaunches(runId))[0]!;
          expect(now.terminalId).not.toBe(old.terminalId);
          expect(again).toHaveLength(1);
          expect(again[0]!.argv.slice(0, 3)).toEqual(["codex", "resume", session.value]);
          expect(again[0]!.cwd).toBe(rig.projectDir);
          yield* fs.writeFileString(now.output, '{"verdict":"recovered"}');
          expect((yield* finished(runId))?.status.status).toBe("complete");
          recovering = null;
          const replacement = (yield* readControl(dir(), agent))!;
          const halt = yield* agents.halt(runId);
          expect(halt).toEqual({ stopped: [agent], left: [] });
          expect(yield* processAbsent(replacement.pid!)).toBe(true);
          expect(yield* launchesSince(yield* rig.calls(), before)).toHaveLength(1);
          return now;
        }),
        { ...hostOf(), herdr: new CompetingRecovery(env()) },
      );
      expect(result.agentSession).toEqual({ kind: "codex", value: THREAD });
    }),
  ));

test.each([
  ["unknown", ""],
  ["reserved", ""],
  ["submitted", ""],
  ["unknown", '{"verdict":'],
  ["reserved", '{"verdict":'],
  ["submitted", '{"verdict":'],
] as const)(
  "core recovery preserves a later-round %s repair receipt with Output %p",
  (state, output) =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const core = yield* rig.startCore();
        yield* rig.queueOutputs([null]);
        yield* hosted(
          Effect.gen(function* () {
            const runId = yield* started("pi", "round-two-repair");
            const agent = agentName(runId, "pi", null, 1);
            yield* idleAfterItsStep(agent);
            const receipt = Option.getOrThrow(
              Arr.findFirst(yield* deliveredTo(dir(), runId), (one) => one.cause.kind === "step"),
            );
            const note = state === "submitted" ? "unobserved" : "repair outcome was lost";
            yield* appendLine({
              ...receipt,
              id: "repair-round-two",
              request_id: "repair-round-two",
              cause: { kind: "repair", ref: `${receipt.cause.ref}.2` },
              causal_key: `${runId}:repair:${receipt.cause.ref}.2:0`,
              state,
              note,
            }).pipe(Effect.provide(recordsAt(dir())));
            const before = coreCalls(yield* rig.calls()).length;
            yield* fs.writeFileString(`${dir()}/agents/${runId}/pi.json`, output);
            yield* core.lose;
            yield* (yield* Agents).resumeLost(runId, runningNow);
            expect(yield* launchesSince(yield* rig.calls(), before)).toHaveLength(0);
            expect(
              Arr.filter(
                sendsSince(yield* rig.calls(), before),
                (send) =>
                  pipe(send.text, Str.includes("Your task for this step")) ||
                  pipe(send.text, Str.includes("Carry on with your step")),
              ),
            ).toHaveLength(0);
            expect(yield* fs.readFileString(`${dir()}/agents/${runId}/agents.log`)).toContain(
              "--reconcile repair-round-two --as sent|not-sent",
            );
            expect(
              Arr.filter(yield* deliveredTo(dir(), runId), (one) => one.id === "repair-round-two"),
            ).toMatchObject([
              state === "reserved"
                ? { state: expect.stringMatching(/^(reserved|unknown)$/) }
                : { state, note },
            ]);
          }),
        );
      }),
    ),
);

test("core recovery of a reused agent checks the receipts of its latest Step", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([{ verdict: "first" }, null]);
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const { runId } = yield* registry.start({
            generation: yield* registry.load(`${fixtures}/reuses.workflow.ts`),
            request: "reused-repair",
            project: rig.projectDir,
            input: {},
            text: { work: "it" },
            task: null,
          });
          const agent = agentName(runId, "build", null, 1);
          const second = yield* until(
            () => deliveredTo(dir(), runId).pipe(Effect.orElseSucceed(() => [])),
            (receipts) => Arr.some(receipts, (one) => one.cause.ref === "second-step"),
          ).pipe(
            Effect.map((receipts) =>
              Option.getOrThrow(Arr.findFirst(receipts, (one) => one.cause.ref === "second-step")),
            ),
          );
          yield* idleAfterItsStep(agent);
          yield* appendLine({
            ...second,
            id: "second-step-repair",
            request_id: "second-step-repair",
            cause: { kind: "repair", ref: "second-step.2" },
            causal_key: `${runId}:repair:second-step.2:0`,
            state: "unknown",
            note: "repair outcome was lost",
          }).pipe(Effect.provide(recordsAt(dir())));
          const before = coreCalls(yield* rig.calls()).length;
          yield* core.lose;
          yield* (yield* Agents).resumeLost(runId, runningNow);
          expect(yield* launchesSince(yield* rig.calls(), before)).toHaveLength(0);
          expect(
            yield* FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.readFileString(`${dir()}/agents/${runId}/agents.log`)),
            ),
          ).toContain("--reconcile second-step-repair --as sent|not-sent");
        }),
      );
    }),
  ));

test("a core holder loss mid-Run starts each agent of the Run again in its own session, tells the one whose work is out to carry on, and the Run completes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([
        { verdict: "reviewed" },
        { verdict: "planned" },
        { verdict: "noted" },
        null,
        null,
        null,
        { verdict: "fixed" },
      ]);
      const result = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude,codex,pi,opencode", "r1");
          const named = (operation: string) => agentName(runId, operation, null, 1);
          yield* until(
            () => fs.exists(`${dir()}/agents/${runId}/opencode.status.js`),
            (there) => there,
          );
          yield* fs.writeFileString(`${dir()}/agents/${runId}/opencode.session`, "ses_notes");
          yield* idleAfterItsStep(named("opencode"), "at launch");
          yield* remindersSpent(runId);
          const sessions = {
            claude: yield* recordedSession(runId, "claude"),
            codex: yield* recordedSession(runId, "codex"),
            opencode: yield* recordedSession(runId, "opencode"),
            pi: yield* recordedSession(runId, "pi"),
          };
          yield* claudeWrote(sessions.claude.value);
          const before = coreCalls(yield* rig.calls()).length;

          yield* core.lose;
          const view = yield* finished(runId);
          return { runId, named, sessions, before, view };
        }),
        { ...hostOf(), compactAtTokens: COMPACT_AT_TOKENS },
      );
      const { runId, named, sessions, before, view } = result;
      expect(view?.status.status).toBe("complete");
      expect(sessions.claude.kind).toBe("claude");
      expect(sessions.codex).toEqual({ kind: "codex", value: THREAD });
      expect(sessions.opencode).toEqual({ kind: "opencode", value: "ses_notes" });
      expect(sessions.pi.kind).toBe("pi");

      const calls = yield* rig.calls();
      const again = yield* launchesSince(calls, before);
      expect(Arr.map(again, (launch) => launch.name).sort()).toEqual(
        Arr.map(["claude", "codex", "opencode", "pi"], named).sort(),
      );
      const of = (operation: string) =>
        Option.getOrThrow(Arr.findFirst(again, (launch) => launch.name === named(operation)));
      for (const operation of ["claude", "codex", "opencode", "pi"]) {
        expect(of(operation).cwd).toBe(rig.projectDir);
      }
      expect(after(of("claude").argv, "--resume")).toBe(sessions.claude.value);
      expect(of("claude").argv).not.toContain("--session-id");
      expect(of("claude").argv.slice(0, 4)).toEqual([
        "/usr/bin/env",
        "-u",
        "CLAUDE_CONFIG_DIR",
        "claude",
      ]);
      expect(of("claude").env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(of("claude").env?.HOME).toBe(rig.root);
      expect(of("codex").argv.slice(0, 3)).toEqual(["codex", "resume", THREAD]);
      // WARNING: Codex refuses permission overrides on a remote resume; the thread keeps its own.
      expect(of("codex").argv).not.toContain("--approve-for-me");
      expect(after(of("opencode").argv, "--session")).toBe("ses_notes");
      expect(of("opencode").argv).not.toContain("--prompt");
      expect(after(of("pi").argv, "--session-id")).toBe(sessions.pi.value);

      // WARNING: OpenCode takes no keys until its TUI is drawn, so its server is prompted instead.
      expect(sendsSince(calls, before)).toEqual([]);
      const posted = sendsSince(calls, before, "prompt_async");
      expect(Arr.map(posted, (send) => send.terminal)).toEqual([named("opencode")]);
      expect(posted[0]?.text).toContain("Carry on with your step from where you were");
      expect(posted[0]?.text).toContain(`agents/${runId}/opencode.prompt.md`);
      const ledger = yield* deliveredTo(dir(), runId);
      const carried = Arr.filter(
        ledger,
        (delivery) =>
          delivery.agent === named("opencode") &&
          (posted[0]?.text ?? "").includes(`collie-delivery:${delivery.id}`),
      );
      expect(Arr.map(carried, (delivery) => [delivery.cause.kind, delivery.state])).toEqual([
        ["step", "submitted"],
      ]);
    }),
  ));

test("a host started after core lost a running Run's agents starts each again in its own session, and none of a finished Run's", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([
        { verdict: "reviewed" },
        null,
        null,
        null,
        { verdict: "done" },
        { verdict: "fixed" },
      ]);
      const { running, done, named } = yield* hosted(
        Effect.gen(function* () {
          const running = yield* started("claude,pi", "r1");
          const named = (runId: string, operation: string) => agentName(runId, operation, null, 1);
          yield* idleAfterItsStep(named(running, "pi"));
          yield* remindersSpent(running);
          const done = yield* started("claude", "r2");
          yield* finished(done);
          return { running, done, named };
        }),
      );
      const sessions = {
        claude: yield* recordedSession(running, "claude"),
        pi: yield* recordedSession(running, "pi"),
      };
      yield* claudeWrote(sessions.claude.value);
      yield* core.lose;
      const before = coreCalls(yield* rig.calls()).length;

      const view = yield* hosted(finished(running));
      expect(view?.status.status).toBe("complete");
      const calls = yield* rig.calls();
      const again = yield* launchesSince(calls, before);
      expect(Arr.map(again, (launch) => launch.name).sort()).toEqual(
        [named(running, "claude"), named(running, "pi")].sort(),
      );
      expect(Arr.some(again, (launch) => launch.name === named(done, "claude"))).toBe(false);
      const of = (operation: string) =>
        Option.getOrThrow(
          Arr.findFirst(again, (launch) => launch.name === named(running, operation)),
        );
      expect(of("claude").cwd).toBe(rig.projectDir);
      expect(after(of("claude").argv, "--resume")).toBe(sessions.claude.value);
      expect(after(of("pi").argv, "--session-id")).toBe(sessions.pi.value);
      expect(Arr.map(sendsSince(calls, before), (send) => send.terminal)).toEqual([
        named(running, "pi"),
      ]);
    }),
  ));

test("an OpenCode agent started again that never reports idle is not told to carry on, and its Run says so", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null]);
      const { runId, agent } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("opencode", "r1");
          const agent = agentName(runId, "opencode", null, 1);
          yield* until(
            () => fs.exists(`${dir()}/agents/${runId}/opencode.status.js`),
            (there) => there,
          );
          yield* fs.writeFileString(`${dir()}/agents/${runId}/opencode.session`, "ses_notes");
          yield* idleAfterItsStep(agent, "at launch");
          yield* recordedSession(runId, "opencode");
          return { runId, agent };
        }),
      );
      core.startBlocked();
      yield* core.lose;
      const before = coreCalls(yield* rig.calls()).length;

      const runLog = `${dir()}/agents/${runId}/agents.log`;
      const logged = yield* hosted(
        until(
          () => fs.readFileString(runLog).pipe(Effect.orElseSucceed(() => "")),
          Str.includes(`${agent}: not resumed`),
        ),
        { ...hostOf(), readyMs: 200 },
      );
      expect(logged).toContain("OpenCode reported no idle");
      const calls = yield* rig.calls();
      expect(Arr.map(yield* launchesSince(calls, before), (launch) => launch.name)).toEqual([
        agent,
      ]);
      expect(sendsSince(calls, before)).toEqual([]);
    }),
  ));

test("an OpenCode agent started again with compaction off is told to carry on through core once it reports idle, and the Run completes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null, null, null, { verdict: "fixed" }]);
      const { runId, agent, before } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("opencode", "r1");
          const agent = agentName(runId, "opencode", null, 1);
          yield* until(
            () => fs.exists(`${dir()}/agents/${runId}/opencode.status.js`),
            (there) => there,
          );
          yield* fs.writeFileString(`${dir()}/agents/${runId}/opencode.session`, "ses_notes");
          yield* idleAfterItsStep(agent, "at launch");
          yield* remindersSpent(runId);
          yield* until(
            () => readLaunches(runId),
            (launches) => Arr.some(launches, (one) => one.agentSession !== undefined),
          );
          return { runId, agent, before: coreCalls(yield* rig.calls()).length };
        }),
      );
      yield* core.lose;
      const view = yield* hosted(finished(runId));
      expect(view?.status.status).toBe("complete");
      const sent = sendsSince(yield* rig.calls(), before);
      expect(Arr.map(sent, (send) => send.terminal)).toEqual([agent]);
      expect(sent[0]?.text).toContain("Carry on with your step from where you were");
    }),
  ));

const runningNow: RunNow = {
  running: Effect.succeed(true),
  authority: Effect.succeed({ created: null, roaming: false, started: null }),
  questions: { ask: () => Effect.void, asked: Effect.succeed([]), close: () => Effect.void },
  park: () => Effect.void,
};

for (const [hasSession, sessionOnlyAnchor, outcome] of [
  [true, false, "resumes only the latest session"],
  [false, false, "never borrows an earlier generation's session"],
  [true, true, "follows later work from a session-only anchor"],
] as const) {
  test(`core recovery of collided legacy generations ${outcome}`, () =>
    runEffect(
      Effect.gen(function* () {
        const core = yield* rig.startCore();
        yield* rig.queueOutputs([null, null, null, null]);
        yield* Effect.gen(function* () {
          const agents = yield* Agents;
          const runId = "r-collided-generations";
          const ask = {
            runId,
            operation: "review",
            agent: "review",
            role: "reviewer",
            workflow: "agent-work",
            harness: "claude",
            model: "opus",
            effort: null,
            permissions: "auto",
            task: null,
            cwd: rig.projectDir,
            prompt: "Review this work.",
            output: `${launchDir(dir(), runId)}/review.json`,
            skill: null,
          };
          const earlier = yield* agents.launch(ask);
          yield* core.lose;
          const latest = yield* agents.launch({ ...ask, sequence: 2 });
          const reused = yield* agents.launch({
            ...ask,
            sequence: 2,
            operation: "review-followup",
            output: `${launchDir(dir(), runId)}/review-followup.json`,
          });
          expect(earlier.terminalId).not.toBe(latest.terminalId);
          expect(earlier.agentSession?.kind).toBe("claude");
          expect(latest.agentSession?.kind).toBe("claude");
          expect(earlier.agentSession?.value).not.toBe(latest.agentSession?.value);
          expect(reused.reused).toBe(true);
          expect(reused.terminalId).toBe(latest.terminalId);

          // WARNING: Older naming truncated the generation suffix; keep these persisted names literal.
          const collided = "w01-public-text-is-chec-5hhdvh-r";
          const historical = { ...earlier, agent: collided };
          yield* recordLaunch(historical);
          for (const one of [latest, reused]) {
            const recorded = sessionOnlyAnchor
              ? one === latest
                ? Struct.omit(one, ["terminalId"])
                : {
                    ...one,
                    agentSession: Option.getOrThrow(Option.fromNullishOr(latest.agentSession)),
                  }
              : one;
            yield* recordLaunch({
              ...(hasSession ? recorded : Struct.omit(recorded, ["agentSession"])),
              agent: collided,
            });
          }
          const runRecords = yield* RunRecords;
          if (sessionOnlyAnchor) {
            yield* runRecords.setControl(
              RELAUNCH,
              runId,
              asJson({ ...Struct.omit(ask, ["prompt"]), sequence: 2 }),
              latest.agent,
            );
          }
          const moved = yield* runRecords.control(RELAUNCH, runId, latest.agent);
          expect(moved).not.toBeNull();
          yield* runRecords.setControl(RELAUNCH, runId, null, latest.agent);
          yield* runRecords.setControl(RELAUNCH, runId, moved, collided);
          yield* runRecords.setControl(RELAUNCH, runId, null, earlier.agent);
          yield* claudeWrote(latest.agentSession?.value ?? "");
          yield* core.lose;
          const before = coreCalls(yield* rig.calls()).length;

          yield* agents.resumeLost(runId, runningNow);
          const resumed = yield* launchesSince(yield* rig.calls(), before);
          expect(Arr.map(resumed, (one) => one.name)).toEqual([collided]);
          expect(after(resumed[0]!.argv, "--resume")).not.toBe(earlier.agentSession?.value);
          if (hasSession) {
            expect(after(resumed[0]!.argv, "--resume")).toBe(latest.agentSession?.value);
          } else {
            expect(resumed[0]!.argv).not.toContain("--resume");
            expect(resumed[0]!.argv).toContain("--session-id");
          }
          if (sessionOnlyAnchor) {
            const sent = sendsSince(yield* rig.calls(), before);
            expect(sent).toHaveLength(1);
            expect(sent[0]!.text).toContain("review-followup.r2.prompt.md");
            expect(sent[0]!.text).not.toContain("/review.r2.prompt.md");
          }
          const records = yield* readLaunches(runId);
          expect(Arr.findFirst(records, (one) => (one.sequence ?? 1) === 1)).toEqual(
            Option.some(historical),
          );
          const current = Arr.filter(records, (one) => one.sequence === 2);
          expect(current).toHaveLength(2);
          expect(current[0]!.terminalId).not.toBe(latest.terminalId);
          expect(current[1]!.terminalId).toBe(current[0]!.terminalId);
          yield* agents.resumeLost(runId, runningNow);
          expect(yield* launchesSince(yield* rig.calls(), before)).toHaveLength(1);
        }).pipe(
          Effect.provide(
            agentsLayer(hostOf()).pipe(
              Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
            ),
          ),
          Effect.scoped,
        );
      }),
    ));
}

const unwrittenClaude = (session: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(`${rig.root}/host-claude/projects/-p/${session}.jsonl`, {
        recursive: true,
      });
      yield* fs.writeFileString(`${rig.root}/host-claude/projects/.DS_Store`, "");
      yield* claudeWrote(session);
    }),
  ).pipe(Effect.orDie);

const hostClaude = () => ({
  ...hostOf(),
  env: rig.pluginEnv({
    HC_SOCKET: `${rig.root}/hc.sock`,
    CLAUDE_CONFIG_DIR: `${rig.root}/host-claude`,
  }),
});

const agentsLog = (runId: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${dir()}/agents/${runId}/agents.log`)),
    Effect.orElseSucceed(() => ""),
  );

const freshLine = (session: string) =>
  new RegExp(`in core terminal \\S+, [^\\n]*Claude had no conversation to resume under ${session}`);

test("a Claude agent core lost before Claude wrote its conversation starts again under its session id, is given its step afresh, and its Run completes", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null, null, null, { verdict: "fixed" }]);
      const { runId, session, before, view } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude", "r1");
          yield* remindersSpent(runId);
          const session = (yield* recordedSession(runId, "claude")).value;
          yield* unwrittenClaude(session);
          const before = coreCalls(yield* rig.calls()).length;
          yield* core.lose;
          return { runId, session, before, view: yield* finished(runId) };
        }),
        hostClaude(),
      );
      expect(view?.status.status).toBe("complete");
      const calls = yield* rig.calls();
      const again = yield* launchesSince(calls, before);
      expect(again).toHaveLength(1);
      expect(again[0]!.argv).not.toContain("--resume");
      expect(after(again[0]!.argv, "--session-id")).toBe(session);
      expect(again[0]!.env?.CLAUDE_CONFIG_DIR).toBe(`${rig.root}/host-claude`);
      expect(again[0]!.argv[0]).toBe("claude");
      const sent = sendsSince(calls, before);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toContain("claude.prompt.md");
      expect(sent[0]!.text).not.toContain("You were restarted");
      expect(yield* agentsLog(runId)).toMatch(freshLine(session));
    }),
  ));

test("a Claude agent its Step starts again before Claude wrote its conversation starts under its session id, and its Run completes", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.startCore();
      yield* rig.queueOutputs([null, null, null, { verdict: "fixed" }]);
      const { runId, session, before, view } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude", "r1");
          yield* remindersSpent(runId);
          const session = (yield* recordedSession(runId, "claude")).value;
          yield* unwrittenClaude(session);
          const agent = agentName(runId, "claude", null, 1);
          const launched = Option.getOrThrow(
            Arr.findLast(yield* readLaunches(runId), (one) => one.agent === agent),
          );
          const before = coreCalls(yield* rig.calls()).length;
          const ended = yield* endAgent(
            { herdr: new Herdr(env()), stateDir: dir(), ports: {}, log: () => Effect.void },
            launched,
            "it ran out",
            "close",
          );
          expect(ended).toEqual({ _tag: "Closed", ended: true });
          return { runId, session, before, view: yield* finished(runId) };
        }),
        hostClaude(),
      );
      expect(view?.status.status).toBe("complete");
      const log = yield* agentsLog(runId);
      expect(log).toContain("gone before claude was written; starting it again");
      const again = yield* launchesSince(yield* rig.calls(), before);
      expect(again).toHaveLength(1);
      expect(again[0]!.argv).not.toContain("--resume");
      expect(after(again[0]!.argv, "--session-id")).toBe(session);
      expect(again[0]!.env?.CLAUDE_CONFIG_DIR).toBe(`${rig.root}/host-claude`);
      expect(again[0]!.argv[0]).toBe("claude");
      expect(log).toMatch(freshLine(session));
    }),
  ));

test.each([
  [
    "a relative CLAUDE_CONFIG_DIR its role sets, read from where Claude starts",
    "relative",
    "--resume",
  ],
  ["a CLAUDE_CONFIG_DIR its role holds in an environment file", "file", "--resume"],
  ["a HOME its role sets and no CLAUDE_CONFIG_DIR", "home", "--resume"],
  [
    "a HOME its role holds in an environment file, with no conversation there",
    "home-file",
    "--session-id",
  ],
  [
    "an empty HOME its role holds in an environment file, with its conversation in the login home",
    "home-empty",
    "--resume",
  ],
])("a Claude agent core lost with %s is started by what Claude keeps there", (_, form, flag) =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const held = `${rig.root}/claude-dir.env`;
      yield* fs.writeFileString(
        held,
        form === "home-empty"
          ? ""
          : form === "home-file"
            ? `${rig.root}/role-home\n`
            : `${rig.root}/no-claude\n`,
      );
      yield* fs.chmod(held, 0o600);
      yield* fs.writeFileString(
        `${rig.userDir}/config.json`,
        asJson({
          compact_at_tokens: 0,
          trust: "never",
          agent_profile: asJson({
            "*": {
              env:
                form === "home"
                  ? { HOME: `${rig.root}/role-home` }
                  : form === "home-file" || form === "home-empty"
                    ? { HOME: { file: held } }
                    : { CLAUDE_CONFIG_DIR: form === "relative" ? ".claude-local" : { file: held } },
            },
          }),
        }),
      );
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null, null, null, { verdict: "fixed" }]);
      const { session, before, view } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude", "r1");
          yield* remindersSpent(runId);
          const session = (yield* recordedSession(runId, "claude")).value;
          if (form === "relative" || form === "home") {
            const [first] = yield* launchesSince(yield* rig.calls(), 0);
            const project =
              form === "relative"
                ? `${first!.cwd}/.claude-local/projects/-p`
                : `${rig.root}/role-home/.claude/projects/-p`;
            yield* fs.makeDirectory(project, { recursive: true });
            yield* fs.writeFileString(`${project}/${session}.jsonl`, "{}\n");
          }
          if (form === "home-empty") {
            yield* claudeWrote(session);
          }
          const before = coreCalls(yield* rig.calls()).length;
          yield* core.lose;
          return { session, before, view: yield* finished(runId) };
        }),
      );
      expect(view?.status.status).toBe("complete");
      const again = yield* launchesSince(yield* rig.calls(), before);
      expect(again).toHaveLength(1);
      expect(after(again[0]!.argv, flag)).toBe(session);
    }),
  ),
);

test("a harness other than Claude keeps the blank HOME its role sets", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${rig.userDir}/config.json`,
        asJson({
          compact_at_tokens: 0,
          trust: "never",
          agent_profile: asJson({ "*": { env: { HOME: "" } } }),
        }),
      );
      yield* rig.startCore();
      yield* rig.queueOutputs([{ verdict: "fixed" }]);
      yield* hosted(Effect.flatMap(started("pi", "r1"), finished));
      const [first] = yield* launchesSince(yield* rig.calls(), 0);
      expect(first?.env?.HOME).toBe("");
    }),
  ));

test("quota incident publication waits for an admitted core recovery", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null, null]);
      const runId = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude", "r1");
          yield* idleAfterItsStep(agentName(runId, "claude", null, 1));
          yield* recordedSession(runId, "claude");
          return runId;
        }),
      );
      const launching = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      class HeldLaunch extends Herdr {
        override agentLaunch(opts: Parameters<Herdr["agentLaunch"]>[0]) {
          return Deferred.succeed(launching, undefined).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.andThen(super.agentLaunch(opts)),
          );
        }
      }
      const wait = `${launchDir(dir(), runId)}/claude.usage-wait`;
      let writing = false;
      const observedFs: FileSystem.FileSystem = {
        ...fs,
        writeFileString: (path, data, options) =>
          Effect.sync(() => {
            if (Str.startsWith(wait)(path)) {
              writing = true;
            }
          }).pipe(Effect.andThen(fs.writeFileString(path, data, options))),
      };
      yield* core.lose;
      const before = coreCalls(yield* rig.calls()).length;
      yield* Effect.gen(function* () {
        const agents = yield* Agents;
        const launched = Option.getOrThrow(
          Arr.findLast(yield* readLaunches(runId), (one) => one.harness === "claude"),
        );
        const recovery = yield* Effect.forkChild(agents.resumeLost(runId, runningNow));
        yield* Deferred.await(launching);
        const publishing = yield* Effect.forkChild(
          agents.usageWaiting(launched, {
            _tag: "RanOut",
            why: "session limit reached during recovery",
            transcript: null,
            resetsAt: null,
          }),
          { startImmediately: true },
        );
        const wroteBeforeRelease = writing;
        yield* Deferred.succeed(proceed, undefined);
        expect(wroteBeforeRelease).toBe(false);
        yield* Fiber.join(recovery);
        yield* Fiber.join(publishing);
        expect(writing).toBe(true);
        expect(yield* fs.exists(wait)).toBe(true);

        yield* core.lose;
        yield* agents.resumeLost(runId, runningNow);
        expect(
          Arr.map(yield* launchesSince(yield* rig.calls(), before), (launch) => launch.name),
        ).toEqual([agentName(runId, "claude", null, 1)]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(proceed, undefined)),
        Effect.provide(
          agentsLayer({ ...hostOf(), herdr: new HeldLaunch(env()) }).pipe(
            Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, observedFs),
        Effect.scoped,
      );
    }),
  ));

test("one Run's core recovery does not hold up another Run's revive", () =>
  runEffect(
    Effect.gen(function* () {
      const listing = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      class HeldList extends Herdr {
        override agentList() {
          return Deferred.succeed(listing, undefined).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.andThen(super.agentList()),
          );
        }
      }
      const other = agentName("run-b", "work", null, 1);
      for (const [runId, agent] of [
        ["run-a", agentName("run-a", "work", null, 1)],
        ["run-b", other],
      ] as const) {
        yield* hostRunRecords(dir).setControl(RELAUNCH, runId, "{}", agent);
      }
      yield* Effect.gen(function* () {
        const agents = yield* Agents;
        const recovery = yield* Effect.forkChild(agents.resumeLost("run-a", runningNow));
        yield* Deferred.await(listing);
        const revived = yield* TestClock.withLive(
          agents
            .revive({
              runId: "run-b",
              operation: "work",
              role: "implementer",
              agent: null,
              workflow: "w",
              task: null,
              cwd: rig.projectDir,
              prompt: "",
              output: `${launchDir(dir(), "run-b")}/work.json`,
              skill: null,
              harness: null,
              model: null,
              effort: null,
              permissions: null,
            })
            .pipe(Effect.timeoutOption("10 seconds")),
        );
        expect(revived).toEqual(Option.some(false));
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(recovery);
      }).pipe(
        Effect.ensuring(Deferred.succeed(proceed, undefined)),
        Effect.provide(
          agentsLayer({ ...hostOf(), herdr: new HeldList(env()) }).pipe(
            Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
          ),
        ),
        Effect.scoped,
      );
    }),
  ));

test("core recovery resumes each agent only after its own quota wait clears", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([{ verdict: "reviewed" }, null, null]);
      const runId = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude,codex", "r1");
          yield* idleAfterItsStep(agentName(runId, "codex", null, 1));
          yield* recordedSession(runId, "codex");
          return runId;
        }),
      );
      // WARNING: The prior host has stopped; call the recovery boundary without another engine concurrently resuming the workflow.
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const agents = yield* Agents;
        const launches = yield* readLaunches(runId);
        const claude = Option.getOrThrow(Arr.findLast(launches, (one) => one.harness === "claude"));
        const codex = Option.getOrThrow(Arr.findLast(launches, (one) => one.harness === "codex"));
        const claudeWait = `${launchDir(dir(), runId)}/${stemOf(claude)}.usage-wait`;
        const codexWait = `${launchDir(dir(), runId)}/${stemOf(codex)}.usage-wait`;
        yield* agents.usageWaiting(claude, {
          _tag: "RanOut",
          why: "Claude session full",
          transcript: null,
          resetsAt: null,
        });
        yield* agents.usageWaiting(codex, {
          _tag: "RanOut",
          why: "ChatGPT weekly limit reached",
          transcript: null,
          resetsAt: null,
        });
        expect(yield* fs.exists(claudeWait)).toBe(true);
        expect(yield* fs.exists(codexWait)).toBe(true);
        yield* agents.usageWaiting(claude, null);
        yield* core.lose;
        const before = coreCalls(yield* rig.calls()).length;
        yield* agents.resumeLost(runId, runningNow);
        expect(
          Arr.map(yield* launchesSince(yield* rig.calls(), before), (launch) => launch.name),
        ).toEqual([agentName(runId, "claude", null, 1)]);
        yield* agents.resumeLost(runId, runningNow);
        expect(
          Arr.map(yield* launchesSince(yield* rig.calls(), before), (launch) => launch.name),
        ).toEqual([agentName(runId, "claude", null, 1)]);

        yield* agents.usageWaiting(codex, null);
        yield* agents.resumeLost(runId, runningNow);
        const calls = yield* rig.calls();
        expect(Arr.map(yield* launchesSince(calls, before), (launch) => launch.name)).toEqual([
          agentName(runId, "claude", null, 1),
          agentName(runId, "codex", null, 1),
        ]);
        expect(Arr.map(sendsSince(calls, before), (send) => send.terminal)).toEqual([
          agentName(runId, "codex", null, 1),
        ]);
      }).pipe(
        Effect.provide(
          agentsLayer(hostOf()).pipe(
            Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
          ),
        ),
        Effect.scoped,
      );
    }),
  ));

test("a host started over an agent recorded before core neither asks herdr about it nor starts it again", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null]);
      const { runId, agent } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("pi", "r1");
          const agent = agentName(runId, "pi", null, 1);
          yield* idleAfterItsStep(agent);
          return { runId, agent };
        }),
      );
      yield* registerAgent(scopeFor(rig.projectDir), {
        role: "pi",
        agent,
        paneId: "1-9",
        workspaceId: "w1",
        runId,
        workflow: "relaunched",
        at: "2026-09-09T09:00:00Z",
        incarnation: { terminalId: agent, agentSession: null },
      }).pipe(Effect.provide(recordsAt(dir())));
      yield* hostRunRecords(dir).setControl(RELAUNCH, runId, null, agent);
      yield* core.lose;
      const before = coreCalls(yield* rig.calls()).length;

      yield* hosted(
        until(
          () =>
            hostRecords(
              dir(),
              RunRecords.use((records) => records.control(PARK_CAUSE, runId)),
            ).pipe(Effect.orElseSucceed(() => null)),
          (cause) => cause !== null,
        ),
      );
      expect(yield* launchesSince(yield* rig.calls(), before)).toEqual([]);
    }),
  ));

test("a host starts again an agent resumed on core, though its Herdr 1 register row remains", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null]);
      const { runId, agent } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("pi", "r1");
          const agent = agentName(runId, "pi", null, 1);
          yield* idleAfterItsStep(agent);
          return { runId, agent };
        }),
      );
      // WARNING: Herdr 1 kept its row in a register named by its socket and workspace.
      yield* registerAgent(
        { session: `${rig.root}/herdr.sock`, workspaceId: "w1", cwd: rig.projectDir },
        {
          role: "pi",
          agent,
          paneId: "1-9",
          workspaceId: "w1",
          runId,
          workflow: "relaunched",
          at: "2026-09-09T09:00:00Z",
          incarnation: { terminalId: agent, agentSession: null },
        },
      ).pipe(Effect.provide(recordsAt(dir())));
      yield* hostRunRecords(dir).setControl(RELAUNCH, runId, null, agent);
      yield* core.lose;
      const before = coreCalls(yield* rig.calls()).length;

      yield* hosted(
        until(
          () => Effect.flatMap(rig.calls(), (calls) => launchesSince(calls, before)),
          (launches) => Arr.some(launches, (one) => one.name === agent),
        ),
      );
    }),
  ));

test("an agent ended on purpose stays ended when core reports its exit before the end is done", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.startCore();
      yield* rig.queueOutputs([null]);
      const { runId, launched } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("pi", "r1");
          const agent = agentName(runId, "pi", null, 1);
          yield* idleAfterItsStep(agent);
          yield* recordedSession(runId, "pi");
          const launched = Option.getOrThrow(
            Arr.findLast(yield* readLaunches(runId), (one) => one.agent === agent),
          );
          return { runId, launched };
        }),
      );
      const { ended, left } = yield* Effect.gen(function* () {
        const agents = yield* Agents;
        const recoveries: Array<Fiber.Fiber<void>> = [];
        class ExitSeenWhileClosing extends Herdr {
          override terminalKill(address: string) {
            return super.terminalKill(address).pipe(
              Effect.andThen(Effect.forkChild(agents.resumeLost(runId, runningNow))),
              Effect.map((recovery) => {
                recoveries.push(recovery);
              }),
            );
          }
        }
        const herdr = new ExitSeenWhileClosing(env());
        const ended = yield* endAgent(
          { herdr, stateDir: dir(), ports: {}, log: () => Effect.void },
          launched,
          "it ran out",
          "close",
        );
        yield* Fiber.joinAll(recoveries);
        return { ended, left: yield* herdr.agentList() };
      }).pipe(
        Effect.provide(
          agentsLayer(hostOf()).pipe(
            Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
          ),
        ),
        Effect.scoped,
      );
      expect(ended).toEqual({ _tag: "Closed", ended: true });
      expect(left).toEqual([]);
    }),
  ));

test("an agent ended while core's recovery is starting it again stays ended", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([null]);
      const launching = Deferred.makeUnsafe<void>();
      const go = Deferred.makeUnsafe<void>();
      let held = false;
      class HeldLaunch extends Herdr {
        override agentLaunch(opts: Parameters<Herdr["agentLaunch"]>[0]) {
          if (!held) {
            return super.agentLaunch(opts);
          }
          return Deferred.succeed(launching, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.andThen(super.agentLaunch(opts)),
          );
        }
      }
      const { ended, recovered, left } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("pi", "r1");
          const agent = agentName(runId, "pi", null, 1);
          yield* idleAfterItsStep(agent);
          const launched = Option.getOrThrow(
            Arr.findLast(yield* readLaunches(runId), (one) => one.agent === agent),
          );
          held = true;
          yield* core.lose;
          yield* Deferred.await(launching);
          const herdr = new Herdr(env());
          const ending = yield* Effect.forkChild(
            endAgent(
              {
                herdr,
                stateDir: dir(),
                ports: {},
                log: () => Effect.void,
              },
              launched,
              "it ran out",
              "close",
            ),
          );
          yield* TestClock.withLive(Effect.sleep("500 millis"));
          yield* Deferred.succeed(go, undefined);
          const ended = yield* Fiber.join(ending);
          const log = yield* until(
            () =>
              fs
                .readFileString(`${dir()}/agents/${runId}/agents.log`)
                .pipe(Effect.orElseSucceed(() => "")),
            Str.includes("started again on core"),
          );
          // WARNING: the Step still awaits its Output, so its own revive may start the agent anew once it is ended.
          const recovered =
            /core terminal (\S+), permissions [^\n]*\n[^\n]*started again on core/.exec(log)?.[1];
          return { ended, recovered, left: yield* herdr.agentList() };
        }),
        { ...hostOf(), herdr: new HeldLaunch(env()) },
      );
      expect(ended).toEqual({ _tag: "Closed", ended: true });
      expect(recovered).toBeDefined();
      expect(Arr.map(left, (one) => one.terminalId)).not.toContain(recovered);
    }),
  ));

const answered = (runId: string) =>
  Effect.flatMap(Registry, (registry) =>
    until(
      () =>
        registry
          .answer({ runId, decision: "go", value: "yes", request: `${runId}-go` })
          .pipe(Effect.result),
      Result.isSuccess,
    ),
  );

const lostThenExiting = (
  lives: ReadonlyArray<{ readonly ms: number | null; readonly code: number }>,
  after: "pi" | "a decision" | null = null,
) =>
  Effect.gen(function* () {
    const core = yield* rig.startCore();
    yield* rig.queueOutputs(
      after === null
        ? [null]
        : after === "pi"
          ? [{ verdict: "reviewed" }, null]
          : [{ verdict: "reviewed" }],
    );
    const { runId, agent } = yield* hosted(
      Effect.gen(function* () {
        const runId = yield* started(
          after === "pi" ? "claude,pi" : "claude",
          "r1",
          after === "a decision" ? "go" : undefined,
        );
        const agent = agentName(runId, "claude", null, 1);
        yield* idleAfterItsStep(agentName(runId, after === "pi" ? "pi" : "claude", null, 1));
        yield* recordedSession(runId, "claude");
        return { runId, agent };
      }),
    );
    yield* core.lose;
    const before = coreCalls(yield* rig.calls()).length;
    const relaunches = () =>
      Effect.flatMap(rig.calls(), (calls) => launchesSince(calls, before)).pipe(
        Effect.map(Arr.filter((launch) => launch.name === agent)),
      );
    const parked = () =>
      hostRecords(
        dir(),
        RunRecords.use((records) => records.control(PARKED, runId)),
      ).pipe(Effect.orElseSucceed(() => null));
    const exitsAtOnce = (text: string | null) => text !== null && Str.includes("at once")(text);
    const ended: Array<string> = [];
    const outcome = yield* hosted(
      Effect.gen(function* () {
        for (const life of lives) {
          const listed = yield* until(
            () => new Herdr(env()).agentList(),
            (agents) =>
              Arr.some(
                agents,
                (one) => one.name === agent && !ended.includes(one.terminalId ?? ""),
              ),
          );
          const terminal = Arr.findFirst(
            listed,
            (one) => one.name === agent && !ended.includes(one.terminalId ?? ""),
          ).pipe(
            Option.flatMap((one) => Option.fromNullishOr(one.terminalId)),
            Option.getOrThrow,
          );
          ended.push(terminal);
          yield* core.exit(terminal, life.code, life.ms);
        }
        yield* core.remove(ended.at(-1) ?? "");
        const settled = yield* until(
          () => Effect.all({ why: parked(), launches: relaunches() }),
          ({ why, launches }) => exitsAtOnce(why) || launches.length > lives.length,
        );
        if (after === null) {
          return { why: settled.why, launches: settled.launches.length };
        }
        const registry = yield* Registry;
        if (after === "pi") {
          const fs = yield* FileSystem.FileSystem;
          const working = Option.getOrThrow(
            Arr.findLast(yield* readLaunches(runId), (one) => one.operation === "pi"),
          );
          yield* fs.writeFileString(working.output, '{"verdict":"reviewed"}');
        } else {
          const entries = () =>
            hostRecords(dir(), readStepLines(`${dir()}/runs/${runId}`)).pipe(
              Effect.map((lines) => Arr.filter(lines, (line) => line.kind === "entry").length),
              Effect.orElseSucceed(() => 0),
            );
          const entered = yield* entries();
          yield* answered(runId);
          yield* until(entries, (now) => now > entered);
        }
        const afterWorking = yield* until(
          () => registry.view(runId),
          (view) => ["complete", "failed", "suspended"].includes(view?.status.status ?? ""),
        );
        const why = yield* parked();
        const afterResume =
          after === "a decision" && afterWorking?.status.status === "suspended"
            ? yield* registry.resume(runId).pipe(
                Effect.andThen(finished(runId)),
                Effect.map((view) => view?.status.status),
              )
            : null;
        return {
          why,
          launches: settled.launches.length,
          afterWorking: afterWorking?.status.status,
          afterResume,
        };
      }),
    );
    return { agent, exitsAtOnce, ...outcome };
  });

test("an agent that exits at once on each of 3 starts after core lost it is not started again, and its Run parks naming the last terminal's exit", () =>
  runEffect(
    Effect.gen(function* () {
      const { agent, why, launches } = yield* lostThenExiting([
        { ms: 0, code: 11 },
        { ms: 10_000, code: 22 },
        { ms: 0, code: 33 },
      ]);
      expect(launches).toBe(3);
      expect(why).toContain(agent);
      expect(why).toContain("exited at once on each of its last 3 starts");
      expect(why).toContain("exit code 33");
    }),
  ));

test("an agent whose Step is done and that exits at once on each of 3 starts parks its Run while another agent's Step is out", () =>
  runEffect(
    Effect.gen(function* () {
      const { agent, why, launches, afterWorking } = yield* lostThenExiting(
        [
          { ms: 0, code: 11 },
          { ms: 10_000, code: 22 },
          { ms: 0, code: 33 },
        ],
        "pi",
      );
      expect(afterWorking).toBe("suspended");
      expect(launches).toBe(3);
      expect(why).toContain(agent);
      expect(why).toContain("exited at once on each of its last 3 starts");
      expect(why).toContain("exit code 33");
    }),
  ));

test("a start that lives past the quick-exit window resets the count of immediate exits", () =>
  runEffect(
    Effect.gen(function* () {
      const { why, exitsAtOnce, launches } = yield* lostThenExiting([
        { ms: 0, code: 1 },
        { ms: 0, code: 1 },
        { ms: 11_000, code: 1 },
        { ms: 0, code: 1 },
        { ms: 0, code: 1 },
      ]);
      expect(launches).toBe(6);
      expect(exitsAtOnce(why)).toBe(false);
    }),
  ));

test("an end core reports without a lifetime breaks the run of immediate exits", () =>
  runEffect(
    Effect.gen(function* () {
      const { why, exitsAtOnce, launches } = yield* lostThenExiting([
        { ms: 0, code: 1 },
        { ms: 0, code: 1 },
        { ms: null, code: 1 },
        { ms: 0, code: 1 },
      ]);
      expect(launches).toBe(5);
      expect(exitsAtOnce(why)).toBe(false);
    }),
  ));

test("a Run waiting on a decision when its agent exits at once on each of 3 starts stays parked once answered", () =>
  runEffect(
    Effect.gen(function* () {
      const { agent, why, launches, afterWorking, afterResume } = yield* lostThenExiting(
        [
          { ms: 0, code: 11 },
          { ms: 0, code: 22 },
          { ms: 0, code: 33 },
        ],
        "a decision",
      );
      expect(launches).toBe(3);
      expect(afterWorking).toBe("suspended");
      expect(afterResume).toBe("complete");
      expect(why).toContain(agent);
      expect(why).toContain("exit code 33");
    }),
  ));

test("a Run that completes stops keeping its relaunched agent's ends", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* rig.queueOutputs([{ verdict: "reviewed" }]);
      const { runId, agent } = yield* hosted(
        Effect.gen(function* () {
          const runId = yield* started("claude", "r1", "go");
          const agent = agentName(runId, "claude", null, 1);
          yield* idleAfterItsStep(agent);
          yield* recordedSession(runId, "claude");
          return { runId, agent };
        }),
      );
      yield* core.lose;
      const end = yield* hosted(
        Effect.gen(function* () {
          const listed = yield* until(
            () => new Herdr(env()).agentList(),
            (agents) => Arr.some(agents, (one) => one.name === agent),
          );
          const terminal = Option.getOrThrow(
            Arr.findFirst(listed, (one) => one.name === agent).pipe(
              Option.flatMap((one) => Option.fromNullishOr(one.terminalId)),
            ),
          );
          yield* answered(runId);
          yield* finished(runId);
          yield* core.exit(terminal, 19, 0);
          yield* core.remove(terminal);
          return yield* new Herdr(env()).terminalEnd(agent, terminal);
        }),
      );
      expect(end).toBeNull();
    }),
  ));
