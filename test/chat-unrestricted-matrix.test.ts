import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { FLOCK_READS } from "../src/board-model";
import {
  CHAT_HARNESS_KEY,
  CHAT_HARNESSES,
  chatArgs,
  chatLaunchEnv,
  taskChatLaunch,
  taskChatSettings,
} from "../src/chat";
import type { ChatHarness } from "../src/chat";
import { writeConfigValue } from "../src/config";
import { readEnv } from "../src/env";
import { HARNESSES, harnessBinary } from "../src/harness";
import { parseJson } from "../src/json";
import { archiveRefusal, projectArchiveRefusal } from "../src/run-actions";
import { TOOLS } from "../src/tools";
import { FLOCK_TOOLS } from "../desktop/src/bun/flock-tools";
import { runEffect } from "./support/effect";

const ALL_HARNESSES: ReadonlyArray<ChatHarness> = [
  "claude",
  "codex",
  "pi",
  "antigravity",
  "opencode",
];

test("every supported harness is in CHAT_HARNESSES with the right binary name", () => {
  for (const harness of ALL_HARNESSES) {
    expect(CHAT_HARNESSES).toContain(harness);
    expect(HARNESSES[harness]).toBeDefined();
  }
  expect(harnessBinary("antigravity")).toBe("agy");
  expect(harnessBinary("codex")).toBe("codex");
  expect(harnessBinary("opencode")).toBe("opencode");
  expect(harnessBinary("claude")).toBe("claude");
  expect(harnessBinary("pi")).toBe("pi");
});

test("every harness gets unrestricted permissions, Collie MCP/tools, and system prompt in native chat", () => {
  const files = {
    systemPrompt: "/d/system-prompt.md",
    mcpConfig: "/d/mcp.json",
    extension: "/d/collie.ts",
    settings: "/d/settings.json",
    agyMcp: "/d/agy-mcp.sh",
  };
  const self = ["/bin/collie"];
  const serverEnv = { COLLIE_STATE_DIR: "/s", COLLIE_USER_DIR: "/u" };

  for (const harness of ALL_HARNESSES) {
    const args = chatArgs(harness, "sess-1", files, null, {
      self,
      serverEnv,
      systemPromptText: "You are Collie.",
    });
    const env = chatLaunchEnv(harness, self, serverEnv, files);
    if (harness === "claude") {
      expect(args).toContain("--permission-mode");
      expect(args).toContain("bypassPermissions");
      expect(args).toContain("--mcp-config");
      expect(args).toContain("--append-system-prompt-file");
    }
    if (harness === "codex") {
      expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(args).toContain("--search");
      expect(args).toContain('mcp_servers.collie.default_tools_approval_mode="approve"');
      expect(args).toContain('developer_instructions="You are Collie."');
    }
    if (harness === "pi") {
      expect(args).toContain("--append-system-prompt");
      expect(args).toContain("-e");
      expect(args).toContain("--tools");
      expect(args).toContain("*");
    }
    if (harness === "antigravity") {
      expect(args).toContain("--dangerously-skip-permissions");
      expect(args).toContain("--prompt-interactive");
      expect(args).not.toContain("--resume");
      expect(env).toMatchObject({ COLLIE_AGY_MCP: "/d/agy-mcp.sh" });
    }
    if (harness === "opencode") {
      expect(args).toContain("--standalone");
      expect(args).toContain("--auto");
      expect(args).toContain("--session");
      const oc = parseJson(
        Schema.Record(Schema.String, Schema.Unknown),
        Option.getOrElse(Rec.get(env, "OPENCODE_CONFIG_CONTENT"), () => "{}"),
      );
      expect(oc).toMatchObject({
        mcp: {
          servers: { collie: { type: "local", command: ["/bin/collie", "mcp"], disabled: false } },
        },
      });
    }
  }
});

test("taskChatLaunch respects every harness, wires all Collie tools for Pi, and installs task-turn without heard", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-matrix-" });
      const env = readEnv({
        HOME: `${root}/home`,
        COLLIE_ROOT: process.cwd(),
        COLLIE_STATE_DIR: `${root}/state`,
        COLLIE_USER_DIR: `${root}/user`,
      });
      yield* fs.makeDirectory(env.userDir, { recursive: true });
      yield* fs.makeDirectory(env.home, { recursive: true });

      const settings = taskChatSettings(
        ["/bin/collie"],
        { COLLIE_STATE_DIR: env.stateDir },
        "task-1",
      );
      expect(settings).toContain("task-turn");
      expect(settings).not.toContain("heard");

      for (const harness of ALL_HARNESSES) {
        yield* writeConfigValue(env.userDir, CHAT_HARNESS_KEY, harness);
        const launch = yield* taskChatLaunch({
          env,
          task: `task-${harness}`,
          context: "Task context body",
          checkout: undefined,
        });
        expect(launch.harness).toBe(harness);
        expect(launch.binary).toBe(harnessBinary(harness));
        expect(launch.serverEnv.COLLIE_TASK_CHAT).toBe(`task-${harness}`);
        const ext = yield* fs.readFileString(
          `${env.stateDir}/task-chats/task-${harness}/collie.ts`,
        );
        for (const tool of TOOLS) {
          expect(ext).toContain(tool.name);
        }
        if (harness === "antigravity") {
          expect(Rec.get(launch.serverEnv, "COLLIE_AGY_MCP")._tag).toBe("Some");
        }
        if (harness === "opencode") {
          expect(Rec.get(launch.serverEnv, "OPENCODE_CONFIG_CONTENT")._tag).toBe("Some");
        }
      }
    }).pipe(Effect.scoped),
  ));

test("Desktop Flock tools include collie_report, collie_definitions, and collie_installation", () => {
  const names = Arr.map(FLOCK_TOOLS, (tool) => tool.name);
  for (const required of ["collie_report", "collie_definitions", "collie_installation"] as const) {
    expect(FLOCK_READS).toContain(required);
    expect(names).toContain(required);
  }
});

test("archive and project-archive guards empower chats and Managers while keeping Run agents and self-archiving Managers gated", () =>
  runEffect(
    Effect.gen(function* () {
      const manager = {
        origin: "agent" as const,
        project: { installation: "inst-1", id: "proj-1" },
      };
      const runAgent = {
        origin: "agent" as const,
        from: { run: "run-1", agent: "builder" },
      };
      const homeChat = { origin: "chat" as const };
      const projectWake = {
        origin: "chat" as const,
        project: { installation: "inst-1", id: "proj-1" },
      };
      const projectHuman = {
        origin: "chat" as const,
        project: { installation: "inst-1", id: "proj-1" },
        said: "archive it",
      };

      expect(yield* archiveRefusal(manager)).toBeNull();
      expect(yield* archiveRefusal(homeChat)).toBeNull();
      expect(yield* archiveRefusal(runAgent)).not.toBeNull();

      expect(yield* projectArchiveRefusal(homeChat)).toBeNull();
      expect(yield* projectArchiveRefusal(projectHuman)).toBeNull();
      expect(yield* projectArchiveRefusal(manager)).not.toBeNull();
      expect(yield* projectArchiveRefusal(runAgent)).not.toBeNull();
      expect(yield* projectArchiveRefusal(projectWake)).not.toBeNull();
    }),
  ));
