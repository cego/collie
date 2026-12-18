import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { Herdr } from "../src/herdr";
import { foundationLayer } from "../src/engine";
import {
  agentWork,
  agentsLayer,
  carryOnText,
  reminderText,
  repairText,
  requiredFieldsSummary,
  resolveOutputSubmit,
} from "../src/agents";
import type { AgentHost } from "../src/agents";
import { supportsMcpTools } from "../src/harness";
import { jsonSchemaFor } from "../src/sdk";
import { REMINDER_OPENING, REPAIR_OPENING } from "../src/usage-ledger-model";
import { isString } from "../src/schema";
import { writeConfigValue } from "../src/config";
import { Rig } from "./support/recorder";
import { asRun, enveloped } from "./support/enveloped";
import { runEffect as runLive } from "./support/effect";
import { overHost } from "./support/records";

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  note: Schema.String,
  optional: Schema.optionalKey(Schema.String),
});

let rig: Rig;
let dir: string;
const runEffect = <A, E>(effect: Parameters<typeof runLive<A, E>>[0]) =>
  runLive(effect.pipe(overHost(() => dir)));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
      const fs = yield* FileSystem.FileSystem;
      dir = `${rig.root}/host`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const hostOf = (harness = "claude") =>
  ({
    dir,
    env: rig.pluginEnv(),
    herdr: new Herdr(rig.pluginEnv()),
    harness,
    model: "opus",
    permissions: "auto",
    compactAtTokens: 0,
    pollMs: 20,
    collectMs: 5000,
  }) satisfies AgentHost;

test("MCP-capable harnesses default to tool submission while non-MCP harnesses retain file fallback", () => {
  for (const harness of ["claude", "codex", "pi", "opencode", "antigravity"]) {
    expect(supportsMcpTools(harness)).toBe(true);
    expect(resolveOutputSubmit(undefined, harness)).toBe("tool");
    expect(resolveOutputSubmit("tool", harness)).toBe("tool");
    expect(resolveOutputSubmit("file", harness)).toBe("file");
  }
  expect(supportsMcpTools("custom-cli")).toBe(false);
  expect(resolveOutputSubmit(undefined, "custom-cli")).toBe("file");
  expect(resolveOutputSubmit("tool", "custom-cli")).toBe("file");
});

test("reminderText, carryOnText, and repairText match submission mode and summarize required fields", () => {
  const required = requiredFieldsSummary(jsonSchemaFor(Verdict));
  expect(required).toContain("verdict");
  expect(required).toContain("note");
  expect(required).not.toContain("optional");

  const toolHint = { mode: "tool" as const, plain: false, required };
  const reminderTool = reminderText("/state/r1/review.json", toolHint);
  expect(reminderTool).toContain(REMINDER_OPENING);
  expect(reminderTool).toContain("collie_submit");
  expect(reminderTool).toContain("verdict");
  expect(reminderTool).toContain("note");
  expect(reminderTool).not.toContain("OUTPUT_PATH:");

  const carryOnTool = carryOnText("503 Service Unavailable", "/state/r1/review.json", toolHint);
  expect(carryOnTool).toContain("collie_submit");
  expect(carryOnTool).toContain("verdict");
  expect(carryOnTool).not.toContain("OUTPUT_PATH:");

  const repairTool = repairText("/state/r1/review.json", "missing note", toolHint);
  expect(repairTool).toContain(REPAIR_OPENING);
  expect(repairTool).toContain("collie_submit");
  expect(repairTool).toContain("verdict");
  expect(repairTool).not.toContain("OUTPUT_PATH:");

  const fileHint = { mode: "file" as const, plain: false, required };
  const reminderFile = reminderText("/state/r1/review.json", fileHint);
  expect(reminderFile).toContain("OUTPUT_PATH: /state/r1/review.json");
  expect(reminderFile).toContain("verdict");
  expect(reminderFile).not.toContain("collie_submit");

  const plainTool = reminderText("/state/r1/note.txt", { mode: "tool", plain: true });
  expect(plainTool).toContain("collie_submit");
  expect(plainTool).toContain("plain text");
  expect(plainTool).not.toContain("JSON");

  const plainFile = repairText("/state/r1/note.txt", "empty", { mode: "file", plain: true });
  expect(plainFile).toContain("plain text");
  expect(plainFile).toContain("OUTPUT_PATH: /state/r1/note.txt");
  expect(plainFile).not.toContain("JSON");
});

test("hosted agent on MCP-capable harness defaults to collie_submit and delivers mode-matched schema-aware reminders", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* rig.queueOutputs([null, { verdict: "clean", note: "ok" }]);
      const wf = enveloped({ name: "default-tool-submit", input: {}, success: Verdict });
      const body = wf.toLayer((payload) =>
        agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the diff.",
          output: Verdict,
        }).pipe(asRun(payload)),
      );
      const layer = body.pipe(
        Layer.provideMerge(agentsLayer(hostOf("claude"))),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      const result = yield* wf
        .execute({ runId: "r-tool-default", input: {} })
        .pipe(Effect.provide(layer), Effect.scoped);

      expect(result).toEqual({ verdict: "clean", note: "ok" });
      const mcp = yield* fs.readFileString(`${dir}/agents/r-tool-default/review.mcp.json`);
      expect(mcp).toContain(`"COLLIE_OUTPUT_SUBMIT": "tool"`);
      const prompt = yield* fs.readFileString(`${dir}/agents/r-tool-default/review.prompt.md`);
      expect(prompt).toContain("collie_submit");
      expect(prompt).not.toContain("OUTPUT_PATH:");
      const sends = Arr.filter(yield* rig.calls(), (c) => c.cmd === "terminal.send");
      expect(sends.length).toBeGreaterThanOrEqual(2);
      const reminderPayload = isString(sends[1]?.params?.text) ? sends[1].params.text : "";
      expect(reminderPayload).toContain("collie_submit");
      expect(reminderPayload).toContain("verdict");
      expect(reminderPayload).toContain("note");
      expect(reminderPayload).not.toContain("OUTPUT_PATH:");
    }),
  ));

test("hosted agent with explicit output_submit: file retains file path prompt and reminder", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* writeConfigValue(rig.userDir, "output_submit", "file");
      yield* rig.queueOutputs([null, { verdict: "clean", note: "ok" }]);
      const wf = enveloped({ name: "explicit-file-submit", input: {}, success: Verdict });
      const body = wf.toLayer((payload) =>
        agentWork({
          operation: "review",
          role: "reviewer",
          instructions: "Review the diff.",
          output: Verdict,
        }).pipe(asRun(payload)),
      );
      const layer = body.pipe(
        Layer.provideMerge(agentsLayer(hostOf("claude"))),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      const result = yield* wf
        .execute({ runId: "r-file-explicit", input: {} })
        .pipe(Effect.provide(layer), Effect.scoped);

      expect(result).toEqual({ verdict: "clean", note: "ok" });
      const mcp = yield* fs.readFileString(`${dir}/agents/r-file-explicit/review.mcp.json`);
      expect(mcp).not.toContain(`"COLLIE_OUTPUT_SUBMIT"`);
      const prompt = yield* fs.readFileString(`${dir}/agents/r-file-explicit/review.prompt.md`);
      expect(prompt).toContain("OUTPUT_PATH:");
      expect(prompt).not.toContain("collie_submit");
      const sends = Arr.filter(yield* rig.calls(), (c) => c.cmd === "terminal.send");
      expect(sends.length).toBeGreaterThanOrEqual(2);
      const reminderPayload = isString(sends[1]?.params?.text) ? sends[1].params.text : "";
      expect(reminderPayload).toContain("OUTPUT_PATH:");
      expect(reminderPayload).toContain("verdict");
      expect(reminderPayload).not.toContain("collie_submit");
    }),
  ));
