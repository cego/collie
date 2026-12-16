import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { expect, setDefaultTimeout, test } from "bun:test";
import { platformLayer } from "../src/platform";
import type { Path, Scope } from "effect";
import { Effect, Fiber, FileSystem, Schema, Stream, flow, Result } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { codexDriver, readCodexModels } from "../desktop/src/bun/codex-driver";
import { loopbackTools } from "../desktop/src/bun/chat-endpoint";
import type { DriverContext } from "../desktop/src/bun/driver";
import { ends } from "../desktop/src/shared/agui";
import type { AguiEvent } from "../desktop/src/shared/agui";
import { aboutNote } from "../desktop/src/shared/chat-view";
import type { ChatScope } from "../desktop/src/shared/chat-view";
import { offersOf, opensOn } from "../desktop/src/bun/chat-choices";
import { harnessLists } from "../desktop/src/bun/harness-lists";
import { changeSettings } from "../desktop/src/bun/settings";
import { NO_FLOCK_SETTINGS } from "../desktop/src/shared/flock-settings";
import type { UserMcpServers } from "../desktop/src/bun/session";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { stringifyJson } from "../src/json";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

// WARNING: Bun resets the preload's timeout between files in a shared test process.
setDefaultTimeout(30_000);

const FIXTURE = ["bun", `${import.meta.dir}/fixtures/codex-app-server.ts`];
let answers: Readonly<Record<string, string>> | null = null;

interface Configured {
  readonly servers?: (issues: IssueServers) => UserMcpServers;
  readonly codexConfig?: (issues: IssueServers) => string;
  readonly scope?: ChatScope | "flock";
}
interface IssueServers {
  readonly signedIn: string;
  readonly open: string;
  readonly oauth: string;
  readonly stalled: { readonly url: string; readonly release: () => void };
}

const stalledServer = Effect.acquireRelease(
  Effect.sync(() => {
    const held: Array<(answer: Response) => void> = [];
    let released = false;
    const unavailable = () => new Response("Service Unavailable", { status: 503 });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        released
          ? unavailable()
          : (() => {
              const answer = Promise.withResolvers<Response>();
              held.push(answer.resolve);
              return answer.promise;
            })(),
    });
    return {
      server,
      url: `http://127.0.0.1:${server.port}/mcp`,
      release: () => {
        released = true;
        for (const answer of held.splice(0)) {
          answer(unavailable());
        }
      },
    };
  }),
  ({ server, release }) =>
    Effect.promise(() => {
      release();
      return server.stop(true);
    }),
);

const issueServer = (answer: string, token?: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
          if (token !== undefined && request.headers.get("Authorization") !== `Bearer ${token}`) {
            return new Response("Unauthorized", { status: 401 });
          }
          const mcp = new McpServer({ name: "issues", version: "1" });
          mcp.registerTool("read_issue", { description: "Read an issue" }, () => ({
            content: [{ type: "text", text: answer }],
          }));
          const transport = new WebStandardStreamableHTTPServerTransport({
            enableJsonResponse: true,
          });
          return mcp
            .connect(transport)
            .then(() => transport.handleRequest(request))
            .finally(() => mcp.close());
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  ).pipe(Effect.map((server) => `http://127.0.0.1:${server.port}/mcp`));

const withCodex = <A, E>(
  body: (
    driver: ReturnType<typeof codexDriver>,
    context: DriverContext,
  ) => Effect.Effect<
    A,
    E,
    Scope.Scope | SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
  >,
  configured: Configured = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-codex-" });
      const issues: IssueServers = {
        signedIn: yield* issueServer("LIN-1: Fix the gate", "s3cr3t"),
        open: yield* issueServer("Codex's own issues"),
        oauth: yield* issueServer("LIN-2: Sign in first", "codex-oauth-token"),
        stalled: yield* stalledServer,
      };
      const home = "codex-home";
      yield* fs.makeDirectory(`${dir}/${home}`);
      yield* fs.writeFileString(
        `${dir}/${home}/config.toml`,
        configured.codexConfig?.(issues) ?? "",
      );
      const before = Bun.env.CODEX_HOME;
      Bun.env.CODEX_HOME = home;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (before === undefined) {
            delete Bun.env.CODEX_HOME;
          } else {
            Bun.env.CODEX_HOME = before;
          }
        }),
      );
      const servers = configured.servers?.(issues) ?? {};
      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const context: DriverContext = {
        dir,
        cwd: () => dir,
        run: Effect.runPromiseWith(services),
        flock: {
          machines: () => [],
          conversation: "flock@test",
          ...(configured.scope !== "flock" && {
            scope: configured.scope ?? { installation: "inst-payments", id: "project-payments" },
          }),
          said: () => "Hi",
          attachments: () => undefined,
          uploaded: new Map(),
          machineRule: () => "",
          setMachineRule: () => Effect.void,
          standingDirection: () => undefined,
          setStandingDirection: () => Effect.succeed(null),
          inSync: () => Effect.succeed(""),
          chatHarness: () => ({ harness: "codex", model: undefined, effort: undefined }),
          chatChoices: Effect.die("not asked"),
          setChatHarness: () => Effect.succeed(null),
        },
        ask: () => Promise.resolve(answers),
        noticed: () => "A Run ended",
        focus: () => 'This is the chat of the Project "Payments".',
        placement: () => ({ rule: "Here", machines: [] }),
      };
      const endpoint = yield* loopbackTools(context);
      return yield* body(
        codexDriver(context, endpoint, () => Promise.resolve(servers), FIXTURE),
        context,
      );
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  );

const turn = (session: Effect.Success<ReturnType<ReturnType<typeof codexDriver>["open"]>>) =>
  Stream.runCollect(session.events.pipe(Stream.takeUntil(ends)));

const Inspected = Schema.fromJsonString(
  Schema.Struct({
    args: Schema.Array(Schema.String),
    cwd: Schema.String,
    hasToken: Schema.Boolean,
    environment: Schema.Array(Schema.String),
    thread: Schema.String,
    start: Schema.Record(Schema.String, Schema.Json),
    turn: Schema.Record(Schema.String, Schema.Json),
  }),
);
const threadServers = flow(
  (details: { readonly start: Readonly<Record<string, Schema.Json>> }) => details.start.config,
  Schema.decodeUnknownResult(
    Schema.Struct({ mcp_servers: Schema.Record(Schema.String, Schema.Json) }),
  ),
  Result.getOrThrow,
  (config) => config.mcp_servers,
);
const inspected = (events: ReadonlyArray<AguiEvent>) => {
  const text = Option.getOrUndefined(
    Arr.findFirst(events, (event) => event.type === "TEXT_MESSAGE_CONTENT"),
  );
  if (text?.type !== "TEXT_MESSAGE_CONTENT") {
    throw new Error("No reply");
  }
  return flow(Schema.decodeResult(Inspected), Result.getOrThrow)(text.delta);
};

test("Codex streams a turn's reasoning, text and one row per tool, refuses what it asks the chat to answer, and costs its usage", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-hello", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("hello");
      const events = yield* turn(session);
      expect(events[0]).toMatchObject({ type: "RUN_STARTED", threadId: "codex-hello" });
      expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      expect(Arr.map(events, (event) => event.type)).toEqual([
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
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
        "RUN_FINISHED",
      ]);
      expect(Arr.filter(events, (event) => event.type === "TOOL_CALL_START")).toMatchObject([
        { toolCallName: "mcp__collie__collie_herd" },
        { toolCallName: "Bash" },
      ]);
      expect(Arr.filter(events, (event) => event.type === "TOOL_CALL_ARGS")).toMatchObject([
        { delta: "{}" },
        { delta: '{"command":"ls"}' },
      ]);
      expect(Arr.filter(events, (event) => event.type === "TOOL_CALL_RESULT")).toMatchObject([
        { content: "No Herds" },
        { content: "notes.md\n" },
      ]);
      expect(session.lastTurn()?.usage).toEqual({
        input_tokens: 10,
        output_tokens: 7,
        cache_read_input_tokens: 6,
        cache_creation_input_tokens: 0,
      });
      expect(session.limited()).toBe(false);
    }),
  ));

const startedAndResumed = (scope: ChatScope | "flock") =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        const first = yield* driver.open("codex-profile", "default", null);
        yield* first.offer("inspect");
        const started = inspected(yield* turn(first)).start;
        yield* first.close;
        const again = yield* driver.open("codex-profile", "default", null);
        yield* Effect.addFinalizer(() => again.close);
        yield* again.offer("inspect");
        return [started, inspected(yield* turn(again)).start] as const;
      }),
    { scope },
  );

test("the Flock chat's Codex thread starts and resumes with a Project chat's sandbox, approval policy and shell, and Desktop's own tools pre-approved", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* Effect.promise(() => startedAndResumed("flock"));
      const project = yield* Effect.promise(() =>
        startedAndResumed({ installation: "inst-payments", id: "project-payments" }),
      );
      expect(flock[1]).toHaveProperty("threadId");
      for (const [index, start] of flock.entries()) {
        expect(start).toMatchObject({
          sandbox: "danger-full-access",
          approvalPolicy: "never",
        });
        expect(start.sandbox).toBe(project[index]?.sandbox);
        expect(start.approvalPolicy).toBe(project[index]?.approvalPolicy);
        expect(start.config).not.toHaveProperty(["features.shell_tool"]);
        expect(threadServers({ start }).collie_desktop).toMatchObject({
          default_tools_approval_mode: "approve",
        });
      }
    }),
  ));

test("Codex runs in Desktop's directory unasked and unsandboxed, with Collie's prompt, Collie's tools by token, the set model and effort, the human's images and Desktop's note", () =>
  withCodex((driver, context) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-start", "gpt-6.2-sol", "high");
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer([
        { type: "text", text: "inspect" },
        { type: "text", text: aboutNote({ machine: "vm", task: "t", run: "r", name: "Card" }) },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "c2hvdA==" } },
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
          title: "spec.pdf",
        },
      ]);
      const details = inspected(yield* turn(session));
      expect(details.cwd).toBe(context.dir);
      expect(details.hasToken).toBe(true);
      expect(details.args[0]).toBe("app-server");
      expect(details.start.config).toEqual({
        mcp_servers: {
          collie_desktop: {
            url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/),
            bearer_token_env_var: "COLLIE_CHAT_MCP_TOKEN",
            tool_timeout_sec: 86_400,
            default_tools_approval_mode: "approve",
          },
        },
      });
      expect(details.start).toMatchObject({
        cwd: context.dir,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
      expect(details.start.developerInstructions).toEqual(
        expect.stringContaining("You are Collie"),
      );
      expect(details.turn).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
      const input = flow(
        Schema.encodeResult(Schema.fromJsonString(Schema.Json)),
        Result.getOrThrow,
      )(details.turn.input ?? null);
      expect(input).not.toContain("cGRm");
      const [said, card, image, note, ...rest] = flow(
        Schema.decodeResult(
          Schema.fromJsonString(
            Schema.Array(
              Schema.Struct({
                type: Schema.String,
                text: Schema.optionalKey(Schema.String),
                url: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
        ),
        Result.getOrThrow,
      )(input);
      expect(said).toEqual({ type: "text", text: "inspect" });
      expect(card?.text).toContain('"name":"Card"');
      expect(image).toEqual({ type: "image", url: "data:image/png;base64,c2hvdA==" });
      expect(note?.text).toContain("Here");
      expect(note?.text).toContain("A Run ended");
      expect(note?.text).toContain('Project "Payments"');
      expect(rest).toEqual([]);
    }),
  ));

const codeModeOn = (args: ReadonlyArray<string>) =>
  Arr.some(args, (arg, at) => args[at - 1] === "-c" && arg === "features.code_mode=true");

const withLoginEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = Bun.env[name];
      Bun.env[name] = value;
      return before;
    }),
    (before) =>
      Effect.sync(() => {
        if (before === undefined) {
          delete Bun.env[name];
        } else {
          Bun.env[name] = before;
        }
      }),
  );

test("a Codex chat's App Server starts in Code Mode", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-code-mode", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer([{ type: "text", text: "inspect" }]);
      expect(codeModeOn(inspected(yield* turn(session)).args)).toBe(true);
    }),
  ));

test("COLLIE_CODE_MODE=0 in Desktop's login environment starts a Codex chat without Code Mode", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      yield* withLoginEnv("COLLIE_CODE_MODE", "0");
      const session = yield* driver.open("codex-code-mode-off", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer([{ type: "text", text: "inspect" }]);
      expect(codeModeOn(inspected(yield* turn(session)).args)).toBe(false);
    }),
  ));

test("Codex's own default model and effort are left to it", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-default", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("inspect");
      const details = inspected(yield* turn(session));
      expect(details.turn.model).toBeUndefined();
      expect(details.turn.effort).toBeUndefined();
    }),
  ));

test("A question Codex puts through Collie's AskUserQuestion shows as one and is answered by the human's click", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      answers = { "Where?": "Here" };
      const session = yield* driver.open("codex-question", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("question");
      const events = yield* turn(session);
      answers = null;
      expect(Arr.filter(events, (event) => event.type === "TOOL_CALL_START")).toMatchObject([
        { toolCallName: "AskUserQuestion" },
      ]);
      const result = Option.getOrUndefined(
        Arr.findFirst(events, (event) => event.type === "TOOL_CALL_RESULT"),
      );
      expect(result).toMatchObject({ content: expect.stringContaining('"Where?":"Here"') });
    }),
  ));

test("Interrupting ends the turn under way as finished, and the session takes the next message", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-stop", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("wait");
      const first = yield* Stream.runCollect(
        session.events.pipe(
          Stream.tap((event) =>
            event.type === "RUN_STARTED"
              ? session.interrupt.pipe(Effect.delay("200 millis"))
              : Effect.void,
          ),
          Stream.takeUntil(ends),
        ),
      );
      expect(first.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      yield* session.offer("hello");
      expect((yield* turn(session)).at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    }),
  ));

test("A conversation reopened resumes its Codex thread, and its transcript and history read it back without Desktop's note", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const first = yield* driver.open("codex-again", "default", null);
      yield* first.offer("inspect");
      const thread = inspected(yield* turn(first)).thread;
      yield* first.close;
      const again = yield* driver.open("codex-again", "default", null);
      yield* Effect.addFinalizer(() => again.close);
      yield* again.offer("inspect");
      const resumed = inspected(yield* turn(again));
      expect(resumed.thread).toBe(thread);
      expect(resumed.start).toHaveProperty("threadId", thread);
      expect(threadServers(resumed).collie_desktop).toMatchObject({
        default_tools_approval_mode: "approve",
      });
      const transcript = yield* driver.transcript("codex-again");
      expect(Arr.map(transcript, ({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(transcript[0]?.parts).toEqual([{ type: "text", content: "inspect" }]);
      const earlier = yield* driver.earlier(10);
      expect(earlier).toMatchObject([{ session: "codex-again", title: "hello there" }]);
      expect(yield* driver.transcriptPath("codex-again")).toEndWith(`${thread}.jsonl`);
    }),
  ));

test("An earlier Codex thread Desktop did not start is opened by its own id", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const first = yield* driver.open("desktop-id", "default", null);
      yield* first.offer("inspect");
      const thread = inspected(yield* turn(first)).thread;
      yield* first.close;
      const opened = yield* driver.open(thread, "default", null);
      yield* Effect.addFinalizer(() => opened.close);
      yield* opened.offer("inspect");
      expect(inspected(yield* turn(opened)).thread).toBe(thread);
    }),
  ));

test("A Codex that is not signed in says how to sign in, before any turn", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      Bun.env.FAKE_CODEX_SIGNED_OUT = "1";
      yield* Effect.addFinalizer(() => Effect.sync(() => delete Bun.env.FAKE_CODEX_SIGNED_OUT));
      const session = yield* driver.open("codex-signed-out", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("hello");
      const ended = yield* session.events.pipe(Stream.runDrain, Effect.flip);
      expect(String(ended)).toBe(
        "Codex is not signed in on this computer: run `codex login` in a terminal, then send your message again.",
      );
    }),
  ));

test("A failed turn says Codex's error, a usage limit marks the session limited, and an unauthorized one says how to sign in", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-limit", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("limit");
      expect((yield* turn(session)).at(-1)).toMatchObject({
        type: "RUN_ERROR",
        message: "You've hit your usage limit.",
      });
      expect(session.limited()).toBe(true);
      yield* session.offer("signed-out");
      expect((yield* turn(session)).at(-1)).toMatchObject({
        type: "RUN_ERROR",
        message: "Unauthorized: run `codex login` in a terminal, then send your message again.",
      });
      expect(session.limited()).toBe(false);
    }),
  ));

test("A Codex that exits ends the session with what it said", () =>
  withCodex((driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open("codex-crash", "default", null);
      yield* Effect.addFinalizer(() => session.close);
      yield* session.offer("crash");
      const ended = yield* session.events.pipe(Stream.runDrain, Effect.flip);
      expect(String(ended)).toBe("codex: the model provider refused the connection");
    }),
  ));

let stalled: IssueServers["stalled"] = { url: "", release: () => undefined };
const slowServer = (issues: IssueServers) => {
  stalled = issues.stalled;
  const servers: UserMcpServers = { slow: { type: "http", url: issues.stalled.url } };
  return servers;
};

test("A Codex that exits while its servers are starting lets the waiting message go and ends the session with what it said", () =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        Bun.env.FAKE_CODEX_EXIT_IN_STARTUP = "1";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => delete Bun.env.FAKE_CODEX_EXIT_IN_STARTUP),
        );
        const session = yield* driver.open("codex-exit-starting", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        yield* session.offer("hello");
        const ended = yield* session.events.pipe(Stream.runDrain, Effect.flip);
        expect(String(ended)).toBe("codex: exited while its servers were starting");
      }),
    { servers: slowServer },
  ));

test("Without codex on PATH the driver is not installed", () =>
  withCodex((_, context) =>
    Effect.gen(function* () {
      const endpoint = yield* loopbackTools(context);
      expect(codexDriver(context, endpoint, () => Promise.resolve({}), null).installed).toBe(false);
    }),
  ));

test("Codex's model list offers its visible models with their efforts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-models-" });
      expect(yield* readCodexModels(dir, FIXTURE)).toEqual([
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2-Sol",
          description: "Fast, go-to model.",
          efforts: ["low", "high"],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("Codex can be chosen for the chat, offering its own models, and opens on the model and effort chosen", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-choice-" });
      const lists = yield* harnessLists({ codex: readCodexModels(dir, FIXTURE) });
      yield* lists.ready("codex");
      const offers = yield* offersOf(
        { proactive: true },
        NO_FLOCK_SETTINGS,
        Effect.succeed({}),
        lists,
      );
      expect(offers.codex).toMatchObject({
        from: "harness",
        unset: { harness: "codex", model: "default", effort: null },
        models: [{ id: "gpt-6.2-sol", efforts: ["low", "high"], unsetEffort: "medium" }],
      });
      const saved = changeSettings(
        { proactive: true },
        NO_FLOCK_SETTINGS,
        { chatHarness: "codex", chatModel: "gpt-6.2-sol", chatEffort: "high" },
        offers,
      );
      expect(saved).toEqual({
        proactive: true,
        chatHarness: "codex",
        chatModel: "gpt-6.2-sol",
        chatEffort: "high",
      });
      if ("refused" in saved) {
        return;
      }
      expect(yield* opensOn(saved, NO_FLOCK_SETTINGS, Effect.succeed({}), lists)).toEqual({
        ok: true,
        choice: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      });
      expect(changeSettings(saved, NO_FLOCK_SETTINGS, { chatEffort: "max" }, offers)).toMatchObject(
        { refused: expect.stringContaining("low, high") },
      );
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

const FILES = `${import.meta.dir}/fixtures/mcp-stdio.ts`;
const toolRows = (events: ReadonlyArray<AguiEvent>) =>
  Arr.flatMap(events, (event) =>
    event.type === "TOOL_CALL_START"
      ? [event.toolCallName]
      : event.type === "TOOL_CALL_RESULT"
        ? [event.content]
        : [],
  );
const texts = (events: ReadonlyArray<AguiEvent>) =>
  Arr.flatMap(events, (event) => (event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : []));

test("Codex lists and calls the tools of an HTTP server the human added to Claude Code, its header through Codex's environment, on neither its command line nor its thread's config", () =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        const session = yield* driver.open("codex-linear", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        yield* session.offer("mcp linear-server read_issue");
        const events = yield* turn(session);
        expect(texts(events)).toContain("read_issue");
        expect(toolRows(events)).toEqual(["mcp__linear-server__read_issue", "LIN-1: Fix the gate"]);
        yield* session.offer("inspect");
        const details = inspected(yield* turn(session));
        expect(Arr.join(details.args, " ")).not.toContain("s3cr3t");
        expect(stringifyJson(details.start.config)).not.toContain("s3cr3t");
        expect(details.environment).toContain("Bearer s3cr3t");
        expect(details.start.developerInstructions).toEqual(
          expect.stringContaining("this chat has linear-server"),
        );
      }),
    {
      servers: ({ signedIn }) => ({
        "linear-server": {
          type: "http",
          url: signedIn,
          headers: { Authorization: "Bearer s3cr3t" },
        },
      }),
    },
  ));

test("Codex starts a stdio server the human added to Claude Code with its command, args and env, whatever the env's names, its env on neither Codex's command line nor its environment", () =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        const session = yield* driver.open("codex-stdio", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        yield* session.offer("mcp files where");
        expect(toolRows(yield* turn(session))).toEqual([
          "mcp__files__where",
          "ROOT=/srv NOT-A-NAME=dashed --served",
        ]);
        yield* session.offer("inspect");
        const details = inspected(yield* turn(session));
        expect(Arr.join(details.args, " ")).not.toContain("/srv");
        expect(Arr.join(details.environment, " ")).not.toContain("/srv");
      }),
    {
      servers: () => ({
        files: {
          command: "bun",
          args: [FILES, "--served"],
          env: { ROOT: "/srv", "NOT-A-NAME": "dashed" },
        },
      }),
    },
  ));

test("A server Codex already has, by name or by URL, is Codex's own, which works beside Collie's tools", () =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        const session = yield* driver.open("codex-own", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        yield* session.offer("mcp docs read_issue");
        expect(toolRows(yield* turn(session))).toEqual([
          "mcp__docs__read_issue",
          "Codex's own issues",
        ]);
        yield* session.offer("mcp notes read_issue");
        expect(toolRows(yield* turn(session))).toEqual([
          "mcp__notes__read_issue",
          "Codex's own issues",
        ]);
        yield* session.offer("mcp collie_desktop collie_machine_rule");
        expect(toolRows(yield* turn(session))).toEqual([
          "mcp__collie__collie_machine_rule",
          "There is no Machine rule: the human has not said which Machine work goes to.",
        ]);
        yield* session.offer("inspect");
        const details = inspected(yield* turn(session));
        expect(Rec.keys(threadServers(details))).toEqual(["linear-server", "collie_desktop"]);
        expect(threadServers(details)["linear-server"]).toMatchObject({
          default_tools_approval_mode: "approve",
        });
        const told = Str.isString(details.start.developerInstructions)
          ? details.start.developerInstructions
          : "";
        expect(told).toContain("this chat has linear-server");
        expect(told).toContain("docs (Codex has its own docs)");
        expect(told).toContain("docs-copy (Codex has its own docs at that URL)");
      }),
    {
      codexConfig: ({ open }) =>
        `[mcp_servers.docs]\nurl = "${open}"\n\n[mcp_servers.notes]\nurl = "${open}"\n`,
      servers: ({ signedIn, open }) => ({
        docs: { type: "http", url: signedIn },
        "docs-copy": { type: "http", url: open },
        "linear-server": { type: "http", url: signedIn },
      }),
    },
  ));

const noteOf = (details: { readonly turn: Readonly<Record<string, Schema.Json>> }) =>
  Arr.join(
    Arr.flatMap(Arr.isArray(details.turn.input) ? details.turn.input : [], (part) =>
      isTextPart(part) && pipe(part.text, Str.startsWith("[Desktop:")) ? [part.text] : [],
    ),
    "\n",
  );
const isTextPart = Schema.is(Schema.Struct({ text: Schema.String }));

test.each([
  ["Codex has not signed in to", undefined],
  ["Codex's sign-in expired for", "1"],
])(
  "A server the human gave that %s is reported with the link Codex's sign-in gives, and once signed in its tools work in the same chat",
  (_, expired) =>
    withCodex(
      (driver) =>
        Effect.gen(function* () {
          if (expired !== undefined) {
            Bun.env.FAKE_CODEX_REAUTH = expired;
            yield* Effect.addFinalizer(() => Effect.sync(() => delete Bun.env.FAKE_CODEX_REAUTH));
          }
          const session = yield* driver.open("codex-sign-in", "default", null);
          yield* Effect.addFinalizer(() => session.close);
          yield* session.offer("inspect");
          const first = inspected(yield* turn(session));
          const url = /linear-server: needs sign-in, open (\S+)/.exec(noteOf(first))?.[1] ?? "";
          expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/authorize\?server=linear-server$/);
          expect(first.start.developerInstructions).toEqual(
            expect.stringContaining("rather than start a Run"),
          );
          const signedIn = yield* HttpClient.get(url).pipe(
            Effect.flatMap((response) => response.text),
            Effect.provide(FetchHttpClient.layer),
          );
          expect(signedIn).toBe("Signed in");
          yield* session.offer("inspect");
          const after = noteOf(inspected(yield* turn(session)));
          expect(after).toContain("linear-server: connected after sign-in");
          expect(after).not.toContain("needs sign-in");
          yield* session.offer("mcp linear-server read_issue");
          expect(toolRows(yield* turn(session))).toEqual([
            "mcp__linear-server__read_issue",
            "LIN-2: Sign in first",
          ]);
        }),
      {
        servers: ({ oauth }) => ({ "linear-server": { type: "http", url: oauth } }),
      },
    ),
);

test.each([
  ["", undefined],
  [", even when Codex cannot say whether it needs sign-in", "1"],
])(
  "A server the human gave that fails to connect otherwise is reported with Codex's error and where its entry is%s; one Codex has of its own is not",
  (_, statusFails) =>
    withCodex(
      (driver) =>
        Effect.gen(function* () {
          if (statusFails !== undefined) {
            Bun.env.FAKE_CODEX_STATUS_FAILS = statusFails;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => delete Bun.env.FAKE_CODEX_STATUS_FAILS),
            );
          }
          const session = yield* driver.open("codex-unreachable", "default", null);
          yield* Effect.addFinalizer(() => session.close);
          yield* session.offer("inspect");
          const note = noteOf(inspected(yield* turn(session)));
          expect(note).toMatch(
            /gone: could not connect: handshaking with MCP server failed: .+\.claude\.json/,
          );
          expect(note).not.toContain("broken");
          yield* session.offer("inspect");
          expect(noteOf(inspected(yield* turn(session)))).not.toContain("gone");
        }),
      {
        codexConfig: () => `[mcp_servers.broken]\nurl = "http://127.0.0.1:2/mcp"\n`,
        servers: () => ({ gone: { type: "http", url: "http://127.0.0.1:1/mcp" } }),
      },
    ),
);

test("An interrupt while a message waits for its servers ends the turn, and the message never reaches Codex", () =>
  withCodex(
    (driver) =>
      Effect.gen(function* () {
        const session = yield* driver.open("codex-interrupt-start", "default", null);
        yield* Effect.addFinalizer(() => session.close);
        const sent = yield* Effect.forkScoped(session.offer("hello before starting"));
        const events = yield* Stream.runCollect(
          session.events.pipe(Stream.takeUntil((event) => event.type === "RUN_STARTED")),
        );
        expect(Arr.map(events, (event) => event.type)).toEqual(["RUN_STARTED"]);
        yield* session.interrupt;
        expect(Arr.map(yield* turn(session), (event) => event.type)).toEqual(["RUN_FINISHED"]);
        yield* Fiber.join(sent);
        stalled.release();
        yield* session.offer("inspect");
        yield* turn(session);
        const said = stringifyJson(yield* driver.transcript(session.conversation() ?? ""));
        expect(said).toContain("inspect");
        expect(said).not.toContain("hello before starting");
      }),
    { servers: slowServer },
  ));
