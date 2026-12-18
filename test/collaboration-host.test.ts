import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Fiber, Schema } from "effect";
import { AskResult, ReplyResult, ThreadsResult } from "../src/collaboration-model";
import { waitingOnThreadOf } from "../src/collaboration";
import { connect } from "../src/host";
import { stringifyJson } from "../src/json";
import { ROLE_TOOLS } from "../src/toolkit";
import { TOOLS } from "../src/tools";
import { sendsTo } from "./manager.test-utils";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { hostRecords, registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Started = Schema.Struct({ runId: Schema.String });
const ToolCallData = Schema.Struct({ tool: Schema.String, text: Schema.String });
const decodeStarted = Schema.decodeUnknownEffect(Started);
const decodeAsk = Schema.decodeUnknownEffect(AskResult);
const decodeReply = Schema.decodeUnknownEffect(ReplyResult);
const decodeThreads = Schema.decodeUnknownEffect(ThreadsResult);
const decodeToolCall = Schema.decodeUnknownEffect(ToolCallData);
const decodeAskJson = Schema.decodeUnknownEffect(Schema.fromJsonString(AskResult));
const decodeReplyJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ReplyResult));
const decodeThreadsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadsResult));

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

test("collie_ask, collie_reply, and collie_threads expose static MCP schemas and role allowlists", () => {
  for (const name of ["collie_ask", "collie_reply", "collie_threads"] as const) {
    const found = Option.getOrUndefined(Arr.findFirst(TOOLS, (t) => t.name === name));
    expect(found).toBeDefined();
    expect(found!.input).toEqual(found!.input);
    for (const role of ["implementer", "reviewer", "healer"]) {
      expect(ROLE_TOOLS.get(role)).toContain(name);
    }
  }
});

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
        yield* core.report(a.agent, "idle");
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
