import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber, FileSystem, Layer, Path, Schema, Stream } from "effect";
import { Agents, agentsLayer } from "../src/agents";
import type { AgentHost, Launched } from "../src/agents";
import { writeCheckpoint } from "../src/cards";
import {
  AskResult,
  EscalateResult,
  NotifyResult,
  ReplyResult,
  ThreadsResult,
} from "../src/collaboration-model";
import { Collaboration, collaborationLayer, waitingOnThreadOf } from "../src/collaboration";
import { addressedIn } from "./collaboration-calls.test-utils";
import { foundationLayer } from "../src/engine";
import type { PluginEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { CollieTools, ROLE_TOOLS, describeTool } from "../src/toolkit";
import { TOOLS } from "../src/tools";
import { act, hostEnvOf, sendsTo } from "./manager.test-utils";
import { fastForward, runEffect } from "./support/effect";
import type { FakeHc } from "./support/fake-hc";
import { forgeHttpOnPath } from "./support/forge";
import { until } from "./support/host";
import { hostRecords, recordsAt, registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Started = Schema.Struct({ runId: Schema.String });
const ToolCallData = Schema.Struct({ tool: Schema.String, text: Schema.String });
const ToolInputSchema = Schema.Struct({
  type: Schema.String,
  additionalProperties: Schema.Boolean,
  properties: Schema.Record(Schema.String, Schema.Json),
  required: Schema.optional(Schema.Array(Schema.String)),
});
const decodeStarted = Schema.decodeUnknownEffect(Started);
const decodeAsk = Schema.decodeUnknownEffect(AskResult);
const decodeReply = Schema.decodeUnknownEffect(ReplyResult);
const decodeEscalate = Schema.decodeUnknownEffect(EscalateResult);
const decodeNotify = Schema.decodeUnknownEffect(NotifyResult);
const decodeThreads = Schema.decodeUnknownEffect(ThreadsResult);
const decodeToolCall = Schema.decodeUnknownEffect(ToolCallData);
const decodeToolInputSchema = Schema.decodeUnknownEffect(ToolInputSchema);
const decodeAskJson = Schema.decodeUnknownEffect(Schema.fromJsonString(AskResult));
const decodeReplyJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ReplyResult));
const decodeEscalateJson = Schema.decodeUnknownEffect(Schema.fromJsonString(EscalateResult));
const decodeNotifyJson = Schema.decodeUnknownEffect(Schema.fromJsonString(NotifyResult));
const decodeThreadsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadsResult));

const HOURS_MINUTES = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const minutesFromNow = (offset: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => HOURS_MINUTES.format(now + offset * 60_000));

const startLiveAgentInTask = Effect.fn("CollabHostTest.startLiveAgentInTask")(function* (
  world: World,
  core: FakeHc,
  label: string,
  task?: string,
  workflow = "attended",
) {
  const args = [
    "run",
    "start",
    workflow,
    ...(task === undefined ? [] : ["--task", task]),
    "--input",
    `work=${label}`,
  ];
  const started = yield* collie(world, args);
  expect(started.envelope).toMatchObject({ ok: true });
  const { runId } = yield* decodeStarted(started.envelope.data).pipe(Effect.orDie);
  const entry = yield* until(
    () =>
      Effect.map(registeredAt(world.state), (entries) =>
        Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === runId)),
      ),
    (one) => one !== undefined,
  );
  core.reportedOnly([entry!.agent]);
  yield* core.report(entry!.agent, "idle");
  return { runId, agent: entry!.agent };
});

const startLiveAgent = Effect.fn("CollabHostTest.startLiveAgent")(function* (
  world: World,
  core: FakeHc,
  label: string,
) {
  const started = yield* collie(world, ["run", "start", "attended", "--input", `work=${label}`]);
  expect(started.envelope).toMatchObject({ ok: true });
  const { runId } = yield* decodeStarted(started.envelope.data).pipe(Effect.orDie);
  const entry = yield* until(
    () =>
      Effect.map(registeredAt(world.state), (entries) =>
        Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === runId)),
      ),
    (one) => one !== undefined,
  );
  core.reportedOnly([entry!.agent]);
  yield* core.report(entry!.agent, "idle");
  return { runId, agent: entry!.agent };
});

test("collie_ask, collie_reply, collie_escalate, collie_notify, and collie_threads expose static MCP schemas and role allowlists", () =>
  runEffect(
    Effect.gen(function* () {
      const expected: Record<
        "collie_ask" | "collie_reply" | "collie_escalate" | "collie_notify" | "collie_threads",
        {
          readonly required?: ReadonlyArray<string>;
          readonly properties: ReadonlyArray<string>;
        }
      > = {
        collie_ask: {
          required: ["to", "question"],
          properties: [
            "to",
            "question",
            "thread",
            "subject",
            "task",
            "project",
            "grant",
            "waitSeconds",
            "request_id",
          ],
        },
        collie_reply: {
          required: ["thread", "answer"],
          properties: ["thread", "answer", "decision", "spec_revision", "request_id"],
        },
        collie_escalate: {
          required: ["thread", "to", "reason"],
          properties: ["thread", "to", "reason", "request_id"],
        },
        collie_notify: {
          required: ["to", "message"],
          properties: ["to", "message", "thread", "subject", "task", "project", "request_id"],
        },
        collie_threads: {
          properties: ["thread", "task", "project", "run", "status", "lastSeq", "cursors", "limit"],
        },
      };
      for (const name of [
        "collie_ask",
        "collie_reply",
        "collie_escalate",
        "collie_notify",
        "collie_threads",
      ] as const) {
        const found = Option.getOrUndefined(Arr.findFirst(TOOLS, (t) => t.name === name));
        expect(found).toBeDefined();
        const fresh = describeTool(CollieTools.tools[name]).input();
        expect(found!.input).toEqual(fresh);
        const decoded = yield* decodeToolInputSchema(found!.input).pipe(Effect.orDie);
        expect(decoded.type).toBe("object");
        expect(decoded.additionalProperties).toBe(false);
        expect(Arr.sort(Rec.keys(decoded.properties), Order.String)).toEqual(
          Arr.sort(expected[name].properties, Order.String),
        );
        if (expected[name].required !== undefined) {
          expect(decoded.required).toEqual(expected[name].required);
        }
        for (const role of ["implementer", "reviewer", "healer"]) {
          expect(ROLE_TOOLS.get(role)).toContain(name);
        }
      }
    }),
  ));

test("two live Run agents hold a multi-turn Thread via CLI and MCP with inline blocking wait", () =>
  proves(
    "collie-collab-inline-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const a = yield* startLiveAgent(world, core, "alpha");
        const b = yield* startLiveAgent(world, core, "beta");

        const askFiber = yield* Effect.forkChild(
          collie(
            world,
            ["ask", `run:${b.runId}`, "Which branch owns this migration?", "--wait-seconds", "30"],
            { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
          ),
        );

        const delivered = yield* until(
          () =>
            Effect.map(sendsTo(core, b.agent), (sent) =>
              Option.getOrUndefined(
                Arr.findFirst(sent, (text) =>
                  Str.includes("Which branch owns this migration?")(text),
                ),
              ),
            ),
          (one) => one !== undefined,
        );
        expect(delivered).toContain("Which branch owns this migration?");
        const match = /thread-[0-9a-f]{8}/.exec(delivered!);
        expect(match).not.toBeNull();
        const threadId = match![0];

        const replyCli = yield* collie(
          world,
          ["reply", threadId, "Migration 68 on madskronborg/1."],
          { COLLIE_RUN: b.runId, COLLIE_AGENT: b.agent },
        );
        expect(replyCli.envelope.ok).toBe(true);
        const replied = yield* decodeReply(replyCli.envelope.data).pipe(Effect.orDie);
        expect(replied.status).toBe("answered");
        expect(replied.thread).toBe(threadId);
        expect(replied.turn).toBe(1);
        expect(replied.woke).toBe(true);

        const askCli = yield* Fiber.join(askFiber);
        expect(askCli.envelope.ok).toBe(true);
        const asked = yield* decodeAsk(askCli.envelope.data).pipe(Effect.orDie);
        expect(asked.status).toBe("answered");
        if (asked.status === "answered") {
          expect(asked.thread).toBe(threadId);
          expect(asked.turn).toBe(1);
          expect(asked.reply.body).toBe("Migration 68 on madskronborg/1.");
          expect(asked.reply.from.run).toBe(b.runId);
        }

        const turn2Fiber = yield* Effect.forkChild(
          collie(
            world,
            [
              "tools",
              "call",
              "collie_ask",
              "--input",
              stringifyJson({
                to: `run:${b.runId}`,
                thread: threadId,
                question: "Are the indexes partial?",
                waitSeconds: 30,
              }),
            ],
            { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
          ),
        );

        yield* until(
          () => sendsTo(core, b.agent),
          (sent) => Arr.some(sent, (text) => Str.includes("Are the indexes partial?")(text)),
        );

        const replyTool = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_reply",
            "--input",
            stringifyJson({ thread: threadId, answer: "Only waiting_run is partial." }),
          ],
          { COLLIE_RUN: b.runId, COLLIE_AGENT: b.agent },
        );
        expect(replyTool.envelope.ok).toBe(true);
        const replyToolData = yield* decodeToolCall(replyTool.envelope.data).pipe(Effect.orDie);
        const reply2 = yield* decodeReplyJson(replyToolData.text).pipe(Effect.orDie);
        expect(reply2.turn).toBe(2);

        const turn2Res = yield* Fiber.join(turn2Fiber);
        expect(turn2Res.envelope.ok).toBe(true);
        const turn2Tool = yield* decodeToolCall(turn2Res.envelope.data).pipe(Effect.orDie);
        const turn2 = yield* decodeAskJson(turn2Tool.text).pipe(Effect.orDie);
        expect(turn2.status).toBe("answered");
        if (turn2.status === "answered") {
          expect(turn2.thread).toBe(threadId);
          expect(turn2.turn).toBe(2);
          expect(turn2.reply.body).toBe("Only waiting_run is partial.");
        }

        const listRes = yield* collie(
          world,
          ["threads", "--thread", threadId, "--status", "answered"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(listRes.envelope.ok).toBe(true);
        const listed = yield* decodeThreads(listRes.envelope.data).pipe(Effect.orDie);
        expect(listed.threads).toHaveLength(1);
        expect(listed.threads[0]!.messages).toHaveLength(4);

        const deltaTool = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_threads",
            "--input",
            stringifyJson({ thread: threadId, lastSeq: listed.lastSeq }),
          ],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(deltaTool.envelope.ok).toBe(true);
        const deltaData = yield* decodeToolCall(deltaTool.envelope.data).pipe(Effect.orDie);
        const delta = yield* decodeThreadsJson(deltaData.text).pipe(Effect.orDie);
        expect(delta.threads).toHaveLength(0);
        expect(delta.lastSeq).toBe(listed.lastSeq);
      }),
    ["attended.workflow.ts"],
  ));

test("exceeding inline wait enters waiting_on_thread, pauses output reminders, and wakes asker via Delivery on reply", () =>
  proves(
    "collie-collab-wait-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const a = yield* startLiveAgent(world, core, "waiter");
        const b = yield* startLiveAgent(world, core, "responder");
        const c = yield* startLiveAgent(world, core, "control");

        const askCli = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Can we ship this slice?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(askCli.envelope.ok).toBe(true);
        const waiting = yield* decodeAsk(askCli.envelope.data).pipe(Effect.orDie);
        expect(waiting.status).toBe("waiting");
        if (waiting.status !== "waiting") {
          return;
        }
        expect(waiting.waitingOn).toBe(`run:${b.runId}`);

        const control = yield* hostRecords(world.state, waitingOnThreadOf(a.runId, a.agent));
        expect(control).not.toBeNull();
        expect(control?.thread).toBe(waiting.thread);

        yield* core.report(a.agent, "working");
        yield* core.report(c.agent, "working");
        yield* core.report(a.agent, "idle");
        yield* core.report(c.agent, "idle");

        yield* until(
          () => sendsTo(core, c.agent),
          (sent) =>
            Arr.some(sent, (text) => Str.includes("A chat message is not the Output")(text)),
        );

        const sendsBeforeReply = yield* sendsTo(core, a.agent);
        expect(
          Arr.some(sendsBeforeReply, (text) =>
            Str.includes("A chat message is not the Output")(text),
          ),
        ).toBe(false);

        const replyCli = yield* collie(world, ["reply", waiting.thread, "Yes, ship it."], {
          COLLIE_RUN: b.runId,
          COLLIE_AGENT: b.agent,
        });
        expect(replyCli.envelope.ok).toBe(true);
        const settled = yield* decodeReply(replyCli.envelope.data).pipe(Effect.orDie);
        expect(settled.woke).toBe(true);

        const woken = yield* until(
          () => sendsTo(core, a.agent),
          (sent) => Arr.some(sent, (text) => Str.includes("Yes, ship it.")(text)),
        );
        expect(Arr.some(woken, (text) => Str.includes(waiting.thread)(text))).toBe(true);

        const cleared = yield* hostRecords(world.state, waitingOnThreadOf(a.runId, a.agent));
        expect(cleared).toBeNull();
      }),
    ["attended.workflow.ts"],
  ));

test("waiting_on_thread pauses the collect idle timeout clock while an unblocked idle agent times out, and resumes once replied", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-collab-idle-" });
      const env: PluginEnv = {
        pluginRoot: dir,
        home: dir,
        collieDir: `${dir}/.collie`,
        userDir: `${dir}/user`,
        claudeManagedDir: `${dir}/claude`,
        stateDir: dir,
        gitlabLogin: null,
        githubLogin: null,
        cwd: dir,
        cwdExplicit: false,
        raw: {},
      };
      class IdleHerdr extends Herdr {
        override agentStatus() {
          return Effect.succeed("idle" as const);
        }
      }
      const host: AgentHost = {
        dir,
        env,
        herdr: new IdleHerdr(env),
        harness: "claude",
        model: "opus",
        permissions: "auto",
        compactAtTokens: 0,
        pollMs: 20,
        collectMs: 250,
        help: () => Effect.succeed(""),
        version: () => Effect.succeed("2.1.309 (Claude Code)"),
        self: [process.execPath, `${import.meta.dir}/../src/main.ts`],
      };
      const deliverer = {
        deliver: (opts: { readonly target: string }) =>
          Effect.succeed({ delivered: true, resolvedTarget: opts.target }),
      };
      const layer = collaborationLayer(deliverer).pipe(
        Layer.provideMerge(agentsLayer(host).pipe(Layer.provide(forgeHttpOnPath))),
        Layer.provideMerge(foundationLayer({ dir })),
      );
      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const agents = yield* Agents;
        const asked = yield* collab.ask(
          { to: "run:run-b", question: "Hold my idle clock?", waitSeconds: 0 },
          {
            request: "req-idle-clock",
            actor: { origin: "agent", name: "r1-build", run: "r1", agent: "r1-build" },
          },
        );
        expect(asked.status).toBe("waiting");

        const now = yield* Clock.currentTimeMillis;
        const mkLaunched = (runId: string, agent: string) =>
          ({
            runId,
            operation: "build",
            role: "implementer",
            workflow: "attended",
            agent,
            output: `${dir}/${runId}.json`,
            harness: "claude",
            model: "opus",
            effort: null,
            reused: false,
            at: now,
          }) satisfies Launched;
        const waiterCollect = yield* Effect.forkChild(
          agents.collect(mkLaunched("r1", "r1-build"), null, undefined, 250),
        );
        const controlResult = yield* agents.collect(
          mkLaunched("r2", "r2-build"),
          null,
          undefined,
          500,
        );
        expect(controlResult).toBeNull();
        expect(waiterCollect.pollUnsafe()).toBeUndefined();

        yield* collab.reply(
          { thread: asked.thread, answer: "Clock can resume now." },
          {
            request: "req-idle-clock-reply",
            actor: { origin: "agent", name: "b1", run: "run-b", agent: "b1" },
          },
        );
        const afterReply = yield* Fiber.join(waiterCollect);
        expect(afterReply).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(fastForward, Effect.scoped),
  ));

test("host threadDeliverer reports undelivered steers as failed on ask and woke=false on reply", () =>
  proves(
    "collie-collab-deliver-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const a = yield* startLiveAgent(world, core, "asker");
        const b = yield* startLiveAgent(world, core, "target");

        const missingAgentAsk = yield* collie(
          world,
          ["ask", `run:${b.runId}:missing-agent`, "Anyone home?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(missingAgentAsk.envelope.ok).toBe(false);
        expect(yield* hostRecords(world.state, waitingOnThreadOf(a.runId, a.agent))).toBeNull();

        const listed = yield* collie(world, ["threads", "--run", a.runId], {
          COLLIE_RUN: a.runId,
          COLLIE_AGENT: a.agent,
        });
        expect(listed.envelope.ok).toBe(true);
        const threads = yield* decodeThreads(listed.envelope.data).pipe(Effect.orDie);
        expect(threads.threads).toHaveLength(1);
        expect(threads.threads[0]!.thread.deliveryState).toBe("failed");

        const ghostAsk = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Wake check?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: "ghost-agent" },
        );
        expect(ghostAsk.envelope.ok).toBe(true);
        const waiting = yield* decodeAsk(ghostAsk.envelope.data).pipe(Effect.orDie);
        expect(waiting.status).toBe("waiting");

        const replyRes = yield* collie(world, ["reply", waiting.thread, "Here is the answer."], {
          COLLIE_RUN: b.runId,
          COLLIE_AGENT: b.agent,
        });
        expect(replyRes.envelope.ok).toBe(true);
        const reply = yield* decodeReply(replyRes.envelope.data).pipe(Effect.orDie);
        expect(reply.woke).toBe(false);
      }),
    ["attended.workflow.ts"],
  ));

test("logical routing resolves pm (urgent wake in quiet hours, respects paused, unsorted -> human), task fallback chain, and human Decisions", () =>
  proves(
    "collie-collab-routing-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Core" }, "proj-1"))?.project ?? "";
        const pmTerminal = `collie-manager-${project}`;
        core.reportedOnly([pmTerminal]);

        const quiet = { from: yield* minutesFromNow(-60), to: yield* minutesFromNow(60) };
        expect(
          (yield* act(world, { kind: "manager_set", project, wake: { quiet } }, "quiet-1"))?.state,
        ).toBe("applied");

        const taskFiled =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Filed work", project },
            "task-filed",
          ))?.task ?? "";
        const agentFiled = yield* startLiveAgentInTask(world, core, "filed", taskFiled);

        const pmAsk = yield* collie(
          world,
          ["ask", "pm", "Should we split this PR?", "--wait-seconds", "0"],
          { COLLIE_RUN: agentFiled.runId, COLLIE_AGENT: agentFiled.agent },
        );
        expect(pmAsk.envelope.ok).toBe(true);
        const pmWaiting = yield* decodeAsk(pmAsk.envelope.data).pipe(Effect.orDie);
        expect(pmWaiting.status).toBe("waiting");
        if (pmWaiting.status === "waiting") {
          expect(pmWaiting.waitingOn).toBe(`pm:${project}`);
        }
        const pmSent = yield* until(
          () => sendsTo(core, pmTerminal),
          (sent) => Arr.some(sent, (text) => Str.includes("Should we split this PR?")(text)),
        );
        expect(pmSent.length).toBeGreaterThanOrEqual(1);

        expect(
          (yield* act(world, { kind: "manager_set", project, paused: true }, "pause-1"))?.state,
        ).toBe("applied");
        const countBeforePaused = (yield* sendsTo(core, pmTerminal)).length;
        const pausedAsk = yield* collie(
          world,
          ["ask", "pm", "Should not wake while paused", "--wait-seconds", "0"],
          { COLLIE_RUN: agentFiled.runId, COLLIE_AGENT: agentFiled.agent },
        );
        expect(pausedAsk.envelope.ok).toBe(false);
        expect((yield* sendsTo(core, pmTerminal)).length).toBe(countBeforePaused);

        expect(
          (yield* act(world, { kind: "manager_set", project, paused: false }, "unpause-1"))?.state,
        ).toBe("applied");

        const taskFallback = yield* collie(
          world,
          ["ask", "task", "No chat yet, fall back to PM", "--wait-seconds", "0"],
          { COLLIE_RUN: agentFiled.runId, COLLIE_AGENT: agentFiled.agent },
        );
        expect(taskFallback.envelope.ok).toBe(true);
        const taskFallbackData = yield* decodeAsk(taskFallback.envelope.data).pipe(Effect.orDie);
        expect(taskFallbackData.status).toBe("waiting");
        if (taskFallbackData.status === "waiting") {
          expect(taskFallbackData.waitingOn).toBe(`pm:${project}`);
        }

        const taskUnsorted =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Unsorted work" },
            "task-unsorted",
          ))?.task ?? "";
        const agentUnsorted = yield* startLiveAgentInTask(world, core, "unsorted", taskUnsorted);
        const unsortedPm = yield* collie(
          world,
          ["ask", "pm", "Unsorted falls back to human", "--wait-seconds", "0"],
          { COLLIE_RUN: agentUnsorted.runId, COLLIE_AGENT: agentUnsorted.agent },
        );
        expect(unsortedPm.envelope.ok).toBe(true);
        const unsortedData = yield* decodeAsk(unsortedPm.envelope.data).pipe(Effect.orDie);
        expect(unsortedData.status).toBe("waiting");
        if (unsortedData.status === "waiting") {
          expect(unsortedData.waitingOn).toBe("human");
          expect(unsortedData.decision).toBeDefined();
        }

        const humanAsk = yield* collie(
          world,
          ["ask", "human", "Approve production cutover?", "--wait-seconds", "0"],
          { COLLIE_RUN: agentUnsorted.runId, COLLIE_AGENT: agentUnsorted.agent },
        );
        expect(humanAsk.envelope.ok).toBe(true);
        const humanData = yield* decodeAsk(humanAsk.envelope.data).pipe(Effect.orDie);
        expect(humanData.status).toBe("waiting");
        if (humanData.status === "waiting") {
          expect(humanData.waitingOn).toBe("human");
          expect(humanData.decision).toBeDefined();
          const decideRes = yield* collie(world, [
            "run",
            "answer",
            agentUnsorted.runId,
            "Approved for cutover",
            "--decision",
            humanData.decision!,
          ]);
          expect(decideRes.envelope.ok).toBe(true);
          yield* until(
            () => sendsTo(core, agentUnsorted.agent),
            (sent) => Arr.some(sent, (text) => Str.includes("Approved for cutover")(text)),
          );
        }
      }),
    ["attended.workflow.ts"],
  ));

test("a builder is told to ask its Task with whole tool calls, and its collie_ask to task reaches the live planner of its plan as a Thread with no reply address", () =>
  proves(
    "collie-collab-planner-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Core" }, "proj-1"))?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Planned work", project },
            "task-planned",
          ))?.task ?? "";
        const planner = yield* startLiveAgentInTask(world, core, "refunds", task, "planning");
        const builder = yield* startLiveAgentInTask(
          world,
          core,
          `${world.state}/runs/${planner.runId}/plan`,
          task,
        );
        const prompt = yield* fs.readFileString(
          `${world.state}/agents/${builder.runId}/build.prompt.md`,
        );
        expect(prompt).toContain(`\`${planner.agent}\` of Run \`${planner.runId}\``);
        expect(new Set(addressedIn(prompt, "collie_ask"))).toEqual(
          new Set(["run:<run>", "task", "pm"]),
        );
        expect(new Set(addressedIn(prompt, "collie_notify"))).toEqual(new Set(["run:<run>", "pm"]));

        const asked = yield* collie(
          world,
          ["ask", "task", "Which index first?", "--wait-seconds", "0"],
          { COLLIE_RUN: builder.runId, COLLIE_AGENT: builder.agent },
        );
        expect(asked.envelope.ok).toBe(true);
        const sent = yield* until(
          () => sendsTo(core, planner.agent),
          (texts) => Arr.some(texts, (text) => Str.includes("Which index first?")(text)),
        );
        const question = Option.getOrThrow(
          Arr.findFirst(sent, (text) => Str.includes("Which index first?")(text)),
        );
        expect(question).toContain(`From ${builder.agent} of ${builder.runId} on `);
        expect(question).toContain("[Collie Thread ");
        expect(question).not.toContain("collie_do deliver");
        expect(question).not.toContain("collie run steer");
      }),
    ["attended.workflow.ts", "planning.workflow.ts"],
  ));

test("peer targets enforce same-Project boundaries and reject settled target Runs cleanly", () =>
  proves(
    "collie-collab-peers-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const projA =
          (yield* act(world, { kind: "project_create", name: "Alpha" }, "pa-1"))?.project ?? "";
        const projB =
          (yield* act(world, { kind: "project_create", name: "Beta" }, "pb-1"))?.project ?? "";
        const taskA =
          (yield* act(
            world,
            { kind: "create_task", instruction: "A work", project: projA },
            "ta-1",
          ))?.task ?? "";
        const taskB =
          (yield* act(
            world,
            { kind: "create_task", instruction: "B work", project: projB },
            "tb-1",
          ))?.task ?? "";
        const a = yield* startLiveAgentInTask(world, core, "a", taskA);
        const b = yield* startLiveAgentInTask(world, core, "b", taskB);

        const cross = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Cross project leak?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(cross.envelope.ok).toBe(false);
        expect(cross.envelope.error?.message).toContain("Project");
        expect(
          Arr.some(yield* sendsTo(core, b.agent), (text) =>
            Str.includes("Cross project leak?")(text),
          ),
        ).toBe(false);

        const taskA2 =
          (yield* act(
            world,
            { kind: "create_task", instruction: "A2 work", project: projA },
            "ta-2",
          ))?.task ?? "";
        const startedHello = yield* collie(world, [
          "run",
          "start",
          "hello",
          "--task",
          taskA2,
          "--input",
          "name=settled",
        ]);
        expect(startedHello.envelope.ok).toBe(true);
        const { runId: settledRunId } = yield* decodeStarted(startedHello.envelope.data).pipe(
          Effect.orDie,
        );
        yield* collie(world, ["run", "wait", settledRunId]);

        const settledAsk = yield* collie(
          world,
          ["ask", `run:${settledRunId}`, "Are you still alive?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(settledAsk.envelope.ok).toBe(false);
        expect(settledAsk.envelope.error?.message).toContain("settled");
      }),
    ["attended.workflow.ts", "hello.workflow.ts"],
  ));

test("core working -> idle transitions send one reminder then time out peer, and collie_escalate works via CLI and MCP", () =>
  proves(
    "collie-collab-idle-escalate-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Ops" }, "ops-1"))?.project ?? "";
        const pmTerminal = `collie-manager-${project}`;
        core.reportedOnly([pmTerminal]);
        const task =
          (yield* act(world, { kind: "create_task", instruction: "Ops task", project }, "ops-t1"))
            ?.task ?? "";
        const a = yield* startLiveAgentInTask(world, core, "asker", task);
        const b = yield* startLiveAgentInTask(world, core, "peer", task);

        const asked = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Confirm schema version?", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(asked.envelope.ok).toBe(true);
        const askData = yield* decodeAsk(asked.envelope.data).pipe(Effect.orDie);
        const threadId = askData.thread;

        yield* until(
          () => sendsTo(core, b.agent),
          (sent) => Arr.some(sent, (text) => Str.includes("Confirm schema version?")(text)),
        );

        yield* core.report(b.agent, "working");
        yield* collie(world, ["threads", "--thread", threadId]);
        yield* core.report(b.agent, "idle");

        yield* until(
          () => sendsTo(core, b.agent),
          (sent) =>
            Arr.some(
              sent,
              (text) => Str.includes("reminder")(text) && Str.includes(threadId)(text),
            ),
        );

        yield* core.report(b.agent, "working");
        yield* collie(world, ["threads", "--thread", threadId]);
        yield* core.report(b.agent, "idle");

        yield* until(
          () => collie(world, ["threads", "--thread", threadId]),
          (res) => res.envelope.ok && Str.includes("timed_out")(stringifyJson(res.envelope.data)),
        );

        const asked2 = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Need PM decision on retention", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(asked2.envelope.ok).toBe(true);
        const t2 = (yield* decodeAsk(asked2.envelope.data).pipe(Effect.orDie)).thread;

        const escCli = yield* collie(world, ["escalate", t2, "pm", "Needs PM scope call"], {
          COLLIE_RUN: b.runId,
          COLLIE_AGENT: b.agent,
        });
        expect(escCli.envelope.ok).toBe(true);
        const esc1 = yield* decodeEscalate(escCli.envelope.data).pipe(Effect.orDie);
        expect(esc1.hopCount).toBe(1);
        expect(esc1.owner).toBe(`pm:${project}`);

        const escMcp = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_escalate",
            "--input",
            stringifyJson({ thread: t2, to: "human", reason: "Operator sign-off required" }),
          ],
          { COLLIE_RUN: b.runId, COLLIE_AGENT: b.agent },
        );
        expect(escMcp.envelope.ok).toBe(true);
        const escMcpData = yield* decodeToolCall(escMcp.envelope.data).pipe(Effect.orDie);
        expect(escMcpData.text).toContain("escalated");
        const esc2 = yield* decodeEscalateJson(escMcpData.text).pipe(Effect.orDie);
        expect(esc2.hopCount).toBe(2);
        expect(esc2.owner).toBe("human");
        expect(esc2.decision).not.toBeNull();
      }),
    ["attended.workflow.ts"],
  ));

test("multi-turn human Thread creates distinct answerable Decisions per turn and omits decision when Task has no Runs", () =>
  proves(
    "collie-collab-human-turns-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "HumanTurns" }, "ht-1"))?.project ??
          "";
        const emptyTask =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Task without runs", project },
            "ht-empty",
          ))?.task ?? "";

        const noRunAsk = yield* collie(world, [
          "ask",
          "human",
          "No run yet, ok?",
          "--task",
          emptyTask,
          "--project",
          project,
          "--wait-seconds",
          "0",
        ]);
        expect(noRunAsk.envelope.ok).toBe(true);
        const noRunData = yield* decodeAsk(noRunAsk.envelope.data).pipe(Effect.orDie);
        expect(noRunData.status).toBe("waiting");
        if (noRunData.status === "waiting") {
          expect(noRunData.decision).toBeUndefined();
        }

        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Multi-turn human task", project },
            "ht-t1",
          ))?.task ?? "";
        const worker = yield* startLiveAgentInTask(world, core, "worker", task);

        const turn1 = yield* collie(
          world,
          ["ask", "human", "First human question?", "--wait-seconds", "0"],
          { COLLIE_RUN: worker.runId, COLLIE_AGENT: worker.agent },
        );
        expect(turn1.envelope.ok).toBe(true);
        const turn1Data = yield* decodeAsk(turn1.envelope.data).pipe(Effect.orDie);
        expect(turn1Data.status).toBe("waiting");
        const dec1 = turn1Data.status === "waiting" ? turn1Data.decision : undefined;
        expect(dec1).toBeDefined();

        const ans1 = yield* collie(world, [
          "run",
          "answer",
          worker.runId,
          "First answer",
          "--decision",
          dec1!,
        ]);
        expect(ans1.envelope.ok).toBe(true);

        const turn2 = yield* collie(
          world,
          [
            "ask",
            "human",
            "Second human question?",
            "--thread",
            turn1Data.thread,
            "--wait-seconds",
            "0",
          ],
          { COLLIE_RUN: worker.runId, COLLIE_AGENT: worker.agent },
        );
        expect(turn2.envelope.ok).toBe(true);
        const turn2Data = yield* decodeAsk(turn2.envelope.data).pipe(Effect.orDie);
        expect(turn2Data.status).toBe("waiting");
        const dec2 = turn2Data.status === "waiting" ? turn2Data.decision : undefined;
        expect(dec2).toBeDefined();
        expect(dec2).not.toBe(dec1);

        const ans2 = yield* collie(world, [
          "run",
          "answer",
          worker.runId,
          "Second answer",
          "--decision",
          dec2!,
        ]);
        expect(ans2.envelope.ok).toBe(true);

        const listed = yield* collie(world, ["threads", "--thread", turn1Data.thread]);
        expect(listed.envelope.ok).toBe(true);
        expect(stringifyJson(listed.envelope.data)).toContain("Second answer");
      }),
    ["attended.workflow.ts"],
  ));

test("peer same-Project boundary refuses spoofed project or task ids from another Project", () =>
  proves(
    "collie-collab-spoof-proj-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const projectA =
          (yield* act(world, { kind: "project_create", name: "ProjA" }, "sp-a"))?.project ?? "";
        const projectB =
          (yield* act(world, { kind: "project_create", name: "ProjB" }, "sp-b"))?.project ?? "";
        const taskA =
          (yield* act(world, { kind: "create_task", instruction: "A", project: projectA }, "sp-ta"))
            ?.task ?? "";
        const taskB =
          (yield* act(world, { kind: "create_task", instruction: "B", project: projectB }, "sp-tb"))
            ?.task ?? "";

        const a = yield* startLiveAgentInTask(world, core, "a", taskA);
        const b = yield* startLiveAgentInTask(world, core, "b", taskB);

        const spoofProject = yield* collie(
          world,
          [
            "ask",
            `run:${b.runId}`,
            "Spoofing project B",
            "--project",
            projectB,
            "--wait-seconds",
            "0",
          ],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(spoofProject.envelope.ok).toBe(false);
        expect(spoofProject.envelope.error?.message).toContain("Cross-Project");

        const spoofTask = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Spoofing task B", "--task", taskB, "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(spoofTask.envelope.ok).toBe(false);
        expect(spoofTask.envelope.error?.message).toContain("Cross-Project");
      }),
    ["attended.workflow.ts"],
  ));

test("maxHops = 2 and maxTurns = 6 cap breaches auto-escalate to human Decisions end-to-end", () =>
  proves(
    "collie-collab-caps-e2e-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Caps" }, "caps-1"))?.project ?? "";
        const pmTerminal = `collie-manager-${project}`;
        core.reportedOnly([pmTerminal]);
        const task =
          (yield* act(world, { kind: "create_task", instruction: "Caps task", project }, "caps-t1"))
            ?.task ?? "";
        const a = yield* startLiveAgentInTask(world, core, "asker", task);
        const b = yield* startLiveAgentInTask(world, core, "peer", task);

        const hopAsk = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Escalate chain test", "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(hopAsk.envelope.ok).toBe(true);
        const hopThread = (yield* decodeAsk(hopAsk.envelope.data).pipe(Effect.orDie)).thread;

        const openedChat = yield* act(world, { kind: "task_chat", task }, "caps-chat-open");
        expect(openedChat?.state).toBe("applied");
        if (openedChat?.chat !== undefined) {
          core.reportedOnly([openedChat.chat.terminal]);
        }
        const hop1 = yield* collie(world, ["escalate", hopThread, "task", "Ask task chat"], {
          COLLIE_RUN: b.runId,
          COLLIE_AGENT: b.agent,
        });
        expect(hop1.envelope).toMatchObject({ ok: true });
        const hop1Data = yield* decodeEscalate(hop1.envelope.data).pipe(Effect.orDie);
        expect(hop1Data.hopCount).toBe(1);
        expect(hop1Data.owner).toBe(`task:${task}`);

        const hop2 = yield* collie(world, ["escalate", hopThread, "pm", "Try PM at hop 2"], {
          COLLIE_RUN: b.runId,
          COLLIE_AGENT: b.agent,
        });
        expect(hop2.envelope).toMatchObject({ ok: true });
        const hop2Data = yield* decodeEscalate(hop2.envelope.data).pipe(Effect.orDie);
        expect(hop2Data.hopCount).toBe(2);
        expect(hop2Data.owner).toBe("human");
        expect(hop2Data.decision).not.toBeNull();

        const askerDoor = yield* frontDoor(socketOf(world.state));
        yield* askerDoor.declare({
          frontDoor: "agent",
          from: { run: a.runId, agent: a.agent },
        });
        const peerDoor = yield* frontDoor(socketOf(world.state));
        yield* peerDoor.declare({
          frontDoor: "agent",
          from: { run: b.runId, agent: b.agent },
        });
        let capThread: string | undefined;
        for (let turn = 1; turn <= 6; turn++) {
          const asked = yield* askerDoor.threadAsk({
            to: `run:${b.runId}`,
            ...(capThread !== undefined && { thread: capThread }),
            question: `Cap turn ${turn}`,
            waitSeconds: 0,
            request: `caps-e2e-ask-${turn}`,
          });
          capThread = asked.thread;
          yield* peerDoor.threadReply({
            thread: capThread,
            answer: `Reply ${turn}`,
            request: `caps-e2e-reply-${turn}`,
          });
        }

        const seventh = yield* collie(
          world,
          ["ask", `run:${b.runId}`, "Turn 7 breach", "--thread", capThread!, "--wait-seconds", "0"],
          { COLLIE_RUN: a.runId, COLLIE_AGENT: a.agent },
        );
        expect(seventh.envelope.ok).toBe(true);
        const seventhData = yield* decodeAsk(seventh.envelope.data).pipe(Effect.orDie);
        expect(seventhData.status).toBe("waiting");
        if (seventhData.status === "waiting") {
          expect(seventhData.waitingOn).toBe("human");
          expect(seventhData.decision).toBeDefined();
          const ans = yield* collie(world, [
            "run",
            "answer",
            a.runId,
            "Human resolved cap breach",
            "--decision",
            seventhData.decision!,
          ]);
          expect(ans.envelope.ok).toBe(true);
        }
      }),
    ["attended.workflow.ts"],
  ));

test("locked human-only grant rejects non-TTY cli reply and stale turn-1 Decision is closed and cannot settle turn 2", () =>
  proves(
    "collie-collab-grant-stale-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "GrantStale" }, "gs-p1"))?.project ??
          "";
        core.reportedOnly([`collie-manager-${project}`]);
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Grant and stale decision task", project },
            "gs-t1",
          ))?.task ?? "";

        const a = yield* startLiveAgentInTask(world, core, "asker", task);
        const b = yield* startLiveAgentInTask(world, core, "peer", task);

        const askerDoor = yield* frontDoor(socketOf(world.state));
        yield* askerDoor.declare({
          frontDoor: "agent",
          from: { run: a.runId, agent: a.agent },
        });
        const peerDoor = yield* frontDoor(socketOf(world.state));
        yield* peerDoor.declare({
          frontDoor: "agent",
          from: { run: b.runId, agent: b.agent },
        });
        const humanDoor = yield* frontDoor(socketOf(world.state));
        yield* humanDoor.declare({ frontDoor: "cli-tty" });

        const grantData = yield* askerDoor.threadAsk({
          to: "pm",
          question: "Approve merge?",
          grant: "merge_default",
          waitSeconds: 0,
          request: "grant-stale-ask-1",
        });
        expect(grantData.status).toBe("waiting");
        const grantDecision = grantData.status === "waiting" ? grantData.decision : undefined;
        if (grantData.status === "waiting") {
          expect(grantData.waitingOn).toBe("human");
        }
        expect(grantDecision).toBe(`thread:${grantData.thread}:t1:h0`);

        const nonTtyReply = yield* collie(world, [
          "reply",
          grantData.thread,
          "Approved from non-TTY chat shell",
        ]);
        expect(nonTtyReply.envelope.ok).toBe(false);

        const nonTtyDecisionAnswer = yield* collie(world, [
          "run",
          "answer",
          a.runId,
          "Approved via non-TTY cli answer",
          "--decision",
          grantDecision!,
        ]);
        expect(nonTtyDecisionAnswer.envelope.ok).toBe(false);

        const agentDecisionAnswer = yield* peerDoor
          .answer({
            runId: a.runId,
            decision: grantDecision!,
            value: "Approved by peer agent",
            request: "grant-agent-decision-answer",
          })
          .pipe(Effect.flip);
        expect(agentDecisionAnswer._tag).toBe("HostRefused");

        const humanDecisionAnswer = yield* humanDoor.answer({
          runId: a.runId,
          decision: grantDecision!,
          value: "Approved by human at TTY",
          request: "grant-human-tty-decision-answer",
        });
        expect(humanDecisionAnswer.decision).toBe(grantDecision!);

        const afterGrantAnswer = yield* humanDoor.threadList({ thread: grantData.thread });
        expect(afterGrantAnswer.threads[0]!.thread.status).toBe("answered");

        const t1Data = yield* askerDoor.threadAsk({
          to: "human",
          question: "Turn 1 human?",
          waitSeconds: 0,
          request: "stale-t1-ask",
        });
        expect(t1Data.status).toBe("waiting");
        const t1Decision = t1Data.status === "waiting" ? t1Data.decision : undefined;
        expect(t1Decision).toBe(`thread:${t1Data.thread}:t1:h0`);

        const t1Reply = yield* humanDoor.threadReply({
          thread: t1Data.thread,
          answer: "Turn 1 answered via reply",
          request: "stale-t1-human-reply",
        });
        expect(t1Reply.status).toBe("answered");

        const t2Data = yield* askerDoor.threadAsk({
          to: `run:${b.runId}`,
          thread: t1Data.thread,
          question: "Turn 2 peer question",
          waitSeconds: 0,
          request: "stale-t2-ask",
        });
        expect(t2Data.status).toBe("waiting");

        const staleAnswer = yield* collie(world, [
          "run",
          "answer",
          a.runId,
          "Stale turn 1 answer",
          "--decision",
          t1Decision!,
        ]);
        expect(staleAnswer.envelope.ok).toBe(false);

        const afterStaleData = yield* humanDoor.threadList({ thread: t1Data.thread });
        expect(afterStaleData.threads[0]!.thread.status).toBe("waiting");
        expect(afterStaleData.threads[0]!.thread.turnCount).toBe(2);
        expect(afterStaleData.threads[0]!.thread.owner).toBe(`run:${b.runId}`);

        const t2Reply = yield* peerDoor.threadReply({
          thread: t1Data.thread,
          answer: "Turn 2 peer reply",
          request: "stale-t2-peer-reply",
        });
        expect(t2Reply.status).toBe("answered");
      }),
    ["attended.workflow.ts"],
  ));

test("live host proves atomic Decision, live Spec diff + upcoming-ticket re-sync, non-blocking collie_notify, and Task Room deltas", () =>
  proves(
    "collie-collab-slice3-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Slice 3 Project" }, "s3-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Slice 3 Task", project },
            "s3-task",
          ))?.task ?? "";
        const builder = yield* startLiveAgentInTask(world, core, "builder", task);
        const advisor = yield* startLiveAgentInTask(world, core, "advisor", task);
        core.reportedOnly([builder.agent, advisor.agent]);
        yield* core.report(builder.agent, "idle");
        yield* core.report(advisor.agent, "idle");

        const nonImplPlanDir = path.join(world.state, "runs", builder.runId, "plan");
        const nonImplIssuesDir = path.join(nonImplPlanDir, "issues");
        yield* fs.makeDirectory(nonImplIssuesDir, { recursive: true });
        const draftTicketContent = "# 01: Draft plan ticket\n\nMUST STAY UNTOUCHED\n";
        yield* fs.writeFileString(
          path.join(nonImplIssuesDir, "01-draft-plan.md"),
          draftTicketContent,
        );

        const specV1 = Arr.join(
          [
            "# Slice 3 Plan",
            "",
            "## Objective",
            "Ship widgets.",
            "",
            "## Done when",
            "Widgets ship cleanly.",
            "",
            "## Tickets",
            "",
            "### 01: Core widget",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Build core widget",
            "",
            "### 02: Widget API",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Expose GET /widgets",
            "",
            "### 03: Legacy XML",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Export XML",
          ],
          "\n",
        );

        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "cli-tty" });

        const seedAsk = yield* collie(world, [
          "ask",
          `run:${advisor.runId}`,
          "Confirm initial plan?",
          "--task",
          task,
          "--wait-seconds",
          "0",
          "--request-id",
          "s3-ask-0",
        ]);
        expect(seedAsk.envelope.ok).toBe(true);
        const seedAskData = yield* decodeAsk(seedAsk.envelope.data).pipe(Effect.orDie);
        const seeded = yield* door.threadReply({
          thread: seedAskData.thread,
          answer: "Initial spec approved.",
          spec_revision: {
            text: specV1,
            expected: 0,
            rationale: "Initial plan",
          },
          request: "s3-seed-spec",
        });
        expect(seeded.specRevision).toBe(1);

        const [handed] = yield* door.act({
          actions: [
            {
              kind: "task_start",
              task,
              revision: 1,
              workspace: world.project,
            },
          ],
          request: "s3-hand-over-1",
        });
        expect(handed?.state).toBe("applied");
        const implRunId = yield* until(
          () =>
            Effect.map(door.boardFresh(), (msg) =>
              msg._tag === "Snapshot"
                ? (Option.getOrUndefined(Arr.findFirst(msg.tasks, (t) => t.id === task))?.handOver
                    ?.started ?? undefined)
                : undefined,
            ),
          (id) => id !== undefined,
        );
        expect(implRunId).toBeString();
        const frozenPlanDir = path.join(world.state, "task-chats", task, "plans", "1");
        const frozenSpecBefore = yield* fs.readFileString(path.join(frozenPlanDir, "SPEC.md"));
        const frozenTicket01Before = yield* fs.readFileString(
          path.join(frozenPlanDir, "issues", "01-core-widget.md"),
        );
        const frozenTicket02Before = yield* fs.readFileString(
          path.join(frozenPlanDir, "issues", "02-widget-api.md"),
        );

        yield* writeCheckpoint(path.join(world.state, "runs", implRunId!), {
          ticket: "01-core-widget.md",
          status: "started",
          claims: [],
          at: "2026-12-18T17:00:00.000Z",
        }).pipe(Effect.provide(recordsAt(world.state)));

        const asked = yield* collie(
          world,
          [
            "ask",
            `run:${advisor.runId}`,
            "Should we swap XML for CSV?",
            "--task",
            task,
            "--wait-seconds",
            "0",
            "--request-id",
            "s3-ask-1",
          ],
          { COLLIE_RUN: builder.runId, COLLIE_AGENT: builder.agent },
        );
        expect(asked.envelope.ok).toBe(true);
        const askData = yield* decodeAsk(asked.envelope.data).pipe(Effect.orDie);

        const specV2 = Arr.join(
          [
            "# Slice 3 Plan",
            "",
            "## Objective",
            "Ship widgets with CSV.",
            "",
            "## Tickets",
            "",
            "### 01: Core widget",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Build core widget (must not overwrite started file)",
            "",
            "### 02: Widget API",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Expose GET /widgets with cursor pagination",
            "",
            "### 04: CSV export",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Export CSV",
          ],
          "\n",
        );

        const replied = yield* door.threadReply({
          thread: askData.thread,
          answer: "Yes, drop XML and add CSV export.",
          decision: "Use CSV export instead of XML.",
          spec_revision: {
            text: specV2,
            expected: 1,
            rationale: "Replace XML with CSV and paginate API",
          },
          request: "s3-reply-1",
        });
        expect(replied.decision).toBeString();
        expect(replied.specRevision).toBe(2);
        expect(replied.specDiff?.addedTickets).toEqual(["04"]);
        expect(replied.specDiff?.removedTickets).toEqual(["03"]);
        expect(replied.specDiff?.changedTickets).toContain("02");

        const builderSent = yield* until(
          () => sendsTo(core, builder.agent),
          (lines) =>
            Arr.some(
              lines,
              (line) =>
                Str.includes("Spec amended r1 -> r2")(line) ||
                Str.includes("Their message is in ")(line),
            ),
        );
        const deliveryLine = Option.getOrUndefined(
          Arr.findLast(
            builderSent,
            (line) =>
              Str.includes("Spec amended r1 -> r2")(line) ||
              Str.includes("Their message is in ")(line),
          ),
        )!;
        const fileMatch = /Their message is in (\S+)\. Read it whole/.exec(deliveryLine);
        const deliveredReplyText =
          fileMatch?.[1] === undefined ? deliveryLine : yield* fs.readFileString(fileMatch[1]);
        expect(deliveredReplyText).toContain("Spec amended r1 -> r2");
        expect(deliveredReplyText).toContain("04");
        expect(deliveredReplyText).toContain("03");

        expect(yield* fs.readFileString(path.join(frozenPlanDir, "SPEC.md"))).toBe(
          frozenSpecBefore,
        );
        expect(
          yield* fs.readFileString(path.join(frozenPlanDir, "issues", "01-core-widget.md")),
        ).toBe(frozenTicket01Before);
        expect(
          yield* fs.readFileString(path.join(frozenPlanDir, "issues", "02-widget-api.md")),
        ).toBe(frozenTicket02Before);
        expect(yield* fs.exists(path.join(frozenPlanDir, "issues", "03-legacy-xml.md"))).toBe(true);
        expect(yield* fs.exists(path.join(frozenPlanDir, "issues", "04-csv-export.md"))).toBe(
          false,
        );

        const implPlanDir = path.join(world.state, "runs", implRunId!, "plan");
        const implIssuesDir = path.join(implPlanDir, "issues");
        expect(yield* fs.readFileString(path.join(implPlanDir, "SPEC.md"))).toContain(
          "Ship widgets with CSV.",
        );
        expect(yield* fs.readFileString(path.join(implIssuesDir, "01-core-widget.md"))).toBe(
          frozenTicket01Before,
        );
        expect(yield* fs.readFileString(path.join(implIssuesDir, "02-widget-api.md"))).toContain(
          "cursor pagination",
        );
        expect(yield* fs.exists(path.join(implIssuesDir, "03-legacy-xml.md"))).toBe(false);
        expect(yield* fs.exists(path.join(implIssuesDir, "04-csv-export.md"))).toBe(true);

        expect(yield* fs.readFileString(path.join(nonImplIssuesDir, "01-draft-plan.md"))).toBe(
          draftTicketContent,
        );
        expect(yield* fs.exists(path.join(nonImplIssuesDir, "04-csv-export.md"))).toBe(false);

        const cliNotified = yield* collie(world, [
          "notify",
          `run:${advisor.runId}`,
          "CLI warm FYI",
          "--task",
          task,
          "--thread",
          askData.thread,
          "--request-id",
          "s3-notify-cli",
        ]);
        expect(cliNotified.envelope.ok).toBe(true);
        const notifyData = yield* decodeNotify(cliNotified.envelope.data).pipe(Effect.orDie);
        expect(notifyData.status).toBe("notified");
        expect(notifyData.queued).toBe(true);

        const sleepingProject =
          (yield* act(world, { kind: "project_create", name: "Sleeping PM Project" }, "s3-proj-pm"))
            ?.project ?? "";
        const sleepingTask =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Sleeping PM Task", project: sleepingProject },
            "s3-task-pm",
          ))?.task ?? "";
        const mcpNotified = yield* collie(world, [
          "tools",
          "call",
          "collie_notify",
          "--input",
          stringifyJson({
            to: "pm",
            message: "MCP FYI while PM sleeps",
            task: sleepingTask,
            request_id: "s3-notify-mcp-pm",
          }),
        ]);
        expect(mcpNotified.envelope.ok).toBe(true);
        const mcpNotifyCall = yield* decodeToolCall(mcpNotified.envelope.data).pipe(Effect.orDie);
        const mcpNotifyData = yield* decodeNotifyJson(mcpNotifyCall.text).pipe(Effect.orDie);
        expect(mcpNotifyData.status).toBe("notified");

        yield* until(
          () => sendsTo(core, advisor.agent),
          (lines) => Arr.some(lines, (line) => Str.includes("CLI warm FYI")(line)),
        );

        const pmSent = yield* sendsTo(core, `collie-manager-${sleepingProject}`);
        expect(pmSent).toHaveLength(0);

        const room1 = yield* door.taskRoom({ task, lastSeq: 0 });
        const tags = Arr.map(room1.entries, (e) => e._tag);
        expect(tags).toContain("RunMilestone");
        expect(tags).toContain("SpecRevision");
        expect(tags).toContain("Decision");
        expect(tags).toContain("ThreadMessage");
        const seqs = Arr.map(room1.entries, (e) => e.seq);
        expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

        const tailNotify = yield* door.threadNotify({
          to: `run:${advisor.runId}`,
          message: "Delta tail check",
          task,
          request: "s3-notify-delta",
        });
        expect(tailNotify.status).toBe("notified");

        const room2 = yield* door.taskRoom({ task, lastSeq: room1.lastSeq });
        expect(room2.entries).toHaveLength(1);
        expect(room2.entries[0]!._tag).toBe("ThreadMessage");
        expect(room2.entries[0]!.seq).toBeGreaterThan(room1.lastSeq);

        const otherProject =
          (yield* act(world, { kind: "project_create", name: "Other Project" }, "s3-proj-other"))
            ?.project ?? "";
        const otherTask =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Other Task", project: otherProject },
            "s3-task-other",
          ))?.task ?? "";
        const outsider = yield* startLiveAgentInTask(world, core, "outsider", otherTask);
        const crossProjNotify = yield* collie(
          world,
          [
            "notify",
            "task",
            "Attempted cross-project notify",
            "--thread",
            askData.thread,
            "--request-id",
            "s3-notify-cross-proj",
          ],
          { COLLIE_RUN: outsider.runId, COLLIE_AGENT: outsider.agent },
        );
        expect(crossProjNotify.envelope.ok).toBe(false);
      }),
    ["attended.workflow.ts", "hand-over.workflow.ts"],
  ));

test("live spec amendment skips Implement Runs whose work source is outside task-chats/<task>/plans/", () =>
  proves(
    "collie-collab-spec-sync-scope-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "SyncScope" }, "ss-proj-1"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Sync scope task", project },
            "ss-task-1",
          ))?.task ?? "";
        const advisor = yield* startLiveAgentInTask(world, core, "advisor", task);

        const specV1 = Arr.join(
          [
            "# Scope Plan",
            "",
            "## Tickets",
            "",
            "### 01: Core",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Core v1",
            "",
            "### 02: Next",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Next v1",
          ],
          "\n",
        );

        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "cli-tty" });

        const seedAsk = yield* collie(world, [
          "ask",
          `run:${advisor.runId}`,
          "Seed spec?",
          "--task",
          task,
          "--wait-seconds",
          "0",
          "--request-id",
          "ss-ask-0",
        ]);
        expect(seedAsk.envelope.ok).toBe(true);
        const seedThread = (yield* decodeAsk(seedAsk.envelope.data).pipe(Effect.orDie)).thread;
        yield* door.threadReply({
          thread: seedThread,
          answer: "Seeded.",
          spec_revision: { text: specV1, expected: 0 },
          request: "ss-seed-1",
        });

        const [handed] = yield* door.act({
          actions: [{ kind: "task_start", task, revision: 1, workspace: world.project }],
          request: "ss-hand-over",
        });
        expect(handed?.state).toBe("applied");
        const handedRunId = yield* until(
          () =>
            Effect.map(door.boardFresh(), (msg) =>
              msg._tag === "Snapshot"
                ? (Option.getOrUndefined(Arr.findFirst(msg.tasks, (t) => t.id === task))?.handOver
                    ?.started ?? undefined)
                : undefined,
            ),
          (id) => id !== undefined,
        );
        expect(handedRunId).toBeString();

        const externalPlanDir = path.join(world.state, "runs", "plan-run-external", "plan");
        const externalIssuesDir = path.join(externalPlanDir, "issues");
        yield* fs.makeDirectory(externalIssuesDir, { recursive: true });
        yield* fs.writeFileString(path.join(externalPlanDir, "SPEC.md"), "# External plan\n");
        const externalTicketContent = "# 02: Keep external work\n\nDo not overwrite me.\n";
        yield* fs.writeFileString(
          path.join(externalIssuesDir, "02-keep-external.md"),
          externalTicketContent,
        );

        const startedExt = yield* collie(world, [
          "run",
          "start",
          "implement",
          "--task",
          task,
          "--input",
          `plan=${externalPlanDir}`,
        ]);
        expect(startedExt.envelope.ok).toBe(true);
        const { runId: extRunId } = yield* decodeStarted(startedExt.envelope.data).pipe(
          Effect.orDie,
        );

        const specV2 = Arr.join(
          [
            "# Scope Plan",
            "",
            "## Tickets",
            "",
            "### 01: Core",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Core v1",
            "",
            "### 02: Next",
            "**Repo:** .",
            "**Domain:** backend",
            "- [ ] Next v2 amended",
          ],
          "\n",
        );
        const amendAsk = yield* collie(world, [
          "ask",
          `run:${advisor.runId}`,
          "Amend spec?",
          "--task",
          task,
          "--wait-seconds",
          "0",
          "--request-id",
          "ss-ask-1",
        ]);
        expect(amendAsk.envelope.ok).toBe(true);
        const amendThread = (yield* decodeAsk(amendAsk.envelope.data).pipe(Effect.orDie)).thread;
        yield* door.threadReply({
          thread: amendThread,
          answer: "Amended.",
          spec_revision: { text: specV2, expected: 1 },
          request: "ss-amend-1",
        });

        expect(
          yield* fs.readFileString(
            path.join(world.state, "runs", handedRunId!, "plan", "issues", "02-next.md"),
          ),
        ).toContain("Next v2 amended");

        expect(yield* fs.exists(path.join(world.state, "runs", extRunId, "plan"))).toBe(false);
        expect(yield* fs.readFileString(path.join(externalIssuesDir, "02-keep-external.md"))).toBe(
          externalTicketContent,
        );
      }),
    ["attended.workflow.ts", "hand-over.workflow.ts"],
  ));

test("a Task's card says who its agent-owned Thread waits on while it works, and asks the human only for a human-owned one", () =>
  proves(
    "collie-collab-waits-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Waits Project" }, "w-proj"))
            ?.project ?? "";
        const task =
          (yield* act(world, { kind: "create_task", instruction: "Waits Task", project }, "w-task"))
            ?.task ?? "";
        const builder = yield* startLiveAgentInTask(world, core, "builder", task);
        const advisor = yield* startLiveAgentInTask(world, core, "advisor", task);
        core.reportedOnly([builder.agent, advisor.agent]);
        yield* core.report(builder.agent, "working");
        yield* core.report(advisor.agent, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "cli-tty" });
        const card = (
          want: (view: { readonly waiting?: string; readonly needs?: boolean }) => boolean,
        ) =>
          until(
            () =>
              Effect.map(door.boardFresh(), (msg) =>
                msg._tag === "Snapshot"
                  ? Option.getOrUndefined(Arr.findFirst(msg.tasks, (t) => t.id === task))
                  : undefined,
              ),
            (view) => view !== undefined && want(view),
          );

        const asked = yield* collie(world, [
          "ask",
          `run:${advisor.runId}`,
          "Which index?",
          "--task",
          task,
          "--wait-seconds",
          "0",
          "--request-id",
          "w-ask-1",
        ]);
        const thread = (yield* decodeAsk(asked.envelope.data).pipe(Effect.orDie)).thread;
        const waiting = yield* card((view) => view.waiting !== undefined);
        expect(waiting!.waiting).toBe(`Waiting on ${advisor.runId}`);
        expect(waiting!.needs).toBeUndefined();
        expect(waiting!.phase).toBe("building");

        yield* door.threadReply({ thread, answer: "The status index.", request: "w-reply-1" });
        const settled = yield* card((view) => view.waiting === undefined);
        expect(settled!.needs).toBeUndefined();

        yield* collie(world, [
          "ask",
          "human",
          "May I drop the table?",
          "--task",
          task,
          "--wait-seconds",
          "0",
          "--request-id",
          "w-ask-2",
        ]);
        const human = yield* card((view) => view.needs === true);
        expect(human!.waiting).toBeUndefined();
      }),
    ["attended.workflow.ts"],
  ));

test("an agent's question to a Task chat the human has focused waits behind a badge count until the human lets it in", () =>
  proves(
    "collie-collab-inbox-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Inbox" }, "i-proj"))?.project ?? "";
        const task =
          (yield* act(world, { kind: "create_task", instruction: "Inbox task", project }, "i-task"))
            ?.task ?? "";
        const asker = yield* startLiveAgentInTask(world, core, "asker", task);
        const opened = yield* act(world, { kind: "task_chat", task }, "i-chat");
        const terminal = opened?.chat?.terminal ?? "";
        core.reportedOnly([asker.agent, terminal]);
        yield* core.report(terminal, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "desktop" });
        const focused = yield* Deferred.make<void>();
        const focus = yield* Effect.forkChild(
          door.taskChatFocus({ task }).pipe(
            Stream.tap(() => Deferred.succeed(focused, undefined)),
            Stream.runDrain,
          ),
        );
        yield* Deferred.await(focused);

        const asked = yield* collie(
          world,
          ["ask", "task", "Which tenant key?", "--task", task, "--wait-seconds", "0"],
          { COLLIE_RUN: asker.runId, COLLIE_AGENT: asker.agent },
        );
        expect(asked.envelope.ok).toBe(true);
        const typedQuestion = Effect.map(sendsTo(core, terminal), (sent) =>
          Arr.some(sent, (text) => Str.includes("Which tenant key?")(text)),
        );
        expect(yield* typedQuestion).toBe(false);
        const card = yield* until(
          () =>
            Effect.map(door.boardFresh(), (msg) =>
              msg._tag === "Snapshot"
                ? Option.getOrUndefined(Arr.findFirst(msg.tasks, (t) => t.id === task))
                : undefined,
            ),
          (view) => view?.chat?.held !== undefined,
        );
        expect(card!.chat!.held).toBe(1);

        const letIn = yield* door.taskChatFlush({ task });
        expect(Arr.map(letIn, (one) => one.text)).toEqual([
          expect.stringContaining("Which tenant key?"),
        ]);
        expect(yield* typedQuestion).toBe(true);

        yield* collie(
          world,
          ["ask", "task", "Which shard?", "--task", task, "--wait-seconds", "0"],
          { COLLIE_RUN: asker.runId, COLLIE_AGENT: asker.agent },
        );
        const typedShard = Effect.map(sendsTo(core, terminal), (sent) =>
          Arr.some(sent, (text) => Str.includes("Which shard?")(text)),
        );
        expect(yield* typedShard).toBe(false);
        yield* Fiber.interrupt(focus);
        expect(yield* until(() => typedShard, Boolean)).toBe(true);
      }),
    ["attended.workflow.ts"],
  ));
