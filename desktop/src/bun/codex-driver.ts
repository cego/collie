// WARNING: Codex mints its own thread ids, so codex-threads.json maps each conversation to its thread.
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { hostname } from "node:os";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
  flow,
  Result,
} from "effect";
import type { Cause } from "effect";
import type { AguiEvent } from "../shared/agui";
import { ends } from "../shared/agui";
import { CodexModelList, codexEntries } from "../../../src/catalogue-model";
import { CodexError, codexCodeModeArgs } from "../../../src/codex";
import { isNumber, isString } from "../../../src/schema";
import type { JsonObject } from "../../../src/schema";
import { standingDirectionContext } from "../../../src/standing-direction";
import type { ChatEndpoint } from "./chat-endpoint";
import type { ListedModel } from "./claude-models";
import type { ChatDriver, ContentBlock, DriverContext, TurnCost } from "./driver";
import { listedIn } from "./harness-lists";
import { childEnv, which } from "./login-env";
import { spawned } from "./machine";
import { codexConnections, codexServers, readCodexOwnServers } from "./codex-servers";
import { noticedContext, placementContext, systemPrompt, userMcpServersPath } from "./session";
import type { UserMcpServers } from "./session";
import { transcriptOf } from "./transcript";

const TOKEN_ENV = "COLLIE_CHAT_MCP_TOKEN";
const SERVER = "collie_desktop";
const TOOL_TIMEOUT = 24 * 60 * 60;
const CLIENT_INFO = { name: "collie_desktop", title: "Collie Desktop", version: "1" };
const NOTE = "[Desktop: context accompanying this message]";
const SIGNED_OUT =
  "Codex is not signed in on this computer: run `codex login` in a terminal, then send your message again.";
const SIGN_IN = "run `codex login` in a terminal, then send your message again.";
const NOT_INSTALLED = "codex is not installed or not on PATH on this computer";
const STDERR_TAIL = 4000;
const MCP_STARTUP_TIMEOUT = "15 seconds";

const encodeLine = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(
    Schema.Struct({ message: Schema.String, code: Schema.optionalKey(Schema.Finite) }),
  ),
});
type Message = typeof Message.Type;
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message));

interface Heard {
  readonly id: Message["id"];
  readonly method: string;
  readonly params: Schema.Json | undefined;
}

const readStderr = (from: ReadableStream<Uint8Array>, limit = STDERR_TAIL) =>
  Effect.gen(function* () {
    let text = "";
    const decoder = new TextDecoder();
    yield* Stream.fromReadableStream({
      evaluate: () => from,
      onError: () => undefined,
    }).pipe(
      Stream.runForEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          text = pipe_(text + decoder.decode(chunk, { stream: true }), Str.slice(-limit));
        }),
      ),
      Effect.ignore,
    );
    text = pipe_(text + decoder.decode(), Str.slice(-limit));
    return Str.trim(text);
  });

export const appServer = Effect.fnUntraced(function* (
  command: ReadonlyArray<string>,
  dir: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  const child = yield* spawned(() =>
    Bun.spawn([...command, "app-server", ...args], {
      cwd: dir,
      env: { ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  ).pipe(Effect.catchDefect(() => Effect.fail(new CodexError({ message: NOT_INSTALLED }))));
  const said = yield* readStderr(child.stderr).pipe(Effect.forkScoped);
  const heard = yield* Queue.unbounded<Heard, CodexError | Cause.Done>();
  const pending = new Map<number, Deferred.Deferred<Schema.Json, CodexError>>();
  let next = 0;
  let ended: CodexError | undefined;
  const send = (message: JsonObject) =>
    Effect.tryPromise(() => Promise.resolve(child.stdin.write(`${encodeLine(message)}\n`))).pipe(
      Effect.andThen(Effect.tryPromise(() => Promise.resolve(child.stdin.flush()))),
      Effect.ignore,
    );
  yield* Stream.fromReadableStream({ evaluate: () => child.stdout, onError: String }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach((line) => {
      const message = Option.getOrUndefined(decodeMessage(line));
      if (message === undefined) {
        return Effect.void;
      }
      if (message.method !== undefined) {
        return Queue.offer(heard, {
          id: message.id,
          method: message.method,
          params: message.params,
        });
      }
      const waiting = isNumber(message.id) ? pending.get(message.id) : undefined;
      if (waiting === undefined) {
        return Effect.void;
      }
      pending.delete(Number(message.id));
      return message.error === undefined
        ? Deferred.succeed(waiting, message.result ?? null)
        : Deferred.fail(waiting, new CodexError(message.error));
    }),
    Effect.ignore,
    Effect.andThen(
      Effect.gen(function* () {
        const code = yield* Effect.promise(() => child.exited);
        const why = new CodexError({
          message: Str.trim(yield* Fiber.join(said)) || `Codex ended its session (exit ${code}).`,
        });
        ended = why;
        for (const waiting of pending.values()) {
          yield* Deferred.fail(waiting, why);
        }
        pending.clear();
        yield* Queue.fail(heard, why);
      }),
    ),
    Effect.forkScoped,
  );
  const call = (method: string, params?: JsonObject) =>
    Effect.gen(function* () {
      if (ended !== undefined) {
        return yield* ended;
      }
      const id = ++next;
      const answered = yield* Deferred.make<Schema.Json, CodexError>();
      pending.set(id, answered);
      return yield* send({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined && { params }),
      }).pipe(
        Effect.andThen(Deferred.await(answered)),
        Effect.onInterrupt(() => Effect.sync(() => void pending.delete(id))),
      );
    });
  yield* call("initialize", { clientInfo: CLIENT_INFO });
  yield* send({ jsonrpc: "2.0", method: "initialized" });
  return {
    call,
    heard,
    refuse: (id: Heard["id"], method: string) =>
      id === undefined
        ? Effect.void
        : send({
            jsonrpc: "2.0",
            id,
            error: { code: -32_601, message: `Desktop's chat does not answer ${method}` },
          }),
    kill: () => child.kill(),
    pendingCount: () => pending.size,
  };
});
type AppServer = Effect.Success<ReturnType<typeof appServer>>;

const decoded = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: Schema.Json | undefined) =>
    decode(value).pipe(Effect.mapError((cause) => new CodexError({ message: String(cause) })));
};

const TextInput = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const isText = Schema.is(TextInput);
const Item = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  text: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.Array(Schema.String)),
  content: Schema.optionalKey(Schema.Array(Schema.Json)),
  server: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  arguments: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.NullOr(Schema.Struct({ content: Schema.Array(Schema.Json) }))),
  error: Schema.optionalKey(Schema.NullOr(Schema.Struct({ message: Schema.String }))),
  command: Schema.optionalKey(Schema.String),
  aggregatedOutput: Schema.optionalKey(Schema.NullOr(Schema.String)),
  changes: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  query: Schema.optionalKey(Schema.String),
});
type Item = typeof Item.Type;
const decodeItem = Schema.decodeUnknownOption(Schema.Struct({ item: Item }));
const decodeDelta = Schema.decodeUnknownOption(
  Schema.Struct({ itemId: Schema.String, delta: Schema.String }),
);
const decodeTurn = Schema.decodeUnknownOption(
  Schema.Struct({
    turn: Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      error: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            message: Schema.String,
            codexErrorInfo: Schema.optionalKey(Schema.NullOr(Schema.Json)),
          }),
        ),
      ),
    }),
  }),
);
const decodeUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    turnId: Schema.String,
    tokenUsage: Schema.Struct({
      last: Schema.Struct({
        inputTokens: Schema.Finite,
        cachedInputTokens: Schema.Finite,
        cacheWriteInputTokens: Schema.Finite,
        outputTokens: Schema.Finite,
      }),
    }),
  }),
);

type Tool = {
  readonly name: string;
  readonly args: Schema.Json;
  readonly output: string | undefined;
};

const toolOf = (item: Item) => {
  switch (item.type) {
    case "mcpToolCall": {
      const tool = item.tool ?? "";
      const name =
        item.server !== SERVER
          ? `mcp__${item.server}__${tool}`
          : tool === "AskUserQuestion"
            ? tool
            : `mcp__collie__${tool}`;
      const output =
        item.error?.message ??
        (item.result === undefined || item.result === null
          ? undefined
          : Arr.join(
              Arr.flatMap(item.result.content, (part) => (isText(part) ? [part.text] : [])),
              "\n",
            ));
      const called: Tool = { name, args: item.arguments ?? {}, output };
      return called;
    }
    case "commandExecution": {
      const tool: Tool = {
        name: "Bash",
        args: { command: item.command ?? "" },
        output: item.aggregatedOutput ?? undefined,
      };
      return tool;
    }
    case "fileChange": {
      const tool: Tool = {
        name: "Edit",
        args: { paths: Arr.map(item.changes ?? [], ({ path }) => path) },
        output: undefined,
      };
      return tool;
    }
    case "webSearch": {
      const tool: Tool = {
        name: "WebSearch",
        args: { query: item.query ?? "" },
        output: undefined,
      };
      return tool;
    }
    default:
      return undefined;
  }
};

const ZERO: TurnCost["usage"] = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

const codexEvents = (thread: string) => {
  let turn = 0;
  let turnId: string | undefined;
  let usage = ZERO;
  let limited = false;
  const texts = new Set<string>();
  const reasons = new Set<string>();
  const tools = new Set<string>();
  const runId = () => `${thread}:${turn}`;
  const startTool: (item: Item) => Array<AguiEvent> = (item) => {
    const tool = toolOf(item);
    if (tool === undefined || tools.has(item.id)) {
      return [];
    }
    tools.add(item.id);
    return [
      {
        type: "TOOL_CALL_START",
        toolCallId: item.id,
        toolCallName: tool.name,
        parentMessageId: runId(),
      },
      { type: "TOOL_CALL_ARGS", toolCallId: item.id, delta: encodeLine(tool.args) },
      { type: "TOOL_CALL_END", toolCallId: item.id },
    ];
  };
  const step: (method: string, params: Schema.Json | undefined) => ReadonlyArray<AguiEvent> = (
    method,
    params,
  ) => {
    switch (method) {
      case "item/agentMessage/delta":
        return Option.match(decodeDelta(params), {
          onNone: () => [],
          onSome: ({ itemId, delta }) =>
            [
              ...(texts.has(itemId)
                ? []
                : (texts.add(itemId),
                  [
                    {
                      type: "TEXT_MESSAGE_START" as const,
                      messageId: itemId,
                      role: "assistant" as const,
                    },
                  ])),
              { type: "TEXT_MESSAGE_CONTENT", messageId: itemId, delta },
            ] satisfies Array<AguiEvent>,
        });
      case "item/reasoning/summaryTextDelta":
        return Option.match(decodeDelta(params), {
          onNone: () => [],
          onSome: ({ itemId, delta }) =>
            [
              ...(reasons.has(itemId)
                ? []
                : (reasons.add(itemId),
                  [
                    { type: "REASONING_START" as const, messageId: itemId },
                    {
                      type: "REASONING_MESSAGE_START" as const,
                      messageId: itemId,
                      role: "reasoning" as const,
                    },
                  ])),
              { type: "REASONING_MESSAGE_CONTENT", messageId: itemId, delta },
            ] satisfies Array<AguiEvent>,
        });
      case "item/started":
        return Option.match(decodeItem(params), {
          onNone: () => [],
          onSome: ({ item }) => startTool(item),
        });
      case "item/completed":
        return Option.match(decodeItem(params), {
          onNone: () => [],
          onSome: ({ item }) => {
            if (item.type === "agentMessage") {
              if (texts.has(item.id)) {
                return [{ type: "TEXT_MESSAGE_END", messageId: item.id }];
              }
              if (item.text === undefined || item.text === "") {
                return [];
              }
              return [
                { type: "TEXT_MESSAGE_START", messageId: item.id, role: "assistant" },
                { type: "TEXT_MESSAGE_CONTENT", messageId: item.id, delta: item.text },
                { type: "TEXT_MESSAGE_END", messageId: item.id },
              ];
            }
            if (item.type === "reasoning") {
              return reasons.has(item.id)
                ? [
                    { type: "REASONING_MESSAGE_END", messageId: item.id },
                    { type: "REASONING_END", messageId: item.id },
                  ]
                : [];
            }
            const tool = toolOf(item);
            if (tool === undefined) {
              return [];
            }
            return [
              ...startTool(item),
              {
                type: "TOOL_CALL_RESULT",
                toolCallId: item.id,
                messageId: `${item.id}:result`,
                content: tool.output ?? "",
                role: "tool",
              },
            ];
          },
        });
      case "turn/started":
        Option.map(decodeTurn(params), ({ turn }) => (turnId = turn.id));
        return [];
      case "thread/tokenUsage/updated":
        Option.map(decodeUsage(params), ({ turnId: of, tokenUsage: { last } }) => {
          if (of !== turnId) {
            return;
          }
          usage = {
            input_tokens: usage.input_tokens + last.inputTokens - last.cachedInputTokens,
            output_tokens: usage.output_tokens + last.outputTokens,
            cache_read_input_tokens: usage.cache_read_input_tokens + last.cachedInputTokens,
            cache_creation_input_tokens:
              usage.cache_creation_input_tokens + last.cacheWriteInputTokens,
          };
        });
        return [];
      case "turn/completed":
        return Option.match(decodeTurn(params), {
          onNone: () => [],
          onSome: ({ turn: ended }) => {
            if (turnId !== undefined && ended.id !== turnId) {
              return [];
            }
            const error = ended.status === "failed" ? ended.error : undefined;
            if (error === undefined || error === null) {
              return [{ type: "RUN_FINISHED", threadId: thread, runId: runId() }];
            }
            limited = error.codexErrorInfo === "usageLimitExceeded";
            return [
              {
                type: "RUN_ERROR",
                runId: runId(),
                message:
                  error.codexErrorInfo === "unauthorized"
                    ? `${error.message}: ${SIGN_IN}`
                    : error.message,
              },
            ];
          },
        });
      default:
        return [];
    }
  };
  return {
    begin: () => {
      turn++;
      turnId = undefined;
      usage = ZERO;
      limited = false;
      texts.clear();
      reasons.clear();
      tools.clear();
      return { type: "RUN_STARTED", threadId: thread, runId: runId() } satisfies AguiEvent;
    },
    started: (id: string) => {
      turnId = id;
    },
    finished: () =>
      ({ type: "RUN_FINISHED", threadId: thread, runId: runId() }) satisfies AguiEvent,
    turnId: () => turnId,
    step,
    usage: () => usage,
    limited: () => limited,
  };
};

const inputOf = (content: string | ReadonlyArray<ContentBlock>, note: string) => {
  const blocks = isString(content) ? [{ type: "text" as const, text: content }] : content;
  const text = (words: string) => ({ type: "text", text: words, text_elements: [] });
  const partOf: (block: ContentBlock) => ReadonlyArray<JsonObject> = (block) => {
    if (block.type === "text") {
      return [text(block.text)];
    }
    if (block.type === "image") {
      return [
        {
          type: "image",
          url: `data:${block.source.media_type};base64,${block.source.data}`,
        },
      ];
    }
    return [];
  };
  return [...Arr.flatMap(blocks, partOf), ...(note === "" ? [] : [text(`${NOTE}\n${note}`)])];
};

const entryOf: (item: Item) => ReadonlyArray<Schema.Json> = (item) => {
  const of = { uuid: item.id, parent_tool_use_id: null };
  switch (item.type) {
    case "userMessage":
      return [
        {
          ...of,
          type: "user",
          message: {
            content: Arr.flatMap(item.content ?? [], (part) =>
              isText(part) && !pipe_(part.text, Str.startsWith(NOTE))
                ? [{ type: "text", text: part.text }]
                : [],
            ),
          },
        },
      ];
    case "agentMessage":
      return [
        {
          ...of,
          type: "assistant",
          message: { content: [{ type: "text", text: item.text ?? "" }] },
        },
      ];
    case "reasoning":
      return item.summary === undefined || item.summary.length === 0
        ? []
        : [
            {
              ...of,
              type: "assistant",
              message: {
                content: [{ type: "thinking", thinking: Arr.join(item.summary, "\n") }],
              },
            },
          ];
    default: {
      const tool = toolOf(item);
      if (tool === undefined) {
        return [];
      }
      return [
        {
          ...of,
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: item.id, name: tool.name, input: tool.args }],
          },
        },
        {
          ...of,
          uuid: `${item.id}:result`,
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: item.id, content: tool.output ?? "" }],
          },
        },
      ];
    }
  }
};

const entriesOf = (items: ReadonlyArray<Item>) => Arr.flatMap(items, entryOf);

const Threads = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeThreads = Schema.decodeUnknownEffect(Threads);
const encodeThreads = Schema.encodeEffect(Threads);
const decodeThreadRef = decoded(Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) }));
const decodeTurnStarted = decoded(Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) }));
const decodeAccount = decoded(
  Schema.Struct({ account: Schema.NullOr(Schema.Json), requiresOpenaiAuth: Schema.Boolean }),
);
const decodeItems = decoded(
  Schema.Struct({
    data: Schema.Array(Schema.Struct({ item: Item })),
    nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeList = decoded(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.optionalKey(Schema.NullOr(Schema.String)),
        preview: Schema.optionalKey(Schema.String),
        updatedAt: Schema.Finite,
      }),
    ),
  }),
);
const decodeRead = decoded(
  Schema.Struct({
    thread: Schema.Struct({ path: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  }),
);
const decodeModels = decoded(CodexModelList);
const decodeStartup = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    status: Schema.String,
    error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    failureReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    threadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeSignedIn = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    success: Schema.Boolean,
    error: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeStatuses = decoded(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        authStatus: Schema.String,
        runtimeStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);
const decodeLogin = decoded(Schema.Struct({ authorizationUrl: Schema.String }));

const couldNotConnect = (name: string, error: string) =>
  `${name}: could not connect: ${error}; its entry is under mcpServers in ${userMcpServersPath()}`;

const reported = (lines: ReadonlyArray<string>) =>
  `Codex reported, while nobody was asking (data):\n${Arr.join(
    Arr.map(lines, (line) => `- ${line}`),
    "\n",
  )}`;

const serverReports = (
  server: AppServer,
  given: ReadonlySet<string>,
  method: string,
  params: Schema.Json | undefined,
) => {
  if (method === "mcpServer/startupStatus/updated") {
    const failed = Option.getOrUndefined(
      Option.filter(decodeStartup(params), (s) => s.status === "failed" && given.has(s.name)),
    );
    if (failed === undefined) {
      return undefined;
    }
    const { name, threadId = null } = failed;
    return Effect.gen(function* () {
      const needsSignIn =
        failed.failureReason === "reauthenticationRequired" ||
        (yield* server
          .call("mcpServerStatus/list", {
            serverName: name,
            threadId,
            detail: "toolsAndAuthOnly",
          })
          .pipe(
            Effect.flatMap(decodeStatuses),
            Effect.map(({ data }) =>
              Arr.some(
                data,
                (status) =>
                  status.name === name &&
                  (status.authStatus === "notLoggedIn" ||
                    status.runtimeStatus === "authenticationRequired"),
              ),
            ),
            Effect.orElseSucceed(() => false),
          ));
      if (!needsSignIn) {
        return couldNotConnect(name, failed.error ?? "Codex gave no reason");
      }
      const { authorizationUrl } = yield* server
        .call("mcpServer/oauth/login", { name, threadId })
        .pipe(Effect.flatMap(decodeLogin));
      return `${name}: needs sign-in, open ${authorizationUrl}`;
    }).pipe(
      Effect.catch(({ message }) => Effect.succeed(couldNotConnect(name, failed.error ?? message))),
    );
  }
  if (method === "mcpServer/oauthLogin/completed") {
    const done = Option.getOrUndefined(
      Option.filter(decodeSignedIn(params), (s) => given.has(s.name)),
    );
    if (done === undefined) {
      return undefined;
    }
    if (!done.success) {
      return Effect.succeed(
        `${done.name}: sign-in did not complete: ${done.error ?? "Codex gave no reason"}`,
      );
    }
    return server.call("config/mcpServer/reload").pipe(
      Effect.as(`${done.name}: connected after sign-in`),
      Effect.catch(({ message }) => Effect.succeed(couldNotConnect(done.name, message))),
    );
  }
  return undefined;
};

// WARNING: Codex 0.170.0 refuses to resume a thread it has no rollout of.
const unknownThread = (cause: CodexError) =>
  cause.code === -32_600 && pipe_(cause.message, Str.startsWith("no rollout found"));

const reading = <A>(
  command: ReadonlyArray<string> | null,
  dir: string,
  read: (server: AppServer) => Effect.Effect<A, CodexError>,
) =>
  command === null
    ? Effect.fail(new CodexError({ message: NOT_INSTALLED }))
    : appServer(command, dir, [], childEnv()).pipe(Effect.flatMap(read), Effect.scoped);

export const readCodexModels: (
  dir: string,
  command?: ReadonlyArray<string> | null,
) => Effect.Effect<ReadonlyArray<ListedModel>, string> = (
  dir,
  command = which("codex") === null ? null : [which("codex")!],
) =>
  reading(command, dir, (server) =>
    server.call("model/list", { includeHidden: true }).pipe(Effect.flatMap(decodeModels)),
  ).pipe(
    Effect.mapError(({ message }) => message),
    Effect.flatMap((list) =>
      Effect.fromResult(
        listedIn([{ harness: "codex", at: "", table: null, entries: codexEntries(list) }], "codex"),
      ),
    ),
  );

const noThreads: Readonly<Record<string, string>> = {};

export const codexDriver: (
  context: DriverContext,
  endpoint: ChatEndpoint,
  userServers: () => Promise<UserMcpServers>,
  command?: ReadonlyArray<string> | null,
) => ChatDriver = (
  context,
  endpoint,
  userServers,
  command = which("codex") === null ? null : [which("codex")!],
) => {
  const mapping = `${context.dir}/codex-threads.json`;
  const saving = Semaphore.makeUnsafe(1);
  const threads = Effect.promise(() =>
    context.run(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.readFileString(mapping)),
        Effect.flatMap(decodeThreads),
        Effect.orElseSucceed(() => noThreads),
      ),
    ),
  );
  const remember = (id: string, thread: string) =>
    saving.withPermits(1)(
      Effect.tryPromise({
        try: () =>
          context.run(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const random = yield* SecureRandom.SecureRandom;
              const held = yield* fs.readFileString(mapping).pipe(
                Effect.flatMap(decodeThreads),
                Effect.orElseSucceed(() => noThreads),
              );
              const encoded = yield* encodeThreads({ ...held, [id]: thread });
              const temp = `${mapping}.${yield* random.uuidV4()}.tmp`;
              yield* fs.writeFileString(temp, encoded).pipe(
                Effect.andThen(fs.rename(temp, mapping)),
                Effect.onError(() => fs.remove(temp).pipe(Effect.ignore)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new CodexError({
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
              ),
              Effect.result,
            ),
          ),
        catch: (cause) =>
          new CodexError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(Effect.flatMap(Effect.fromResult)),
    );
  const threadOf = (id: string) => Effect.map(threads, (held) => held[id] ?? id);
  const read = <A>(use: (server: AppServer) => Effect.Effect<A, CodexError>) =>
    reading(command, context.dir, use);
  return {
    installed: command !== null,
    open: Effect.fnUntraced(function* (id, model, effort) {
      const scope = yield* Effect.scope;
      const output = yield* Queue.unbounded<AguiEvent, string | Cause.Done>();
      const state = codexEvents(id);
      let activeScope: Scope.Closeable | undefined;
      let started = 0;
      let lastTurn: TurnCost | undefined;
      const reports: Array<string> = [];
      const settling: Array<Fiber.Fiber<void>> = [];
      let cancelling = Deferred.makeUnsafe<void>();
      const pump = (
        server: AppServer,
        given: ReadonlySet<string>,
        startups: ReadonlyMap<string, Deferred.Deferred<void>>,
      ) =>
        Stream.fromQueue(server.heard).pipe(
          Stream.runForEach(({ id: asked, method, params }) =>
            Effect.gen(function* () {
              if (asked !== undefined) {
                return yield* server.refuse(asked, method);
              }
              const reporting = serverReports(server, given, method, params);
              if (reporting !== undefined) {
                settling.push(
                  yield* reporting.pipe(
                    Effect.map((line) => void reports.push(line)),
                    Effect.forkScoped,
                  ),
                );
              }
              if (method === "mcpServer/startupStatus/updated") {
                const status = Option.getOrUndefined(decodeStartup(params));
                const startup = status === undefined ? undefined : startups.get(status.name);
                if (startup !== undefined && status?.status !== "starting") {
                  yield* Deferred.succeed(startup, undefined);
                }
              }
              if (reporting !== undefined) {
                return;
              }
              if (method === "item/started") {
                const item = Option.getOrUndefined(decodeItem(params))?.item;
                if (
                  item?.type === "mcpToolCall" &&
                  item.server === SERVER &&
                  item.tool === "AskUserQuestion"
                ) {
                  yield* endpoint.question(
                    item.id,
                    Schema.is(Schema.Record(Schema.String, Schema.Json))(item.arguments)
                      ? item.arguments
                      : {},
                  );
                }
              }
              const events = state.step(method, params);
              if (Arr.some(events, ends)) {
                lastTurn = {
                  duration_ms: (yield* Clock.currentTimeMillis) - started,
                  usage: state.usage(),
                };
                yield* endpoint.finish;
              }
              yield* Queue.offerAll(output, events);
            }),
          ),
          Effect.catch(({ message }) => Queue.fail(output, message)),
          Effect.ensuring(
            Effect.forEach(startups.values(), (startup) => Deferred.succeed(startup, undefined)),
          ),
        );
      const connect = Effect.gen(function* () {
        const sub = yield* Scope.fork(scope);
        activeScope = sub;
        return yield* Effect.gen(function* () {
          if (command === null) {
            return yield* new CodexError({ message: NOT_INSTALLED });
          }
          const { url, token } = yield* endpoint.start;
          const env = childEnv();
          const servers = codexServers(
            yield* Effect.tryPromise(userServers).pipe(Effect.orElseSucceed(() => ({}))),
            yield* Effect.promise(() => readCodexOwnServers(context.dir)),
            Rec.keys(env),
          );
          const setting = {
            cwd: context.cwd(),
            approvalPolicy: "never",
            sandbox: "danger-full-access",
            developerInstructions: `${systemPrompt(hostname(), context.flock.scope)}\n\n${codexConnections(servers)}`,
            config: {
              mcp_servers: {
                ...Rec.map(servers.config.mcp_servers, (entry) => ({
                  ...entry,
                  default_tools_approval_mode: "approve",
                })),
                [SERVER]: {
                  url,
                  bearer_token_env_var: TOKEN_ENV,
                  tool_timeout_sec: TOOL_TIMEOUT,
                  default_tools_approval_mode: "approve",
                },
              },
            },
          };
          const server = yield* appServer(command, context.dir, codexCodeModeArgs(env), {
            ...env,
            ...servers.env,
            [TOKEN_ENV]: token,
          });
          const startups = new Map(
            Arr.map(servers.given, (name) => [name, Deferred.makeUnsafe<void>()] as const),
          );
          yield* Effect.forkScoped(pump(server, new Set(servers.given), startups));
          const { account, requiresOpenaiAuth } = yield* server
            .call("account/read", {})
            .pipe(Effect.flatMap(decodeAccount));
          if (account === null && requiresOpenaiAuth) {
            return yield* new CodexError({ message: SIGNED_OUT });
          }
          const resumed = yield* server
            .call("thread/resume", { threadId: yield* threadOf(id), ...setting })
            .pipe(
              Effect.flatMap(decodeThreadRef),
              Effect.asSome,
              Effect.catchIf(unknownThread, () => Effect.succeedNone),
            );
          if (Option.isSome(resumed)) {
            return { server, startups, thread: resumed.value.thread.id };
          }
          const { thread } = yield* server
            .call("thread/start", setting)
            .pipe(Effect.flatMap(decodeThreadRef));
          yield* remember(id, thread.id);
          return { server, startups, thread: thread.id };
        }).pipe(
          Scope.provide(sub),
          Effect.onError((cause) => Scope.close(sub, Exit.failCause(cause))),
        );
      });
      const ready = yield* Effect.cached(connect);
      yield* ready.pipe(
        Effect.catch(({ message }) => Queue.fail(output, message)),
        Effect.forkScoped,
      );
      const connected = ready.pipe(Effect.option);
      const note = () => {
        const placement = context.placement();
        const noticed = context.noticed();
        return Arr.join(
          Arr.filter(
            [
              context.focus() ?? "",
              placement === undefined ? "" : placementContext(placement),
              standingDirectionContext(context.flock.standingDirection()) ?? "",
              noticed === undefined ? "" : noticedContext(noticed),
              reports.length === 0 ? "" : reported(reports.splice(0)),
            ],
            (text) => text !== "",
          ),
          "\n\n",
        );
      };
      return {
        conversation: () => id,
        offer: (content) =>
          Effect.gen(function* () {
            yield* endpoint.begin;
            started = yield* Clock.currentTimeMillis;
            const cancel = Deferred.makeUnsafe<void>();
            cancelling = cancel;
            yield* Queue.offer(output, state.begin());
            const waited = yield* Effect.raceFirst(
              connected.pipe(
                Effect.tap((on) =>
                  Option.isNone(on)
                    ? Effect.void
                    : // WARNING: Codex answers thread/start before its servers finish starting.
                      Effect.forEach(on.value.startups.values(), Deferred.await).pipe(
                        Effect.andThen(Effect.suspend(() => Fiber.awaitAll([...settling]))),
                        Effect.timeoutOption(MCP_STARTUP_TIMEOUT),
                      ),
                ),
              ),
              Deferred.await(cancel).pipe(Effect.as(undefined)),
            );
            if (waited === undefined) {
              return yield* Queue.offer(output, state.finished());
            }
            if (Option.isNone(waited)) {
              return;
            }
            const on = waited;
            const asked = yield* on.value.server
              .call("turn/start", {
                threadId: on.value.thread,
                input: inputOf(content, note()),
                ...(model !== "default" && { model }),
                ...(effort !== null && { effort }),
              })
              .pipe(Effect.flatMap(decodeTurnStarted), Effect.result);
            if (Result.isSuccess(asked)) {
              state.started(asked.success.turn.id);
              if (Deferred.isDoneUnsafe(cancel)) {
                yield* on.value.server
                  .call("turn/interrupt", {
                    threadId: on.value.thread,
                    turnId: asked.success.turn.id,
                  })
                  .pipe(Effect.ignore);
              }
            } else {
              yield* Queue.offer(output, {
                type: "RUN_ERROR",
                runId: id,
                message: asked.failure.message,
              });
            }
          }),
        events: Stream.fromQueue(output),
        interrupt: Effect.gen(function* () {
          yield* Deferred.succeed(cancelling, undefined);
          const on = yield* connected;
          const turnId = state.turnId();
          if (Option.isNone(on) || turnId === undefined) {
            return;
          }
          yield* on.value.server
            .call("turn/interrupt", { threadId: on.value.thread, turnId })
            .pipe(Effect.ignore);
        }).pipe(Effect.andThen(endpoint.finish)),
        close: Effect.suspend(() =>
          activeScope === undefined ? Effect.void : Scope.close(activeScope, Exit.void),
        ).pipe(Effect.andThen(endpoint.finish)),
        lastTurn: () => lastTurn,
        limited: state.limited,
      };
    }),
    transcript: (id) =>
      read((server) =>
        Effect.gen(function* () {
          const threadId = yield* threadOf(id);
          const items: Array<Item> = [];
          let cursor: string | null = null;
          do {
            const page: Effect.Success<ReturnType<typeof decodeItems>> = yield* server
              .call("thread/items/list", { threadId, cursor, limit: 200 })
              .pipe(Effect.flatMap(decodeItems));
            items.push(...Arr.map(page.data, ({ item }) => item));
            cursor = page.nextCursor ?? null;
          } while (cursor !== null);
          return transcriptOf(entriesOf(items));
        }),
      ).pipe(Effect.orElseSucceed(() => [])),
    earlier: (limit) =>
      Effect.gen(function* () {
        const held = yield* threads;
        const desktop = Rec.fromEntries(
          Arr.map(Rec.toEntries(held), ([id, thread]) => [thread, id]),
        );
        const { data } = yield* read((server) =>
          server
            .call("thread/list", { cwd: context.dir, limit, sortKey: "updated_at" })
            .pipe(Effect.flatMap(decodeList)),
        );
        return Arr.map(data, (thread) => ({
          session: desktop[thread.id] ?? thread.id,
          title: thread.name ?? (thread.preview || "Conversation"),
          at: thread.updatedAt * 1000,
        }));
      }).pipe(Effect.orElseSucceed(() => [])),
    transcriptPath: (id) =>
      threadOf(id).pipe(
        Effect.flatMap((threadId) =>
          read((server) =>
            server.call("thread/read", { threadId }).pipe(Effect.flatMap(decodeRead)),
          ),
        ),
        Effect.map(({ thread }) => thread.path ?? null),
        Effect.orElseSucceed(() => null),
      ),
  };
};
