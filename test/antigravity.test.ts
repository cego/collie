import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Cause, Effect, FileSystem, Schema } from "effect";
import { fakeChannel } from "./support/compaction";
import { runEffect } from "./support/effect";
import {
  COLLIE_AGY_HOOKS,
  COLLIE_AGY_MCP_ENTRY,
  agyCheckpoints,
  agyContextTokens,
  agyHookScript,
  agyMcpScript,
  agyPromptReady,
  agyTranscriptPath,
  ensureAgyConfig,
  recordAgyEvent,
} from "../src/antigravity";
import { agyEntries } from "../src/catalogue-model";
import { COMPACTION_PORTS, VERIFIED_VERSIONS, writeEvent } from "../src/compactors";
import { awaitReady } from "../src/compaction";
import type { AgentContext, ReadyContext } from "../src/compaction";
import { probeAntigravity, probeLinearMcp } from "../src/connection-probes";
import { HARNESSES, harnessBinary, resolveChoice, sessionArgs, startArgs } from "../src/harness";
import { parseJson, stringifyJson } from "../src/json";
import { readOwnWords } from "../src/own-words";
import { HARNESS_NAMES, parseSetting } from "../src/settings";
import { epochMs } from "../src/time";
import { agyTrust } from "../src/trust";
import { agyReading } from "../src/usage";
import { readSource } from "../src/usage-ledger-model";
import { agyUsage, subscriptionOf } from "../src/usage-model";
import type { JsonObject } from "../src/schema";
import type { PluginEnv } from "../src/env";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const sampleEnv = (home: string, cwd: string) =>
  ({
    pluginRoot: cwd,
    stateDir: `${home}/.collie/state`,
    userDir: `${home}/.collie/config`,
    collieDir: `${cwd}/.collie`,
    claudeManagedDir: `${home}/.claude-managed`,
    gitlabLogin: null,
    githubLogin: null,
    cwd,
    cwdExplicit: false,
    home,
    raw: {},
  }) satisfies PluginEnv;

describe("Antigravity harness identity and adapter", () => {
  test("registers id antigravity with binary kind agy and full CLI flags", () => {
    expect(HARNESS_NAMES).toContain("antigravity");
    expect(parseSetting("harness", "antigravity")).toEqual({ value: "antigravity" });
    expect(parseSetting("models.antigravity", "custom-model")).toEqual({
      value: ["custom-model"],
    });
    const adapter = HARNESSES.antigravity!;
    expect(adapter.id).toBe("antigravity");
    expect(adapter.kind).toBe("agy");
    expect(harnessBinary("antigravity")).toBe("agy");
    expect(adapter.skillCommand("retro")).toBe("/retro");
    expect(adapter.dirArgs?.("/tmp/run")).toEqual(["--add-dir", "/tmp/run"]);
    expect(startArgs(adapter, "gemini-4-neon-high", "/tmp/persona.md", "xhigh", "auto")).toEqual([
      "--model",
      "gemini-4-neon-high",
      "--effort",
      "xhigh",
      "--mode",
      "auto",
    ]);
    expect(startArgs(adapter, "gemini-4-neon-high", "/tmp/persona.md", "max", "bypass")).toEqual([
      "--model",
      "gemini-4-neon-high",
      "--effort",
      "max",
      "--dangerously-skip-permissions",
    ]);
    expect(sessionArgs("antigravity", { id: "conv-123", resumed: true })).toEqual({
      lead: [],
      tail: ["--resume", "conv-123"],
    });
    expect(VERIFIED_VERSIONS.get("antigravity")).toBe("1.5.31");
  });

  test("resolveChoice accepts Antigravity models and efforts", () => {
    const ok = resolveChoice([
      { harness: "antigravity", model: "gemini-4-neon-medium", effort: "xhigh" },
    ]);
    expect(ok).toEqual({
      ok: true,
      choice: { harness: "antigravity", model: "gemini-4-neon-medium", effort: "xhigh" },
    });
    const bad = resolveChoice([
      { harness: "antigravity", model: "gemini-4-neon-medium", effort: "ultra" },
    ]);
    expect(bad.ok).toBe(false);
  });
});

describe("agyTrust", () => {
  test("reads and updates trustedWorkspaces in settings.json with backup", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-trust-" });
          const backupDir = `${dir}/backups`;
          const workdir = `${dir}/repo`;
          yield* fs.makeDirectory(backupDir, { recursive: true });
          yield* fs.makeDirectory(workdir, { recursive: true });
          const trust = agyTrust(dir, backupDir);

          expect(yield* trust.state(workdir)).toBe("unknown");

          const settingsDir = `${dir}/.gemini/antigravity-cli`;
          const settingsPath = `${settingsDir}/settings.json`;
          yield* fs.makeDirectory(settingsDir, { recursive: true });
          yield* fs.writeFileString(
            settingsPath,
            stringifyJson({ model: "Gemini 4 Neon (Medium)", trustedWorkspaces: ["/other"] }, 2),
          );

          expect(yield* trust.state(workdir)).toBe("untrusted");
          const granted = yield* trust.grant(workdir);
          expect(granted.ok).toBe(true);
          expect(yield* trust.state(workdir)).toBe("trusted");
          expect(yield* fs.exists(`${backupDir}/agy-settings.json.bak`)).toBe(true);
          const written = yield* fs.readFileString(settingsPath);
          expect(written).toContain("/other");
          expect(written).toContain(workdir);
        }),
      ),
    ));
});

describe("ensureAgyConfig and wrapper scripts", () => {
  test("installs env-gated global hooks and MCP config while preserving user entries", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-cfg-" });
          const cfgDir = `${dir}/.gemini/config`;
          yield* fs.makeDirectory(cfgDir, { recursive: true });
          yield* fs.writeFileString(
            `${cfgDir}/hooks.json`,
            stringifyJson({ userHook: { Stop: [{ type: "command", command: "echo ok" }] } }, 2),
          );
          yield* fs.writeFileString(
            `${cfgDir}/mcp_config.json`,
            stringifyJson({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } }, 2),
          );

          yield* ensureAgyConfig(dir);

          const hooks = parseJson(
            Schema.JsonObject,
            yield* fs.readFileString(`${cfgDir}/hooks.json`),
          );
          expect(hooks).toMatchObject({
            userHook: { Stop: [{ type: "command", command: "echo ok" }] },
            collie: COLLIE_AGY_HOOKS,
          });
          expect(COLLIE_AGY_HOOKS).not.toHaveProperty("PreToolUse");
          const mcp = parseJson(
            Schema.JsonObject,
            yield* fs.readFileString(`${cfgDir}/mcp_config.json`),
          );
          expect(mcp).toMatchObject({
            mcpServers: {
              linear: { url: "https://mcp.linear.app/mcp" },
              collie: COLLIE_AGY_MCP_ENTRY,
            },
          });

          expect(agyHookScript(["/bin/collie"], "/tmp/ctrl", "/tmp/sess", "/dev/tty")).toContain(
            "herdr agy-hook /tmp/ctrl /tmp/sess /dev/tty",
          );
          expect(agyMcpScript(["/bin/collie"], { COLLIE_RUN: "run-1" })).toContain(
            "export COLLIE_RUN=run-1",
          );
        }),
      ),
    ));

  test("wraps an existing user collie MCP entry with COLLIE_AGY_MCP override and fallback", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-wrap-" });
          const cfgDir = `${dir}/.gemini/config`;
          yield* fs.makeDirectory(cfgDir, { recursive: true });
          yield* fs.writeFileString(
            `${cfgDir}/mcp_config.json`,
            stringifyJson(
              {
                mcpServers: {
                  collie: { command: "/home/mk/.local/bin/collie", args: ["mcp"] },
                  linear: { url: "https://mcp.linear.app/mcp" },
                },
              },
              2,
            ),
          );

          yield* ensureAgyConfig(dir);
          const first = yield* fs.readFileString(`${cfgDir}/mcp_config.json`);
          const parsed = parseJson(Schema.JsonObject, first);
          expect(parsed).toMatchObject({
            mcpServers: {
              linear: { url: "https://mcp.linear.app/mcp" },
              collie: {
                command: "sh",
                args: [
                  "-c",
                  "if [ -n \"$COLLIE_AGY_MCP\" ]; then exec \"$COLLIE_AGY_MCP\"; else exec '/home/mk/.local/bin/collie' 'mcp'; fi",
                ],
              },
            },
          });

          yield* ensureAgyConfig(dir);
          expect(yield* fs.readFileString(`${cfgDir}/mcp_config.json`)).toBe(first);
        }),
      ),
    ));

  test("strips legacy PreToolUse hook from existing collie entry in hooks.json", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-strip-pretool-" });
          const cfgDir = `${dir}/.gemini/config`;
          yield* fs.makeDirectory(cfgDir, { recursive: true });
          yield* fs.writeFileString(
            `${cfgDir}/hooks.json`,
            stringifyJson(
              {
                userHook: {
                  PreToolUse: [
                    { matcher: "run_command", hooks: [{ type: "command", command: "echo ok" }] },
                  ],
                },
                collie: {
                  ...COLLIE_AGY_HOOKS,
                  PreToolUse: [
                    {
                      matcher: "*",
                      hooks: [
                        {
                          type: "command",
                          command: String.raw`if [ -n "$COLLIE_AGY_HOOK" ]; then exec "$COLLIE_AGY_HOOK"; else printf '{}\n'; fi`,
                        },
                      ],
                    },
                  ],
                },
              },
              2,
            ),
          );

          yield* ensureAgyConfig(dir);

          const hooks = parseJson(
            Schema.JsonObject,
            yield* fs.readFileString(`${cfgDir}/hooks.json`),
          );
          expect(hooks["collie"]).toEqual(COLLIE_AGY_HOOKS);
          expect(hooks["collie"]).not.toHaveProperty("PreToolUse");
          expect(hooks["userHook"]).toEqual({
            PreToolUse: [
              { matcher: "run_command", hooks: [{ type: "command", command: "echo ok" }] },
            ],
          });
        }),
      ),
    ));
});

describe("recordAgyEvent", () => {
  test("maps lifecycle hooks to OSC 7501, captures conversationId once, and records telemetry", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-hook-" });
          const controlDir = `${dir}/control/agent-1`;
          const sessionFile = `${dir}/agent.session`;
          const tty = `${dir}/tty`;
          const transcript = `${dir}/transcript.jsonl`;
          yield* fs.makeDirectory(controlDir, { recursive: true });
          yield* fs.writeFileString(
            transcript,
            `${stringifyJson({
              step_index: 1,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-15T09:00:00Z",
              model: "gemini-4-neon-medium",
              input_tokens: 12_000,
              cache_read_tokens: 30_000,
              output_tokens: 400,
            })}\n`,
          );

          const send = (payload: JsonObject) =>
            recordAgyEvent(controlDir, sessionFile, tty, stringifyJson(payload), { writeEvent });

          expect(
            yield* send({
              hookEventName: "SessionStart",
              conversationId: "conv-abc",
              transcriptPath: transcript,
            }),
          ).toBe("{}");
          expect(yield* fs.readFileString(sessionFile)).toBe("conv-abc");

          yield* send({
            hookEventName: "PreInvocation",
            conversationId: "conv-other",
            invocationNum: 0,
            lastUserInput: "hello\ncollie-delivery:del-1",
            transcriptPath: transcript,
          });
          expect(yield* fs.readFileString(sessionFile)).toBe("conv-abc");

          expect(
            yield* send({
              hookEventName: "PreToolUse",
              conversationId: "conv-abc",
            }),
          ).toBe('{"decision":"allow"}');
          expect(
            yield* send({
              hookEventName: "PostToolUse",
              conversationId: "conv-abc",
            }),
          ).toBe("{}");
          yield* send({
            hookEventName: "PostInvocation",
            conversationId: "conv-abc",
            transcriptPath: transcript,
          });
          yield* send({
            hookEventName: "Stop",
            conversationId: "conv-abc",
            fullyIdle: false,
            terminationReason: "NO_TOOL_CALL",
            transcriptPath: transcript,
          });
          yield* send({
            hookEventName: "Stop",
            conversationId: "conv-abc",
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
            transcriptPath: transcript,
          });
          yield* send({
            hookEventName: "Stop",
            conversationId: "conv-abc",
            terminationReason: "ERROR",
            error: "boom",
            transcriptPath: transcript,
          });

          const osc = yield* fs.readFileString(tty);
          expect(osc).toContain("7501;state=idle:app=agy");
          expect(osc).toContain("7501;state=working:app=agy");
          expect(osc).toContain("7501;state=error:app=agy");

          const events = yield* fs.readFileString(`${controlDir}/events.jsonl`);
          expect(events).toContain('"kind":"session"');
          expect(events).toContain('"delivery":"del-1"');
          expect(events).toContain('"tokens":42000');
          expect(events).toContain('"kind":"settled"');
          expect(events).toContain('"kind":"stopped"');
        }),
      ),
    ));
});

describe("Antigravity catalogue, compaction, own-words, ledger, usage, and probes", () => {
  test("agyEntries parses tab-separated models and skips preamble/spinner lines", () => {
    const raw =
      "\r⠋ Fetching available models...\rFetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-max\tClaude Opus 5.5 (Max)\n";
    const entries = agyEntries(raw);
    expect(entries).toHaveLength(2);
    expect(entries?.[0]).toMatchObject({
      model: "gemini-4-neon-high",
      label: "Gemini 4 Neon (High)",
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      from: "harness",
    });
    expect(agyEntries("Error: not logged in\n")).toBeNull();
  });

  test("compaction port reads transcript fill, submits /compact, and polls CHECKPOINT", () =>
    runEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-compact-" });
          const controlDir = `${dir}/control`;
          const transcript = agyTranscriptPath(dir, "conv-1");
          yield* fs.makeDirectory(
            `${dir}/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs`,
            { recursive: true },
          );
          yield* fs.writeFileString(
            transcript,
            `${stringifyJson({
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-15T09:00:00Z",
              input_tokens: 10_000,
              cache_read_tokens: 150_000,
              output_tokens: 500,
            })}\n`,
          );
          yield* writeEvent(controlDir, { session: "conv-1", kind: "session", transcript });

          const submitted: Array<string> = [];
          const ctx: AgentContext = {
            agent: "agent-1",
            harness: "antigravity",
            cwd: dir,
            dir: controlDir,
            endpoint: null,
            run: "run-1",
            channel: fakeChannel(submitted),
          };

          const port = COMPACTION_PORTS.antigravity!;
          expect(yield* port.usage(ctx)).toBe(160_000);
          expect(agyContextTokens(yield* fs.readFileString(transcript))).toBe(160_000);
          expect(agyCheckpoints(yield* fs.readFileString(transcript))).toEqual([]);

          yield* port.request(ctx, "req-1");
          expect(submitted).toEqual(["/compact"]);
          expect(yield* port.poll(ctx, "req-1")).toBeNull();

          yield* fs.writeFileString(
            transcript,
            `${stringifyJson({
              step_index: 3,
              source: "SYSTEM",
              type: "CHECKPOINT",
              created_at: "2026-12-15T09:05:00Z",
              content: "# Resuming from a compaction",
            })}\n`,
            { flag: "a" },
          );
          expect(yield* port.poll(ctx, "req-1")).toEqual({ kind: "success" });
          expect(yield* port.reconcile!(ctx, epochMs("2026-12-15T09:01:00Z"))).toEqual({
            kind: "success",
          });
          expect(yield* port.records!(ctx)).toEqual([
            { path: transcript, format: "antigravity", parent: null },
          ]);
        }),
      ),
    ));

  test("own-words and usage ledger read Antigravity transcript.jsonl", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-words-" });
          const transcript = agyTranscriptPath(dir, "sess-1");
          yield* fs.makeDirectory(
            `${dir}/.gemini/antigravity-cli/brain/sess-1/.system_generated/logs`,
            { recursive: true },
          );
          const content = Arr.join(
            [
              stringifyJson({
                step_index: 0,
                source: "USER_EXPLICIT",
                type: "USER_INPUT",
                created_at: "2026-12-14T10:00:00Z",
                content: "<USER_REQUEST>\nRefactor the parser cleanly\n</USER_REQUEST>",
              }),
              stringifyJson({
                step_index: 1,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                created_at: "2026-12-14T10:00:05Z",
                model: "gemini-4-neon-medium",
                input_tokens: 5000,
                cache_read_tokens: 15_000,
                output_tokens: 300,
              }),
              stringifyJson({
                step_index: 2,
                source: "MODEL",
                type: "GENERIC",
                created_at: "2026-12-14T10:00:06Z",
                content: "tool output text",
              }),
              stringifyJson({
                step_index: 3,
                source: "SYSTEM",
                type: "CHECKPOINT",
                created_at: "2026-12-14T10:01:00Z",
                content: "# Resuming from a compaction",
              }),
            ],
            "\n",
          );
          yield* fs.writeFileString(transcript, `${content}\n`);

          const words = yield* readOwnWords(
            { home: dir, stateDir: `${dir}/state` },
            epochMs("2026-12-15T10:00:00Z"),
          );
          expect(words.messages).toEqual([
            {
              source: "antigravity",
              at: "2026-12-14T10:00:00Z",
              cwd: null,
              text: "Refactor the parser cleanly",
            },
          ]);

          const ledger = readSource(
            { path: transcript, format: "antigravity", parent: null },
            `${content}\n`,
          );
          expect(ledger.requests).toEqual([
            {
              key: "sess-1:1",
              at: epochMs("2026-12-14T10:00:05Z"),
              session: "sess-1",
              parent: null,
              model: "gemini-4-neon-medium",
              input: 5000,
              cacheRead: 15_000,
              cacheCreation: null,
              output: 300,
              reasoning: null,
            },
          ]);
          expect(Arr.map(ledger.events, (e) => e.what)).toEqual(["tool", "compaction"]);
        }),
      ),
    ));

  test("usage subscription mapping, agyUsage decoding, and agyReading poller", () =>
    run(
      Effect.gen(function* () {
        expect(subscriptionOf({ harness: "antigravity", model: "gemini-4-neon-high" })).toBe(
          "antigravity",
        );
        const parsed = agyUsage({
          email: "dev@example.com",
          plan: "enterprise",
          quotas: [
            {
              model: "gemini-4-neon",
              remainingFraction: 0.25,
              resetsAt: "2026-12-16T00:00:00Z",
            },
          ],
        });
        expect(parsed.login).toEqual({
          account: null,
          accountLabel: "dev@example.com",
          plan: "enterprise",
        });
        expect(parsed.windows[0]).toMatchObject({
          model: "gemini-4-neon",
          usedPercent: 75,
          reached: false,
        });

        const ok = yield* agyReading(
          Effect.succeed(
            stringifyJson({
              email: "dev@example.com",
              windows: [{ label: "Session", usedPercent: 40 }],
            }),
          ),
        );
        expect(ok.reading.subscription).toBe("antigravity");
        expect(ok.reading.source).toBe("agy-usage");
        expect(ok.reading.problem).toBeNull();
        expect(ok.reading.windows[0]?.usedPercent).toBe(40);

        const missing = yield* agyReading(Effect.succeed(null));
        expect(missing.called).toBe(false);
        expect(missing.reading.problem).toContain("not installed");

        const failed = yield* agyReading(
          Effect.fail(new Cause.UnknownError(undefined, "Error: no quota summary")),
        );
        expect(failed.called).toBe(true);
        expect(failed.reading.problem).toBe("Error: no quota summary");
      }),
    ));

  test("connection probes detect Antigravity OAuth token and Linear MCP config", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-probe-" });
          const env = sampleEnv(dir, dir);

          expect((yield* probeAntigravity(env)).state).toBe("absent");

          yield* fs.makeDirectory(`${dir}/.gemini/antigravity-cli`, { recursive: true });
          yield* fs.writeFileString(
            `${dir}/.gemini/antigravity-cli/antigravity-oauth-token`,
            "token-data",
          );
          expect((yield* probeAntigravity(env)).state).toBe("ok");

          yield* fs.makeDirectory(`${dir}/.gemini/config`, { recursive: true });
          yield* fs.writeFileString(
            `${dir}/.gemini/config/mcp_config.json`,
            stringifyJson({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } }),
          );
          const linear = yield* probeLinearMcp(env);
          expect(linear.state).toBe("ok");
        }),
      ),
    ));
});

const IDLE_AGY_SCREEN = Arr.join(
  [
    "",
    "      ▄▀▀▄        Antigravity CLI 1.5.32",
    "     ▀▀▀▀▀▀       dev@example.com (Agent Platform)",
    "   ▄▀▀    ▀▀▄     Gemini 4 Neon (High)",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                             Gemini 4 Neon · high",
  ],
  "\n",
);

const WORKING_AGY_SCREEN = Arr.join(
  [
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "esc to cancel                                               Gemini 4 Neon · high",
  ],
  "\n",
);

describe("Antigravity startup readiness", () => {
  test("agyPromptReady matches the interactive composer box and rejects loading or trust screens", () => {
    expect(agyPromptReady(IDLE_AGY_SCREEN)).toBe(true);
    expect(agyPromptReady(WORKING_AGY_SCREEN)).toBe(true);
    expect(agyPromptReady("")).toBe(false);
    expect(agyPromptReady("Antigravity CLI 1.5.32\nLoading workspace...")).toBe(false);
    expect(
      agyPromptReady("Do you trust this workspace?\n> Yes, trust this folder\n  No, exit"),
    ).toBe(false);
  });

  test("antigravity.ready detects prompt readiness before SessionStart fires and ignores synthetic resume markers", () =>
    runEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-ready-" });
          const port = COMPACTION_PORTS.antigravity!;
          let screen: string | null = "Loading...";
          const ctx: ReadyContext = {
            agent: "agy-1",
            harness: "antigravity",
            cwd: dir,
            dir,
            endpoint: null,
            readPane: () => Effect.succeed(screen),
          };

          expect(yield* port.ready!(ctx)).toBe(false);

          yield* port.install({
            agent: "agy-1",
            harness: "antigravity",
            cwd: dir,
            dir,
            session: "conv-resumed",
          });
          expect(yield* port.ready!(ctx)).toBe(false);

          screen = IDLE_AGY_SCREEN;
          expect(yield* port.ready!(ctx)).toBe(true);

          screen = null;
          expect(yield* port.ready!(ctx)).toBe(false);
          yield* writeEvent(dir, {
            session: "conv-resumed",
            kind: "session",
            transcript: `${dir}/transcript.jsonl`,
          });
          expect(yield* port.ready!(ctx)).toBe(true);
        }),
      ),
    ));

  test("awaitReady polls herdr.terminalRead until Antigravity draws its prompt", () =>
    runEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-agy-await-" });
          const controlDir = `${stateDir}/compaction/agy-2`;
          yield* fs.makeDirectory(controlDir, { recursive: true });
          yield* fs.writeFileString(
            `${controlDir}/control.json`,
            stringifyJson({
              agent: "agy-2",
              harness: "antigravity",
              cwd: stateDir,
              dir: controlDir,
              endpoint: null,
              pid: null,
              command: null,
              started: null,
              attempt: null,
              runLog: null,
              stop: null,
            }),
          );

          let polls = 0;
          const late = yield* awaitReady(
            {
              ports: COMPACTION_PORTS,
              stateDir,
              log: () => Effect.void,
              pollMs: 1,
              herdr: {
                terminalRead: (target) => {
                  expect(target).toBe("agy-2");
                  polls += 1;
                  return Effect.succeed(polls < 3 ? "Starting..." : IDLE_AGY_SCREEN);
                },
              },
            },
            "agy-2",
            2000,
          );
          expect(late).toBeNull();
          expect(polls).toBe(3);
        }),
      ),
    ));
});
