import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { pipe as pipe_ } from "effect/Function";
import { expect } from "bun:test";
import { platformLayer } from "../src/platform";
import type { Path } from "effect";
import { Deferred, Effect, FileSystem, Stream } from "effect";
import { Exit, Scope } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { TestClock } from "effect/testing";
import type { NewsBatch } from "../src/board-model";
import { PROTOCOL } from "../src/board-model";
import type { Declaration, Significance } from "../src/board-model";
import { openFlockChat } from "../desktop/src/bun/chat";
import type { FlockConversation } from "../desktop/src/bun/chat";
import { claudeDriver } from "../desktop/src/bun/claude-driver";
import type { ClaudeCode } from "../desktop/src/bun/claude-driver";
import type { ChatDriver, DriverContext } from "../desktop/src/bun/driver";
import { offerOf, opensOn } from "../desktop/src/bun/chat-choices";
import type { DesktopSettings } from "../desktop/src/shared/flock";
import { NO_FLOCK_SETTINGS } from "../desktop/src/shared/flock-settings";
import type { SdkMessage } from "../desktop/src/bun/agui";
import type { ChatDoor, ChatMachine, FlockChat } from "../desktop/src/bun/flock-tools";
import { DESKTOP_SAID, FLOCK_ASKS } from "../desktop/src/shared/chat-view";
import { isString } from "../src/schema";
import { task } from "./support/task";

export type Item = (typeof NewsBatch.Type)["items"][number];

export const item: (key: string, significance: Significance) => Item = (key, significance) => ({
  key,
  run: Str.split(key, ":")[0] ?? key,
  text: `${key} happened.`,
  at: "2026-10-05T00:00:00Z",
  significance,
});

export const machine: (
  items: ReadonlyArray<Item>,
  read: Array<string>,
  declared?: Array<Declaration>,
  confirmed?: Array<Parameters<ChatDoor["confirm"]>[0]>,
) => ChatMachine = (items, read, declared = [], confirmed = []) => {
  const door: Partial<ChatDoor> = {
    confirm: (answer) =>
      Effect.sync(() => {
        confirmed.push(answer);
        read.push(`escalation:${answer.proposal}`);
        return { proposal: answer.proposal, results: [] };
      }),
    declare: (payload) => Effect.sync(() => void declared.push(payload)),
    news: ({ as, keys }) =>
      Effect.sync(() => {
        if (as === "read") {
          read.push(...(keys ?? []));
        }
        return {
          items: Arr.filter(items, ({ key }) => !read.includes(key)),
          omitted: 0,
        };
      }),
    read: () => Effect.succeed("0 open commitments.\n- complete: true"),
    projectAbout: ({ project }) =>
      Effect.succeed({ project, name: project, archived: false, proposals: [] }),
  };
  // WARNING: the chat's turns reach only the doors above.
  return {
    name: "vm-mk",
    door: door as ChatDoor,
    board: { _tag: "Live", herds: [{ id: "h1" }], tasks: [], protocol: PROTOCOL, files: false },
  };
};

export interface ScriptedDrivers {
  [harness: string]: ChatDriver;
}

export interface Seen {
  flock?: FlockChat;
  readonly transcripts: Map<string, Array<unknown>>;
  readonly prompts: Array<string>;
  readonly contents: Array<unknown>;
  readonly context: Array<string>;
  readonly refusals: Array<string>;
  readonly interrupts: Array<string>;
  readonly sessions: Array<{
    readonly model: string;
    readonly resume?: string;
    readonly sessionId?: string;
  }>;
  readonly servers: Array<Array<string>>;
  readonly efforts: Array<string>;
}

export const SAID = { type: "stream_event", parent_tool_use_id: null };

export const scripted: (
  seen: Seen,
  reply: (text: string) => ReadonlyArray<SdkMessage>,
  holds?: (text: string) => boolean,
  gate?: Deferred.Deferred<void>,
) => ClaudeCode<string> = (seen, reply, holds = () => false, gate?) => ({
  query: ({ prompt, options }) => {
    const id = "resume" in options ? options.resume : options.sessionId;
    seen.servers.push(Rec.keys(options.mcpServers));
    seen.efforts.push(options.effort ?? "none");
    seen.sessions.push({
      model: options.model,
      ...("resume" in options ? { resume: options.resume } : { sessionId: options.sessionId }),
    });
    const closed = Deferred.makeUnsafe<void>();
    let interrupted = Deferred.makeUnsafe<void>();
    const turns = Stream.fromAsyncIterable(prompt, String).pipe(
      Stream.interruptWhen(Deferred.await(closed)),
      Stream.mapEffect((message) =>
        Effect.gen(function* () {
          const text = isString(message.message.content) ? message.message.content : "";
          seen.prompts.push(text);
          seen.contents.push(message.message.content);
          const transcript = seen.transcripts.get(id) ?? [];
          transcript.push({ ...message, uuid: `u-${transcript.length}` });
          seen.transcripts.set(id, transcript);
          // WARNING: sessionOptions sets one UserPromptSubmit hook.
          const added = yield* Effect.promise(() => options.hooks.UserPromptSubmit[0]!.hooks[0]!());
          seen.context.push(
            "hookSpecificOutput" in added
              ? (added.hookSpecificOutput?.additionalContext ?? "")
              : "",
          );
          if (pipe_(text, Str.startsWith(DESKTOP_SAID))) {
            const asked = yield* Effect.promise(() =>
              options.canUseTool(
                "AskUserQuestion",
                { questions: [] },
                { signal: new AbortController().signal, toolUseID: `toolu_${seen.prompts.length}` },
              ),
            );
            if (asked.behavior === "deny") {
              seen.refusals.push(text);
            }
          }
          if (holds(text)) {
            yield* Deferred.await(interrupted);
            interrupted = Deferred.makeUnsafe<void>();
          }
          if (pipe_(text, Str.endsWith("slow")) && gate !== undefined) {
            yield* Deferred.await(gate);
          }
          return reply(text);
        }),
      ),
      Stream.flatMap(Stream.fromIterable),
    );
    return Object.assign(Stream.toAsyncIterable(turns), {
      interrupt: () => {
        seen.interrupts.push("interrupt");
        Deferred.doneUnsafe(interrupted, Effect.void);
        return Promise.resolve();
      },
      close: () => Deferred.doneUnsafe(closed, Effect.void),
    });
  },
  getSessionInfo: (id) => Promise.resolve(seen.transcripts.has(id) ? { sessionId: id } : undefined),
  getSessionMessages: (id) => Promise.resolve(seen.transcripts.get(id) ?? []),
  listSessions: () =>
    Promise.resolve(
      Arr.map([...seen.transcripts.keys()], (sessionId) => ({
        sessionId,
        summary: "Earlier",
        lastModified: 1,
      })),
    ),
  server: (flock) => {
    seen.flock = flock;
    return "collie";
  },
  userServers: () =>
    Promise.resolve({ "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" } }),
});

export const answered = (text: string) => [
  { ...SAID, event: { type: "message_start", message: { id: `m-${text}` } } },
  { ...SAID, event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
  {
    ...SAID,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Noted." } },
  },
  { ...SAID, event: { type: "content_block_stop", index: 0 } },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1200,
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
];

export const eventually = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 200 && !check(); tries++) {
      yield* TestClock.withLive(Effect.sleep("10 millis"));
    }
    expect(check()).toBe(true);
  });

export const PAYMENTS = { installation: "inst-a", id: "project-1" };

export const scopedPair = <A, E>(
  claude: ClaudeCode<string>,
  body: (chats: {
    readonly flock: Effect.Success<ReturnType<typeof openFlockChat>>;
    readonly payments: Effect.Success<ReturnType<typeof openFlockChat>>;
    readonly ledger: Effect.Success<ReturnType<typeof openFlockChat>>;
    readonly dir: string;
    readonly closePayments: Effect.Effect<void>;
    readonly chatOn: (harness: string) => void;
  }) => Effect.Effect<
    A,
    E,
    SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
  saved?: string,
  pi?: ChatDriver,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-chat-scopes-" });
      if (saved !== undefined) {
        yield* fs.writeFileString(`${dir}/flock-chat.json`, saved);
      }
      let settings: DesktopSettings = { proactive: false };
      const board = machine([], []);
      const options = {
        drivers: (context: DriverContext) => ({
          claude: claudeDriver(claude, context),
          ...(pi !== undefined && { pi }),
        }),
        dir,
        conversation: "flock@mk-pc",
        machines: () => [
          {
            ...board,
            installation: "inst-a",
            board: {
              _tag: "Live" as const,
              herds: [{ id: "h1" }],
              tasks: [
                task({
                  id: "t-1",
                  run: "r-1",
                  runs: ["r-1"],
                  name: "Fix refunds",
                  projectId: PAYMENTS,
                }),
                task({ id: "t-2", run: "r-2", runs: ["r-2"], name: "Tune CI" }),
              ],
              protocol: PROTOCOL,
              files: false,
            },
          },
        ],
        proactive: () => false,
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        choice: () => opensOn(settings, NO_FLOCK_SETTINGS, Effect.succeed({})),
        offered: (harness: string) =>
          offerOf(harness, settings, NO_FLOCK_SETTINGS, Effect.succeed({})),
        retold: Stream.empty,
        chatHarness: () => ({
          harness: settings.chatHarness ?? "claude",
          model: undefined,
          effort: undefined,
        }),
        setChatHarness: () => Effect.succeed(null),
      };
      const managers = new Map<string, FlockConversation>();
      const consult: FlockChat["consult"] = (scope, question) =>
        managers.get(scope.id)?.asked(question) ?? Effect.succeed({ refused: "no such chat" });
      const flock = yield* openFlockChat({
        ...options,
        consult,
      });
      const paymentsScope = yield* Scope.fork(yield* Effect.scope);
      const payments = yield* openFlockChat({
        ...options,
        consult,
        scope: PAYMENTS,
        projectName: () => "Payments",
      }).pipe(Scope.provide(paymentsScope));
      const ledger = yield* openFlockChat({
        ...options,
        consult,
        scope: LEDGER,
        projectName: () => "Ledger",
      });
      managers.set(PAYMENTS.id, payments);
      managers.set(LEDGER.id, ledger);
      return yield* body({
        flock,
        payments,
        ledger,
        dir,
        closePayments: Scope.close(paymentsScope, Exit.void),
        chatOn: (harness) => {
          settings = { ...settings, chatHarness: harness };
        },
      });
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  );

export const LEDGER = { installation: "inst-a", id: "project-2" };

export const managerTurn = (answer: string) => {
  const block = (index: number, id: string, text: string) => [
    { ...SAID, event: { type: "message_start", message: { id } } },
    { ...SAID, event: { type: "content_block_start", index, content_block: { type: "text" } } },
    {
      ...SAID,
      event: { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    },
    { ...SAID, event: { type: "content_block_stop", index } },
  ];
  return [
    ...block(0, "m-look", "Let me read the handover."),
    {
      ...SAID,
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_handover", name: "collie_handover" },
      },
    },
    { ...SAID, event: { type: "content_block_stop", index: 1 } },
    {
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_handover",
            content: "c-1 waits on the vendor's quote",
          },
        ],
      },
    },
    ...block(0, "m-answer", answer),
    ...answered("").slice(-1),
  ];
};

export const PAYMENTS_SAYS = "Refunds are paid once since vm-mk:t-1 (Run r-1).";
export const LEDGER_SAYS = "The books close on Fridays, decided on vm-mk:t-3.";

export const asks = (text: string) => pipe_(text, Str.startsWith(FLOCK_ASKS));

export const twoManagers = (seen: Seen, paymentsGate?: Deferred.Deferred<void>) => {
  const sides = {
    flock: scripted(seen, answered),
    "project-1": scripted(
      seen,
      (text) => (asks(text) ? managerTurn(PAYMENTS_SAYS) : answered(text)),
      undefined,
      paymentsGate,
    ),
    "project-2": scripted(seen, (text) => (asks(text) ? managerTurn(LEDGER_SAYS) : answered(text))),
  };
  const chats: Array<FlockChat> = [];
  const claude: ClaudeCode<string> = {
    ...sides.flock,
    query: (params) =>
      (pipe_(params.options.cwd, Str.endsWith("project-1"))
        ? sides["project-1"]
        : pipe_(params.options.cwd, Str.endsWith("project-2"))
          ? sides["project-2"]
          : sides.flock
      ).query(params),
    server: (flock) => {
      chats.push(flock);
      return "collie";
    },
  };
  return { claude, chats };
};
