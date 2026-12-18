import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { harnessNames } from "../src/harness";
import { NOTIFICATION_KINDS } from "../src/notify";
import {
  parseSetting,
  SETTING_GROUPS,
  SETTINGS,
  settingOf,
  settingShown,
  settingStored,
  SettingValue,
} from "../src/settings";

const keys = Arr.map(SETTINGS, (setting) => setting.key);

describe("Collie's settings", () => {
  test("numeric setting values reject non-finite numbers", () => {
    const decode = Schema.decodeUnknownResult(SettingValue);
    for (const value of [Infinity, -Infinity, Number.NaN]) {
      expect(Result.isFailure(decode(value))).toBe(true);
    }
    for (const value of [0, -1, 0.5, Number.MAX_VALUE]) {
      expect(Result.getOrThrow(decode(value))).toBe(value);
    }
  });

  test("are every default a Run reads, the per-harness models and every notification", () => {
    expect(keys).toEqual(
      expect.arrayContaining([
        "harness",
        "model",
        "effort",
        "trust",
        "permissions",
        "gitlab_host",
        "max_iterations",
        "handoff_timeout_ms",
        "quiet_ms",
        "idle_close_ms",
        "memory_hold",
        "board_quiet_ms",
        "compact_at_tokens",
        "claude_auto_compact_window",
        "proactive",
        ...Arr.map(harnessNames(), (harness) => `models.${harness}`),
        ...Arr.map(NOTIFICATION_KINDS, (kind) => `notifications.${kind}`),
      ]),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("offer a closed set as choices, with the default among them", () => {
    const harness = Option.getOrUndefined(
      Arr.findFirst(SETTINGS, (setting) => setting.key === "harness"),
    )!;
    expect(harness.kind).toBe("choice");
    expect([...harness.choices].sort()).toEqual(harnessNames());
    expect(harness.fallback).toBe("claude");
    for (const setting of Arr.filter(SETTINGS, (one) => one.kind === "choice")) {
      expect(setting.choices).toContain(setting.fallback);
    }
  });

  test("parse what was typed into the value written", () => {
    expect(parseSetting("max_iterations", " 7 ")).toEqual({ value: 7 });
    expect(parseSetting("output_submit", "tool")).toEqual({ value: "tool" });
    expect(parseSetting("proactive", "false")).toEqual({ value: false });
    expect(parseSetting("notifications.run-done", "true")).toEqual({ value: true });
    expect(parseSetting("models.claude", "claude-x, claude-y,")).toEqual({
      value: ["claude-x", "claude-y"],
    });
    expect(parseSetting("model", "  sonnet ")).toEqual({ value: "sonnet" });
    expect(
      parseSetting("claude_subagents", '{"model":"sonnet","forceModel":false,"cacheTtl":"1h"}'),
    ).toEqual({ value: '{"model":"sonnet","forceModel":false,"cacheTtl":"1h"}' });
    expect(parseSetting("harness", "  ")).toEqual({ value: null });
  });

  test("output_submit defaults to tool for MCP-capable harnesses", () => {
    expect(settingOf("output_submit")).toMatchObject({
      kind: "choice",
      choices: ["file", "tool"],
      fallback: "tool",
    });
  });

  test("a review follows its merge request through only once turned on", () => {
    expect(settingOf("review.follow_through")).toMatchObject({
      kind: "boolean",
      fallback: "false",
    });
    expect(parseSetting("review.follow_through", "true")).toEqual({ value: true });
  });

  test("settings this release retired are none of Collie's", () => {
    for (const key of ["inline_plan", "agent_sessions", "slice_path"]) {
      expect(settingOf(key)).toBeUndefined();
    }
  });

  test("share a release for approval only once turned on, and in the channel named", () => {
    expect(settingOf("release.share_for_approval")).toMatchObject({
      kind: "boolean",
      fallback: "false",
    });
    expect(settingOf("release.approval_channel")).toMatchObject({ kind: "text", fallback: "" });
    expect(settingOf("slack.notification_channel")).toMatchObject({
      kind: "text",
      fallback: "",
      group: "Notifications",
    });
    expect(parseSetting("release.share_for_approval", "true")).toEqual({ value: true });
    expect(parseSetting("release.approval_channel", " #frontend ")).toEqual({
      value: "#frontend",
    });
  });

  test("take the Flock chat's Machine rule and whether it speaks first, as the Flock's", () => {
    expect(parseSetting("machine_rule", " Frontend work is on the laptop ")).toEqual({
      value: "Frontend work is on the laptop",
    });
    expect(parseSetting("flock_chat.proactive", "false")).toEqual({ value: false });
    expect(parseSetting("flock_chat.proactive", "sometimes")).toEqual({
      refused: 'flock_chat.proactive has to be true or false, not "sometimes"',
    });
  });

  test("keep the human's Standing direction as their words, trimmed, up to 4,000 characters", () => {
    expect(settingOf("standing_direction")).toMatchObject({
      kind: "text",
      fallback: "",
      group: "Chat",
    });
    expect(
      parseSetting("standing_direction", "\n Stage only;\nproduction waits for my go. \n"),
    ).toEqual({
      value: "Stage only;\nproduction waits for my go.",
    });
    const most = Str.repeat(4000)("x");
    expect(parseSetting("standing_direction", ` ${most} `)).toEqual({ value: most });
    const refused = parseSetting("standing_direction", `${most}y`);
    expect(refused).toHaveProperty("refused");
    expect("refused" in refused ? refused.refused : "").toContain("4,000");
  });

  test("refuse what no Run could use, saying what would do", () => {
    expect(parseSetting("max_iterations", "five")).toEqual({
      refused: 'max_iterations has to be a whole number, not "five"',
    });
    expect(parseSetting("output_submit", "everywhere")).toEqual({
      refused: 'output_submit has to be one of file, tool, not "everywhere"',
    });
    expect(parseSetting("gitlab_host", "not a host")).toHaveProperty("refused");
    expect(parseSetting("proactive", "maybe")).toHaveProperty("refused");
    expect(parseSetting("linear.team", "CEG")).toEqual({
      refused: "linear.team is not one of Collie's settings",
    });
    expect(parseSetting("claude_subagents", '{"maxConcurrent":0}')).toHaveProperty("refused");
    expect(parseSetting("claude_subagents", '{"enabeld":false}')).toHaveProperty("refused");
    expect(parseSetting("claude_subagents", "[]")).toHaveProperty("refused");
  });

  test("validate models pool, role_models, and decision classifier settings", () => {
    expect(settingOf("routing")).toBeUndefined();
    expect(settingOf("models")).toMatchObject({ kind: "list", fallback: "" });
    expect(settingOf("role_models")).toMatchObject({ kind: "json", fallback: "" });
    expect(settingOf("decision_api_key")).toMatchObject({
      kind: "text",
      fallback: "",
      machine: true,
    });
    expect(settingOf("decision_model")).toMatchObject({
      kind: "text",
      fallback: "gemini-decision-2",
    });
    expect(parseSetting("routing", "auto")).toHaveProperty("refused");
    expect(parseSetting("decision_api_key", " AIza-test ")).toEqual({ value: "AIza-test" });
    expect(parseSetting("decision_model", " gemini-decision-2 ")).toEqual({
      value: "gemini-decision-2",
    });
    expect(parseSetting("models", "claude/opus, codex, antigravity/gemini-4-neon")).toEqual({
      value: ["claude/opus", "codex", "antigravity/gemini-4-neon"],
    });
    expect(parseSetting("models", "bogus/model")).toHaveProperty("refused");
    expect(parseSetting("models", "claude/")).toHaveProperty("refused");
    expect(
      parseSetting(
        "role_models",
        '{"reviewer":["codex","claude/opus"],"implementer:frontend":["claude/opus"]}',
      ),
    ).toEqual({
      value: '{"reviewer":["codex","claude/opus"],"implementer:frontend":["claude/opus"]}',
    });
    expect(parseSetting("role_models", '{"implementer:unknown":["claude/opus"]}')).toHaveProperty(
      "refused",
    );
    expect(parseSetting("role_models", '{"reviewer":[]}')).toHaveProperty("refused");
    expect(parseSetting("role_models", '{"reviewer":["nope/x"]}')).toHaveProperty("refused");
    expect(parseSetting("role_models", "not-json")).toHaveProperty("refused");
  });
});

describe("Claude Code's auto-compact window", () => {
  const RANGE =
    "claude_auto_compact_window has to be a whole number of tokens from 100000 to 1000000, or auto";

  test("is 300000 tokens until set, and says it is Claude Code's alone", () => {
    const window = settingOf("claude_auto_compact_window")!;
    expect(window).toMatchObject({ kind: "text", fallback: "300000", unit: "tokens" });
    expect(window.label).toContain("Claude Code");
    expect(window.description).toContain("Claude Code");
    expect(window.description).toContain("auto");
    expect(window.description).toContain("100000");
    expect(window.description).toContain("1000000");
  });

  test("takes a whole number in the range as a number, and auto as itself", () => {
    expect(parseSetting("claude_auto_compact_window", "100000")).toEqual({ value: 100_000 });
    expect(parseSetting("claude_auto_compact_window", "1000000")).toEqual({ value: 1_000_000 });
    expect(parseSetting("claude_auto_compact_window", " 400000 ")).toEqual({ value: 400_000 });
    expect(parseSetting("claude_auto_compact_window", "auto")).toEqual({ value: "auto" });
    expect(parseSetting("claude_auto_compact_window", "")).toEqual({ value: null });
  });

  test("refuses anything else, Claude Code's shorthands included, naming the range", () => {
    for (const typed of ["99999", "1000001", "500k", "1M", "-5", "400000.5", "big"]) {
      expect(parseSetting("claude_auto_compact_window", typed)).toEqual({
        refused: `${RANGE}, not "${typed}"`,
      });
    }
  });
});

describe("Each setting explains itself", () => {
  const PLACED = {
    Agents: [
      "harness",
      "model",
      "effort",
      "models",
      "role_models",
      "decision_api_key",
      "decision_model",
      ...Arr.map(harnessNames(), (harness) => `models.${harness}`),
      "fallbacks",
      "manager.agent",
      "manager.effort",
      "manager.fallbacks",
      "permissions",
      "role_tools",
      "output_submit",
      "trust",
      "compact_at_tokens",
      "claude_auto_compact_window",
      "quiet_ms",
      "idle_close_ms",
      "agent_profile",
      "claude_subagents",
    ],
    Runs: [
      "worktrees_directory",
      "max_iterations",
      "handoff_timeout_ms",
      "memory_hold",
      "cpu_hold",
      "check_concurrency",
      "recovery.resume",
      "recovery.heal",
      "release.share_for_approval",
      "release.approval_channel",
      "review.follow_through",
      "review.intake_machine",
    ],
    Board: ["board_quiet_ms", "board.done_days", "projects.create_suggested", "run_model"],
    Chat: ["flock_chat.proactive", "machine_rule", "standing_direction", "proactive"],
    Notifications: [
      "slack.notification_channel",
      ...Arr.map(NOTIFICATION_KINDS, (kind) => `notifications.${kind}`),
    ],
    "GitLab and credentials": ["gitlab_host"],
  };

  test("under a group, with a plain name and a sentence on what it changes", () => {
    expect<ReadonlyArray<string>>(SETTING_GROUPS).toEqual(Rec.keys(PLACED));
    for (const [group, placed] of Rec.toEntries(PLACED)) {
      expect(
        Arr.map(
          Arr.filter(SETTINGS, (setting) => setting.group === group),
          ({ key }) => key,
        ).sort(),
      ).toEqual([...placed].sort());
    }
    for (const setting of SETTINGS) {
      expect(setting.label).not.toBe("");
      expect(setting.description).not.toBe("");
    }
    const descriptions = Arr.map(SETTINGS, (setting) => setting.description);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  test("saying what 0 or unset means, and whose chat it changes", () => {
    const said = (key: string) => settingOf(key)!.description;
    expect(said("quiet_ms")).toContain("double");
    expect(said("quiet_ms")).toContain("triple");
    expect(said("quiet_ms")).toContain("0 waits");
    expect(said("compact_at_tokens")).toContain("0 turns compaction off");
    expect(said("idle_close_ms")).toContain("0 never closes one");
    expect(said("effort")).toContain("Unset");
    expect(said("proactive")).toContain("Native chat");
    expect(said("proactive")).toContain("Flock chat");
  });

  test("a duration is shown and typed in minutes, and stored in milliseconds", () => {
    expect(settingOf("quiet_ms")!.unit).toBe("minutes");
    expect(settingShown("quiet_ms", "600000")).toBe("10");
    expect(settingShown("quiet_ms", "90000")).toBe("1.5");
    expect(settingShown("quiet_ms", "")).toBe("");
    expect(settingStored("quiet_ms", "10")).toEqual({ stored: "600000" });
    expect(settingStored("handoff_timeout_ms", "1.5")).toEqual({ stored: "90000" });
    expect(settingStored("quiet_ms", "")).toEqual({ stored: "" });
    expect(settingStored("quiet_ms", ".5")).toEqual({ stored: "30000" });
    expect(parseSetting("quiet_ms", "900000")).toEqual({ value: 900_000 });
    for (const typed of ["-1", "ten"]) {
      expect(settingStored("board_quiet_ms", typed)).toEqual({
        refused: `board_quiet_ms has to be a number of minutes, not "${typed}"`,
      });
    }
  });

  test("an idle agent closes after an hour by default, and 0 is never", () => {
    const idle = settingOf("idle_close_ms")!;
    expect(idle).toMatchObject({ group: "Agents", label: "Close an idle agent after" });
    expect(idle.unit).toBe("minutes");
    expect(settingShown("idle_close_ms", idle.fallback)).toBe("60");
    expect(settingStored("idle_close_ms", "0")).toEqual({ stored: "0" });
    expect(parseSetting("idle_close_ms", "0")).toEqual({ value: 0 });
  });

  test("new work is held below a tenth free by default, and 0 never holds it", () => {
    const hold = settingOf("memory_hold")!;
    expect(hold).toMatchObject({
      group: "Runs",
      label: "Hold new work below free memory",
      unit: "percent",
    });
    expect(settingShown("memory_hold", hold.fallback)).toBe("10");
    expect(hold.description).toContain("waits");
    expect(hold.description).toContain("Memory pressure alone never holds work");
    expect(hold.description).toContain("0 never holds");
    expect(settingStored("memory_hold", "0")).toEqual({ stored: "0" });
    expect(parseSetting("memory_hold", "0")).toEqual({ value: 0 });
  });

  test("a unit that is only a label changes nothing", () => {
    expect(settingOf("compact_at_tokens")!.unit).toBe("tokens");
    expect(settingShown("compact_at_tokens", "372000")).toBe("372000");
    expect(settingStored("compact_at_tokens", "1000")).toEqual({ stored: "1000" });
    expect(settingStored("max_iterations", "eight")).toEqual({ stored: "eight" });
  });

  test("a Finished Task stays in Done for whole days, at least one", () => {
    expect(parseSetting("board.done_days", "3")).toEqual({ value: 3 });
    for (const typed of ["0", "1.5", "soon"]) {
      expect(parseSetting("board.done_days", typed)).toEqual({
        refused: `board.done_days has to be a whole number of days, at least 1, not "${typed}"`,
      });
    }
    expect(settingStored("board.done_days", "3")).toEqual({ stored: "3" });
    expect(settingShown("board.done_days", "3")).toBe("3");
  });
});
