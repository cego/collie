import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, Schedule } from "effect";
import { createSignal } from "solid-js";
import { testRender } from "@opentui/solid";
import { TextAttributes, TextRenderable } from "@opentui/core";
import type { BaseRenderable } from "@opentui/core";
import { runEffect } from "../support/effect";
import { task } from "../support/task";
import { App } from "../../src/ui/App";
import type { AppState, Command } from "../../src/ui/state";
import type { Ask, Pending } from "../../src/ui/prompts";
import { mrTarget, SECTIONS } from "../../src/board-model";
import type { RunDetail, TaskMr, TaskView } from "../../src/board-model";
import { NO_RUN_OUTCOME } from "../../src/views";
import type { Live } from "../../src/live";
import type { Card } from "../../src/cards";
import type { Delivery } from "../../src/steering";
import { NO_OUTCOME } from "../../src/workspace";
import { currentEnv } from "../../src/env";
import { appState as homeState } from "../../src/flows";
import { Herdr } from "../../src/herdr";
import { followBoard } from "../../src/lifecycle";
import { scopeFor } from "../../src/registry";
import { recordsReadLayer } from "../../src/records";
import { focus } from "../support/focus";
import { blockedAtItsPrompt, collie, proves } from "../support/world";
import { epochMs } from "../../src/time";
import type { UsageReading } from "../../src/usage-model";
import { stringifyJson } from "../../src/json";

const NOW = epochMs("2026-09-16T12:00:00.000Z");

function appState(over: Partial<AppState> = {}) {
  const returned: AppState = {
    view: "runs",
    filter: { kind: "all" },
    tasks: [],
    now: epochMs("2026-09-16T12:00:00.000Z"),
    density: "comfortable",
    note: null,
    history: null,
    definitions: null,
    settings: null,
    detail: null,
    live: null,
    previewing: null,
    stopping: [],
    ...over,
  };
  return returned;
}

const mount = Effect.fn("board.mount")(function* (
  initial: AppState,
  width = 120,
  height = 40,
  asking: Ask | null = null,
) {
  const [state, setState] = createSignal<AppState>(initial);
  const commands: Array<Command> = [];
  const answers: Array<string | null> = [];
  const [pending] = createSignal<Pending | null>(
    asking === null ? null : { ask: asking, answer: (value) => answers.push(value) },
  );
  const t = yield* Effect.promise(() =>
    testRender(() => <App state={state} pending={pending} dispatch={(c) => commands.push(c)} />, {
      width,
      height,
    }),
  );
  const flush = Effect.promise(() => t.flush());
  yield* flush;
  return {
    commands,
    cardNode(name: string) {
      const find: (node: BaseRenderable) => BaseRenderable | undefined = (node) => {
        if (node instanceof TextRenderable && node.plainText === name) {
          return node;
        }
        for (const child of node.getChildren()) {
          const found = find(child);
          if (found) {
            return found;
          }
        }
        return undefined;
      };
      const text = find(t.renderer.root);
      const card = text?.parent?.parent?.parent;
      if (!card) {
        throw new Error(`no card containing ${stringifyJson(name)}`);
      }
      return card;
    },
    acted: () => Arr.filter(commands, (c) => c._tag !== "Select"),
    flush,
    frame: () => t.captureCharFrame(),
    said: () =>
      pipe_(t.captureCharFrame(), Str.replaceAll(/[│┌┐└┘─]/g, " "), Str.replaceAll(/\s+/g, " ")),
    mockInput: t.mockInput,
    escape: Effect.gen(function* () {
      t.mockInput.pressEscape();
      yield* Effect.sleep("60 millis");
      yield* Effect.promise(() => t.flush());
    }),
    click: (x: number, y: number) =>
      Effect.andThen(
        Effect.promise(() => t.mockMouse.click(x, y)),
        flush,
      ),
    clickOn(text: string) {
      const { x, y } = spotOf(t.captureCharFrame(), text);
      return Effect.andThen(
        Effect.promise(() => t.mockMouse.click(x, y)),
        flush,
      );
    },
    shiftClickOn(text: string) {
      const { x, y } = spotOf(t.captureCharFrame(), text);
      return Effect.andThen(
        Effect.promise(() => t.mockMouse.click(x, y, 0, { modifiers: { shift: true } })),
        flush,
      );
    },
    rightClickOn(text: string) {
      const { x, y } = spotOf(t.captureCharFrame(), text);
      return Effect.andThen(
        Effect.promise(() => t.mockMouse.click(x, y, 2)),
        flush,
      );
    },
    scrollAt(x: number, y: number, times = 1) {
      return Effect.gen(function* () {
        for (let n = 0; n < times; n++) {
          yield* Effect.promise(() => t.mockMouse.scroll(x, y, "down"));
        }
        yield* flush;
      });
    },
    pointAt(text: string) {
      const { x, y } = spotOf(t.captureCharFrame(), text);
      return Effect.andThen(
        Effect.promise(() => t.mockMouse.moveTo(x, y)),
        flush,
      );
    },
    bgOf(text: string) {
      for (const line of t.captureSpans().lines) {
        for (const span of line.spans) {
          if (pipe_(span.text, Str.includes(text))) {
            return `${span.bg.r} ${span.bg.g} ${span.bg.b}`;
          }
        }
      }
      throw new Error(`nothing drawn containing ${stringifyJson(text)}`);
    },
    fgOf(text: string) {
      for (const line of t.captureSpans().lines) {
        for (const span of line.spans) {
          if (pipe_(span.text, Str.includes(text))) {
            return `${span.fg.r} ${span.fg.g} ${span.fg.b}`;
          }
        }
      }
      throw new Error(`nothing drawn containing ${stringifyJson(text)}`);
    },
    attributesOf(text: string) {
      for (const line of t.captureSpans().lines) {
        for (const span of line.spans) {
          if (pipe_(span.text, Str.includes(text))) {
            return span.attributes;
          }
        }
      }
      throw new Error(`nothing drawn containing ${stringifyJson(text)}`);
    },
    // WARNING: Comark renders asynchronously, so flush until the text appears.
    until: (text: string) =>
      flush.pipe(
        Effect.repeat({
          until: () => pipe_(t.captureCharFrame(), Str.includes(text)),
          schedule: Schedule.spaced("20 millis"),
          times: 100,
        }),
      ),
    setState: (next: AppState) =>
      Effect.andThen(
        Effect.sync(() => setState(next)),
        flush,
      ),
    frameLine(y: number) {
      return Str.split(t.captureCharFrame(), "\n")[y] ?? "";
    },
    lineOf(text: string) {
      const y = Option.getOrElse(
        Arr.findFirstIndex(Str.split(t.captureCharFrame(), "\n"), (l) =>
          pipe_(l, Str.includes(text)),
        ),
        () => -1,
      );
      if (y < 0) {
        throw new Error(`no line containing ${stringifyJson(text)}`);
      }
      return y;
    },
  };
});

function spotOf(frame: string, text: string) {
  const lines = Str.split(frame, "\n");
  const y = Option.getOrElse(
    Arr.findFirstIndex(lines, (line) => pipe_(line, Str.includes(text))),
    () => -1,
  );
  if (y < 0) {
    throw new Error(`no line containing ${stringifyJson(text)}`);
  }
  return {
    x:
      Option.getOrElse(pipe_(lines[y]!, Str.indexOf(text)), () => -1) + Math.floor(text.length / 2),
    y,
  };
}

const QUESTION: TaskView["decision"] = {
  kind: "question",
  run: "r9",
  id: "c1",
  step: "review",
  topic: "the upload cap",
  text: "Maps are 13 MB per brand and Kibana caps uploads at 1 MB. Split per chunk?",
  options: [
    { id: "split", title: "Split per chunk", subtitle: null },
    { id: "one", title: "Keep one file", subtitle: null },
  ],
};

const TYPED: TaskView["decision"] = {
  kind: "question",
  run: "r8",
  id: "c2",
  step: "plan",
  topic: "the seeder's name",
  text: "What should the seeder be called?",
  options: [],
};

const PROPOSAL: TaskView["decision"] = {
  kind: "proposal",
  id: "p1",
  hash: "deadbeef",
  text: "You want the implementer to slow down.",
  actions: [
    { text: "hold r1", allowed: true },
    { text: "steer r1", allowed: false },
  ],
};

const HERD = [
  task({
    id: "t0",
    name: "RUM sourcemap upload",
    project: "frontend-core",
    state: "blocked",
    decision: QUESTION,
    sentence: "Waiting on your answer about the upload cap.",
    run: "r9",
  }),
  task(),
  task({
    id: "t2",
    name: "Docs run",
    state: "quiet",
    sentence: "Building, but silent for 3 hours.",
    run: "r2",
  }),
  task({
    id: "t3",
    name: "Typecheck to zero",
    project: "backoffice-core",
    state: "done",
    sentence: "Merged as backoffice-core!151 4 hours ago.",
    run: "r3",
  }),
];

test("fresh Task snapshots keep card nodes and use the current Task on click", () =>
  runEffect(
    Effect.gen(function* () {
      const alpha = task({ id: "alpha", run: "run-alpha", name: "Alpha work" });
      const beta = task({ id: "beta", run: "run-beta", name: "Beta work" });
      const app = yield* mount(appState({ tasks: [alpha, beta] }));
      const first = app.cardNode("Alpha work");
      const second = app.cardNode("Beta work");

      yield* app.setState(
        appState({
          tasks: [
            { ...alpha, name: "Alpha updated" },
            { ...beta, name: "Beta updated" },
          ],
        }),
      );
      const refreshedFirst = app.cardNode("Alpha updated");
      const refreshedSecond = app.cardNode("Beta updated");

      yield* app.setState(
        appState({
          tasks: [
            { ...beta, id: "new-beta", run: "new-run-beta", name: "New beta" },
            { ...alpha, name: "Alpha reordered" },
          ],
        }),
      );
      const reorderedFirst = app.cardNode("New beta");
      const reorderedSecond = app.cardNode("Alpha reordered");
      expect(app.said()).toContain("New beta");
      yield* app.clickOn("New beta");
      expect(app.commands).toContainEqual({
        _tag: "Select",
        id: "run:new-run-beta",
        on: { task: "new-beta", run: "new-run-beta", name: "New beta" },
      });
      expect(refreshedFirst.num).toBe(first.num);
      expect(refreshedSecond.num).toBe(second.num);
      expect(reorderedFirst.num).toBe(first.num);
      expect(reorderedSecond.num).toBe(second.num);
    }),
  ));

test("the board opens on three sections under one sentence about the herd", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));
      const said = app.said();

      expect(said).toContain("collie");
      expect(said).toContain("One task is waiting on you. 2 working, 1 gone quiet.");
      expect(said).toContain("Needs you");
      expect(said).toContain("Working · 2");
      expect(said).toContain("1 finished today");
      expect(said).not.toContain("Typecheck to zero");
    }),
  ));

test("a working card says what it is, what is happening and where it has got to", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            task({
              drift: "editing src/ui/App.tsx, which is outside the slice",
              agents: [
                { name: "Implementer", status: "working", now: "Convert blocks", run: "r1" },
              ],
            }),
          ],
        }),
      );
      const said = app.said();

      expect(said).toContain("Strapi prod seeder");
      expect(said).toContain("content");
      expect(said).toContain("Fixing the review findings, round 2 of 5.");
      expect(said).toContain("editing src/ui/App.tsx, which is outside the slice");
      expect(said).toContain("review");
      expect(said).toContain("1 agent");
      expect(said).toContain("58m");
    }),
  ));

test("a decision card says what is being asked, in Needs you", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [HERD[0]!] }));
      expect(app.said()).toContain("Kibana caps uploads at 1 MB");
    }),
  ));

test("a held task carries its line under the sentence", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task({ held: "⏸ Held until 14:00." })] }));
      expect(app.said()).toContain("Held until 14:00.");
    }),
  ));

test("the table's chrome is gone: no nav, no view tabs, no key footer", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));
      const said = app.said();

      for (const gone of ["History", "Workflows", "Settings", "q close", "? keys", "Runs ·"]) {
        expect(said).not.toContain(gone);
      }
    }),
  ));

test("Finished opens to cards and closes again", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));
      const line = app.lineOf("1 finished today");

      yield* app.click(4, line);
      expect(app.said()).toContain("Typecheck to zero");
      expect(app.said()).toContain("Finished · 1");

      yield* app.click(4, app.lineOf("Finished · 1"));
      expect(app.said()).not.toContain("Typecheck to zero");
    }),
  ));

const UNSEEN = task({
  id: "t-u",
  name: "Audit the herd",
  state: "done",
  sentence: "Completed. It reported: “two blockers remain”",
  unseen: true,
  run: "r-u",
});
const SEEN = task({
  id: "t-s",
  name: "Tidy the docs",
  state: "done",
  sentence: "Finished; nothing merged yet.",
  unseen: false,
  run: "r-s",
});

test("an Unseen Finished Task is drawn above the collapsed Finished line, marked, and a seen one is not", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [UNSEEN, SEEN] }));
      const said = app.said();
      expect(said).toContain("2 finished today");
      expect(said).toContain("Audit the herd");
      expect(said).toContain("unseen");
      expect(said).not.toContain("Tidy the docs");
      expect(app.lineOf("Audit the herd")).toBeLessThan(app.lineOf("2 finished today"));
    }),
  ));

test("opening an Unseen Task's record acknowledges its Run once, and opening a seen one does not", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [UNSEEN, SEEN] }));
      yield* app.click(6, app.lineOf("Audit the herd"));
      expect(Arr.filter(app.commands, (c) => c._tag === "Acknowledge")).toEqual([
        { _tag: "Acknowledge", runId: "r-u" },
      ]);

      yield* app.escape;
      yield* app.click(4, app.lineOf("2 finished today"));
      yield* app.click(6, app.lineOf("Tidy the docs"));
      expect(Arr.filter(app.commands, (c) => c._tag === "Acknowledge")).toHaveLength(1);
    }),
  ));

test("Acknowledge on an Unseen card acknowledges its Run once, without opening its record", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [UNSEEN] }));
      yield* app.clickOn("Acknowledge");
      expect(Arr.filter(app.commands, (c) => c._tag === "Acknowledge")).toEqual([
        { _tag: "Acknowledge", runId: "r-u" },
      ]);
      expect(app.said()).not.toContain("INTENT");
    }),
  ));

test("earlier work is reachable on a day nothing finished", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));
      expect(app.said()).toContain("Earlier work");

      yield* app.clickOn("Earlier work");
      expect(app.said()).toContain("Older…");

      const bare = yield* mount(appState({ tasks: [] }));
      expect(bare.said()).toContain("Earlier work");
    }),
  ));

test("the search narrows the sections and offers a way back", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));

      void app.mockInput.typeText("/");
      yield* app.flush;
      void app.mockInput.typeText("docs");
      yield* app.flush;

      expect(app.said()).toContain("Docs run");
      expect(app.said()).not.toContain("Strapi prod seeder");
      expect(app.said()).toContain("One task is waiting on you.");

      void app.mockInput.typeText("zzzz");
      yield* app.flush;
      expect(app.said()).toContain("Nothing matches");

      yield* app.escape;
      expect(app.said()).toContain("Strapi prod seeder");
    }),
  ));

const reading: (subscription: "claude" | "chatgpt", usedPercent: number) => UsageReading = (
  subscription,
  usedPercent,
) => ({
  subscription,
  account: null,
  accountLabel: null,
  plan: null,
  windows: [
    { kind: "session", label: "Session", model: null, usedPercent, resetsAt: null, reached: false },
  ],
  at: "2026-09-16T12:00:00.000Z",
  source: subscription === "claude" ? "claude-usage" : "codex-app-server",
  problem: null,
});

test("the header names each Subscription's busiest window, and gives way before its sentence", () =>
  runEffect(
    Effect.gen(function* () {
      const calm = yield* mount(
        appState({ tasks: HERD, usage: [reading("claude", 31), reading("chatgpt", 2)] }),
        160,
      );
      expect(calm.said()).toContain("claude 31% · chatgpt 2%");
      const muted = calm.fgOf("claude 31%");

      const near = yield* mount(
        appState({ tasks: HERD, usage: [reading("claude", 100), reading("chatgpt", 92)] }),
        160,
      );
      expect(near.said()).toContain("claude out · chatgpt 92%");
      expect(near.fgOf("claude out")).not.toBe(muted);

      const narrow = yield* mount(
        appState({ tasks: HERD, usage: [reading("claude", 31), reading("chatgpt", 2)] }),
        90,
      );
      expect(narrow.said()).toContain("One task is waiting on you.");
      expect(narrow.said()).not.toContain("chatgpt 2%");
    }),
  ));

test("the grid is one column on a narrow pane and three when compact", () =>
  runEffect(
    Effect.gen(function* () {
      const many = [
        task({ id: "a", name: "Aaa" }),
        task({ id: "b", name: "Bbb" }),
        task({ id: "c", name: "Ccc" }),
      ];

      const narrow = yield* mount(appState({ tasks: many }), 70);
      expect(narrow.lineOf("Aaa")).not.toBe(narrow.lineOf("Bbb"));

      const wide = yield* mount(appState({ tasks: many }), 120);
      expect(wide.lineOf("Aaa")).toBe(wide.lineOf("Bbb"));
      expect(wide.lineOf("Ccc")).not.toBe(wide.lineOf("Aaa"));

      const compact = yield* mount(appState({ tasks: many, density: "compact" }), 120);
      expect(compact.lineOf("Ccc")).toBe(compact.lineOf("Aaa"));
    }),
  ));

test("clicking a card opens its record over the board, and Esc closes it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));

      yield* app.click(6, app.lineOf("Strapi prod seeder"));
      expect(app.commands).toContainEqual({
        _tag: "Select",
        id: "run:r1",
        on: { task: "t1", run: "r1", name: "Strapi prod seeder" },
      });
      const open = app.said();
      expect(open).toContain("INTENT");
      expect(open).toContain("BRANCH");
      expect(open).toContain("mk/strapi-seed");
      expect(open).toContain("Close");
      expect(open).toContain("Needs you");

      yield* app.escape;
      expect(app.said()).not.toContain("Summary");
    }),
  ));

test("a question's options are buttons, the first one filled", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [HERD[0]!] }));
      const said = app.said();

      expect(said).toContain("Split per chunk");
      expect(said).toContain("Keep one file");
      expect(app.bgOf(" Split per chunk ")).not.toBe(app.bgOf(" Keep one file "));
      expect(app.bgOf(" Keep one file ")).not.toBe(app.bgOf("Waiting on your answer"));
    }),
  ));

test("clicking an option answers that question, and the board recounts", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [HERD[0]!, HERD[1]!] }));

      yield* app.clickOn("Keep one file");
      expect(app.acted()).toEqual([{ _tag: "Answer", runId: "r9", choiceId: "c1", value: "one" }]);
      expect(app.said()).not.toContain("Summary");

      yield* app.setState(
        appState({
          tasks: [
            task({
              id: "t0",
              name: "RUM sourcemap upload",
              project: "frontend-core",
              sentence: "Resumed with “Keep one file”.",
              run: "r9",
            }),
            HERD[1]!,
          ],
        }),
      );
      const after = app.said();
      expect(after).toContain("Nothing needs you. 2 working.");
      expect(after).not.toContain("Needs you");
      expect(after).toContain("Resumed with “Keep one file”.");
      expect(after).toContain("Working · 2");
    }),
  ));

test("a question with no options is typed into on the card, and Enter sends it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [task({ id: "t8", state: "blocked", decision: TYPED, run: "r8" })],
        }),
      );

      expect(app.said()).toContain("What should the seeder be called?");
      yield* app.clickOn("type your answer");

      // WARNING: While a card is typed into, the board's own keys are letters: q and / are not keys.
      void app.mockInput.typeText("queue it under /tmp");
      yield* app.flush;
      expect(app.said()).toContain("queue it under /tmp");
      expect(app.acted()).toEqual([]);

      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([
        { _tag: "Answer", runId: "r8", choiceId: "c2", value: "queue it under /tmp" },
      ]);
    }),
  ));

test("clicking the search takes the keyboard off whatever had it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [task({ id: "t8", state: "blocked", decision: TYPED, run: "r8" })],
        }),
      );

      yield* app.clickOn("type your answer");
      yield* app.clickOn("⌕");

      void app.mockInput.typeText("Alpha");
      yield* app.flush;
      app.mockInput.pressEnter();
      yield* app.flush;

      expect(app.acted()).toEqual([]);
      expect(app.said()).toContain("Alpha");
    }),
  ));

test("a half-typed answer is kept per question while the tab is open", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            task({ id: "t8", name: "Seeder", state: "blocked", decision: TYPED, run: "r8" }),
            task({
              id: "t7",
              name: "Other ask",
              state: "blocked",
              run: "r7",
              decision: { ...TYPED, run: "r7", id: "c3", text: "Which region?" },
            }),
          ],
        }),
      );

      yield* app.clickOn("type your answer");
      void app.mockInput.typeText("half of it");
      yield* app.flush;

      yield* app.escape;
      expect(app.said()).toContain("half of it");
      expect(app.acted()).toEqual([]);

      yield* app.clickOn("type your answer");
      void app.mockInput.typeText("eu-west");
      yield* app.flush;
      const said = app.said();
      expect(said).toContain("half of it");
      expect(said).toContain("eu-west");

      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([
        { _tag: "Answer", runId: "r7", choiceId: "c3", value: "eu-west" },
      ]);
    }),
  ));

test("a proposal card says what a yes is consent to, and only its buttons act on it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [task({ id: "tp", name: "Slow down", state: "blocked", decision: PROPOSAL })],
        }),
      );
      const said = app.said();

      expect(said).toContain("You want the implementer to slow down.");
      expect(said).toContain("✓ hold r1 · allowed now");
      expect(said).toContain("? steer r1 · needs your yes");
      expect(said).toContain("p1 · deadbeef");

      yield* app.clickOn("Slow down");
      expect(app.acted()).toEqual([]);

      yield* app.clickOn("Confirm");
      expect(app.acted()).toEqual([{ _tag: "ConfirmProposal", id: "p1", hash: "deadbeef" }]);
    }),
  ));

test("declining a proposal declines it, and the card leaves Needs you", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [task({ id: "tp", name: "Slow down", state: "blocked", decision: PROPOSAL })],
        }),
      );

      yield* app.clickOn("Decline");
      expect(app.acted()).toEqual([{ _tag: "DeclineProposal", id: "p1", hash: "deadbeef" }]);

      yield* app.setState(appState({ tasks: [task({ id: "tp", name: "Slow down" })] }));
      const after = app.said();
      expect(after).toContain("Nothing needs you. 1 working.");
      expect(after).not.toContain("Needs you");
    }),
  ));

test("a card's actions are always on it, and pointing at it moves nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));
      const before = app.lineOf("Working · 2");
      expect(app.said()).toContain("Go to tab");
      expect(app.said()).toContain("⋯");

      yield* app.pointAt("Strapi prod seeder");
      expect(app.lineOf("Working · 2")).toBe(before);
    }),
  ));

test("⋯ and the right button open the same menu, and a click outside closes it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));

      yield* app.pointAt("Strapi prod seeder");
      yield* app.clickOn("⋯");
      const open = app.said();
      expect(open).toContain("Open record");
      expect(open).toContain("Go to its tab");
      expect(open).toContain("Steer…");
      expect(open).toContain("Stop run");
      expect(open).toContain("Strapi prod seeder");
      expect(app.acted()).toEqual([]);

      yield* app.click(2, 0);
      expect(app.said()).not.toContain("Open record");

      yield* app.rightClickOn("Fixing the review findings");
      expect(app.said()).toContain("Open record");
    }),
  ));

test("the menu offers only what that Task can be asked for", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            task({
              state: "done",
              sentence: "Finished; nothing merged yet.",
              mr: "https://gitlab.cego.dk/mk/collie/-/merge_requests/151",
            }),
          ],
        }),
      );
      yield* app.clickOn("1 finished today");
      yield* app.rightClickOn("Strapi prod seeder");
      const said = app.said();

      expect(said).toContain("Follow-up run");
      expect(said).toContain("Open merge request");
      expect(said).not.toContain("Stop run");
      expect(said).not.toContain("Resume run");
    }),
  ));

test("a menu item acts, says so, and the menu goes", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));

      yield* app.rightClickOn("Strapi prod seeder");
      yield* app.clickOn("Stop run");
      expect(app.acted()).toEqual([{ _tag: "StopRun", runId: "r1" }]);
      expect(app.said()).not.toContain("Open record");

      yield* app.setState(appState({ tasks: [task()], note: "stopping r1" }));
      expect(app.said()).toContain("stopping r1");
    }),
  ));

test("the keyboard selects each named Offer on its owning Change", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            task({
              state: "done",
              landed: false,
              run: "r-parent",
              offers: [
                { id: "release", title: "Release app!12", run: "r-app" },
                { id: "stage", title: "Stage app!12", run: "r-app" },
                { id: "release", title: "Release api!7", run: "r-api" },
                { id: "stage", title: "Stage api!7", run: "r-api" },
                {
                  id: "release",
                  title: "Release web!3",
                  run: "r-web",
                  unavailable: "already going",
                },
              ],
            }),
          ],
        }),
      );
      const expected: Array<Extract<Command, { _tag: "InvokeOffer" }>> = [];
      for (const [label, runId, offer, direction, enabled] of [
        ["Stage app!12", "r-app", "stage", "down", true],
        ["Release api!7", "r-api", "release", "up", true],
        ["Stage api!7", "r-api", "stage", "down", true],
        ["Release app!12", "r-app", "release", "up", true],
        ["Release web!3", "r-web", "release", "down", false],
      ] as const) {
        yield* app.rightClickOn("Strapi prod seeder");
        app.mockInput.pressKey("i");
        yield* app.flush;
        expect(app.acted()).toEqual(expected);
        for (
          let presses = 0;
          presses < 20 && !pipe_(app.said(), Str.includes(`› ${label}`));
          presses++
        ) {
          app.mockInput.pressArrow(direction);
          yield* app.flush;
        }
        expect(app.said()).toContain(`› ${label}`);
        app.mockInput.pressEnter();
        yield* app.flush;
        if (enabled) {
          expected.push({ _tag: "InvokeOffer", runId, offer });
        }
        expect(app.acted()).toEqual(expected);
        expect(pipe_(app.said(), Str.includes("Open record"))).toBe(!enabled);
      }
      expect(app.said()).toContain("already going");
      yield* app.escape;
      expect(app.said()).not.toContain("Open record");
    }),
  ));

const DELIVERED = {
  id: "d1",
  at: "2026-09-16T10:05:00.000Z",
  run: "r1",
  incarnation: "i1",
  agent: "implementer",
  causal_key: "k1",
  request_id: "q1",
  cause: { kind: "steer", ref: "s1" },
  mode: "now",
  text_hash: "h1",
  intent_version: 1,
  attempt: 1,
  state: "acknowledged",
} satisfies Delivery;

test("a long record does not take the drawer's spacing back from its header", () =>
  runEffect(
    Effect.gen(function* () {
      const steps = Array.from({ length: 60 }, (_, i) => ({
        name: `step-${i}`,
        state: "done" as const,
      }));
      const done = task({ state: "done", sentence: "Finished; nothing merged yet.", steps });
      const app = yield* mount(appState({ tasks: [done] }), 140, 30);
      yield* app.clickOn("1 finished today");
      yield* app.clickOn("Strapi prod seeder");

      const lines = Str.split(app.frame(), "\n");
      const at = (text: string) =>
        Option.getOrElse(
          Arr.findFirstIndex(lines, (line) => pipe_(line, Str.includes(text))),
          () => -1,
        );
      expect(at("Finished; nothing merged yet.")).toBe(at("content · 58m") + 2);
      expect(at("Go to its tab")).toBe(at("Finished; nothing merged yet.") + 2);
      const left =
        Option.getOrElse(pipe_(lines[at("Summary")]!, Str.indexOf("Summary")), () => -1) - 3;
      expect(pipe_(lines[at("Summary") - 1]!, Str.slice(left), Str.replaceAll(/[│ ]/g, ""))).toBe(
        "",
      );
    }),
  ));

test("the drawer offers the same as buttons, and records what became of the work", () =>
  runEffect(
    Effect.gen(function* () {
      const done = task({
        state: "done",
        sentence: "Finished; nothing merged yet.",
        mr: "https://gitlab.cego.dk/mk/collie/-/merge_requests/151",
      });
      const app = yield* mount(appState({ tasks: [done] }));
      yield* app.clickOn("1 finished today");
      yield* app.clickOn("Strapi prod seeder");

      const said = app.said();
      expect(said).toContain("Go to its tab");
      expect(said).toContain("Follow-up run");
      expect(said).toContain("Mark merged");
      expect(said).toContain("Mark abandoned");
      expect(said).not.toContain("Open record");

      yield* app.clickOn("Mark merged");
      expect(app.acted()).toEqual([
        { _tag: "RecordDisposition", runId: "r1", kind: "merged", ref: "collie!151" },
      ]);
    }),
  ));

test("Steer… opens the record with the keyboard in the steer field, and Enter sends it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));

      yield* app.rightClickOn("Strapi prod seeder");
      yield* app.clickOn("Steer…");
      expect(app.said()).toContain("merge request");

      void app.mockInput.typeText("wait for the review");
      yield* app.flush;
      expect(app.said()).toContain("wait for the review");
      expect(app.acted()).toEqual([]);

      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([{ _tag: "Steer", runId: "r1", text: "wait for the review" }]);

      yield* app.setState(
        appState({
          tasks: [task()],
          note: "sent to implementer",
          live: liveOf({ deliveries: [DELIVERED] }),
        }),
      );
      expect(app.said()).toContain("sent to implementer");
      yield* app.clickOn("Cards");
      expect(app.said()).toContain("implementer acknowledged");
    }),
  ));

const SETTINGS = {
  configPath: "/home/mk/.collie/config.json",
  defaults: [
    { key: "harness", value: "claude", multiline: false },
    { key: "density", value: "comfortable", multiline: false },
    { key: "agent_profile", value: "", multiline: true },
  ],
  remembered: [{ key: "linear.team", value: "Collie" }],
  trust: { cwd: "/w/collie", state: "trusted" },
  flock: null,
};

const WORKFLOW = {
  name: "implement",
  title: "Implement",
  layer: "baseline" as const,
  path: "/w/implement.workflow.ts",
  inputs: ["plan"],
  problems: [],
};

const HISTORY_ROWS = [
  {
    id: "old-1",
    dir: "/state/runs/old-1",
    glyph: "✓",
    title: "Implement · pin the CI image",
    detail: "succeeded · 2h",
    at: NOW - 86_400_000,
    target: null,
    children: [],
    fixable: false,
    choice: null,
    needsYou: false,
    ...NO_OUTCOME,
  },
  {
    id: "old-2",
    dir: "/state/runs/old-2",
    glyph: "✗",
    title: "Review · the seeder",
    detail: "failed · yesterday",
    at: NOW - 90_000_000,
    target: null,
    children: [],
    fixable: false,
    choice: null,
    needsYou: false,
    ...NO_OUTCOME,
  },
];

test("the Finished section ends with older…, which reads and pages what came before", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));
      yield* app.clickOn("1 finished today");
      expect(app.said()).toContain("Older…");

      yield* app.clickOn("Older…");
      expect(app.acted()).toEqual([{ _tag: "ShowOlder" }]);

      yield* app.setState(appState({ tasks: HERD, history: HISTORY_ROWS }));
      const said = app.said();
      expect(said).toContain("Implement · pin the CI image");
      expect(said).toContain("Review · the seeder");
      expect(said).not.toContain("Older…");
    }),
  ));

test("the last page of earlier work stays on screen once it is read", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));
      yield* app.clickOn("Earlier work");
      yield* app.clickOn("Older…");

      yield* app.setState(appState({ tasks: [task()], history: HISTORY_ROWS }));
      const said = app.said();

      expect(said).toContain("Implement · pin the CI image");
      expect(said).toContain("Review · the seeder");
      expect(said).not.toContain("Older…");
    }),
  ));

test("Workflows and Settings open from the header and Esc comes back to the board", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD }));

      yield* app.clickOn("≡");
      expect(app.said()).toContain("Workflows");
      expect(app.said()).toContain("Settings");

      yield* app.clickOn("Workflows");
      expect(app.acted().at(-1)).toEqual({ _tag: "ShowView", view: "workflows" });
      yield* app.setState(
        appState({
          tasks: HERD,
          view: "workflows",
          definitions: { workflows: [WORKFLOW], errors: [] },
        }),
      );
      const workflows = app.said();
      expect(workflows).toContain("Implement");
      expect(workflows).not.toContain("Strapi prod seeder");

      yield* app.escape;
      expect(app.acted().at(-1)).toEqual({ _tag: "ShowView", view: "runs" });
      yield* app.setState(appState({ tasks: HERD }));

      yield* app.clickOn("Strapi prod seeder");
      expect(app.said()).toContain("merge request");
      app.mockInput.pressTab();
      yield* app.flush;
      app.mockInput.pressTab();
      yield* app.flush;
      yield* app.clickOn("Settings");
      expect(app.acted().at(-1)).toEqual({ _tag: "ShowView", view: "settings" });
      yield* app.setState(appState({ tasks: HERD, view: "settings", settings: SETTINGS }));
      expect(app.said()).toContain("linear.team");

      yield* app.escape;
      yield* app.setState(appState({ tasks: HERD }));
      expect(app.said()).toContain("merge request");
    }),
  ));

test("density is a setting, and the board is drawn at the one that is set", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD, view: "settings", settings: SETTINGS }));

      yield* app.clickOn("density");
      void app.mockInput.typeText("compact");
      yield* app.flush;
      expect(app.said()).toContain("comfortable → compact");

      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([{ _tag: "SetDefault", key: "density", value: "compact" }]);

      const three = [
        task({ id: "a", name: "Aaa" }),
        task({ id: "b", name: "Bbb" }),
        task({ id: "c", name: "Ccc" }),
      ];
      const wide = yield* mount(appState({ tasks: three, density: "compact" }), 120);
      expect(wide.lineOf("Ccc")).toBe(wide.lineOf("Aaa"));
      const comfortable = yield* mount(appState({ tasks: three }), 120);
      expect(comfortable.lineOf("Ccc")).not.toBe(comfortable.lineOf("Aaa"));
    }),
  ));

test("the agent profile is typed over several lines, and Enter sets it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: HERD, view: "settings", settings: SETTINGS }));

      yield* app.clickOn("agent_profile");
      void app.mockInput.typeText("{");
      yield* app.flush;
      app.mockInput.pressEnter({ meta: true });
      yield* app.flush;
      void app.mockInput.typeText("}");
      yield* app.flush;
      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([{ _tag: "SetDefault", key: "agent_profile", value: "{\n}" }]);
    }),
  ));

test("Tab moves between the board, an open record and the menu", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));
      yield* app.clickOn("Strapi prod seeder");
      expect(app.said()).toContain("say something about this run");

      app.mockInput.pressTab();
      yield* app.flush;
      void app.mockInput.typeText("slow down");
      yield* app.flush;
      expect(app.said()).toContain("slow down");

      app.mockInput.pressTab();
      yield* app.flush;
      expect(app.said()).toContain("Workflows");

      app.mockInput.pressTab();
      yield* app.flush;
      expect(app.said()).not.toContain("Workflows");
    }),
  ));

const REVIEW = Arr.join(
  [
    "## Verdict",
    "",
    "clean, with one thing worth saying.",
    "",
    "- src/seed.ts: the brand loop reads the whole file per brand",
  ],
  "\n",
);

const MR_PANEL = {
  _tag: "Details" as const,
  iid: "151",
  project: "mk/collie",
  title: "Seed the brands",
  state: "opened",
  author: "mk",
  assignees: [],
  sourceBranch: "mk/strapi-seed",
  targetBranch: "master",
  pipeline: "success",
  approvals: "1 of 2 approvals",
  unresolved: true,
  notes: 3,
  headSha: "abc1234",
  head: "abc1234",
  mergedSha: "",
  updatedAt: NOW,
  url: "https://gitlab.cego.dk/mk/collie/-/merge_requests/151",
};

function record(over: Partial<RunDetail> = {}) {
  const returned: RunDetail = {
    id: "r1",
    dir: "/state/runs/r1",
    title: "Implement · Strapi prod seeder",
    status: "running",
    inputs: [{ name: "plan", value: "seed the brands", source: "picker" }],
    steps: [{ id: "build", status: "done", note: "", took: "12m", agents: [] }],
    handoffs: [],
    intent: { goal: "seed the brands", constraints: ["no production writes"] },
    review: { _tag: "Text", text: REVIEW, truncated: true },
    plan: {
      spec: {
        _tag: "Text",
        text: "# The seeder\n\nOne command seeds every brand.",
        truncated: false,
      },
      tickets: [
        { file: "01-loader.md", title: "The loader", done: true },
        { file: "02-brands.md", title: "Brands per environment", done: false },
      ],
    },
    outputs: [],
    tail: null,
    attention: { category: "none", reason: "running", explanation: "", actions: [] },
    outcome: NO_RUN_OUTCOME,
    finishedAt: 0,
    mr: MR_PANEL,
    findings: [],
    verifications: [],
    steering: [],
    evidence: [],
    diff: null,
    ...over,
  };
  return returned;
}

const CARD: Card = {
  id: "c1",
  run: "r1",
  kind: "slice",
  at: "2026-09-16T10:00:00.000Z",
  step: "build",
  iteration: 2,
  intent_version: 1,
  revision: { branch: "mk/strapi-seed", head_sha: "abc1234def", fingerprint: "f1", dirty: false },
  changes: { files: ["src/seed.ts"], commits: ["abc1234"] },
  requested: { goal: "seed the brands", constraints: [] },
  readiness: "inspect-ready",
  verifications: [{ id: "v1", name: "seeder-tests", result: "pass", ref: "tree abc1234" }],
  claims: [{ text: "every brand is seeded", ref: "src/seed.ts" }],
  missing: ["nobody ran it against staging"],
  inspect: [],
  links: {},
  drift: [],
  deliveries: [],
  narrative: null,
  aligned: "unverified",
  cross_run: "none",
  significance: "try-it",
};

function liveOf(over: Partial<Live> = {}) {
  return {
    run: "r1",
    cards: [],
    drift: [],
    deliveries: [],
    proposals: [],
    pending: [],
    news: { waiting: 0, uncertain: 0 },
    ...over,
  };
}

const opened = Effect.fn("board.opened")(function* (state: AppState) {
  const app = yield* mount(state);
  yield* app.clickOn("Strapi prod seeder");
  return app;
});

test("the record opens on Summary, with the merge request's own state in it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(
        appState({ tasks: [task()], detail: record(), live: liveOf({ cards: [CARD] }) }),
      );

      const said = app.said();
      expect(said).toContain("Summary");
      expect(said).toContain("Review");
      expect(said).toContain("Plan");
      expect(said).toContain("Cards");
      expect(said).toContain("Log");
      expect(said).toContain("seed the brands");
      expect(said).toContain("no production writes");
      expect(said).toContain("opened");
      expect(said).toContain("pipeline success");
      expect(said).toContain("1 of 2 approvals");
      expect(said).toContain("unresolved");
      expect(said).not.toContain("the brand loop reads the whole file per brand");
    }),
  ));

test("a record of several merge requests has a section for each, and Open opens the one it is in", () =>
  runEffect(
    Effect.gen(function* () {
      const panelOf = (repo: string, iid: string, title: string) => ({
        ...MR_PANEL,
        iid,
        project: `cego/${repo}`,
        title,
        url: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
      });
      const entry: (repo: string, iid: number, over: Partial<TaskMr>) => TaskMr = (
        repo,
        iid,
        over,
      ) => ({
        id: `gitlab.cego.dk/cego/${repo}!${iid}`,
        mr: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
        label: `cego/${repo}!${iid}`,
        short: `${repo}!${iid}`,
        url: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
        run: `r-${repo}`,
        state: "open",
        checks: null,
        head: null,
        ready: false,
        disposition: null,
        waitsOn: [],
        ...over,
      });
      const api = panelOf("api", "7", "The api's half");
      const web = panelOf("web", "8", "The web's half");
      const app = yield* mount(
        appState({
          tasks: [
            task({
              mrs: [
                entry("api", 7, { ready: true, head: "abc1234def" }),
                entry("web", 8, { waitsOn: ["gitlab.cego.dk/cego/api!7"] }),
              ],
            }),
          ],
          detail: record({
            mr: api,
            mrs: [
              { id: "gitlab.cego.dk/cego/api!7", mr: api.url, panel: api },
              { id: "gitlab.cego.dk/cego/web!8", mr: web.url, panel: web },
            ],
          }),
          live: liveOf(),
        }),
        120,
        90,
      );
      yield* app.clickOn("Strapi prod seeder");

      const said = app.said();
      expect(said).toContain("!7 · The api's half");
      expect(said).toContain("!8 · The web's half");
      expect(said).toContain("open, ready to release at abc1234d");
      expect(said).toContain("open, not ready to release, waits on api!7");

      yield* app.clickOn("Open !8");
      expect(app.acted()).toEqual([
        { _tag: "OpenMr", target: mrTarget("cego/web", "8"), runId: "r1" },
      ]);
    }),
  ));

test("Summary lists what the Run was given with its path, and nothing for a Run given none", () =>
  runEffect(
    Effect.gen(function* () {
      const given = record({
        attachments: [{ name: "shot.png", size: 2048, mediaType: "image/png" }],
      });
      const app = yield* opened(appState({ tasks: [task()], detail: given }));
      expect(app.said()).toContain("ATTACHMENTS");
      expect(app.said()).toContain("/state/runs/r1/attachments/shot.png");
      expect(app.said()).toContain("2048 bytes");

      const none = yield* opened(appState({ tasks: [task()], detail: record() }));
      expect(none.said()).not.toContain("ATTACHMENTS");
    }),
  ));

test("Summary lists the notes the Run's agents handed on, and nothing for a Run with none", () =>
  runEffect(
    Effect.gen(function* () {
      const handed = record({ handoffFiles: [{ name: "review/notes.md", bytes: 17 }] });
      const app = yield* opened(appState({ tasks: [task()], detail: handed }));
      expect(app.said()).toContain("HANDOFFS");
      expect(app.said()).toContain("/state/runs/r1/handoffs/review/notes.md");
      expect(app.said()).toContain("17 bytes");

      const none = yield* opened(appState({ tasks: [task()], detail: record() }));
      expect(none.said()).not.toContain("HANDOFFS");
    }),
  ));

test("Summary says what each of the Run's agents ran on", () =>
  runEffect(
    Effect.gen(function* () {
      const ran = record({
        agents: [
          {
            operation: "build",
            agent: "r1-build-r1",
            harness: "claude",
            model: "opus",
            effort: "medium",
            from: null,
            why: null,
            at: null,
          },
          {
            operation: "review",
            agent: "r1-review-r1",
            harness: "codex",
            model: "default",
            effort: null,
            from: { harness: "claude", model: "opus", effort: "xhigh" },
            why: "session 100%",
            at: null,
          },
        ],
      });
      const app = yield* opened(appState({ tasks: [task()], detail: ran }));
      expect(app.said()).toContain("RAN ON");
      expect(app.said()).toContain("build claude/opus medium");
      expect(app.said()).toContain("review codex/default (fell back from claude/opus");
      expect(app.said()).toContain("session 100%)");

      const none = yield* opened(appState({ tasks: [task()], detail: record() }));
      expect(none.said()).not.toContain("RAN ON");
    }),
  ));

test("Review shows the verdict and findings, and says when it was cut short", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(appState({ tasks: [task()], detail: record() }));

      yield* app.clickOn("Review");

      const said = app.said();
      expect(said).toContain("clean, with one thing worth saying");
      expect(said).toContain("the brand loop reads the whole file per brand");
      expect(said).toContain("m reads more");
      expect(said).not.toContain("no production writes");
    }),
  ));

test("Review lists the findings, the files the Run changed and its verifications", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(
        appState({
          tasks: [task()],
          detail: record({
            findings: [
              {
                id: "r1-F1",
                status: "open",
                reason: null,
                offer: null,
                run: null,
                severity: "major",
                title: "Seeds twice",
                file: "seed.ts",
                line: 12,
                detail: null,
                basis: null,
                evidence: null,
                suggested: null,
              },
            ],
            diff: {
              base: "abc",
              live: false,
              files: [
                { path: "seed.ts", status: "modified", added: 3, removed: 1 },
                { path: "logo.png", status: "added", added: null, removed: null },
              ],
            },
            verifications: [
              {
                id: "v1",
                name: "seeder-tests",
                result: "fail",
                expect: "pass",
                exit: 1,
                at: "2026-10-01T10:00:00Z",
                by: "collie",
              },
            ],
          }),
        }),
      );

      yield* app.clickOn("Review");

      const said = app.said();
      expect(said).toContain("Seeds twice");
      expect(said).toContain("seed.ts:12");
      expect(said).toContain("+3 -1");
      expect(said).toContain("logo.png");
      expect(said).toContain("binary");
      expect(said).toContain("✗ seeder-tests");
    }),
  ));

test("a hold given no reason names who held it, with nothing after", () =>
  runEffect(
    Effect.gen(function* () {
      const held = task({ held: "⏸ Held.", heldBy: { by: "board", reason: "" } });
      const app = yield* opened(appState({ tasks: [held], detail: record() }));

      expect(app.said()).toContain("⏸ Held. board ");
      expect(app.said()).not.toContain("board:");
    }),
  ));

test("Plan shows the spec and its tickets, ticked where they are done", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(appState({ tasks: [task()], detail: record() }));

      yield* app.clickOn("Plan");

      const said = app.said();
      expect(said).toContain("One command seeds every brand");
      expect(said).toContain("✓ The loader");
      expect(said).toContain("· Brands per environment");
    }),
  ));

const PLAN_SPEC = Arr.join(
  [
    "# The seeder",
    "",
    "| brand | env |",
    "| --- | --- |",
    "| alpha | prod |",
    "",
    "```ts",
    "seed(brands);",
    "```",
    "",
    "<script>steal()</script>",
  ],
  "\n",
);

test("Plan renders its spec through Comark: headings, a table and a code block, sanitised", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(
        appState({
          tasks: [task()],
          detail: record({
            plan: { spec: { _tag: "Text", text: PLAN_SPEC, truncated: false }, tickets: [] },
          }),
        }),
      );

      yield* app.clickOn("Plan");
      yield* app.until("┬");

      const frame = app.frame();
      expect(frame).toMatch(/│ *brand *│ *env *│/);
      expect(frame).toMatch(/│ *alpha *│ *prod *│/);
      expect(frame).not.toContain("| --- |");
      expect(frame).toContain("seed(brands);");
      expect(app.attributesOf("The seeder") & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
      expect(frame).not.toContain("steal()");
    }),
  ));

test("Cards shows the run's evidence, keeping claims apart from what was run", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(
        appState({
          tasks: [task()],
          detail: record(),
          live: liveOf({
            cards: [CARD],
            deliveries: [DELIVERED],
          }),
        }),
      );

      yield* app.clickOn("Cards");

      const said = app.said();
      expect(said).toContain("seeder-tests pass");
      expect(said).toContain("claimed: every brand is seeded");
      expect(said).toContain("missing: nobody ran it against staging");
      expect(said).toContain("implementer acknowledged");
    }),
  ));

test("Log tails the run's log, and only that tab asks for it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(appState({ tasks: [task()], detail: record() }));
      expect(app.acted()).toEqual([]);

      yield* app.clickOn("Log");

      // WARNING: The log is read only while it is being looked at.
      expect(app.acted()).toEqual([{ _tag: "ToggleTail" }]);
      yield* app.setState(
        appState({
          tasks: [task()],
          detail: record({
            tail: { _tag: "Text", text: "seeding brand 14 of 20", truncated: true },
          }),
        }),
      );
      expect(app.said()).toContain("seeding brand 14 of 20");

      yield* app.clickOn("Summary");
      expect(app.acted()).toEqual([{ _tag: "ToggleTail" }, { _tag: "ToggleTail" }]);
    }),
  ));

test("m reads more of a review the record cut short", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* opened(appState({ tasks: [task()], detail: record() }));
      yield* app.clickOn("Review");

      void app.mockInput.typeText("m");
      yield* app.flush;

      expect(app.acted()).toEqual([{ _tag: "MoreReview" }]);
    }),
  ));

test("a finished run has no steer field: there is nothing driving it to say it to", () =>
  runEffect(
    Effect.gen(function* () {
      const done = task({ state: "done", sentence: "Finished; nothing merged yet." });
      const app = yield* mount(appState({ tasks: [done], detail: record() }));
      yield* app.clickOn("1 finished today");
      yield* app.clickOn("Strapi prod seeder");

      expect(app.said()).toContain("Summary");
      expect(app.said()).not.toContain("say something about this run");
    }),
  ));

test("the wheel scrolls the record under the pointer", () =>
  runEffect(
    Effect.gen(function* () {
      const long = Arr.join(
        Array.from({ length: 80 }, (_, at) => `finding ${at + 1}`),
        "\n",
      );
      const app = yield* opened(
        appState({
          tasks: [task()],
          detail: record({ review: { _tag: "Text", text: long, truncated: false } }),
        }),
      );
      yield* app.clickOn("Review");
      expect(app.said()).toContain("finding 2 ");
      expect(app.said()).not.toContain("finding 80");

      yield* app.scrollAt(100, 20, 60);

      expect(app.said()).toContain("finding 80");
      expect(app.said()).not.toContain("finding 2 ");
    }),
  ));

test("a new record opens at the top of what it is showing", () =>
  runEffect(
    Effect.gen(function* () {
      const long = Arr.join(
        Array.from({ length: 80 }, (_, at) => `finding ${at + 1}`),
        "\n",
      );
      const other = task({ id: "t9", name: "Kibana upload cap", run: "r9" });
      const app = yield* opened(
        appState({
          tasks: [task(), other],
          detail: record({ review: { _tag: "Text", text: long, truncated: false } }),
        }),
      );
      yield* app.clickOn("Review");
      yield* app.scrollAt(100, 20, 60);
      expect(app.said()).toContain("finding 80");

      yield* app.escape;
      yield* app.clickOn("Kibana upload cap");

      const said = app.said();
      expect(said).toContain("no production writes");
      expect(said).not.toContain("finding 80");
    }),
  ));

const THREE = [
  task({ id: "ta", name: "Aaa seeder", run: "ra" }),
  task({ id: "tb", name: "Bbb uploader", run: "rb" }),
  task({ id: "tc", name: "Ccc importer", run: "rc" }),
];

test("a run on its way to being stopped says so, and the toast takes it back", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()], stopping: ["r1"] }));
      const said = app.said();

      expect(said).toContain("stopping");
      expect(said).toContain("Stopped Strapi prod seeder");
      expect(said).toContain("Undo");

      yield* app.clickOn("Undo");
      expect(app.acted()).toEqual([{ _tag: "UndoStop" }]);
    }),
  ));

test("three on their way out are one toast, not three", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: THREE, stopping: ["ra", "rb", "rc"] }));

      expect(app.said()).toContain("Stopped 3 runs");
      expect(app.said()).not.toContain("Stopped Aaa seeder");
    }),
  ));

test("shift-click picks cards, and the bar stops the lot of them", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: THREE }));

      yield* app.shiftClickOn("Aaa seeder");
      expect(app.said()).not.toContain("selected");

      yield* app.shiftClickOn("Bbb uploader");
      yield* app.shiftClickOn("Ccc importer");
      expect(app.said()).toContain("3 selected");
      expect(app.acted()).toEqual([]);

      yield* app.clickOn("Stop all");
      expect(app.acted()).toEqual([
        { _tag: "StopRun", runId: "ra" },
        { _tag: "StopRun", runId: "rb" },
        { _tag: "StopRun", runId: "rc" },
      ]);
      expect(app.said()).not.toContain("3 selected");
    }),
  ));

test("a selection with nothing to stop is not offered a stop", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            task({ id: "td", name: "Ddd merged", state: "done", run: "rd" }),
            task({ id: "te", name: "Eee merged", state: "done", run: "re" }),
          ],
        }),
      );
      yield* app.clickOn("2 finished today");
      yield* app.shiftClickOn("Ddd merged");
      yield* app.shiftClickOn("Eee merged");

      expect(app.said()).toContain("2 selected");
      expect(app.said()).not.toContain("Stop all");
    }),
  ));

test("clear drops the selection, and so does an ordinary click", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: THREE }));

      yield* app.shiftClickOn("Aaa seeder");
      yield* app.shiftClickOn("Bbb uploader");
      expect(app.said()).toContain("2 selected");

      yield* app.clickOn("Clear");
      expect(app.said()).not.toContain("selected");
      expect(app.acted()).toEqual([]);

      yield* app.shiftClickOn("Aaa seeder");
      yield* app.shiftClickOn("Bbb uploader");
      expect(app.said()).toContain("2 selected");

      yield* app.clickOn("Ccc importer");
      expect(app.said()).not.toContain("selected");
    }),
  ));

test("the launch flow owns the keyboard while it is asking", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: Board keys are not keys while an inline question is being typed at, even q and r in the goal.
      const app = yield* mount(appState({ tasks: THREE }), 120, 40, {
        _tag: "Question",
        header: "What is the goal?",
        footer: "type an answer · Enter send · Esc cancel",
        initial: "",
      });

      void app.mockInput.typeText("query the records");
      yield* app.flush;

      expect(app.said()).toContain("query the records");
      expect(app.acted()).toEqual([]);
    }),
  ));

test("? lists every key the board takes, and any key closes it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: THREE }));

      void app.mockInput.typeText("?");
      yield* app.flush;
      const said = app.said();
      expect(said).toContain("Close the tab");
      expect(said).toContain("Stop run");
      expect(app.acted()).toEqual([]);

      void app.mockInput.typeText("x");
      yield* app.flush;
      expect(app.said()).not.toContain("Close the tab");
    }),
  ));

test("clicking the search field is what a mouse-first human does to search", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: THREE }));

      yield* app.clickOn("⌕");
      void app.mockInput.typeText("Aaa");
      yield* app.flush;

      const said = app.said();
      expect(said).toContain("Aaa seeder");
      expect(said).not.toContain("Bbb uploader");
    }),
  ));

test("a pasted answer reaches the field that has the keyboard", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [task({ id: "t8", state: "blocked", decision: TYPED, run: "r8" })],
        }),
      );

      yield* app.clickOn("type your answer");
      yield* Effect.promise(() => app.mockInput.pasteBracketedText("s3://maps/2026-09\n"));
      yield* app.flush;

      expect(app.said()).toContain("s3://maps/2026-09");
      app.mockInput.pressEnter();
      yield* app.flush;
      expect(app.acted()).toEqual([
        { _tag: "Answer", runId: "r8", choiceId: "c2", value: "s3://maps/2026-09" },
      ]);
    }),
  ));

test("a menu item pressed where it is drawn acts, and does not open the card beneath it", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(appState({ tasks: [task()] }));
      yield* app.clickOn("⋯");
      expect(app.said()).toContain("Go to its tab");

      // WARNING: Pressed by position, the menu is over the card, so the card must not hear it.
      const before = app.commands.length;
      const y = app.lineOf("Go to its tab");
      const row = app.frameLine(y);
      yield* app.click(
        Option.getOrElse(pipe_(row, Str.lastIndexOf("g")), () => -1),
        y,
      );
      const since = app.commands.slice(before);
      expect(Arr.some(since, (command) => command._tag === "Jump")).toBe(true);
      expect(Arr.some(since, (command) => command._tag === "Select")).toBe(false);
      expect(app.said()).not.toContain("Summary");
    }),
  ));

test("a long name is cut to its card, and the project and age keep their place", () =>
  runEffect(
    Effect.gen(function* () {
      const long =
        "npm-packages/content dependency updates and release for core 6.69.0 and everything after it";
      const app = yield* mount(
        appState({ tasks: [task({ name: long, project: "Renovate", age: "17h" })] }),
      );
      const y = app.lineOf("Renovate");
      const line = app.frameLine(y);
      expect(line).toContain("…");
      expect(line).toContain("17h");
      expect(app.said()).not.toContain("everything after it");
    }),
  ));

test("the Home board draws its sections in the board's one order", () =>
  runEffect(
    Effect.gen(function* () {
      const app = yield* mount(
        appState({
          tasks: [
            ...HERD,
            task({ id: "t4", name: "Shippable", state: "done", landed: false, run: "r4" }),
            task({
              id: "t5",
              name: "Green and approved",
              state: "done",
              landed: false,
              shipping: "merge",
              run: "r5",
            }),
            task({ id: "t6", name: "Not started yet", state: "quiet", queued: true }),
          ],
        }),
        120,
        60,
      );
      const lines = Arr.map(
        [
          "Needs you",
          "Ready to ship · 1",
          "Waiting on you · 1",
          "Working · 2",
          "Queued · 1",
          "1 finished today",
        ],
        (label) => app.lineOf(label),
      );
      expect(lines).toEqual([...lines].sort((a, b) => a - b));
      expect(Arr.map(SECTIONS, ([, title]) => title)).toEqual([
        "Needs you",
        "Ready to ship",
        "Waiting on you",
        "Working",
        "Queued",
        "Finished",
      ]);
    }),
  ));

test("the Home draws a card the host serves, with no board built here", () =>
  proves(
    "collie-home-drawn-",
    (world, core) =>
      Effect.gen(function* () {
        const started = yield* collie(world, [
          "run",
          "start",
          "agent",
          "--input",
          "target=worktree",
          "--input",
          `cwd=${world.project}`,
          "--input",
          "skip=false",
        ]);
        expect(started.envelope.ok).toBe(true);
        yield* blockedAtItsPrompt(core);
        const env = yield* currentEnv.pipe(Effect.orDie);
        const home = homeState(
          {
            herdr: new Herdr(env),
            ...scopeFor(env.cwd),
            stateDir: env.stateDir,
            userDir: env.userDir,
            pluginRoot: env.pluginRoot,
            tasksOf: yield* followBoard(env),
          },
          env,
        );
        const state = yield* home.load(focus()).pipe(
          Effect.repeat({
            until: (loaded) => loaded.tasks[0]?.state === "blocked",
            schedule: Schedule.spaced("250 millis"),
            times: 40,
          }),
          Effect.provide(recordsReadLayer(env.stateDir)),
        );
        // WARNING: The host is stopped by proves once this scope closes; stopped here, the board reconnects and starts one that outlives the test.
        const app = yield* mount(state);
        const said = app.said();
        expect(said).toContain("One task is waiting on you.");
        expect(said).toContain("Needs you");
        expect(said).toContain("Waiting for you in");
      }),
    ["agent.workflow.ts", "notes.md"],
  ));

test("a newer release is said in the board's header, with the command", () =>
  runEffect(
    Effect.gen(function* () {
      const stale = yield* mount(appState({ newer: "99.0.0" }), 200);
      expect(stale.said()).toContain("Collie 99.0.0 is out — collie upgrade");

      const current = yield* mount(appState(), 200);
      expect(current.said()).not.toContain("is out");
    }),
  ));

test("a newer release is said in full on a narrow pane, and hides none of the header's controls", () =>
  runEffect(
    Effect.gen(function* () {
      for (const width of [100, 70]) {
        const header = (app: { frame: () => string }) =>
          Arr.join(Str.split(app.frame(), "\n").slice(0, 5), "\n");
        const current = header(yield* mount(appState(), width));
        const stale = header(yield* mount(appState({ newer: "99.0.0" }), width));
        for (const control of ["⌕", "+ New run", "≡"]) {
          expect(pipe_(stale, Str.includes(control))).toBe(pipe_(current, Str.includes(control)));
        }
        expect(stale).toContain("⌕");
        expect(stale).toContain("+ New run");
        expect(stale).toContain("Collie 99.0.0 is out — collie upgrade");
      }
    }),
  ));
