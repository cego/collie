// WARNING: Desktop mints the session id; the Machine rule and News go in its hook, not the message.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { homedir } from "node:os";
import { BunChildProcessSpawner } from "@effect/platform-bun";
import { Config, Effect, Layer, Option, Path, Queue, Schema, Stream } from "effect";
import type { FileSystem } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { startState, step } from "./agui";
import type { SdkMessage } from "./agui";
import { TurnCost } from "./driver";
import type { ChatDriver, ContentBlock, DriverContext } from "./driver";
import { which } from "./login-env";
import { isEffort, sessionOptions, userMcpServersPath } from "./session";
import type { UserMcpServers } from "./session";
import { acceptClaudeCodeModeCaveats } from "../../../src/code-mode";
import { transcriptOf } from "./transcript";
import type { FlockChat } from "./flock-tools";

export interface ClaudeSession extends AsyncIterable<SdkMessage> {
  readonly interrupt: () => Promise<object | void>;
  readonly close: () => void;
}

export interface UserMessage {
  readonly type: "user";
  readonly message: {
    readonly role: "user";
    readonly content: string | Array<ContentBlock>;
  };
  readonly parent_tool_use_id: null;
}

export interface ClaudeCode<Server> {
  readonly query: (params: {
    readonly prompt: AsyncIterable<UserMessage>;
    readonly options: ReturnType<typeof sessionOptions<Server>>;
  }) => ClaudeSession;
  readonly getSessionInfo: (
    id: string,
    options: { dir: string },
  ) => Promise<{ readonly sessionId: string } | undefined>;
  readonly getSessionMessages: (
    id: string,
    options: { dir: string },
  ) => Promise<ReadonlyArray<unknown>>;
  readonly listSessions: (options: { dir: string; limit: number }) => Promise<
    ReadonlyArray<{
      readonly sessionId: string;
      readonly summary: string;
      readonly lastModified: number;
    }>
  >;
  readonly server: (
    flock: FlockChat,
    run: <A>(
      effect: Effect.Effect<A, never, SecureRandom.SecureRandom | FileSystem.FileSystem>,
    ) => Promise<A>,
  ) => Server;
  readonly userServers: () => Promise<UserMcpServers>;
}

const TurnResult = Schema.Struct({ type: Schema.Literal("result"), ...TurnCost.fields });
const decodeTurnResult = Schema.decodeUnknownOption(TurnResult);

export const claudeDriver: <Server>(
  claude: ClaudeCode<Server>,
  opts: DriverContext,
) => ChatDriver = <Server>(claude: ClaudeCode<Server>, opts: DriverContext) => {
  const server = claude.server(opts.flock, opts.run);
  return {
    // WARNING: the SDK carries a Claude Code of its own where none is on PATH.
    installed: true,
    open: Effect.fnUntraced(function* (id, model, effort) {
      const known = yield* Effect.tryPromise(() =>
        claude.getSessionInfo(id, { dir: opts.cwd() }),
      ).pipe(Effect.orElseSucceed(() => undefined));
      const userServers = yield* Effect.tryPromise(() => claude.userServers()).pipe(
        Effect.orElseSucceed(() => ({})),
      );
      const inbox = yield* Queue.unbounded<UserMessage>();
      const options = sessionOptions({
        scope: opts.flock.scope,
        cwd: opts.cwd(),
        session: known === undefined ? { sessionId: id } : { resume: id },
        model,
        effort: effort !== null && isEffort(effort) ? effort : undefined,
        server,
        claude: which("claude"),
        userServers,
        ask: opts.ask,
        noticed: opts.noticed,
        focus: opts.focus,
        placement: opts.placement,
        standing: () => opts.flock.standingDirection(),
      });
      if (options.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE !== "0" && opts.run !== undefined) {
        yield* Effect.tryPromise(() =>
          opts.run(
            acceptClaudeCodeModeCaveats(userMcpServersPath(), opts.dir).pipe(
              Effect.provide(BunChildProcessSpawner.layer.pipe(Layer.provide(Path.layer))),
              Effect.ignore,
            ),
          ),
        ).pipe(Effect.ignore);
      }
      const session = claude.query({
        prompt: Stream.toAsyncIterable(Stream.fromQueue(inbox)),
        options,
      });
      let lastTurn: TurnCost | undefined;
      return {
        conversation: () => id,
        offer: (content) =>
          Queue.offer(inbox, {
            type: "user",
            message: { role: "user", content },
            parent_tool_use_id: null,
          }).pipe(Effect.asVoid),
        events: Stream.fromAsyncIterable(session, String).pipe(
          Stream.tap((message) =>
            Effect.sync(() => {
              lastTurn = Option.getOrElse(decodeTurnResult(message), () => lastTurn);
            }),
          ),
          Stream.mapAccum(() => startState(id), step),
        ),
        interrupt: Effect.tryPromise(() => session.interrupt()).pipe(Effect.ignore),
        close: Effect.sync(() => session.close()),
        lastTurn: () => lastTurn,
        limited: () => false,
      };
    }),
    transcript: (id) =>
      Effect.tryPromise(() => claude.getSessionMessages(id, { dir: opts.cwd() })).pipe(
        Effect.map(transcriptOf),
        Effect.orElseSucceed(() => []),
      ),
    earlier: (limit) =>
      Effect.tryPromise(() => claude.listSessions({ dir: opts.dir, limit })).pipe(
        Effect.orElseSucceed(() => []),
        Effect.map((sessions) =>
          Arr.map(sessions, ({ sessionId, summary, lastModified }) => ({
            session: sessionId,
            title: summary,
            at: lastModified,
          })),
        ),
      ),
    transcriptPath: (id) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const config = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(
          Config.withDefault(path.join(homedir(), ".claude")),
          Effect.orDie,
        );
        return path.join(
          config,
          "projects",
          pipe_(opts.cwd(), Str.replaceAll(/[^a-zA-Z0-9]/g, "-")),
          `${id}.jsonl`,
        );
      }),
  };
};
