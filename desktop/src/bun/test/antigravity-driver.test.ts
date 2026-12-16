import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { agyStartState, agyStep, antigravityDriver, mcpBridgeScript } from "../antigravity-driver";
import type { AntigravityDriverContext } from "../antigravity-driver";
import type { ChatEndpoint } from "../chat-endpoint";
import { stringifyJson } from "../../../../src/json";
import { runEffect } from "../../../../test/support/effect";

const feed = (lines: ReadonlyArray<object>) => {
  let state = agyStartState("chat-1");
  const out = [];
  for (const line of lines) {
    const [next, events] = agyStep(state, stringifyJson(line));
    state = next;
    out.push(...events);
  }
  return { state, events: out };
};

test("agyStep maps init, thinking, text deltas, tool calls/results, usage, and turn completion to AG-UI", () => {
  const { state, events } = feed([
    { event: "init", conversation_id: "conv-123" },
    {
      event: "step_update",
      step_update: { step_index: 0, state: "DONE", step_type: "user_input" },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        thinking_delta: "Checking ",
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Hello ",
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "world",
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "list_dir",
        tool_info: { name: "list_dir", parameters: { DirectoryPath: "/tmp" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "list_dir",
        tool_info: { name: "list_dir", output: "a.txt\nb.txt" },
      },
    },
    {
      event: "result",
      result: {
        conversation_id: "conv-123",
        status: "SUCCESS",
        duration_seconds: 1.5,
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          thinking_tokens: 10,
          cache_read_tokens: 50,
        },
      },
    },
  ]);

  expect(state.conversationId).toBe("conv-123");
  expect(state.lastTurn).toEqual({
    duration_ms: 1500,
    usage: {
      input_tokens: 100,
      output_tokens: 30,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
    },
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
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "TOOL_CALL_START",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_END",
    "TOOL_CALL_RESULT",
    "RUN_FINISHED",
  ]);
});

test("agyStep emits RUN_ERROR when agy returns an ERROR result", () => {
  const { events } = feed([
    {
      event: "result",
      result: {
        conversation_id: "conv-err",
        status: "ERROR",
        error: "quota exceeded",
      },
    },
  ]);
  expect(events).toEqual([
    { type: "RUN_STARTED", threadId: "chat-1", runId: "chat-1:1" },
    { type: "RUN_ERROR", runId: "chat-1:1", message: "quota exceeded" },
  ]);
});

test("antigravityDriver spawns multi-turn NDJSON process, streams AG-UI events, and saves conversation for resume", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-drv-" });
      const fakeAgy = `${dir}/fake-agy.js`;
      yield* fs.writeFileString(
        fakeAgy,
        `#!${process.execPath}
const args = process.argv.slice(2);
const cid = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "conv-fresh";
console.log(JSON.stringify({ event: "init", conversation_id: cid }));
let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.event === "user") {
      console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "pong:" + cid } }));
      console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", duration_seconds: 0.2, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0 } } }));
    }
  }
}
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
      const context: AntigravityDriverContext = {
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
      const driver = antigravityDriver(context, endpoint, [fakeAgy]);
      expect(driver.installed).toBe(true);

      const session = yield* driver.open("chat-a", "Gemini 3.8 Flash (Low)", null);
      yield* session.offer("hello");
      const firstTurn = yield* session.events.pipe(
        Stream.takeUntil((ev) => ev.type === "RUN_FINISHED"),
        Stream.runCollect,
      );
      expect(
        Arr.some(
          firstTurn,
          (ev) => ev.type === "TEXT_MESSAGE_CONTENT" && ev.delta === "pong:conv-fresh",
        ),
      ).toBe(true);
      expect(session.conversation()).toBe("conv-fresh");
      yield* session.close;

      const resumed = yield* driver.open("chat-a", "Gemini 3.8 Flash (Low)", null);
      yield* resumed.offer("second");
      const secondTurn = yield* resumed.events.pipe(
        Stream.takeUntil((ev) => ev.type === "RUN_FINISHED"),
        Stream.runCollect,
      );
      expect(
        Arr.some(
          secondTurn,
          (ev) => ev.type === "TEXT_MESSAGE_CONTENT" && ev.delta === "pong:conv-fresh",
        ),
      ).toBe(true);
      yield* resumed.close;
    }).pipe(Effect.scoped),
  ));

test("mcpBridgeScript uses resolved JS runtime with process.stdin and falls back to curl", () => {
  const js = mcpBridgeScript("http://127.0.0.1:9999/mcp", "secret", "/usr/bin/node");
  expect(Str.startsWith("#!/usr/bin/node\n")(js)).toBe(true);
  expect(js).toContain("process.stdin");
  expect(js).not.toContain("Bun.stdin");
  expect(js).not.toContain("collie-core");

  const sh = mcpBridgeScript("http://127.0.0.1:9999/mcp", "secret", null);
  expect(Str.startsWith("#!/bin/sh\n")(sh)).toBe(true);
  expect(sh).toContain("curl -sS -X POST 'http://127.0.0.1:9999/mcp'");
  expect(sh).toContain("'Authorization: Bearer secret'");
});
