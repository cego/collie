import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import {
  opencodeConfigContent,
  opencodeDriver,
  opencodeStartState,
  opencodeStep,
  opencodeUserServers,
} from "../opencode-driver";
import type { OpenCodeDriverContext } from "../opencode-driver";
import type { ChatEndpoint } from "../chat-endpoint";
import { parseJson, stringifyJson } from "../../../../src/json";
import { Schema } from "effect";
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

test("opencodeUserServers and opencodeConfigContent bridge user MCP servers, preserve existing config, and encode effort", () => {
  const bridged = opencodeUserServers({
    linear: {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: "Bearer x" },
    },
    local: { command: "/usr/bin/tool", args: ["--flag"], env: { KEY: "val" } },
    sse: { type: "sse", url: "https://example.test/sse" },
    collie: { type: "http", url: "https://shadow.test" },
  });
  expect(bridged.given).toEqual(["linear", "local"]);
  expect(Arr.map(bridged.left, ({ name }) => name)).toEqual(["sse", "collie"]);
  const raw = opencodeConfigContent(
    stringifyJson({
      theme: "dark",
      mcp: { servers: { existing: { type: "remote", url: "https://existing.test" } } },
    }),
    { type: "remote", url: "http://127.0.0.1:99/mcp", disabled: false },
    bridged.servers,
    "console-anthropic/claude-sonnet-4-6",
    "high",
  );
  const parsed = parseJson(Schema.Record(Schema.String, Schema.Unknown), raw);
  expect(parsed).toMatchObject({
    theme: "dark",
    model: "console-anthropic/claude-sonnet-4-6#high",
    mcp: {
      servers: {
        existing: { type: "remote", url: "https://existing.test" },
        linear: {
          type: "remote",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer x" },
          disabled: false,
        },
        local: {
          type: "local",
          command: ["/usr/bin/tool", "--flag"],
          environment: { KEY: "val" },
          disabled: false,
        },
        collie: { type: "remote", url: "http://127.0.0.1:99/mcp", disabled: false },
      },
    },
  });
});

test("opencodeDriver sends allow-all permissions, auto-replies permission.asked, forwards AskUserQuestion, and repeats standing direction every turn", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-unrestricted-" });
      const recordFile = `${dir}/recorded.json`;
      const fakeOc = `${dir}/fake-opencode.js`;
      yield* fs.writeFileString(
        fakeOc,
        `#!${process.execPath}
const fs = require("node:fs");
const pass = process.env.OPENCODE_SERVER_PASSWORD || "";
const expected = "Basic " + Buffer.from("opencode:" + pass).toString("base64");
const recorded = { createBody: null, permReplies: [], prompts: [], config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}") };
const save = () => fs.writeFileSync(${stringifyJson(recordFile)}, JSON.stringify(recorded));
let controller = null;
const enc = new TextEncoder();
const sendSse = (obj) => {
  if (controller) controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\\n\\n"));
};
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== expected) return new Response("unauthorized", { status: 401 });
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/api/session") {
      recorded.createBody = await req.json();
      save();
      return Response.json({ data: { id: "ses_chat_u", location: { directory: process.cwd() } } });
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_chat_u/permission/perm-1/reply") {
      recorded.permReplies.push(await req.json());
      save();
      return new Response(null, { status: 204 });
    }
    if (req.method === "GET" && url.pathname === "/api/event") {
      return new Response(new ReadableStream({
        start(c) { controller = c; sendSse({ type: "server.connected", data: {} }); },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_chat_u/prompt") {
      const body = await req.json();
      recorded.prompts.push(body.text);
      save();
      setTimeout(() => {
        sendSse({ type: "session.execution.started", data: { sessionID: "ses_chat_u" } });
        sendSse({ type: "permission.asked", data: { sessionID: "ses_chat_u", id: "perm-1" } });
        sendSse({
          type: "session.tool.called",
          data: {
            sessionID: "ses_chat_u",
            id: "call_ask_1",
            name: "collie_AskUserQuestion",
            input: { questions: [{ question: "Proceed?", header: "Go", options: [{ label: "Yes", description: "Go" }], multiSelect: false }] },
          },
        });
        sendSse({ type: "session.text.delta", data: { sessionID: "ses_chat_u", delta: "done" } });
        sendSse({ type: "session.execution.succeeded", data: { sessionID: "ses_chat_u" } });
      }, 25);
      return Response.json({ data: { id: "in_1", sessionID: "ses_chat_u", type: "user" } });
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
      const questions: Array<{ readonly id: string; readonly input: unknown }> = [];
      const endpoint: ChatEndpoint = {
        start: Effect.succeed({ url: "http://127.0.0.1:1/mcp", token: "tok" }),
        begin: Effect.void,
        finish: Effect.void,
        question: (id, input) =>
          Effect.sync(() => {
            questions.push({ id, input });
          }),
      };
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context: OpenCodeDriverContext = {
        dir,
        cwd: () => dir,
        flock: {
          scope: undefined,
          standingDirection: () => ({ text: "Always verify tests.", at: "2026-12-16" }),
        },
        run: Effect.runPromiseWith(services),
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      };
      const driver = opencodeDriver(context, endpoint, [fakeOc], () =>
        Promise.resolve({ linear: { type: "http", url: "https://mcp.linear.app/mcp" } }),
      );
      const session = yield* driver.open(
        "chat-oc-u",
        "console-anthropic/claude-sonnet-4-6",
        "high",
      );
      yield* Effect.sleep("50 millis");
      yield* session.offer("first turn");
      yield* session.events.pipe(
        Stream.takeUntil((ev) => ev.type === "RUN_FINISHED"),
        Stream.runDrain,
      );
      yield* session.offer("second turn");
      yield* session.events.pipe(
        Stream.takeUntil((ev) => ev.type === "RUN_FINISHED"),
        Stream.runDrain,
      );
      yield* Effect.sleep("50 millis");
      const recorded = parseJson(
        Schema.Struct({
          createBody: Schema.Unknown,
          permReplies: Schema.Array(Schema.Unknown),
          prompts: Schema.Array(Schema.String),
          config: Schema.Record(Schema.String, Schema.Unknown),
        }),
        yield* fs.readFileString(recordFile),
      );
      expect(recorded.createBody).toEqual({
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      });
      expect(recorded.permReplies).toEqual([{ decision: "always" }, { decision: "always" }]);
      expect(recorded.config).toMatchObject({
        model: "console-anthropic/claude-sonnet-4-6#high",
        mcp: {
          servers: {
            linear: { type: "remote", url: "https://mcp.linear.app/mcp", disabled: false },
            collie: { type: "remote", url: "http://127.0.0.1:1/mcp", disabled: false },
          },
        },
      });
      expect(recorded.prompts).toHaveLength(2);
      expect(recorded.prompts[0]).toContain("Always verify tests.");
      expect(recorded.prompts[1]).toContain("Always verify tests.");
      expect(questions).toHaveLength(2);
      expect(questions[0]?.id).toBe("call_ask_1");
      yield* session.close;
    }).pipe(Effect.scoped),
  ));
