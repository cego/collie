import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { opencodeDriver, opencodeStartState, opencodeStep } from "../opencode-driver";
import type { OpenCodeDriverContext } from "../opencode-driver";
import type { ChatEndpoint } from "../chat-endpoint";
import { stringifyJson } from "../../../../src/json";
import { runEffect } from "../../../../test/support/effect";

const feed = (lines: ReadonlyArray<object>) => {
  let state = opencodeStartState("chat-1", "ses_main");
  const out = [];
  for (const line of lines) {
    const [next, events] = opencodeStep(state, stringifyJson(line), 1000);
    state = next;
    out.push(...events);
  }
  return { state, events: out };
};

test("opencodeStep maps v2 SSE events to AG-UI and ignores other sessions", () => {
  const { state, events } = feed([
    { type: "session.execution.started", data: { sessionID: "ses_other" } },
    { type: "session.execution.started", data: { sessionID: "ses_main" } },
    {
      type: "session.step.started",
      data: { sessionID: "ses_main", assistantMessageID: "msg_1" },
    },
    { type: "session.reasoning.delta", data: { sessionID: "ses_main", delta: "Thinking..." } },
    { type: "session.reasoning.ended", data: { sessionID: "ses_main" } },
    { type: "session.text.delta", data: { sessionID: "ses_main", delta: "Hi there" } },
    { type: "session.text.ended", data: { sessionID: "ses_main" } },
    {
      type: "session.tool.called",
      data: {
        sessionID: "ses_main",
        assistantMessageID: "msg_1",
        id: "call_1",
        name: "collie_status",
        input: { run: "r1" },
      },
    },
    {
      type: "session.tool.success",
      data: {
        sessionID: "ses_main",
        id: "call_1",
        content: [{ type: "text", text: "running" }],
      },
    },
    {
      type: "session.step.ended",
      data: {
        sessionID: "ses_main",
        assistantMessageID: "msg_1",
        tokens: { input: 200, output: 40, reasoning: 15, cache: { read: 80, write: 10 } },
      },
    },
    { type: "session.execution.succeeded", data: { sessionID: "ses_main" } },
  ]);

  expect(state.lastTurn?.usage).toEqual({
    input_tokens: 200,
    output_tokens: 55,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 10,
  });
  expect(Arr.map(events, (ev) => ev.type)).toEqual([
    "RUN_STARTED",
    "REASONING_START",
    "REASONING_MESSAGE_START",
    "REASONING_MESSAGE_CONTENT",
    "REASONING_MESSAGE_END",
    "REASONING_END",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "TOOL_CALL_START",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_END",
    "TOOL_CALL_RESULT",
    "RUN_FINISHED",
  ]);
});

test("opencodeStep resets lastTurn when a new run starts", () => {
  const { state } = feed([
    { type: "session.execution.started", data: { sessionID: "ses_main" } },
    {
      type: "session.step.ended",
      data: {
        sessionID: "ses_main",
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    },
    { type: "session.execution.succeeded", data: { sessionID: "ses_main" } },
    { type: "session.execution.started", data: { sessionID: "ses_main" } },
    {
      type: "session.step.ended",
      data: {
        sessionID: "ses_main",
        tokens: { input: 50, output: 10, reasoning: 5, cache: { read: 10, write: 0 } },
      },
    },
    { type: "session.execution.succeeded", data: { sessionID: "ses_main" } },
  ]);
  expect(state.lastTurn?.usage).toEqual({
    input_tokens: 50,
    output_tokens: 15,
    cache_read_input_tokens: 10,
    cache_creation_input_tokens: 0,
  });
});

test("opencodeStep emits RUN_ERROR on session.execution.failed", () => {
  const { events } = feed([
    {
      type: "session.execution.failed",
      data: { sessionID: "ses_main", error: { message: "provider down" } },
    },
  ]);
  expect(events).toEqual([
    { type: "RUN_STARTED", threadId: "chat-1", runId: "chat-1:1" },
    { type: "RUN_ERROR", runId: "chat-1:1", message: "provider down" },
  ]);
});

test("opencodeDriver manages a per-chat opencode serve, streams SSE turns, and shuts down cleanly", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-drv-" });
      const fakeOc = `${dir}/fake-opencode.js`;
      yield* fs.writeFileString(
        fakeOc,
        `#!${process.execPath}
const pw = process.env.OPENCODE_SERVER_PASSWORD ?? "";
const expected = "Basic " + btoa("opencode:" + pw);
let controller = null;
const enc = new TextEncoder();
const sendSse = (obj) => {
  if (controller) controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\\n\\n"));
};
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch(req) {
    if (req.headers.get("authorization") !== expected) {
      return new Response("unauthorized", { status: 401 });
    }
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/api/session") {
      return Response.json({ data: { id: "ses_chat_1", location: { directory: process.cwd() } } });
    }
    if (req.method === "GET" && url.pathname === "/api/session/ses_chat_1") {
      return Response.json({ data: { id: "ses_chat_1", location: { directory: process.cwd() } } });
    }
    if (req.method === "GET" && url.pathname === "/api/event") {
      return new Response(new ReadableStream({
        start(c) { controller = c; sendSse({ type: "server.connected", data: {} }); },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_chat_1/prompt") {
      setTimeout(() => {
        sendSse({ type: "session.execution.started", data: { sessionID: "ses_chat_1" } });
        sendSse({ type: "session.text.delta", data: { sessionID: "ses_chat_1", delta: "hello from v2" } });
        sendSse({ type: "session.execution.succeeded", data: { sessionID: "ses_chat_1" } });
      }, 20);
      return Response.json({ data: { id: "in_1", sessionID: "ses_chat_1", type: "user" } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("server listening on http://127.0.0.1:" + srv.port);
process.on("SIGTERM", () => { srv.stop(true); process.exit(0); });
setInterval(() => {}, 60_000);
`,
        { mode: 0o755 },
      );
      const endpoint: ChatEndpoint = {
        start: Effect.succeed({ url: "http://127.0.0.1:1/mcp", token: "tok" }),
        begin: Effect.void,
        finish: Effect.void,
        question: () => Effect.void,
      };
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context: OpenCodeDriverContext = {
        dir,
        cwd: () => dir,
        flock: {
          scope: undefined,
          standingDirection: () => undefined,
        },
        run: Effect.runPromiseWith(services),
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      };
      const driver = opencodeDriver(context, endpoint, [fakeOc]);
      expect(driver.installed).toBe(true);

      const session = yield* driver.open("chat-oc", "console-anthropic/claude-sonnet-4-6", null);
      expect(session.conversation()).toBe("ses_chat_1");
      yield* Effect.sleep("50 millis");
      yield* session.offer("say hi");
      const received = yield* session.events.pipe(
        Stream.takeUntil((ev) => ev.type === "RUN_FINISHED"),
        Stream.runCollect,
      );
      expect(
        Arr.some(
          received,
          (ev) => ev.type === "TEXT_MESSAGE_CONTENT" && ev.delta === "hello from v2",
        ),
      ).toBe(true);
      yield* session.close;
    }).pipe(Effect.scoped),
  ));
