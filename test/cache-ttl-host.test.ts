import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Path, Schema } from "effect";
import { readTaskChatSession, writeTaskChatSession } from "../src/chat";
import { connect } from "../src/host";
import { stringifyJson } from "../src/json";
import { managerTerminal } from "../src/manager";
import { isoAt } from "../src/time";
import { act, hostEnvOf, sendsTo } from "./manager.test-utils";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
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

test("live host wires Claude cache_ttl launch settings and resumes vs cold-starts closed Task chat by warm window and telemetry", () =>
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

        const secondLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 2,
        );
        const second = secondLaunches[1]!;
        const resumeIdx = second.argv.indexOf("--resume");
        expect(resumeIdx).toBeGreaterThan(-1);
        expect(second.argv[resumeIdx + 1]).toBe(session1.session);

        yield* core.exit(terminal, 0);

        const transcriptDir = path.join(
          world.home,
          ".claude",
          "projects",
          Str.replaceAll(/[^A-Za-z0-9]/g, "-")(session1.cwd),
        );
        yield* fs.makeDirectory(transcriptDir, { recursive: true });
        const padding = Str.repeat(40_000)("x");
        const largeTranscript = `${stringifyJson({
          type: "assistant",
          timestamp: "2026-12-18T10:00:00.000Z",
          sessionId: session1.session,
          message: {
            id: "msg-5m-large",
            model: "claude-opus-4-6",
            content: padding,
            usage: {
              input_tokens: 500,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 6000,
              cache_creation: {
                ephemeral_5m_input_tokens: 6000,
                ephemeral_1h_input_tokens: 0,
              },
              output_tokens: 120,
            },
          },
        })}\n`;
        yield* fs.writeFileString(
          path.join(transcriptDir, `${session1.session}.jsonl`),
          largeTranscript,
        );
        const now = yield* Clock.currentTimeMillis;
        yield* writeTaskChatSession(world.state, task, {
          ...session1,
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

        const thirdLaunches = yield* until(
          () => launchesOf(core, terminal),
          (found) => found.length >= 3,
        );
        const third = thirdLaunches[2]!;
        expect(third.argv).not.toContain("--resume");
        const sessionIdIdx = third.argv.indexOf("--session-id");
        expect(sessionIdIdx).toBeGreaterThan(-1);
        expect(third.argv[sessionIdIdx + 1]).not.toBe(session1.session);

        const coldPrompt = yield* fs.readFileString(
          path.join(world.state, "task-chats", task, "system-prompt.md"),
        );
        expect(coldPrompt).toContain("Compact Spec");
        expect(coldPrompt).toContain("Use 0.85x effective cache TTL for warm windows.");
        expect(coldPrompt).toContain("Cold-start question after 5m expiry?");
      }),
    [],
  ));

test("live host holds warm-only collie_notify when PM is past its dynamic warm cache window", () =>
  proves(
    "collie-cache-ttl-warm-notify-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, {
          hostEnv: { ...hostEnvOf(world, core), COLLIE_MANAGER_WARM: "0 millis" },
        });
        const project =
          (yield* act(world, { kind: "project_create", name: "Warm Notify Project" }, "wn-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Warm Notify Task", project },
            "wn-task",
          ))?.task ?? "";

        yield* act(world, { kind: "manager_open", project }, "wn-open-pm");
        const pmTerm = managerTerminal(project);
        yield* until(
          () => launchesOf(core, pmTerm),
          (found) => found.length >= 1,
        );
        core.reportedOnly([pmTerm]);
        yield* core.report(pmTerm, "working");
        yield* core.report(pmTerm, "idle");

        const before = (yield* sendsTo(core, pmTerm)).length;
        const notified = yield* collie(world, [
          "notify",
          "pm",
          "Non-urgent background update",
          "--task",
          task,
          "--project",
          project,
          "--request-id",
          "wn-notify-1",
        ]);
        expect(notified.envelope.ok).toBe(true);
        const after = (yield* sendsTo(core, pmTerm)).length;
        expect(after).toBe(before);
      }),
    [],
  ));
