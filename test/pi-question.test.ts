import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { chatDoor, piExtension, writeLaunchFiles, writeTaskChatSession } from "../src/chat";
import { readEnv } from "../src/env";
import { controlDir } from "../src/compaction";
import { piQuestionTool, questionsSince } from "../src/compactors";
import { hostLockOf } from "../src/lock";
import { TOOLS } from "../src/tools";
import { runEffect } from "./support/effect";
import { askWith, piHandlers, piTools } from "./support/pi";

const SELF = [process.execPath, `${import.meta.dir}/../src/main.ts`];

const TWO = [
  {
    question: "Which database?",
    header: "Database",
    options: [
      { label: "Postgres (Recommended)", description: "the one ops runs" },
      { label: "SQLite", description: "a file beside the app" },
      { label: "JSONL", description: "no migration" },
    ],
    multiSelect: false,
  },
  {
    question: "Which checks?",
    header: "Checks",
    options: [
      { label: "lint (Recommended)", description: "oxlint" },
      { label: "typecheck", description: "tsgo" },
      { label: "none", description: "CI runs them" },
    ],
    multiSelect: false,
  },
];

const agentTools = Effect.fn("test.agentTools")(function* (state: string, agent: string) {
  const fs = yield* FileSystem.FileSystem;
  const control = yield* controlDir(state, agent);
  const file = `${state}/${agent}.tools.ts`;
  yield* fs.writeFileString(
    file,
    piExtension(SELF, [], {}, state, "news.jsonl", piQuestionTool(SELF, control)),
  );
  return { control, tools: yield* piTools(file) };
});

test("pi's question tool hands both questions to the live host and tells the agent to end its turn", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pi-question-" });
      yield* fs.writeFileString(hostLockOf(state), `{"pid":${process.pid},"start":null}`);
      const { control, tools } = yield* agentTools(state, "builder");
      const told = yield* askWith(tools, "call_1", TWO, "pi-session-1");

      expect(yield* questionsSince(control, 0)).toEqual([
        { at: expect.any(Number), session: "pi-session-1", id: "call_1", questions: TWO },
      ]);
      expect(told).toContain("on your Run");
      expect(told).toContain("End your turn now");
      expect(told).toContain("your next message");
    }),
  ));

test("with no live host, pi's question tool puts nothing on a Run and tells the agent to ask in its pane", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pi-question-" });
      const { control, tools } = yield* agentTools(state, "builder");
      const told = yield* askWith(tools, "call_1", TWO, "pi-session-1");

      expect(yield* questionsSince(control, 0)).toEqual([]);
      expect(told).not.toContain("End your turn");
      expect(told).toContain("in your pane");
    }),
  ));

test("chat's pi is given Collie's tools but no question tool: the human is already in its pane", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pi-chat-" });
      const files = yield* writeLaunchFiles({
        dir,
        pluginRoot: dir,
        userDir: dir,
        home: dir,
        self: SELF,
        serverEnv: { COLLIE_STATE_DIR: dir },
        news: `${dir}/news.jsonl`,
        tools: Arr.map(TOOLS, (tool) => ({
          name: tool.name,
          label: tool.title,
          description: tool.description,
          parameters: tool.input,
        })),
        mcpConfig: "{}",
      });
      const names = Arr.map(yield* piTools(files.extension), (tool) => tool.name);

      expect(names).toEqual(Arr.map(TOOLS, (tool) => tool.name));
      expect(names).not.toContain("ask_user_question");
    }),
  ));

test("chat's pi keeps the turn its human typed for its actions, and no other turn's", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-pi-heard-" });
      yield* writeTaskChatSession(state, "task-1", {
        session: "pi-1",
        harness: "pi",
        model: "m",
        cwd: state,
        lastActiveAt: "2026-10-02T09:00:00Z",
      });
      const chatEnv = {
        COLLIE_STATE_DIR: state,
        COLLIE_USER_DIR: state,
        COLLIE_CHAT: "task:task-1",
      };
      const file = `${state}/chat.tools.ts`;
      yield* fs.writeFileString(file, piExtension(SELF, [], chatEnv, state, "news.jsonl"));
      const on = yield* piHandlers(file);
      const ctx = { sessionManager: { getSessionId: () => "pi-1" } };
      const fire = (event: string, payload: Schema.Json) =>
        Effect.promise(() => on.get(event)?.(payload, ctx) ?? Promise.resolve());
      const said = Effect.map(chatDoor(readEnv({ ...process.env, ...chatEnv })), (door) =>
        "said" in door ? door.said : undefined,
      );

      yield* fire("input", { text: "Tell the builder: keep going", source: "interactive" });
      expect(yield* said).toBe("Tell the builder: keep going");
      yield* fire("agent_settled", {});
      expect(yield* said).toBeUndefined();
      yield* fire("input", { text: "Tell the builder: keep going", source: "interactive" });
      yield* fire("input", { text: "Tell the builder: stop", source: "extension" });
      expect(yield* said).toBeUndefined();
    }),
  ));
