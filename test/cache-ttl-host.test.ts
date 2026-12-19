import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Path, Schema } from "effect";
import { readTaskChatSession, writeTaskChatSession } from "../src/chat";
import { OPENCODE_USAGE } from "../src/compactors";
import { connect } from "../src/host";
import { stringifyJson } from "../src/json";
import { managerTerminal } from "../src/manager";
import { isoAt } from "../src/time";
import { act, hostEnvOf, sendsTo } from "./manager.test-utils";
import type { FakeHc } from "./support/fake-hc";
import { stopHost, until } from "./support/host";
import { collie, proves } from "./support/world";

const SettingsObject = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject));
const LaunchCall = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);
const decodeLaunchCall = Schema.decodeUnknownOption(LaunchCall);

const launchesOf = (core: FakeHc, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.flatMap(
      Arr.getSomes(Arr.map(Str.split(text, "\n"), (line) => decodeLaunchCall(line))),
      (call) =>
        call.cmd === "terminal.run" && call.params?.name === name
          ? [{ argv: call.params.argv ?? [], env: call.params.env ?? {} }]
          : [],
    );
  });

const claudeTranscriptLine = (session: string, ttl: "5m" | "1h", content: string) =>
  `${stringifyJson({
    type: "assistant",
    timestamp: "2026-12-18T10:00:00.000Z",
    sessionId: session,
    message: {
      id: `msg-${ttl}`,
      model: "claude-opus-4-6",
      content,
      usage: {
        input_tokens: 500,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 6000,
        cache_creation: {
          ephemeral_5m_input_tokens: ttl === "5m" ? 6000 : 0,
          ephemeral_1h_input_tokens: ttl === "1h" ? 6000 : 0,
        },
        output_tokens: 120,
      },
    },
  })}\n`;

test("live host wires Claude cache_ttl launch settings, cold-starts missing transcripts, and resumes vs cold-starts closed Task chat by warm window and telemetry", () =>
  proves(
    "collie-cache-ttl-taskchat-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* connect(world.state, {
          hostEnv: {
            ...hostEnvOf(world, core),
            CLAUDE_CONFIG_DIR: path.join(world.home, ".claude"),
          },
        });
        const project =
          (yield* act(world, { kind: "project_create", name: "Cache TTL Project" }, "c4-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Cache TTL Task", project },
            "c4-task",
          ))?.task ?? "";

        yield* act(
          world,
          {
            kind: "task_edit_spec",
            task,
            base_revision: 0,
            text: "# Compact Spec\n\n## Objective\nVerify cache TTL resume and cold-start.\n",
            rationale: "Initial spec",
          },
          "c4-spec",
        );
        yield* act(
          world,
          {
            kind: "task_decision",
            task,
            text: "Use 0.85x effective cache TTL for warm windows.",
          },
          "c4-decision",
        );

        yield* act(world, { kind: "task_chat", task }, "c4-open-chat");
        const terminal = `${task}-chat`;
        const firstLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 1,
        );
        expect(firstLaunches[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("1h");

        const chatSettingsText = yield* fs.readFileString(
          path.join(world.state, "task-chats", task, "settings.json"),
        );
        const chatSettings = yield* SettingsObject(chatSettingsText);
        expect(chatSettings.promptCacheTtl).toBe("1h");

        const session1 = yield* readTaskChatSession(world.state, task);
        expect(session1).not.toBeNull();
        if (session1 === null) {
          return;
        }

        yield* core.exit(terminal, 0);
        const missingTranscriptAsk = yield* collie(world, [
          "ask",
          "task",
          "First ask with missing transcript?",
          "--task",
          task,
          "--project",
          project,
          "--wait-seconds",
          "0",
          "--request-id",
          "c4-missing-ask",
        ]);
        expect(missingTranscriptAsk.envelope.ok).toBe(true);

        const secondLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 2,
        );
        expect(secondLaunches[1]?.argv).not.toContain("--resume");

        const session2 = yield* readTaskChatSession(world.state, task);
        expect(session2).not.toBeNull();
        if (session2 === null) {
          return;
        }

        const transcriptDir = path.join(
          world.home,
          ".claude",
          "projects",
          Str.replaceAll(/[^A-Za-z0-9]/g, "-")(session2.cwd),
        );
        yield* fs.makeDirectory(transcriptDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(transcriptDir, `${session2.session}.jsonl`),
          claudeTranscriptLine(session2.session, "1h", "warm turn"),
        );
        yield* core.exit(terminal, 0);

        const warmAsk = yield* collie(world, [
          "ask",
          "task",
          "Quick warm follow-up?",
          "--task",
          task,
          "--project",
          project,
          "--wait-seconds",
          "0",
          "--request-id",
          "c4-warm-ask",
        ]);
        expect(warmAsk.envelope.ok).toBe(true);

        const thirdLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 3,
        );
        const third = thirdLaunches[2]!;
        const resumeIdx = third.argv.indexOf("--resume");
        expect(resumeIdx).toBeGreaterThan(-1);
        expect(third.argv[resumeIdx + 1]).toBe(session2.session);

        yield* core.exit(terminal, 0);
        yield* fs.writeFileString(
          path.join(transcriptDir, `${session2.session}.jsonl`),
          claudeTranscriptLine(session2.session, "5m", Str.repeat(40_000)("x")),
        );
        const now = yield* Clock.currentTimeMillis;
        yield* writeTaskChatSession(world.state, task, {
          ...session2,
          lastActiveAt: isoAt(now - 20 * 60 * 1000),
        });

        const coldAsk = yield* collie(world, [
          "ask",
          "task",
          "Cold-start question after 5m expiry?",
          "--task",
          task,
          "--project",
          project,
          "--wait-seconds",
          "0",
          "--request-id",
          "c4-cold-ask",
        ]);
        expect(coldAsk.envelope.ok).toBe(true);

        const fourthLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 4,
        );
        const fourth = fourthLaunches[3]!;
        expect(fourth.argv).not.toContain("--resume");
        const sessionIdIdx = fourth.argv.indexOf("--session-id");
        expect(sessionIdIdx).toBeGreaterThan(-1);
        expect(fourth.argv[sessionIdIdx + 1]).not.toBe(session2.session);

        const coldPrompt = yield* fs.readFileString(
          path.join(world.state, "task-chats", task, "system-prompt.md"),
        );
        expect(coldPrompt).toContain("Compact Spec");
        expect(coldPrompt).toContain("Use 0.85x effective cache TTL for warm windows.");
        expect(coldPrompt).toContain("Cold-start question after 5m expiry?");
      }),
    [],
  ));

test("live host respects explicit operator promptCacheTtl in ~/.claude/settings.json", () =>
  proves(
    "collie-cache-ttl-operator-override-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeDir = path.join(world.home, ".claude");
        yield* fs.makeDirectory(claudeDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(claudeDir, "settings.json"),
          stringifyJson({ promptCacheTtl: "5m" }),
        );
        yield* connect(world.state, {
          hostEnv: {
            ...hostEnvOf(world, core),
            CLAUDE_CONFIG_DIR: claudeDir,
          },
        });
        const project =
          (yield* act(world, { kind: "project_create", name: "Operator Override" }, "op-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Operator Override Task", project },
            "op-task",
          ))?.task ?? "";

        yield* act(world, { kind: "task_chat", task }, "op-open-chat");
        const chatTerm = `${task}-chat`;
        const chatLaunches = yield* until(
          () => launchesOf(core, chatTerm),
          (found) => found.length >= 1,
        );
        expect(chatLaunches[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
        const chatSettings = yield* SettingsObject(
          yield* fs.readFileString(path.join(world.state, "task-chats", task, "settings.json")),
        );
        expect(chatSettings.promptCacheTtl).toBeUndefined();

        yield* act(world, { kind: "manager_open", project }, "op-open-pm");
        const pmTerm = managerTerminal(project);
        const pmLaunches = yield* until(
          () => launchesOf(core, pmTerm),
          (found) => found.length >= 1,
        );
        expect(pmLaunches[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
        const pmSettings = yield* SettingsObject(
          yield* fs.readFileString(
            path.join(world.state, "projects", project, "manager", "settings.json"),
          ),
        );
        expect(pmSettings.promptCacheTtl).toBeUndefined();
      }),
    [],
  ));

test("live host gates warm-only collie_notify within and past a nonzero dynamic 0.85x TTL window for both PM and Task chat", () =>
  proves(
    "collie-cache-ttl-dynamic-warm-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeDir = path.join(world.home, ".claude");
        const hostEnv = {
          ...hostEnvOf(world, core),
          CLAUDE_CONFIG_DIR: claudeDir,
          COLLIE_CACHE_TTL: stringifyJson({ roles: { pm: "short" } }),
        };
        yield* connect(world.state, { hostEnv });
        const project =
          (yield* act(world, { kind: "project_create", name: "Dynamic Warm Project" }, "dw-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Dynamic Warm Task", project },
            "dw-task",
          ))?.task ?? "";

        yield* act(world, { kind: "manager_open", project }, "dw-open-pm");
        const pmTerm = managerTerminal(project);
        yield* until(
          () => launchesOf(core, pmTerm),
          (found) => found.length >= 1,
        );
        core.reportedOnly([pmTerm]);
        yield* core.report(pmTerm, "working");
        yield* core.report(pmTerm, "idle");

        const pmBeforeWarm = (yield* sendsTo(core, pmTerm)).length;
        const pmWarmNotify = yield* collie(world, [
          "notify",
          "pm",
          "PM update within 255s window",
          "--task",
          task,
          "--project",
          project,
          "--request-id",
          "dw-pm-warm",
        ]);
        expect(pmWarmNotify.envelope.ok).toBe(true);
        const pmAfterWarm = yield* until(
          () => sendsTo(core, pmTerm),
          (sent) => sent.length > pmBeforeWarm,
        );
        expect(pmAfterWarm.length).toBe(pmBeforeWarm + 1);

        yield* act(world, { kind: "task_chat", task }, "dw-open-chat");
        const chatTerm = `${task}-chat`;
        yield* until(
          () => launchesOf(core, chatTerm),
          (found) => found.length >= 1,
        );
        const chatSession = yield* readTaskChatSession(world.state, task);
        expect(chatSession).not.toBeNull();
        if (chatSession === null) {
          return;
        }
        const transcriptDir = path.join(
          claudeDir,
          "projects",
          Str.replaceAll(/[^A-Za-z0-9]/g, "-")(chatSession.cwd),
        );
        yield* fs.makeDirectory(transcriptDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(transcriptDir, `${chatSession.session}.jsonl`),
          claudeTranscriptLine(chatSession.session, "5m", "observed 5m telemetry"),
        );
        core.reportedOnly([pmTerm, chatTerm]);
        yield* core.report(chatTerm, "working");
        yield* core.report(chatTerm, "idle");

        const chatBeforeWarm = (yield* sendsTo(core, chatTerm)).length;
        const chatWarmNotify = yield* collie(world, [
          "notify",
          "task",
          "Task chat update within 255s telemetry window",
          "--task",
          task,
          "--project",
          project,
          "--request-id",
          "dw-chat-warm",
        ]);
        expect(chatWarmNotify.envelope.ok).toBe(true);
        const chatAfterWarm = yield* until(
          () => sendsTo(core, chatTerm),
          (sent) => sent.length > chatBeforeWarm,
        );
        expect(chatAfterWarm.length).toBe(chatBeforeWarm + 1);

        yield* stopHost(world.state);
        const now = yield* Clock.currentTimeMillis;
        const sixMinutesAgo = isoAt(now - 6 * 60 * 1000);
        const pmJournal = path.join(world.state, "projects", project, "manager", "journal.jsonl");
        yield* fs.writeFileString(
          pmJournal,
          `${stringifyJson({ kind: "ended", at: sixMinutesAgo })}\n`,
        );
        yield* writeTaskChatSession(world.state, task, {
          ...chatSession,
          lastActiveAt: sixMinutesAgo,
        });
        yield* connect(world.state, { hostEnv });

        const pmBeforeCold = (yield* sendsTo(core, pmTerm)).length;
        const pmColdNotify = yield* collie(world, [
          "notify",
          "pm",
          "PM update past 255s window",
          "--task",
          task,
          "--project",
          project,
          "--request-id",
          "dw-pm-cold",
        ]);
        expect(pmColdNotify.envelope.ok).toBe(true);
        expect((yield* sendsTo(core, pmTerm)).length).toBe(pmBeforeCold);

        const chatBeforeCold = (yield* sendsTo(core, chatTerm)).length;
        const chatColdNotify = yield* collie(world, [
          "notify",
          "task",
          "Task chat update past 255s telemetry window",
          "--task",
          task,
          "--project",
          project,
          "--request-id",
          "dw-chat-cold",
        ]);
        expect(chatColdNotify.envelope.ok).toBe(true);
        expect((yield* sendsTo(core, chatTerm)).length).toBe(chatBeforeCold);
      }),
    [],
  ));

test("live host wires OpenCode Task chat usage plugin and resumes closed session from opencode-usage.jsonl", () =>
  proves(
    "collie-cache-ttl-opencode-chat-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(world.config, "config.json"),
          stringifyJson({ run_model: false, chat_harness: "opencode" }),
        );
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "OpenCode Chat Project" }, "oc-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "OpenCode Chat Task", project },
            "oc-task",
          ))?.task ?? "";

        yield* act(world, { kind: "task_chat", task }, "oc-open-chat");
        const chatTerm = `${task}-chat`;
        const firstLaunches = yield* until(
          () => launchesOf(core, chatTerm),
          (found) => found.length >= 1,
        );
        const pluginDir = path.join(world.state, "task-chats", task, "collie-plugin");
        const usageFile = path.join(world.state, "task-chats", task, OPENCODE_USAGE);
        expect(firstLaunches[0]?.env.OPENCODE_CONFIG_CONTENT ?? "").toContain(pluginDir);
        const pluginIndex = yield* fs
          .readFileString(path.join(pluginDir, "index.js"))
          .pipe(Effect.orElseSucceed(() => ""));
        expect(pluginIndex).toContain(usageFile);

        const session1 = yield* readTaskChatSession(world.state, task);
        expect(session1).not.toBeNull();
        if (session1 === null) {
          return;
        }
        yield* fs.writeFileString(
          usageFile,
          `${stringifyJson({
            id: "oc-msg-1",
            session: session1.session,
            at: "2026-12-18T10:00:00.000Z",
            model: "anthropic/claude-opus-4-6",
            input: 400,
            output: 90,
            reasoning: 0,
            cacheRead: 0,
            cacheCreation: 5000,
            cacheCreation1h: 5000,
            cacheCreation5m: 0,
          })}\n`,
        );
        yield* core.exit(chatTerm, 0);

        const warmAsk = yield* collie(world, [
          "ask",
          "task",
          "OpenCode warm follow-up?",
          "--task",
          task,
          "--project",
          project,
          "--wait-seconds",
          "0",
          "--request-id",
          "oc-warm-ask",
        ]);
        expect(warmAsk.envelope.ok).toBe(true);
        const secondLaunches = yield* until(
          () => launchesOf(core, chatTerm),
          (found) => found.length >= 2,
        );
        const sessionIdx = secondLaunches[1]!.argv.indexOf("--session");
        expect(sessionIdx).toBeGreaterThan(-1);
        expect(secondLaunches[1]!.argv[sessionIdx + 1]).toBe(session1.session);
      }),
    [],
  ));
