import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { hostname } from "node:os";
import { Clock, Effect, FileSystem, Queue, Schema, Stream } from "effect";
import type { Cause } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { opencodeEntries } from "../../../src/catalogue-model";
import { DEFAULT_MODEL } from "../../../src/harness-choice";
import { stringifyJson } from "../../../src/json";
import { createSession, interruptSession, promptAsync, sessionIsHere } from "../../../src/opencode";
import { isString } from "../../../src/schema";
import { standingDirectionContext } from "../../../src/standing-direction";
import type { AguiEvent } from "../shared/agui";
import { ends } from "../shared/agui";
import type { ListedModel } from "./claude-models";
import type { ChatEndpoint } from "./chat-endpoint";
import type { ChatDriver, ContentBlock, DriverContext, DriverSession, TurnCost } from "./driver";
import type { FlockChat } from "./flock-tools";
import { childEnv, which } from "./login-env";
import { noticedContext, placementContext, systemPrompt } from "./session";

const TokenUsage = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cache: Schema.Struct({ read: Schema.Finite, write: Schema.Finite }),
});

const ToolContent = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    text: Schema.optionalKey(Schema.String),
  }),
);

const OcEvent = Schema.Struct({
  type: Schema.String,
  data: Schema.optionalKey(
    Schema.Struct({
      sessionID: Schema.optionalKey(Schema.String),
      assistantMessageID: Schema.optionalKey(Schema.String),
      id: Schema.optionalKey(Schema.String),
      name: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
      delta: Schema.optionalKey(Schema.String),
      input: Schema.optionalKey(Schema.Unknown),
      content: Schema.optionalKey(ToolContent),
      tokens: Schema.optionalKey(TokenUsage),
      error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
    }),
  ),
});
const decodeOcEvent = Schema.decodeUnknownOption(Schema.fromJsonString(OcEvent));

const SessionMap = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      sessionId: Schema.String,
      title: Schema.String,
      at: Schema.Finite,
    }),
  ),
);
type SessionMapType = Schema.Schema.Type<typeof SessionMap>;

export interface OpenCodeAguiState {
  readonly thread: string;
  readonly sessionId: string;
  readonly turns: number;
  readonly run: string | null;
  readonly message: string;
  readonly openText: string | null;
  readonly openReasoning: string | null;
  readonly openTool: string | null;
  readonly startedAt: number;
  readonly lastTurn: TurnCost | undefined;
}

export const opencodeStartState: (thread: string, sessionId: string) => OpenCodeAguiState = (
  thread,
  sessionId,
) => ({
  thread,
  sessionId,
  turns: 0,
  run: null,
  message: "",
  openText: null,
  openReasoning: null,
  openTool: null,
  startedAt: 0,
  lastTurn: undefined,
});

const closeBlocks = (state: OpenCodeAguiState) => {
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
  if (state.openTool !== null) {
    out.push({ type: "TOOL_CALL_END", toolCallId: state.openTool });
  }
  return [{ ...state, openReasoning: null, openText: null, openTool: null }, out] as const;
};

export const opencodeStep = (state: OpenCodeAguiState, jsonLine: string, nowMs = 0) => {
  const empty: ReadonlyArray<AguiEvent> = [];
  const decoded = decodeOcEvent(jsonLine);
  if (Option.isNone(decoded)) {
    return [state, empty] as const;
  }
  const ev = decoded.value;
  const data = ev.data;
  if (data?.sessionID !== state.sessionId) {
    return [state, empty] as const;
  }

  let now = state;
  const emitted: Array<AguiEvent> = [];
  const ensureRun = () => {
    if (now.run === null) {
      const run = `${now.thread}:${now.turns + 1}`;
      now = { ...now, turns: now.turns + 1, run, startedAt: nowMs, lastTurn: undefined };
      emitted.push({ type: "RUN_STARTED", threadId: now.thread, runId: run });
    }
    return now.run!;
  };

  switch (ev.type) {
    case "session.execution.started":
      ensureRun();
      return [now, emitted] as const;
    case "session.step.started":
      ensureRun();
      return [{ ...now, message: data.assistantMessageID ?? now.message }, emitted] as const;
    case "session.reasoning.started": {
      const run = ensureRun();
      const id = `${now.message || run}:reasoning`;
      now = { ...now, openReasoning: id };
      emitted.push(
        { type: "REASONING_START", messageId: id },
        { type: "REASONING_MESSAGE_START", messageId: id, role: "reasoning" },
      );
      return [now, emitted] as const;
    }
    case "session.reasoning.delta": {
      const run = ensureRun();
      const delta = data.delta ?? data.text ?? "";
      if (delta === "") {
        return [now, emitted] as const;
      }
      let reasoningId = now.openReasoning;
      if (reasoningId === null) {
        reasoningId = `${now.message || run}:reasoning`;
        now = { ...now, openReasoning: reasoningId };
        emitted.push(
          { type: "REASONING_START", messageId: reasoningId },
          { type: "REASONING_MESSAGE_START", messageId: reasoningId, role: "reasoning" },
        );
      }
      emitted.push({ type: "REASONING_MESSAGE_CONTENT", messageId: reasoningId, delta });
      return [now, emitted] as const;
    }
    case "session.reasoning.ended": {
      if (now.openReasoning !== null) {
        emitted.push(
          { type: "REASONING_MESSAGE_END", messageId: now.openReasoning },
          { type: "REASONING_END", messageId: now.openReasoning },
        );
        now = { ...now, openReasoning: null };
      }
      return [now, emitted] as const;
    }
    case "session.text.started": {
      const run = ensureRun();
      const id = `${now.message || run}:text`;
      now = { ...now, openText: id };
      emitted.push({ type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" });
      return [now, emitted] as const;
    }
    case "session.text.delta": {
      const run = ensureRun();
      const delta = data.delta ?? data.text ?? "";
      if (delta === "") {
        return [now, emitted] as const;
      }
      let textId = now.openText;
      if (textId === null) {
        textId = `${now.message || run}:text`;
        now = { ...now, openText: textId };
        emitted.push({ type: "TEXT_MESSAGE_START", messageId: textId, role: "assistant" });
      }
      emitted.push({ type: "TEXT_MESSAGE_CONTENT", messageId: textId, delta });
      return [now, emitted] as const;
    }
    case "session.text.ended": {
      if (now.openText !== null) {
        emitted.push({ type: "TEXT_MESSAGE_END", messageId: now.openText });
        now = { ...now, openText: null };
      }
      return [now, emitted] as const;
    }
    case "session.tool.called": {
      const run = ensureRun();
      const [closed, events] = closeBlocks(now);
      now = closed;
      emitted.push(...events);
      const callId = data.id ?? `${run}:tool`;
      const toolName = data.name ?? "tool";
      emitted.push({
        type: "TOOL_CALL_START",
        toolCallId: callId,
        toolCallName: toolName,
        parentMessageId: data.assistantMessageID ?? now.message,
      });
      if (data.input !== undefined) {
        const encoded = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
          data.input,
        );
        if (Option.isSome(encoded)) {
          emitted.push({ type: "TOOL_CALL_ARGS", toolCallId: callId, delta: encoded.value });
        }
      }
      emitted.push({ type: "TOOL_CALL_END", toolCallId: callId });
      return [now, emitted] as const;
    }
    case "session.tool.success": {
      const callId = data.id ?? "";
      if (callId === "") {
        return [now, emitted] as const;
      }
      const text = Arr.join(
        Arr.flatMap(data.content ?? [], (item) => (item.text === undefined ? [] : [item.text])),
        "\n",
      );
      emitted.push({
        type: "TOOL_CALL_RESULT",
        toolCallId: callId,
        messageId: `${callId}:result`,
        content: text,
        role: "tool",
      });
      return [now, emitted] as const;
    }
    case "session.tool.failed": {
      const callId = data.id ?? "";
      if (callId === "") {
        return [now, emitted] as const;
      }
      emitted.push({
        type: "TOOL_CALL_RESULT",
        toolCallId: callId,
        messageId: `${callId}:result`,
        content: data.error?.message ?? "Tool failed",
        role: "tool",
      });
      return [now, emitted] as const;
    }
    case "session.step.ended": {
      if (data.tokens !== undefined) {
        const prev = now.lastTurn?.usage;
        const nextCost: TurnCost = {
          duration_ms: Math.max(0, nowMs - now.startedAt),
          usage: {
            input_tokens: (prev?.input_tokens ?? 0) + data.tokens.input,
            output_tokens: (prev?.output_tokens ?? 0) + data.tokens.output + data.tokens.reasoning,
            cache_read_input_tokens: (prev?.cache_read_input_tokens ?? 0) + data.tokens.cache.read,
            cache_creation_input_tokens:
              (prev?.cache_creation_input_tokens ?? 0) + data.tokens.cache.write,
          },
        };
        now = { ...now, lastTurn: nextCost };
      }
      return [now, emitted] as const;
    }
    case "session.execution.succeeded":
    case "session.execution.interrupted": {
      const run = ensureRun();
      const [closed, events] = closeBlocks(now);
      now = closed;
      emitted.push(...events, { type: "RUN_FINISHED", threadId: now.thread, runId: run });
      return [{ ...now, run: null }, emitted] as const;
    }
    case "session.execution.failed": {
      const run = ensureRun();
      const [closed, events] = closeBlocks(now);
      now = closed;
      emitted.push(...events, {
        type: "RUN_ERROR",
        runId: run,
        message: data.error?.message ?? "OpenCode turn failed",
      });
      return [{ ...now, run: null }, emitted] as const;
    }
    default:
      return [now, emitted] as const;
  }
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

const OPENCODE_LISTENING = /http:\/\/127\.0\.0\.1:(\d+)/;

export const readOpencodeModels = Effect.fn("OpenCode.models")(function* (cwd: string) {
  const binary = which("opencode");
  if (binary === null) {
    return yield* Effect.fail("opencode is not installed on this computer");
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
    return yield* Effect.fail(`opencode models exited ${code}: ${Str.trim(err || out)}`);
  }
  const entries = opencodeEntries(out);
  if (entries === null) {
    return yield* Effect.fail("opencode models answered in a shape Collie does not read");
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

export type OpenCodeDriverContext = Omit<DriverContext, "flock"> & {
  readonly flock: Pick<FlockChat, "scope" | "standingDirection">;
};

export const opencodeDriver: (
  context: OpenCodeDriverContext,
  endpoint: ChatEndpoint,
  command?: ReadonlyArray<string> | null,
) => ChatDriver = (
  context,
  endpoint,
  command = which("opencode") === null ? null : [which("opencode")!],
) => {
  const mapFile = `${context.dir}/opencode-sessions.json`;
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
  const saveSession = (id: string, sessionId: string, title: string) =>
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
            [id]: { sessionId, title: pipe(title, Str.slice(0, 80)), at: now },
          };
          yield* fs.makeDirectory(context.dir, { recursive: true });
          const encoded = yield* Schema.encodeEffect(SessionMap)(next).pipe(Effect.orDie);
          yield* fs.writeFileString(mapFile, encoded);
        }).pipe(Effect.ignore),
      ),
    );

  return {
    installed: command !== null,
    open: Effect.fnUntraced(function* (id, model) {
      const { url, token } = yield* endpoint.start;
      const password = yield* Effect.promise(() =>
        context.run(Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4())),
      );
      const mcpServers = {
        servers: {
          collie: {
            type: "remote",
            url,
            headers: { Authorization: `Bearer ${token}` },
            disabled: false,
          },
        },
      };
      const configContent =
        model !== DEFAULT_MODEL && model !== ""
          ? stringifyJson({ model, mcp: mcpServers })
          : stringifyJson({ mcp: mcpServers });
      const server = Bun.spawn(
        [...(command ?? []), "serve", "--hostname", "127.0.0.1", "--port", "0"],
        {
          cwd: context.cwd(),
          env: {
            ...childEnv(),
            OPENCODE_SERVER_PASSWORD: password,
            OPENCODE_CONFIG_CONTENT: configContent,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const shutdown = Effect.sync(() => {
        try {
          server.kill();
        } catch {
          // WARNING: server may already have exited.
        }
      });
      yield* Effect.addFinalizer(() => shutdown);

      const base = yield* Stream.fromReadableStream({
        evaluate: () => server.stdout,
        onError: String,
      }).pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.map((line) => OPENCODE_LISTENING.exec(line)),
        Stream.filter((matched): matched is RegExpExecArray => matched !== null),
        Stream.map((matched) => `http://127.0.0.1:${matched[1]}`),
        Stream.runHead,
        Effect.timeoutOption("30 seconds"),
        Effect.map(Option.flatten),
        Effect.catchCause(() => Effect.succeed(Option.none<string>())),
      );
      if (Option.isNone(base)) {
        yield* shutdown;
        const output = yield* Queue.unbounded<AguiEvent, Cause.Done>();
        yield* Queue.offer(output, {
          type: "RUN_ERROR",
          runId: `${id}:0`,
          message: "opencode serve did not start within 30s",
        });
        yield* Queue.end(output);
        const failed: DriverSession = {
          conversation: () => id,
          offer: () => Effect.void,
          events: Stream.fromQueue(output),
          interrupt: Effect.void,
          close: shutdown,
          lastTurn: () => undefined,
          limited: () => false,
        };
        return failed;
      }
      const serverUrl = base.value;
      const saved = yield* readSessions;
      const prior = saved[id]?.sessionId;
      let sessionId = prior;
      let resumed = false;
      if (sessionId !== undefined) {
        const ok = yield* sessionIsHere(serverUrl, sessionId, context.cwd(), password).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (ok) {
          resumed = true;
        } else {
          sessionId = undefined;
        }
      }
      if (sessionId === undefined) {
        sessionId = yield* createSession(serverUrl, password).pipe(Effect.orDie);
      }
      const activeSessionId = sessionId;

      let state = opencodeStartState(id, activeSessionId);
      let firstTurn = !resumed;
      const output = yield* Queue.unbounded<AguiEvent, Cause.Done>();

      const sseRequest = HttpClientRequest.get(`${serverUrl}/api/event`).pipe(
        HttpClientRequest.setHeader("authorization", `Basic ${btoa(`opencode:${password}`)}`),
        HttpClientRequest.setHeader("accept", "text/event-stream"),
      );
      yield* HttpClient.execute(sseRequest).pipe(
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) => pipe(line, Str.startsWith("data:"))),
            Stream.map((line) => Str.trim(pipe(line, Str.slice(5)))),
            Stream.runForEach((payload) =>
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const [next, events] = opencodeStep(state, payload, nowMs);
                state = next;
                for (const ev of events) {
                  if (ends(ev)) {
                    yield* endpoint.finish;
                  }
                  yield* Queue.offer(output, ev);
                }
              }),
            ),
          ),
        ),
        Effect.provide(FetchHttpClient.layer),
        Effect.ignoreCause,
        Effect.ensuring(Queue.end(output)),
        Effect.forkScoped,
      );

      const session: DriverSession = {
        conversation: () => activeSessionId,
        offer: (content) =>
          Effect.gen(function* () {
            yield* endpoint.begin;
            const raw = flattenContent(content);
            if (firstTurn) {
              yield* saveSession(id, activeSessionId, raw || "OpenCode chat");
            }
            const parts: Array<string> = [];
            if (firstTurn) {
              firstTurn = false;
              parts.push(systemPrompt(hostname(), context.flock.scope));
              const standing = standingDirectionContext(context.flock.standingDirection());
              if (standing !== undefined && standing !== "") {
                parts.push(standing);
              }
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
            yield* promptAsync(serverUrl, activeSessionId, Arr.join(parts, "\n\n"), password).pipe(
              Effect.catch((err) =>
                Effect.gen(function* () {
                  yield* endpoint.finish;
                  yield* Queue.offer(output, {
                    type: "RUN_ERROR",
                    runId: state.run ?? `${id}:${state.turns + 1}`,
                    message: err.message,
                  });
                }),
              ),
            );
          }),
        events: Stream.fromQueue(output),
        interrupt: interruptSession(serverUrl, activeSessionId, password).pipe(Effect.ignore),
        close: shutdown,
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
    transcriptPath: () => Effect.succeed(null),
  };
};
