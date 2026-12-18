import { launchedAt } from "./support/records";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
  pipe,
} from "effect";
import { TestClock } from "effect/testing";
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type { PlatformServices } from "../src/platform";
import { Agents, agentWork, agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { COMPACTION_PORTS } from "../src/compactors";
import { foundationLayer } from "../src/engine";
import type { Collecting } from "../src/collecting";
import { Store } from "../src/store";
import { hostLockOf } from "../src/lock";
import { agentName } from "../src/naming";
import { Rig } from "./support/recorder";
import type { Call } from "./support/recorder";
import { CoreAnswerDeadline, Herdr } from "../src/herdr";
import { fastForward, runEffect as runLive } from "./support/effect";
import { asRun, enveloped } from "./support/enveloped";
import { forgeHttpOnPath } from "./support/forge";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { deliveredTo, ledgerOf } from "./support/records";
import { focusPane, liveHerds } from "../src/herds";
import { connect } from "../src/hc";
import { askWith, piTools } from "./support/pi";
import { isString } from "../src/schema";
import { stringifyJson } from "../src/json";
import { startedOf } from "../src/processes";
import { SURVIVES_HANGUP, paneTree } from "./support/pane-tree";

let rig: Rig;
let dir: string;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      const fs = yield* FileSystem.FileSystem;
      dir = `${rig.root}/host`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
  runLive(fastForward(effect));

const Verdict = Schema.Struct({ verdict: Schema.String });

const work = enveloped({ name: "core-work", input: {}, success: Verdict });
const body = work.toLayer((payload) =>
  agentWork({
    operation: "review",
    role: "reviewer",
    workflow: "core-work",
    cwd: rig.projectDir,
    instructions: "Review the diff.",
    output: Verdict,
  }).pipe(asRun(payload)),
);

const opencodeWork = enveloped({
  name: "core-opencode",
  input: {},
  success: Schema.Array(Verdict),
});
const opencodeBody = opencodeWork.toLayer((payload) =>
  Effect.gen(function* () {
    const step = (operation: string) =>
      agentWork({
        operation,
        role: "implementer",
        agent: "builder",
        harness: "opencode",
        workflow: "core-opencode",
        cwd: rig.projectDir,
        instructions: `${operation} the diff.`,
        output: Verdict,
      });
    return [yield* step("review"), yield* step("fix")];
  }).pipe(asRun(payload)),
);

const OpenCodeLaunch = Schema.Struct({
  argv: Schema.Array(Schema.String),
  env: Schema.Struct({
    OPENCODE_CONFIG_CONTENT: Schema.fromJsonString(
      Schema.Struct({
        theme: Schema.String,
        plugins: Schema.Array(Schema.String),
        mcp: Schema.Struct({
          servers: Schema.Struct({
            collie: Schema.Struct({ type: Schema.String, disabled: Schema.Boolean }),
          }),
        }),
      }),
    ),
  }),
});

interface OpenCodePlugin {
  readonly handleEvent: (event: Schema.Json) => void;
  readonly default: {
    readonly id: string;
    readonly setup: (api: {
      data: { listen: (fn: (ev: { details: Schema.Json }) => void) => () => void };
    }) => () => void;
  };
}

const PiLaunch = Schema.Struct({ argv: Schema.Array(Schema.String) });

const piWork = enveloped({ name: "core-pi", input: {}, success: Verdict });
const piBody = piWork.toLayer((payload) =>
  agentWork({
    operation: "review",
    role: "reviewer",
    agent: "builder",
    harness: "pi",
    workflow: "core-pi",
    cwd: rig.projectDir,
    instructions: "Review the diff.",
    output: Verdict,
  }).pipe(asRun(payload)),
);

const CLAUDE_HELP = "  --autocompact <auto|tokens>           Auto-compact window size";

const quietConfig = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const userDir = rig.pluginEnv().userDir;
  yield* fs.makeDirectory(userDir, { recursive: true });
  yield* fs.writeFileString(
    `${userDir}/config.json`,
    `{ "compact_at_tokens": 0, "trust": "never" }`,
  );
});

const hostOf: (env: Record<string, string>) => AgentHost = (env) => ({
  dir,
  env: rig.pluginEnv(env),
  herdr: new Herdr(rig.pluginEnv(env)),
  harness: "claude",
  model: "opus",
  permissions: "auto",
  compactAtTokens: 0,
  pollMs: 20,
  collectMs: 400,
  help: () => Effect.succeed(CLAUDE_HELP),
  version: () => Effect.succeed("2.1.309 (Claude Code)"),
  self: [process.execPath, `${import.meta.dir}/../src/main.ts`],
});

const coreOnly = (core: FakeHc) => ({ HC_SOCKET: core.socketPath });

const session = <A, E>(
  run: Effect.Effect<
    A,
    E,
    WorkflowEngine.WorkflowEngine | Agents | Collecting | Store | PlatformServices
  >,
  env: Record<string, string>,
  workflows: typeof body = body,
  hostOver: Partial<AgentHost> = {},
) =>
  run.pipe(
    Effect.provide(
      workflows.pipe(
        Layer.provideMerge(
          agentsLayer({ ...hostOf(env), ...hostOver }).pipe(Layer.provide(forgeHttpOnPath)),
        ),
        Layer.provideMerge(foundationLayer({ dir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const coreCalls = (calls: ReadonlyArray<Call>) =>
  Arr.filter(calls, (call) => call.transport === "core");
const position = (calls: ReadonlyArray<Call>, cmd: string) =>
  Arr.findFirstIndex(calls, (call) => call.cmd === cmd).pipe(Option.getOrElse(() => -1));

test("a Run on a core Machine launches, prompts, reads and stops its Claude agent through core alone", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      const env = coreOnly(core);
      const result = yield* session(
        Effect.gen(function* () {
          const done = yield* work.execute({ runId: "r1", input: {} }).pipe(Effect.result);
          yield* (yield* Agents).halt("r1");
          return done;
        }),
        env,
      );
      expect(result._tag === "Success" && result.success).toEqual({ verdict: "clean" });

      const calls = yield* rig.calls();
      expect(Arr.filter(calls, (call) => call.transport !== "core")).toEqual([]);
      const onCore = coreCalls(calls);
      const agent = agentName("r1", "review", null, 1);
      const runs = Arr.filter(onCore, (call) => call.cmd === "terminal.run");
      expect(runs).toHaveLength(1);
      const launched = runs[0]?.params ?? {};
      expect(launched).toMatchObject({
        name: agent,
        labels: { run: "r1", operation: "review" },
        cwd: rig.projectDir,
        no_parent: true,
      });
      expect(launched).not.toHaveProperty("keep");
      expect(launched).not.toHaveProperty("on");
      const send = Option.getOrUndefined(
        Arr.findFirst(onCore, (call) => call.cmd === "terminal.send"),
      );
      expect(send?.params).toMatchObject({ terminal: agent });
      expect(send?.params?.text).toEqual(expect.stringContaining("review.prompt.md"));
      const ran = position(onCore, "terminal.run");
      const sent = position(onCore, "terminal.send");
      const read = position(onCore, "events.subscribe");
      const killed = position(onCore, "terminal.kill");
      expect(ran).toBeGreaterThanOrEqual(0);
      expect(sent).toBeGreaterThan(ran);
      expect(read).toBeGreaterThan(sent);
      expect(killed).toBeGreaterThan(read);
      expect(
        Arr.filter(
          onCore,
          (call) => call.cmd === "terminal.get" && call.params?.terminal === agent,
        ),
      ).toEqual([]);
    }),
  ));

test("a Claude agent on core that goes idle with its Output written is not confirmed idle with core", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ writes: [], output: { verdict: "clean" }, status: "working" }]);
      const output = `${dir}/agents/r1/review.json`;
      yield* session(
        Effect.gen(function* () {
          const agents = yield* Agents;
          const on = yield* agents.launch({
            runId: "r1",
            operation: "review",
            role: "reviewer",
            workflow: "core-work",
            task: null,
            agent: "review",
            cwd: rig.projectDir,
            prompt: `Review it.\nOUTPUT_PATH: ${output}`,
            output,
            skill: null,
            harness: "claude",
            model: null,
            effort: null,
            permissions: null,
          });
          const asked = yield* Deferred.make<void>();
          let asks = 0;
          const may = Effect.sync(() => {
            asks += 1;
            return asks;
          }).pipe(
            Effect.tap((n) => (n === 2 ? Deferred.succeed(asked, undefined) : Effect.void)),
            Effect.as(true),
          );
          const ending = yield* Effect.forkChild(agents.endedWithoutOutput(on, may));
          yield* until(
            () => rig.calls(),
            (calls) =>
              Arr.filter(
                calls,
                (call) => call.cmd === "reported" && call.params?.state === "working",
              ).length === 2,
          );
          yield* core.report(on.agent, "idle");
          yield* Deferred.await(asked);
          yield* Fiber.interrupt(ending);
          yield* agents.halt("r1");
        }),
        coreOnly(core),
      );
      expect(
        Arr.filter(coreCalls(yield* rig.calls()), (call) => call.cmd === "terminal.get"),
      ).toEqual([]);
    }),
  ));

test("an agent started on core records the process its terminal runs, as its pane's root", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      const { shell } = yield* paneTree(SURVIVES_HANGUP);
      const started = yield* startedOf(shell);
      core.runsAs(shell);
      const result = yield* session(
        Effect.gen(function* () {
          const done = yield* work.execute({ runId: "r1", input: {} }).pipe(Effect.result);
          yield* (yield* Agents).halt("r1");
          return done;
        }),
        coreOnly(core),
      );
      expect(result._tag === "Success" && result.success).toEqual({ verdict: "clean" });
      expect((yield* launchedAt(dir, "r1", "review")).root).toEqual({
        pid: shell,
        started: started!,
      });
    }).pipe(Effect.scoped),
  ));

test("an agent on core is started with Collie's own names for its root and state directory, and no Herdr 1 name", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      const env = coreOnly(core);
      yield* session(
        Effect.gen(function* () {
          yield* work.execute({ runId: "r1", input: {} }).pipe(Effect.result);
          yield* (yield* Agents).halt("r1");
        }),
        env,
      );
      const launched = Option.getOrUndefined(
        Arr.findFirst(yield* rig.calls(), (call) => call.cmd === "terminal.run"),
      )?.params?.env;
      const names = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String))(
        launched,
      );
      expect(names).toMatchObject({
        COLLIE_STATE_DIR: rig.pluginEnv(env).stateDir,
        COLLIE_ROOT: rig.pluginEnv(env).pluginRoot,
      });
      expect(Arr.filter(Rec.keys(names), Str.startsWith("HERDR_"))).toEqual([]);
    }),
  ));

test("an OpenCode agent on core is launched with its reporter and its first prompt, and sent nothing before it reports idle", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* quietConfig;
      const sessionFile = `${dir}/agents/r1/review.session`;
      yield* rig.queueOutputs([
        { writes: [{ path: sessionFile, text: "ses_review" }], output: { verdict: "clean" } },
        { verdict: "fixed" },
      ]);
      const result = yield* session(
        opencodeWork.execute({ runId: "r1", input: {} }).pipe(Effect.result),
        {
          ...coreOnly(core),
          OPENCODE_CONFIG_CONTENT: '{"theme":"night","plugin":["their-plugin"]}',
        },
        opencodeBody,
      );
      expect(result._tag === "Success" && result.success).toEqual([
        { verdict: "clean" },
        { verdict: "fixed" },
      ]);

      const onCore = coreCalls(yield* rig.calls());
      const agent = agentName("r1", "builder", null, 1);
      const runs = Arr.filter(onCore, (call) => call.cmd === "terminal.run");
      expect(Arr.map(runs, (call) => call.params?.name)).toEqual([agent]);
      const { argv, env } = yield* Schema.decodeUnknownEffect(OpenCodeLaunch)(runs[0]?.params);
      expect(argv[0]).toBe("opencode");
      expect(argv[argv.indexOf("--prompt") + 1]).toEqual(
        expect.stringContaining("review.prompt.md"),
      );
      const content = env.OPENCODE_CONFIG_CONTENT;
      expect(content.theme).toBe("night");
      expect(content.mcp.servers.collie).toEqual({ type: "local", disabled: false });
      expect(content.plugins).toHaveLength(2);
      expect(content.plugins[0]).toBe("their-plugin");
      expect(content.plugins[1]).toEndWith(".opencode-plugin");
      yield* fs.remove(sessionFile);
      const reporter = yield* Effect.promise(() => {
        const returned: Promise<OpenCodePlugin> = import(`${content.plugins[1]}/tui.js`);
        return returned;
      });
      reporter.handleEvent({ type: "session.created", data: { sessionID: "ses_new" } });
      expect(yield* fs.readFileString(sessionFile)).toBe("ses_new");

      const sends = Arr.filter(onCore, (call) => call.cmd === "terminal.send");
      expect(Arr.map(sends, (call) => call.params?.terminal)).toEqual([agent]);
      expect(sends[0]?.params?.text).toEqual(expect.stringContaining("fix.prompt.md"));
      const firstIdle = Arr.findFirstIndex(
        onCore,
        (call) =>
          call.cmd === "reported" &&
          call.params?.terminal === agent &&
          call.params?.state === "idle",
      ).pipe(Option.getOrElse(() => Infinity));
      expect(position(onCore, "terminal.send")).toBeGreaterThan(firstIdle);

      const launched = yield* launchedAt(dir, "r1", "review");
      expect(launched.agentSession).toEqual({ kind: "opencode", value: "ses_review" });
    }),
  ));

test("a fresh controlled OpenCode launch records its pre-created session immediately and binds tui.js without premature idle", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }, { verdict: "fixed" }]);
      const precreated = "ses_precreated_launch";
      const readyMs = 10_000;
      const before = yield* Clock.currentTimeMillis;
      const result = yield* session(
        opencodeWork.execute({ runId: "r1", input: {} }).pipe(Effect.result),
        {
          ...coreOnly(core),
          OPENCODE_CONFIG_CONTENT: '{"theme":"night","plugin":["their-plugin"]}',
        },
        opencodeBody,
        {
          compactAtTokens: 100_000,
          readyMs,
          ports: {
            opencode: {
              ...COMPACTION_PORTS.opencode!,
              gate: Effect.void,
              ready: () => Effect.succeed(true),
              install: () =>
                Effect.succeed({
                  args: ["--server", "http://127.0.0.1:4321", "--session", precreated],
                  endpoint: "http://127.0.0.1:4321",
                  session: precreated,
                }),
              usage: () => Effect.succeed(null),
            },
          },
        },
      );
      const elapsed = (yield* Clock.currentTimeMillis) - before;
      expect(result._tag === "Success" && result.success).toEqual([
        { verdict: "clean" },
        { verdict: "fixed" },
      ]);
      expect(elapsed).toBeLessThan(readyMs);

      const launched = yield* launchedAt(dir, "r1", "review");
      expect(launched.agentSession).toEqual({ kind: "opencode", value: precreated });
      const runLog = yield* fs
        .readFileString(`${dir}/agents/r1/agents.log`)
        .pipe(Effect.orElseSucceed(() => ""));
      expect(runLog).not.toContain("OpenCode opened no session");

      const onCore = coreCalls(yield* rig.calls());
      const runs = Arr.filter(onCore, (call) => call.cmd === "terminal.run");
      const { env } = yield* Schema.decodeUnknownEffect(OpenCodeLaunch)(runs[0]?.params);
      const pluginDir = env.OPENCODE_CONFIG_CONTENT.plugins[1]!;
      const probeDir = `${rig.root}/oc-probe`;
      yield* fs.makeDirectory(probeDir, { recursive: true });
      const probeTty = `${probeDir}/tty`;
      const probeSession = `${probeDir}/agent.session`;
      yield* fs.writeFileString(probeTty, "");
      const source = yield* fs.readFileString(`${pluginDir}/tui.js`);
      const rewritten = pipe(
        source,
        Str.replace('"/dev/tty"', stringifyJson(probeTty)),
        Str.replace(stringifyJson(`${dir}/agents/r1/review.session`), stringifyJson(probeSession)),
      );
      yield* fs.writeFileString(`${probeDir}/tui.js`, rewritten);
      const reporter = yield* Effect.promise(() => {
        const returned: Promise<OpenCodePlugin> = import(`${probeDir}/tui.js`);
        return returned;
      });
      let listener: (ev: { details: Schema.Json }) => void = () => {};
      reporter.default.setup({
        data: {
          listen: (fn) => {
            listener = fn;
            return () => {
              listener = () => {};
            };
          },
        },
      });
      expect(yield* fs.readFileString(probeSession)).toBe(precreated);
      expect(yield* fs.readFileString(probeTty)).toBe("");
      listener({ details: { type: "session.execution.started", data: { sessionID: precreated } } });
      listener({
        details: { type: "session.execution.succeeded", data: { sessionID: precreated } },
      });
      expect(yield* fs.readFileString(probeTty)).toBe(
        "\u001b]7501;state=working:app=opencode\u001b\\\u001b]7501;state=idle:app=opencode\u001b\\",
      );
    }),
  ));

const waitFor = <E, R>(reached: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    while (!(yield* reached)) {
      yield* TestClock.withLive(Effect.sleep("10 millis"));
    }
  });

const spend = (ms: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + ms;
    yield* waitFor(Effect.map(Clock.currentTimeMillis, (now) => now >= until));
  });

test("a pi agent on core asks with its question tool: two Decisions, its next step held, and one Delivery with both answers", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* fs.writeFileString(
        hostLockOf(rig.pluginEnv().stateDir),
        `{"pid":${process.pid},"start":null}`,
      );
      yield* rig.queueOutputs([null, null, null, null, null]);
      const agent = agentName("r1", "builder", null, 1);
      const delivered = () =>
        Effect.map(rig.calls(), (calls) =>
          Arr.filter(
            Arr.filter(coreCalls(calls), (call) => call.cmd === "terminal.send"),
            (call) => !(isString(call.params?.text) && call.params.text.includes(".remind-")),
          ),
        );
      const sends = () =>
        Effect.map(delivered(), (sent) =>
          Arr.map(sent, (call) => (isString(call.params?.text) ? call.params.text : "")),
        );
      yield* session(
        Effect.gen(function* () {
          yield* piWork.execute({ runId: "r1", input: {} }, { discard: true });
          yield* waitFor(Effect.map(sends(), (sent) => sent.length === 1));
          const [run] = Arr.filter(
            coreCalls(yield* rig.calls()),
            (call) => call.cmd === "terminal.run",
          );
          const { argv } = yield* Schema.decodeUnknownEffect(PiLaunch)(run?.params);
          expect(argv[0]).toBe("pi");
          const launched = yield* launchedAt(dir, "r1", "review");
          const chosen = argv[argv.indexOf("--session-id") + 1];
          expect(chosen).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
          expect(launched.agentSession).toEqual({ kind: "pi", value: chosen ?? "" });

          const tools = yield* piTools(argv[argv.indexOf("-e") + 1] ?? "");
          // WARNING: The helper stamps its question on the wall clock, which the test clock runs ahead of; a question stamped before its work was given is not that work's.
          yield* waitFor(
            Effect.map(TestClock.withLive(Clock.currentTimeMillis), (now) => now > launched.at!),
          );
          const told = yield* askWith(
            tools,
            "call_1",
            [
              {
                question: "Which database?",
                header: "Database",
                options: [
                  { label: "Postgres (Recommended)" },
                  { label: "SQLite" },
                  { label: "JSONL" },
                ],
              },
              {
                question: "Which checks?",
                header: "Checks",
                options: [
                  { label: "lint (Recommended)" },
                  { label: "typecheck" },
                  { label: "none" },
                ],
              },
            ],
            launched.agentSession!.value,
          );
          expect(told).toContain("End your turn now");
          const store = yield* Store;
          yield* waitFor(Effect.map(store.asked("r1"), (asked) => asked.length === 2));
          expect(Arr.map(yield* store.asked("r1"), (asked) => asked.answer)).toEqual([null, null]);

          yield* Effect.forkChild(
            (yield* Agents).launch({
              runId: "r1",
              operation: "fix",
              role: "reviewer",
              workflow: "core-pi",
              task: null,
              agent: "builder",
              cwd: rig.projectDir,
              prompt: "Fix it.",
              output: `${dir}/agents/r1/fix.json`,
              skill: null,
              harness: "pi",
              model: null,
              effort: null,
              permissions: null,
            }),
          );
          yield* spend(30_000);
          expect(yield* sends()).toHaveLength(1);

          for (const [decision, value] of [
            ["ask-review-1", "SQLite"],
            ["ask-review-2", "lint and typecheck"],
          ] as const) {
            yield* store.settle({ run: "r1", decision, value, request: "a" });
          }
          yield* waitFor(Effect.map(sends(), (sent) => sent.length === 3));
          const [step, answers, next] = yield* sends();
          expect(step).toContain("/review.prompt.md");
          expect(answers).toContain(
            "Your questions are answered: Database: SQLite; Checks: lint and typecheck",
          );
          expect(next).toContain("/fix.prompt.md");
          expect(Arr.map(yield* delivered(), (call) => call.params?.terminal)).toEqual([
            agent,
            agent,
            agent,
          ]);
        }),
        coreOnly(core),
        piBody,
      );
    }),
  ));

test("a send core refuses because its agent is blocked is held as herdr's agent_blocked is, and goes once it is idle", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      core.startBlocked();
      const running = yield* Effect.forkChild(
        session(work.execute({ runId: "r1", input: {} }).pipe(Effect.result), coreOnly(core)),
      );
      const held = yield* until(
        () => deliveredTo(dir, "r1"),
        (found) => Arr.some(found, (delivery) => delivery.state === "deferred"),
      );
      expect(
        Arr.map(
          Arr.filter(held, (delivery) => delivery.state === "deferred"),
          (delivery) => delivery.code,
        ),
      ).toEqual(["agent_blocked"]);
      yield* core.report(agentName("r1", "review", null, 1), "idle");
      const result = yield* Fiber.join(running);
      expect(result._tag === "Success" && result.success).toEqual({ verdict: "clean" });
      const sends = Arr.filter(
        coreCalls(yield* rig.calls()),
        (call) => call.cmd === "terminal.send",
      );
      expect(sends.length).toBeGreaterThanOrEqual(2);
    }),
  ));

test("a send core refuses while its terminal is still starting is held, and goes once as one delivery when it settles", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      core.refuseOnce(
        "terminal.send",
        "unavailable",
        "t1 is still starting: its output has not settled",
      );
      const result = yield* session(
        work.execute({ runId: "r1", input: {} }).pipe(Effect.result),
        coreOnly(core),
      );
      expect(result._tag === "Success" && result.success).toEqual({ verdict: "clean" });
      const [delivered] = yield* deliveredTo(dir, "r1");
      const lines = Arr.filter(
        yield* ledgerOf(dir, delivered!.incarnation),
        (line) => "state" in line,
      );
      expect(Arr.map(lines, (line) => [line.id, line.state, line.code ?? null])).toEqual([
        [lines[0]!.id, "reserved", null],
        [lines[0]!.id, "deferred", "unavailable"],
        [lines[0]!.id, "reserved", null],
        [lines[0]!.id, "submitted", null],
        [lines[0]!.id, "acknowledged", null],
      ]);
      const onCore = coreCalls(yield* rig.calls());
      expect(Arr.filter(onCore, (call) => call.cmd === "terminal.send").length).toBe(2);
      expect(Arr.filter(onCore, (call) => call.cmd === "terminal.keys")).toEqual([]);
    }),
  ));

const sentOnce = (
  core: FakeHc,
  stall: boolean,
  silence: () => () => void,
  deadline: Duration.Duration = Duration.minutes(2),
) =>
  Effect.gen(function* () {
    yield* quietConfig;
    yield* rig.queueOutputs([{ verdict: "clean" }]);
    if (stall) {
      core.stallNextSend();
    }
    const release = silence();
    const running = yield* Effect.forkChild(
      session(work.execute({ runId: "r1", input: {} }).pipe(Effect.result), coreOnly(core)).pipe(
        Effect.provideService(CoreAnswerDeadline, deadline),
      ),
    );
    const lines = yield* until(
      () => deliveredTo(dir, "r1"),
      (found) => Arr.some(found, (delivery) => delivery.state !== "reserved"),
    );
    yield* Fiber.interrupt(running);
    release();
    const sends = Arr.filter(coreCalls(yield* rig.calls()), (call) => call.cmd === "terminal.send");
    return { states: Arr.map(lines, (delivery) => delivery.state), sends: sends.length };
  });

test("a send core never answers is unknown and is not sent again", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      expect(
        yield* sentOnce(core, false, () => {
          core.refuse("terminal.send", "unreachable", "refused");
          return () => {};
        }),
      ).toEqual({
        states: ["unknown"],
        sends: 1,
      });
    }),
  ));

test("a send a connected core stays silent on is unknown after its deadline and is not sent again", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      expect(
        yield* sentOnce(core, false, () => core.hold("terminal.send"), Duration.seconds(1)),
      ).toEqual({
        states: ["unknown"],
        sends: 1,
      });
    }),
  ));

test("an Enter core refuses after the text went in is unknown, never retried as a send", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      expect(
        yield* sentOnce(core, true, () => {
          core.refuse("terminal.keys", "unavailable", "refused");
          return () => {};
        }),
      ).toEqual({
        states: ["unknown"],
        sends: 1,
      });
    }),
  ));

test("an Enter a connected core stays silent on is unknown after its deadline, never retried as a send", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      expect(
        yield* sentOnce(core, true, () => core.hold("terminal.keys"), Duration.seconds(1)),
      ).toEqual({
        states: ["unknown"],
        sends: 1,
      });
    }),
  ));

test("a send core says did not start gets one Enter, and the Run's log says so", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* quietConfig;
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      core.stallNextSend();
      const result = yield* session(
        work.execute({ runId: "r1", input: {} }).pipe(Effect.result),
        coreOnly(core),
      );
      expect(result._tag === "Success" && result.success).toEqual({ verdict: "clean" });
      const onCore = coreCalls(yield* rig.calls());
      const keys = Arr.filter(onCore, (call) => call.cmd === "terminal.keys");
      expect(Arr.map(keys, (call) => call.params?.keys)).toEqual([["enter"]]);
      expect(position(onCore, "terminal.keys")).toBeGreaterThan(position(onCore, "terminal.send"));
      const log = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.readFileString(`${dir}/agents/r1/agents.log`)),
      );
      expect(log).toContain("did not start a turn on core, so Enter was pressed once");
    }),
  ));

const launched = (core: FakeHc, name: string, cwd: string) =>
  Effect.scoped(
    Effect.flatMap(connect(core.socketPath), (hc) =>
      hc.call("terminal.run", { name, argv: ["claude"], cwd, labels: { run: "r1" } }),
    ),
  );

test("Go to pane names an agent's core terminal while the host still inherits Herdr 1's socket", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const started = yield* launched(core, "builder-1", rig.projectDir);
      // WARNING: The rig's env carries HERDR_SOCKET_PATH to a tripwire; asking it anything fails the rig on close.
      const env = rig.pluginEnv();

      const at = yield* focusPane(yield* liveHerds(new Herdr(env), env), [
        {
          role: "builder",
          agent: "builder-1",
          paneId: started.address,
          workspaceId: null,
          runId: "r1",
          workflow: "implement",
          at: "2026-11-16T00:00:00Z",
          incarnation: { terminalId: started.address, agentSession: null, backend: "core" },
        },
      ]);

      expect(at).toEqual({
        session: null,
        workspace: "builder-1",
        tab: null,
        pane: started.address,
        agent: "builder-1",
        core: started.address,
      });
    }),
  ));

test("a prompt's handoff is marked once core is connected and before it sends, and never when core cannot be reached", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* launched(core, "builder-1", rig.projectDir);
      const sendsAtHandoff: Array<number> = [];
      const fs = yield* FileSystem.FileSystem;
      const handing = Effect.map(rig.calls(), (calls) => {
        sendsAtHandoff.push(Arr.filter(calls, (call) => call.cmd === "terminal.send").length);
      }).pipe(Effect.orDie, Effect.provideService(FileSystem.FileSystem, fs));
      yield* new Herdr(rig.pluginEnv()).agentPrompt("builder-1", "carry on", handing);
      expect(sendsAtHandoff).toEqual([0]);

      const unreachable = new Herdr(rig.pluginEnv({ HC_SOCKET: `${rig.root}/no-core.sock` }));
      const refused = yield* unreachable
        .agentPrompt("builder-1", "carry on", handing)
        .pipe(Effect.result);
      expect(refused._tag).toBe("Failure");
      expect(sendsAtHandoff).toEqual([0]);
    }),
  ));

test("an agent that changed directory is listed where it is now as well as where it started", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      yield* launched(core, "builder-1", rig.projectDir);
      core.cd("builder-1", `${rig.root}/checkout/src`);

      const [agent] = yield* new Herdr(rig.pluginEnv()).agentList();

      expect(agent).toMatchObject({
        cwd: rig.projectDir,
        foregroundCwd: `${rig.root}/checkout/src`,
      });
    }),
  ));
