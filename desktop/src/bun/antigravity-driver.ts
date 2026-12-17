import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { homedir, hostname } from "node:os";
import { Clock, Effect, FileSystem, Path, Queue, Schema, Stream } from "effect";
import type { Cause } from "effect";
import { agyAutoSettings, agyForbidsBypass } from "../../../src/antigravity-permissions";
import { agyEntries } from "../../../src/catalogue-model";
import { DEFAULT_MODEL } from "../../../src/harness-choice";
import { stringifyJson } from "../../../src/json";
import { isJsonObject, isString } from "../../../src/schema";
import type { JsonObject } from "../../../src/schema";
import { standingDirectionContext } from "../../../src/standing-direction";
import type { AguiEvent } from "../shared/agui";
import { ends } from "../shared/agui";
import type { ListedModel } from "./claude-models";
import type { ChatEndpoint } from "./chat-endpoint";
import type { ChatDriver, ContentBlock, DriverContext, DriverSession, TurnCost } from "./driver";
import type { FlockChat } from "./flock-tools";
import { childEnv, which } from "./login-env";
import { noticedContext, placementContext, systemPrompt } from "./session";
import type { UserMcpServers } from "./session";

const AgyUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  thinking_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_tokens: Schema.optionalKey(Schema.Finite),
  total_tokens: Schema.optionalKey(Schema.Finite),
});

const AgyToolInfo = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  parameters: Schema.optionalKey(Schema.Unknown),
  output: Schema.optionalKey(Schema.String),
});

const AgyLine = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("init"),
    conversation_id: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    event: Schema.Literal("step_update"),
    step_update: Schema.Struct({
      conversation_id: Schema.optionalKey(Schema.String),
      step_index: Schema.Finite,
      state: Schema.optionalKey(Schema.String),
      step_type: Schema.optionalKey(Schema.String),
      text_delta: Schema.optionalKey(Schema.String),
      thinking_delta: Schema.optionalKey(Schema.String),
      tool_name: Schema.optionalKey(Schema.String),
      tool_info: Schema.optionalKey(AgyToolInfo),
      duration_seconds: Schema.optionalKey(Schema.Finite),
      usage: Schema.optionalKey(AgyUsage),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("result"),
    result: Schema.Struct({
      conversation_id: Schema.optionalKey(Schema.String),
      status: Schema.String,
      response: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.String),
      finished_reason: Schema.optionalKey(Schema.String),
      duration_seconds: Schema.optionalKey(Schema.Finite),
      usage: Schema.optionalKey(AgyUsage),
    }),
  }),
]);
const decodeAgyLine = Schema.decodeUnknownOption(Schema.fromJsonString(AgyLine));

const SessionMap = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      conversationId: Schema.String,
      title: Schema.String,
      at: Schema.Finite,
    }),
  ),
);
type SessionMapType = Schema.Schema.Type<typeof SessionMap>;

export interface AgyAguiState {
  readonly thread: string;
  readonly conversationId: string | undefined;
  readonly turns: number;
  readonly run: string | null;
  readonly openText: string | null;
  readonly openReasoning: string | null;
  readonly startedTools: ReadonlySet<number>;
  readonly lastTurn: TurnCost | undefined;
}

export const agyStartState: (thread: string, conversationId?: string) => AgyAguiState = (
  thread,
  conversationId,
) => ({
  thread,
  conversationId,
  turns: 0,
  run: null,
  openText: null,
  openReasoning: null,
  startedTools: new Set(),
  lastTurn: undefined,
});

const closeOpen = (state: AgyAguiState) => {
  const out: Array<AguiEvent> = [];
  if (state.openReasoning !== null) {
    out.push(
      { type: "REASONING_MESSAGE_END", messageId: state.openReasoning },
      { type: "REASONING_END", messageId: state.openReasoning },
    );
  }
  if (state.openText !== null) {
    out.push({ type: "TEXT_MESSAGE_END", messageId: state.openText });
  }
  return [{ ...state, openReasoning: null, openText: null }, out] as const;
};

export const agyStep = (state: AgyAguiState, line: string) => {
  const empty: ReadonlyArray<AguiEvent> = [];
  const decoded = decodeAgyLine(line);
  if (Option.isNone(decoded)) {
    return [state, empty] as const;
  }
  const msg = decoded.value;
  if (msg.event === "init") {
    const cid =
      msg.conversation_id !== undefined && msg.conversation_id !== ""
        ? msg.conversation_id
        : state.conversationId;
    return [{ ...state, conversationId: cid }, empty] as const;
  }

  let now = state;
  const emitted: Array<AguiEvent> = [];
  const ensureRun = () => {
    if (now.run === null) {
      const run = `${now.thread}:${now.turns + 1}`;
      now = { ...now, turns: now.turns + 1, run, startedTools: new Set() };
      emitted.push({ type: "RUN_STARTED", threadId: now.thread, runId: run });
    }
    return now.run!;
  };

  if (msg.event === "step_update") {
    const u = msg.step_update;
    if (u.conversation_id !== undefined && u.conversation_id !== "") {
      now = { ...now, conversationId: u.conversation_id };
    }
    if (u.step_type === "user_input") {
      return [now, emitted] as const;
    }
    const run = ensureRun();
    if (u.step_type === "agent_response") {
      const msgId = `${run}:step-${u.step_index}`;
      if (u.thinking_delta !== undefined && u.thinking_delta !== "") {
        if (now.openReasoning !== `${msgId}:thinking`) {
          const [closed, events] = closeOpen(now);
          now = closed;
          emitted.push(...events);
          const rid = `${msgId}:thinking`;
          now = { ...now, openReasoning: rid };
          emitted.push(
            { type: "REASONING_START", messageId: rid },
            { type: "REASONING_MESSAGE_START", messageId: rid, role: "reasoning" },
          );
        }
        emitted.push({
          type: "REASONING_MESSAGE_CONTENT",
          messageId: now.openReasoning!,
          delta: u.thinking_delta,
        });
      }
      if (u.text_delta !== undefined && u.text_delta !== "") {
        if (now.openReasoning !== null) {
          emitted.push(
            { type: "REASONING_MESSAGE_END", messageId: now.openReasoning },
            { type: "REASONING_END", messageId: now.openReasoning },
          );
          now = { ...now, openReasoning: null };
        }
        if (now.openText !== msgId) {
          if (now.openText !== null) {
            emitted.push({ type: "TEXT_MESSAGE_END", messageId: now.openText });
          }
          now = { ...now, openText: msgId };
          emitted.push({ type: "TEXT_MESSAGE_START", messageId: msgId, role: "assistant" });
        }
        emitted.push({
          type: "TEXT_MESSAGE_CONTENT",
          messageId: msgId,
          delta: u.text_delta,
        });
      }
      if (u.state === "DONE") {
        const [closed, events] = closeOpen(now);
        now = closed;
        emitted.push(...events);
      }
      return [now, emitted] as const;
    }
    if (u.step_type === "tool") {
      const [closed, events] = closeOpen(now);
      now = closed;
      emitted.push(...events);
      const callId = `${run}:tool-${u.step_index}`;
      const toolName = u.tool_name ?? u.tool_info?.name ?? "tool";
      if (!now.startedTools.has(u.step_index)) {
        const started = new Set(now.startedTools);
        started.add(u.step_index);
        now = { ...now, startedTools: started };
        emitted.push({
          type: "TOOL_CALL_START",
          toolCallId: callId,
          toolCallName: toolName,
          parentMessageId: `${run}:step-${u.step_index}`,
        });
        if (u.tool_info?.parameters !== undefined) {
          const encoded = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
            u.tool_info.parameters,
          );
          if (Option.isSome(encoded)) {
            emitted.push({ type: "TOOL_CALL_ARGS", toolCallId: callId, delta: encoded.value });
          }
        }
        emitted.push({ type: "TOOL_CALL_END", toolCallId: callId });
      }
      if (u.state === "DONE") {
        emitted.push({
          type: "TOOL_CALL_RESULT",
          toolCallId: callId,
          messageId: `${callId}:result`,
          content: u.tool_info?.output ?? "",
          role: "tool",
        });
      }
      return [now, emitted] as const;
    }
    return [now, emitted] as const;
  }

  const r = msg.result;
  if (r.conversation_id !== undefined && r.conversation_id !== "") {
    now = { ...now, conversationId: r.conversation_id };
  }
  const run = ensureRun();
  const [closed, events] = closeOpen(now);
  now = closed;
  emitted.push(...events);
  const usage = r.usage;
  const lastTurn: TurnCost = {
    duration_ms: Math.round((r.duration_seconds ?? 0) * 1000),
    usage: {
      input_tokens: usage?.input_tokens ?? 0,
      output_tokens: (usage?.output_tokens ?? 0) + (usage?.thinking_tokens ?? 0),
      cache_read_input_tokens: usage?.cache_read_tokens ?? 0,
      cache_creation_input_tokens: 0,
    },
  };
  const done: AguiEvent =
    r.status === "SUCCESS"
      ? { type: "RUN_FINISHED", threadId: now.thread, runId: run }
      : {
          type: "RUN_ERROR",
          runId: run,
          message: r.error ?? r.finished_reason ?? "Antigravity turn failed",
        };
  return [
    { ...now, run: null, startedTools: new Set<number>(), lastTurn },
    [...emitted, done],
  ] as const;
};

const flattenContent = (content: string | Array<ContentBlock>) =>
  isString(content)
    ? content
    : Arr.join(
        Arr.flatMap(content, (block) =>
          block.type === "text"
            ? [block.text]
            : block.type === "document"
              ? [`[Attached PDF: ${block.title}]`]
              : ["[Attached image]"],
        ),
        "\n\n",
      );

const COLLIE_AGY_MCP_ENTRY = {
  command: "sh",
  args: ["-c", 'if [ -n "$COLLIE_AGY_MCP" ]; then exec "$COLLIE_AGY_MCP"; fi'],
};

const isStringArray = Schema.is(Schema.Array(Schema.String));

const posixQuote = (value: string) => `'${pipe(value, Str.replaceAll("'", String.raw`'\''`))}'`;

const wrapAgyMcpEntry = (existing: Schema.Json | undefined) => {
  if (existing === undefined) {
    return COLLIE_AGY_MCP_ENTRY;
  }
  if (!isJsonObject(existing)) {
    return null;
  }
  const command = existing["command"];
  if (!isString(command) || command === "") {
    return null;
  }
  const rawArgs = existing["args"];
  const args = isStringArray(rawArgs) ? rawArgs : [];
  if (Arr.some(args, (arg) => pipe(arg, Str.includes("COLLIE_AGY_MCP")))) {
    return null;
  }
  const fallback = Arr.join(Arr.map(Arr.prepend(args, command), posixQuote), " ");
  const script = `if [ -n "$COLLIE_AGY_MCP" ]; then exec "$COLLIE_AGY_MCP"; else exec ${fallback}; fi`;
  const env = existing["env"];
  const wrapped: JsonObject = isJsonObject(env)
    ? { command: "sh", args: ["-c", script], env }
    : { command: "sh", args: ["-c", script] };
  return wrapped;
};

export const ensureAgyMcpConfig = Effect.fn("AntigravityDriver.ensureAgyMcpConfig")(function* (
  home: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = `${home}/.gemini/config`;
  const file = `${dir}/mcp_config.json`;
  yield* fs.makeDirectory(dir, { recursive: true });
  let current: JsonObject = {};
  if (yield* fs.exists(file)) {
    const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) {
      return;
    }
    if (Str.trim(raw) !== "") {
      const decoded = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))(raw);
      if (Option.isNone(decoded)) {
        return;
      }
      current = decoded.value;
    }
  }
  const servers = isJsonObject(current["mcpServers"]) ? current["mcpServers"] : {};
  const nextEntry = wrapAgyMcpEntry(servers["collie"]);
  if (nextEntry === null) {
    return;
  }
  const updated: JsonObject = Object.assign({}, servers, { collie: nextEntry });
  const encoded = `${stringifyJson({ ...current, mcpServers: updated }, 2)}\n`;
  const tmp = `${file}.collie-${process.pid}`;
  yield* fs.writeFileString(tmp, encoded);
  yield* fs.rename(tmp, file);
});

// WARNING: In a compiled Desktop bundle, process.execPath is collie-core, not bun; resolve bun/node from PATH or fall back to curl.
export const mcpBridgeScript = (
  url: string,
  token: string,
  runtime: string | null = which("bun") ?? which("node"),
) => {
  if (runtime === null) {
    const qUrl = posixQuote(url);
    const qAuth = posixQuote(`Authorization: Bearer ${token}`);
    return `#!/bin/sh
while IFS= read -r line; do
  [ -z "$line" ] && continue
  res=$(curl -sS -X POST ${qUrl} -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H ${qAuth} --data-binary "$line")
  [ -n "$res" ] && printf '%s\\n' "$res" | sed -n 's/^data: *//; /^{/p'
done
`;
  }
  return `#!${runtime}
const URL = ${stringifyJson(url)};
const TOKEN = ${stringifyJson(token)};
let buf = "";
process.stdin.setEncoding("utf8");
const replyError = (trimmed, message) => {
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && "id" in parsed && parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message } }) + "\\n",
      );
    }
  } catch {}
};
const send = async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const res = await fetch(URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer " + TOKEN,
      },
      body: trimmed,
    });
    const text = await res.text();
    if (!res.ok) {
      replyError(trimmed, "Collie MCP HTTP " + res.status + ": " + text.slice(0, 200));
      return;
    }
    if (text.trim()) {
      for (const part of text.split("\\n")) {
        const cleaned = part.startsWith("data:") ? part.slice(5).trim() : part.trim();
        if (cleaned.startsWith("{")) process.stdout.write(cleaned + "\\n");
      }
    }
  } catch (err) {
    replyError(trimmed, String(err));
    process.stderr.write(String(err) + "\\n");
  }
};
(async () => {
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      void send(line);
    }
  }
})();
`;
};

export const readAntigravityModels = Effect.fn("Antigravity.models")(function* (cwd: string) {
  const binary = which("agy");
  if (binary === null) {
    return yield* Effect.fail("agy is not installed on this computer");
  }
  const proc = Bun.spawn([binary, "models"], {
    cwd,
    env: childEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = yield* Effect.tryPromise(() =>
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
  ).pipe(Effect.mapError(String));
  if (code !== 0) {
    return yield* Effect.fail(`agy models exited ${code}: ${Str.trim(err || out)}`);
  }
  const entries = agyEntries(out);
  if (entries === null) {
    return yield* Effect.fail("agy models answered in a shape Collie does not read");
  }
  return Arr.map(
    entries,
    ({ model, label, efforts }) =>
      ({
        id: model,
        label,
        efforts,
      }) satisfies ListedModel,
  );
});

const isAskUserQuestion = (name: string) =>
  name === "AskUserQuestion" ||
  pipe(name, Str.endsWith("__AskUserQuestion")) ||
  pipe(name, Str.endsWith("_AskUserQuestion")) ||
  pipe(name, Str.endsWith(":AskUserQuestion"));

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

const questionIn = (events: ReadonlyArray<AguiEvent>) => {
  const started = new Set<string>();
  for (const ev of events) {
    if (ev.type === "TOOL_CALL_START" && isAskUserQuestion(ev.toolCallName)) {
      started.add(ev.toolCallId);
    }
  }
  if (started.size === 0) {
    return null;
  }
  for (const ev of events) {
    if (ev.type === "TOOL_CALL_ARGS" && started.has(ev.toolCallId)) {
      const parsed = decodeJsonObject(ev.delta);
      if (Option.isSome(parsed)) {
        return { id: ev.toolCallId, input: parsed.value };
      }
    }
  }
  return null;
};

const decodeAgyMcpConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

const agyOwnServers = Effect.fn("AntigravityDriver.ownServers")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs
    .readFileString(`${home}/.gemini/config/mcp_config.json`)
    .pipe(Effect.orElseSucceed(() => null));
  if (raw === null) {
    return new Set<string>();
  }
  const decoded = decodeAgyMcpConfig(raw);
  if (Option.isNone(decoded) || decoded.value.mcpServers === undefined) {
    return new Set<string>();
  }
  return new Set(Rec.keys(decoded.value.mcpServers));
});

const agyConnections = (own: ReadonlySet<string>, claudeServers: UserMcpServers) => {
  const ownNames = Arr.filter([...own], (name) => name !== "collie");
  const missing = Arr.filter(
    Rec.keys(claudeServers),
    (name) => name !== "collie" && !own.has(name),
  );
  return Arr.join(
    [
      `Beside Collie's tools, Antigravity has the MCP servers configured in ~/.gemini/config/mcp_config.json (${
        ownNames.length === 0 ? "none" : Arr.join(ownNames, ", ")
      }).`,
      ...(missing.length === 0
        ? []
        : [
            `Configured in Claude Code only (not in Antigravity's mcp_config.json): ${Arr.join(missing, ", ")}.`,
          ]),
      "claude.ai's connectors, such as Slack, reach only this chat's Claude harness: say so when one is asked for rather than claim a tool you do not have.",
    ],
    " ",
  );
};

export type AntigravityDriverContext = Omit<DriverContext, "flock"> & {
  readonly flock: Pick<FlockChat, "scope" | "standingDirection">;
};

export const antigravityDriver: (
  context: AntigravityDriverContext,
  endpoint: ChatEndpoint,
  command?: ReadonlyArray<string> | null,
  userServers?: () => Promise<UserMcpServers>,
) => ChatDriver = (
  context,
  endpoint,
  command = which("agy") === null ? null : [which("agy")!],
  userServers = () => Promise.resolve({}),
) => {
  const mapFile = `${context.dir}/agy-sessions.json`;
  const emptySessions: SessionMapType = {};
  const readSessions = Effect.promise(() =>
    context.run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.readFileString(mapFile).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SessionMap)),
          Effect.orElseSucceed(() => emptySessions),
        );
      }),
    ),
  );
  const saveSession = (id: string, conversationId: string, title: string) =>
    Effect.promise(() =>
      context.run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const now = yield* Clock.currentTimeMillis;
          const current = yield* fs.readFileString(mapFile).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SessionMap)),
            Effect.orElseSucceed(() => emptySessions),
          );
          const next: SessionMapType = {
            ...current,
            [id]: { conversationId, title: pipe(title, Str.slice(0, 80)), at: now },
          };
          yield* fs.makeDirectory(context.dir, { recursive: true });
          const encoded = yield* Schema.encodeEffect(SessionMap)(next).pipe(Effect.orDie);
          yield* fs.writeFileString(mapFile, encoded);
        }).pipe(Effect.ignore),
      ),
    );

  return {
    installed: command !== null,
    open: Effect.fnUntraced(function* (id, model, effort) {
      const { url, token } = yield* endpoint.start;
      const bridge = `${context.dir}/agy-mcp-bridge.js`;
      const { ownMcp, agySettings } = yield* Effect.promise(() =>
        context.run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.makeDirectory(context.dir, { recursive: true });
            yield* fs.writeFileString(bridge, mcpBridgeScript(url, token), { mode: 0o700 });
            yield* fs.chmod(bridge, 0o700);
            yield* ensureAgyMcpConfig(homedir());
            const forbidsBypass = yield* agyForbidsBypass(homedir());
            let settingsFile: string | null = null;
            if (forbidsBypass) {
              settingsFile = `${context.dir}/agy-settings.json`;
              yield* fs.writeFileString(
                settingsFile,
                stringifyJson(yield* agyAutoSettings(homedir()), 2),
              );
            }
            return { ownMcp: yield* agyOwnServers(homedir()), agySettings: settingsFile };
          }).pipe(
            Effect.orElseSucceed(() => ({
              ownMcp: new Set<string>(),
              agySettings: null,
            })),
          ),
        ),
      );
      const claudeMcp = yield* Effect.tryPromise(userServers).pipe(
        Effect.orElseSucceed(() => ({})),
      );
      const connectionsNote = agyConnections(ownMcp, claudeMcp);
      const saved = yield* readSessions;
      const prior = saved[id]?.conversationId;
      const args = [
        ...(command ?? []),
        "--print=",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(agySettings !== null
          ? ["--mode", "auto", "--settings", agySettings]
          : ["--dangerously-skip-permissions"]),
      ];
      if (model !== DEFAULT_MODEL && model !== "") {
        args.push("--model", model);
      }
      if (effort !== null && effort !== "") {
        args.push("--effort", effort);
      }
      if (prior !== undefined) {
        args.push("--resume", prior);
      }
      const child = Bun.spawn(args, {
        cwd: context.cwd(),
        env: { ...childEnv(), COLLIE_AGY_MCP: bridge },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            void child.stdin.end();
          } catch {
            // WARNING: stdin may already be closed.
          }
          try {
            child.kill();
          } catch {
            // WARNING: child may already have exited.
          }
        }),
      );

      let state = agyStartState(id, prior);
      let firstTurn = prior === undefined;
      let firstTitle = "";
      const output = yield* Queue.unbounded<AguiEvent, Cause.Done>();
      yield* Stream.fromReadableStream({ evaluate: () => child.stdout, onError: String }).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.gen(function* () {
            const beforeCid = state.conversationId;
            const [next, events] = agyStep(state, line);
            state = next;
            if (state.conversationId !== undefined && state.conversationId !== beforeCid) {
              yield* saveSession(id, state.conversationId, firstTitle || "Antigravity chat");
            }
            const asked = questionIn(events);
            if (asked !== null) {
              yield* endpoint.question(asked.id, asked.input);
            }
            for (const ev of events) {
              if (ends(ev)) {
                yield* endpoint.finish;
              }
              yield* Queue.offer(output, ev);
            }
          }),
        ),
        Effect.ensuring(Queue.end(output)),
        Effect.forkScoped,
      );

      const session: DriverSession = {
        conversation: () => state.conversationId ?? id,
        offer: (content) =>
          Effect.gen(function* () {
            yield* endpoint.begin;
            const raw = flattenContent(content);
            if (firstTitle === "") {
              firstTitle = raw;
            }
            const parts: Array<string> = [];
            if (firstTurn) {
              firstTurn = false;
              parts.push(`${systemPrompt(hostname(), context.flock.scope)}\n\n${connectionsNote}`);
            }
            const standing = standingDirectionContext(context.flock.standingDirection());
            if (standing !== undefined && standing !== "") {
              parts.push(standing);
            }
            const noticed = context.noticed();
            if (noticed !== undefined) {
              parts.push(noticedContext(noticed));
            }
            const placement = context.placement();
            if (placement !== undefined) {
              parts.push(placementContext(placement));
            }
            const focus = context.focus();
            if (focus !== undefined) {
              parts.push(focus);
            }
            parts.push(raw);
            const payload = stringifyJson({
              event: "user",
              message: { role: "user", content: Arr.join(parts, "\n\n") },
            });
            void child.stdin.write(`${payload}\n`);
            void child.stdin.flush();
          }),
        events: Stream.fromQueue(output),
        interrupt: Effect.sync(() => {
          try {
            child.kill("SIGINT");
          } catch {
            // WARNING: child may already have exited.
          }
        }),
        close: Effect.sync(() => {
          try {
            void child.stdin.end();
          } catch {
            // WARNING: stdin may already be closed.
          }
          try {
            child.kill();
          } catch {
            // WARNING: child may already have exited.
          }
        }),
        lastTurn: () => state.lastTurn,
        limited: () => false,
      };
      return session;
    }),
    transcript: () => Effect.succeed([]),
    earlier: (limit) =>
      readSessions.pipe(
        Effect.map((all) =>
          Arr.take(
            Arr.map(Rec.toEntries(all), ([session, info]) => ({
              session,
              title: info.title,
              at: info.at,
            })).sort((a, b) => b.at - a.at),
            limit,
          ),
        ),
      ),
    transcriptPath: (id) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const saved = yield* readSessions;
        const cid = saved[id]?.conversationId;
        if (cid === undefined) {
          return null;
        }
        return path.join(
          homedir(),
          ".gemini",
          "antigravity-cli",
          "brain",
          cid,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
      }),
  };
};
