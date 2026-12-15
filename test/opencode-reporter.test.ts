import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { opencodeReporter, opencodeUsage } from "../src/harness";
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
interface UsageModule {
  readonly default: {
    readonly id: string;
    readonly setup: (api: {
      event: { subscribe: () => AsyncIterable<OpenCodeEvent> };
    }) => () => void;
  };
}

const loadedOn = (session?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-reporter-" });
    const files = { sessionFile: `${dir}/agent.session`, tty: `${dir}/tty` };
    yield* fs.writeFileString(
      `${dir}/tui.js`,
      opencodeReporter(session === undefined ? files : { ...files, session }),
    );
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
      });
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
