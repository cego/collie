import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import {
  autoCompactWindowFor,
  HARNESSES,
  opencodeReporter,
  opencodeUsage,
  startArgs,
} from "../src/harness";
import { readSource } from "../src/usage-ledger-model";
import type { JsonObject } from "../src/schema";
import { runEffect } from "./support/effect";

interface OpenCodeEvent {
  readonly type: string;
  readonly id?: string;
  readonly created?: number;
  readonly data: JsonObject;
}
interface ReporterModule {
  readonly default: {
    readonly id: string;
    readonly setup: (api: {
      data: { listen: (fn: (ev: { details: OpenCodeEvent }) => void) => () => void };
    }) => () => void;
  };
}
interface FakeModel {
  readonly providerID: string;
  readonly id: string;
  limit: {
    context?: number;
    input?: number;
    output?: number;
  };
}
interface FakeModelRegistry {
  readonly list: () => ReadonlyArray<FakeModel>;
  readonly update: (providerID: string, id: string, mutate: (next: FakeModel) => void) => void;
}
interface UsageModule {
  readonly default: {
    readonly id: string;
    readonly setup: (api: {
      event?: { subscribe: () => AsyncIterable<OpenCodeEvent> };
      model?: {
        transform: (fn: (registry: FakeModelRegistry) => void) => Promise<void> | void;
        reload: () => Promise<void> | void;
      };
    }) => Promise<() => void> | (() => void);
  };
}

const loadedOn = (session?: string, reportIdle?: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-reporter-" });
    const files: Parameters<typeof opencodeReporter>[0] = {
      sessionFile: `${dir}/agent.session`,
      tty: `${dir}/tty`,
    };
    if (session !== undefined) {
      files.session = session;
    }
    if (reportIdle !== undefined) {
      files.reportIdle = reportIdle;
    }
    yield* fs.writeFileString(`${dir}/tui.js`, opencodeReporter(files));
    yield* fs.writeFileString(files.tty, "");
    const plugin = yield* Effect.promise(() => {
      const returned: Promise<ReporterModule> = import(`${dir}/tui.js`);
      return returned;
    });
    let listener: ((ev: { details: OpenCodeEvent }) => void) | null = null;
    plugin.default.setup({
      data: {
        listen: (fn) => {
          listener = fn;
          return () => {
            listener = null;
          };
        },
      },
    });
    const event = (type: string, data: JsonObject) =>
      Effect.sync(() => {
        listener?.({ details: { type, data } });
      });
    const read = (file: string) => fs.readFileString(file);
    return { ...files, event, read };
  });
const loaded = loadedOn();

test("the reporter records the agent's own session, not a subagent's that arrived first", () =>
  runEffect(
    Effect.gen(function* () {
      const { sessionFile, event, read } = yield* loaded;
      yield* event("session.created", { sessionID: "ses_child", parentID: "ses_main" });
      yield* event("session.created", { sessionID: "ses_main" });
      yield* event("session.created", { sessionID: "ses_later" });
      expect(yield* read(sessionFile)).toBe("ses_main");
    }),
  ));

test("the reporter reports the agent's own session working, then idle, and a subagent's not at all", () =>
  runEffect(
    Effect.gen(function* () {
      const { tty, event, read } = yield* loaded;
      yield* event("session.created", { sessionID: "ses_main" });
      yield* event("session.execution.started", { sessionID: "ses_main" });
      yield* event("session.created", { sessionID: "ses_child", parentID: "ses_main" });
      yield* event("session.execution.started", { sessionID: "ses_child" });
      yield* event("session.execution.succeeded", { sessionID: "ses_child" });
      yield* event("permission.asked", { sessionID: "ses_child" });
      yield* event("permission.replied", { sessionID: "ses_child" });
      yield* event("form.created", { form: { id: "f1", sessionID: "ses_main" } });
      yield* event("form.replied", { id: "f1", sessionID: "ses_main" });
      yield* event("session.execution.succeeded", { sessionID: "ses_main" });
      expect(yield* read(tty)).toBe(
        Arr.join(
          [
            "\u001b]7501;state=working:app=opencode\u001b\\",
            "\u001b]7501;state=blocked:kind=permission:app=opencode\u001b\\",
            "\u001b]7501;state=working:app=opencode\u001b\\",
            "\u001b]7501;state=blocked:kind=question:app=opencode\u001b\\",
            "\u001b]7501;state=working:app=opencode\u001b\\",
            "\u001b]7501;state=idle:app=opencode\u001b\\",
          ],
          "",
        ),
      );
    }),
  ));

test("a reporter on a resumed session reports it idle once loaded, and keeps to that session", () =>
  runEffect(
    Effect.gen(function* () {
      const { sessionFile, tty, event, read } = yield* loadedOn("ses_resumed");
      expect(yield* read(tty)).toBe("\u001b]7501;state=idle:app=opencode\u001b\\");
      yield* event("session.created", { sessionID: "ses_other" });
      yield* event("session.execution.started", { sessionID: "ses_resumed" });
      yield* event("session.execution.failed", { sessionID: "ses_resumed" });
      expect(yield* read(sessionFile)).toBe("ses_resumed");
      expect(yield* read(tty)).toBe(
        "\u001b]7501;state=idle:app=opencode\u001b\\\u001b]7501;state=working:app=opencode\u001b\\\u001b]7501;state=error:app=opencode\u001b\\",
      );
    }),
  ));

test("a reporter on a pre-created session with reportIdle false binds own without premature idle", () =>
  runEffect(
    Effect.gen(function* () {
      const { sessionFile, tty, event, read } = yield* loadedOn("ses_precreated", false);
      expect(yield* read(sessionFile)).toBe("ses_precreated");
      expect(yield* read(tty)).toBe("");
      yield* event("session.created", { sessionID: "ses_other" });
      yield* event("session.created", { sessionID: "ses_child", parentID: "ses_precreated" });
      yield* event("session.execution.started", { sessionID: "ses_other" });
      yield* event("session.execution.started", { sessionID: "ses_child" });
      yield* event("session.execution.succeeded", { sessionID: "ses_child" });
      expect(yield* read(tty)).toBe("");
      yield* event("session.execution.started", { sessionID: "ses_precreated" });
      yield* event("session.execution.succeeded", { sessionID: "ses_precreated" });
      yield* event("session.execution.failed", { sessionID: "ses_precreated" });
      expect(yield* read(sessionFile)).toBe("ses_precreated");
      expect(yield* read(tty)).toBe(
        Arr.join(
          [
            "\u001b]7501;state=working:app=opencode\u001b\\",
            "\u001b]7501;state=idle:app=opencode\u001b\\",
            "\u001b]7501;state=error:app=opencode\u001b\\",
          ],
          "",
        ),
      );
    }),
  ));

test("the usage plugin records v2 step, compaction, and tool events for the usage ledger", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-usage-" });
      const usageFile = `${dir}/opencode-usage.jsonl`;
      yield* fs.writeFileString(`${dir}/index.js`, opencodeUsage(usageFile));
      const plugin = yield* Effect.promise(() => {
        const returned: Promise<UsageModule> = import(`${dir}/index.js`);
        return returned;
      });
      const events: ReadonlyArray<OpenCodeEvent> = [
        { type: "session.created", data: { sessionID: "ses_child", parentID: "ses_main" } },
        {
          type: "session.step.started",
          data: {
            sessionID: "ses_child",
            assistantMessageID: "msg_1",
            model: { providerID: "console-anthropic", id: "claude-sonnet-4-6" },
            started: 1_700_000_000_000,
          },
        },
        {
          type: "session.step.ended",
          data: {
            sessionID: "ses_child",
            assistantMessageID: "msg_1",
            finish: "stop",
            cost: 0.01,
            tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
          },
        },
        {
          type: "session.tool.success",
          data: {
            sessionID: "ses_child",
            assistantMessageID: "msg_1",
            id: "call_1",
            content: [{ type: "text", text: "hello world" }],
            executed: true,
          },
        },
        {
          type: "session.compaction.ended",
          id: "evt_c1",
          created: 1_700_000_001_000,
          data: { sessionID: "ses_main", reason: "manual", text: "summary" },
        },
      ];
      yield* Effect.promise(() =>
        Promise.resolve(
          plugin.default.setup({
            event: {
              subscribe: () => ({
                [Symbol.asyncIterator]() {
                  let index = 0;
                  return {
                    next: () => {
                      const value = events[index];
                      index += 1;
                      return Promise.resolve(
                        value === undefined
                          ? ({ value: undefined, done: true } as const)
                          : ({ value, done: false } as const),
                      );
                    },
                  };
                },
              }),
            },
          }),
        ),
      );
      yield* Effect.sleep("50 millis");
      const text = yield* fs.readFileString(usageFile);
      const reading = readSource({ path: usageFile, format: "opencode", parent: null }, text);
      expect(reading.requests).toHaveLength(1);
      expect(reading.requests[0]).toMatchObject({
        session: "ses_child",
        parent: "ses_main",
        model: "claude-sonnet-4-6",
        input: 100,
        output: 60,
        reasoning: 10,
        cacheRead: 20,
        cacheCreation: 5,
      });
      expect(reading.events).toEqual([
        expect.objectContaining({ what: "tool", key: "call_1", chars: 11, parent: "ses_main" }),
        expect.objectContaining({ what: "compaction", key: "evt_c1", session: "ses_main" }),
      ]);
    }),
  ));

test("the usage plugin caps model context limits above the configured auto-compact window", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-cap-" });
      const usageFile = `${dir}/opencode-usage.jsonl`;
      yield* fs.writeFileString(`${dir}/index.js`, opencodeUsage(usageFile, 300_000));
      const plugin = yield* Effect.promise(() => {
        const returned: Promise<UsageModule> = import(`${dir}/index.js`);
        return returned;
      });
      const models: Array<FakeModel> = [
        {
          providerID: "opencode",
          id: "deepseek-v4.1-flash",
          limit: { context: 1_000_000, output: 384_000 },
        },
        {
          providerID: "anthropic",
          id: "claude-opus-4-6",
          limit: { context: 1_000_000, input: 1_000_000, output: 64_000 },
        },
        {
          providerID: "openai",
          id: "small-model",
          limit: { context: 200_000, input: 200_000, output: 16_000 },
        },
      ];
      let reloaded = 0;
      const registry: FakeModelRegistry = {
        list: () => models,
        update: (providerID, id, mutate) => {
          for (const model of models) {
            if (model.providerID === providerID && model.id === id) {
              mutate(model);
            }
          }
        },
      };
      yield* Effect.promise(() =>
        Promise.resolve(
          plugin.default.setup({
            model: {
              transform: (fn) => {
                fn(registry);
              },
              reload: () => {
                reloaded += 1;
              },
            },
          }),
        ),
      );
      expect(reloaded).toBe(1);
      expect(models[0]?.limit).toEqual({ context: 300_000, output: 384_000 });
      expect(models[1]?.limit).toEqual({ context: 300_000, input: 300_000, output: 64_000 });
      expect(models[2]?.limit).toEqual({ context: 200_000, input: 200_000, output: 16_000 });
    }),
  ));

test("the usage plugin leaves model limits untouched when auto-compact window is auto or null", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-oc-auto-" });
      const usageFile = `${dir}/opencode-usage.jsonl`;
      yield* fs.writeFileString(`${dir}/index-null.js`, opencodeUsage(usageFile, null));
      yield* fs.writeFileString(`${dir}/index-auto.js`, opencodeUsage(usageFile, "auto"));
      let transforms = 0;
      for (const file of [`${dir}/index-null.js`, `${dir}/index-auto.js`]) {
        const plugin = yield* Effect.promise(() => {
          const returned: Promise<UsageModule> = import(file);
          return returned;
        });
        yield* Effect.promise(() =>
          Promise.resolve(
            plugin.default.setup({
              model: {
                transform: () => {
                  transforms += 1;
                },
                reload: () => {},
              },
            }),
          ),
        );
      }
      expect(transforms).toBe(0);
    }),
  ));

test("autoCompactWindowFor resolves OpenCode windows without probing --help or emitting CLI flags", () =>
  runEffect(
    Effect.gen(function* () {
      const opencode = HARNESSES.opencode!;
      let probed = 0;
      const help = () => {
        probed += 1;
        return Effect.succeed("");
      };
      expect(yield* autoCompactWindowFor(opencode, 300_000, help)).toEqual({
        passed: 300_000,
        leftOff: null,
      });
      expect(yield* autoCompactWindowFor(opencode, "auto", help)).toEqual({
        passed: "auto",
        leftOff: null,
      });
      expect(yield* autoCompactWindowFor(opencode, 50_000, help)).toHaveProperty("refused");
      expect(probed).toBe(0);
      expect(startArgs(opencode, "default", "/tmp/p.md", undefined, "auto", 300_000)).not.toContain(
        "--autocompact",
      );
    }),
  ));
