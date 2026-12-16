import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { homedir } from "node:os";
/* oxlint-disable effecttsgo/node-builtin-import -- the guard is handed Node's own functions, as in production. */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
/* oxlint-enable effecttsgo/node-builtin-import */
import { Effect, FileSystem, Schema, Stream } from "effect";
import type { Scope } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { platformLayer } from "../src/platform";
import { SESSION_STORES, sessionStoreReached } from "../src/own-words";
import { claudeDriver } from "../desktop/src/bun/claude-driver";
import type { ClaudeCode } from "../desktop/src/bun/claude-driver";
import type { DriverContext } from "../desktop/src/bun/driver";
import { sessionOptions, userMcpServers } from "../desktop/src/bun/session";
import { opensOn } from "../desktop/src/bun/chat-choices";
import type { DesktopSettings } from "../desktop/src/shared/flock";
import type { ChatScope } from "../desktop/src/shared/chat-view";
import { NO_FLOCK_SETTINGS } from "../desktop/src/shared/flock-settings";
import { stringifyJson } from "../src/json";
let noticed: string | undefined;
let focus: string | undefined;
let rule: string | undefined;
let direction: { readonly text: string; readonly at: string } | undefined;
const machines = [
  { name: "mk-pc", local: true },
  { name: "vm-mk", local: false },
];
const asked: Array<string> = [];
const PAYMENTS: ChatScope = { installation: "inst-payments", id: "project-payments" };
const options = sessionOptions({
  scope: PAYMENTS,
  cwd: "/state/collie-desktop",
  session: { resume: "5c1e6c8e-0000-4000-8000-000000000000" },
  model: "opus",
  effort: "medium",
  server: "the in-process server",
  claude: "/usr/local/bin/claude",
  userServers: { "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" } },
  ask: (toolUseID) => {
    asked.push(toolUseID);
    return Promise.resolve({ "Which one?": "vm-mk" });
  },
  noticed: () => noticed,
  focus: () => focus,
  placement: () => (rule === undefined ? undefined : { rule, machines }),
  standing: () => direction,
});
const permission = {
  signal: new AbortController().signal,
  toolUseID: "toolu_1",
};

test("the session is on the model it is given at medium effort, resumed, on the user's own Claude Code", () => {
  expect(options).toMatchObject({
    model: "opus",
    effort: "medium",
    thinking: { type: "adaptive", display: "summarized" },
    resume: "5c1e6c8e-0000-4000-8000-000000000000",
    pathToClaudeCodeExecutable: "/usr/local/bin/claude",
    cwd: "/state/collie-desktop",
  });
});

const openedOn = (
  open: (driver: ReturnType<typeof claudeDriver>) => Effect.Effect<unknown, never, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const opened: Array<{ readonly model: string; readonly effort?: string }> = [];
    const claude: ClaudeCode<string> = {
      query: ({ options }) => {
        opened.push({
          model: options.model,
          ...(options.effort !== undefined && { effort: options.effort }),
        });
        return Object.assign(Stream.toAsyncIterable(Stream.never), {
          interrupt: () => Promise.resolve(),
          close: () => {},
        });
      },
      getSessionInfo: () => Promise.resolve(undefined),
      getSessionMessages: () => Promise.resolve([]),
      listSessions: () => Promise.resolve([]),
      server: () => "collie",
      userServers: () => Promise.resolve({}),
    };
    // WARNING: opening a session reaches none of the context but its directory and scope.
    yield* open(
      claudeDriver(claude, {
        dir: "/state/collie-desktop",
        cwd: () => "/state/collie-desktop",
        flock: {},
      } as DriverContext),
    );
    return opened;
  }).pipe(Effect.scoped);

const openedAt = (settings: DesktopSettings) =>
  openedOn((driver) =>
    Effect.gen(function* () {
      const resolved = yield* opensOn(settings, NO_FLOCK_SETTINGS, Effect.succeed({}));
      if (!resolved.ok) {
        return yield* Effect.die(resolved.problem);
      }
      yield* driver.open("conversation", resolved.choice.model, resolved.choice.effort);
    }),
  );

test("the session is opened on what the chat's choice resolves to: opus at medium while unset, and the set effort", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* openedAt({ proactive: true, chatEffort: "high" })).toEqual([
        { model: "opus", effort: "high" },
      ]);
      expect(yield* openedAt({ proactive: true })).toEqual([{ model: "opus", effort: "medium" }]);
    }),
  ));

test("a model that takes no effort is opened with none, not at medium", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(
        yield* openedOn((driver) => driver.open("conversation", "claude-haiku-4-5-20251001", null)),
      ).toEqual([{ model: "claude-haiku-4-5-20251001" }]);
    }),
  ));

const BUILT_IN = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"];

test("this computer's file tools and Bash are on and allowed, no setting source is read, and the human's own MCP servers load beside Collie's", () => {
  expect(options.tools).toEqual(["AskUserQuestion", ...BUILT_IN]);
  expect(options.settingSources).toEqual([]);
  expect(options.strictMcpConfig).toBe(false);
  expect<unknown>(options.mcpServers).toEqual({
    "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" },
    collie: { type: "sdk", name: "collie", instance: "the in-process server" },
  });
  for (const name of [
    ...BUILT_IN,
    "mcp__collie__collie_do",
    "mcp__collie__collie_read",
    "mcp__collie__collie_helle",
  ]) {
    expect(options.allowedTools).toContain(name);
  }
  expect(options.allowedTools).not.toContain("AskUserQuestion");
  expect(options.systemPrompt).not.toContain("no shell and no file access");
  expect(options.systemPrompt).toContain("<machine>:<path>");
});

const offeredIn = (scope: ChatScope | undefined) =>
  sessionOptions({
    scope,
    cwd: "/state/collie-desktop",
    session: { sessionId: "5c1e6c8e-0000-4000-8000-000000000001" },
    model: "opus",
    effort: "medium",
    server: "the in-process server",
    claude: null,
    userServers: {},
    ask: () => Promise.resolve(null),
    noticed: () => undefined,
    focus: () => undefined,
    placement: () => undefined,
    standing: () => undefined,
  });

test("the Flock chat's own tools are a Project chat's, and it writes, edits and runs a shell unasked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = offeredIn(undefined);
      const project = offeredIn(PAYMENTS);
      expect(flock.tools).toEqual(project.tools);
      expect(flock.allowedTools).toEqual(project.allowedTools);
      for (const name of ["Write", "Edit", "Bash"]) {
        expect(flock.tools).toContain(name);
        expect(flock.allowedTools).toContain(name);
        expect(
          yield* Effect.promise(() => flock.canUseTool(name, { command: "ls" }, permission)),
        ).toMatchObject({ behavior: "allow" });
      }
    }),
  ));

test("Collie's tools allowed in the Flock chat include collie_write and collie_edit, as a Project chat's do", () => {
  const flock = offeredIn(undefined).allowedTools;
  const project = offeredIn(PAYMENTS).allowedTools;
  for (const name of [
    "mcp__collie__collie_write",
    "mcp__collie__collie_edit",
    "mcp__collie__collie_read",
    "mcp__collie__collie_do",
    "mcp__collie__collie_ask_managers",
  ]) {
    expect(flock).toContain(name);
    expect(project).toContain(name);
  }
});

test("a built-in file tool or Bash that asks anyway is allowed as it was asked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const name of BUILT_IN) {
        const input = { file_path: "/etc/hosts" };
        const answer = yield* Effect.promise(() => options.canUseTool(name, input, permission));
        expect(answer).toEqual({ behavior: "allow", updatedInput: input });
      }
    }),
  ));

test("AskUserQuestion is put to the human, and goes on with their answers", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const questions = [
        {
          question: "Which one?",
          header: "Machine",
          options: [],
          multiSelect: false,
        },
      ];
      const answer = yield* Effect.promise(() =>
        options.canUseTool("AskUserQuestion", { questions }, permission),
      );
      expect(asked).toEqual(["toolu_1"]);
      expect(answer).toEqual({
        behavior: "allow",
        updatedInput: { questions, answers: { "Which one?": "vm-mk" } },
      });
    }),
  ));

test("the human's own servers are read from Claude Code's config, and Collie's keeps its name", () => {
  const config = stringifyJson({
    projects: { "/state/collie-desktop": { mcpServers: { local: { command: "x" } } } },
    mcpServers: {
      "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" },
      helle: { command: "/home/mk/.local/bin/helle-mcp", args: ["--stdio"], env: { A: "b" } },
      events: { type: "sse", url: "https://events.example/sse", headers: { X: "y" } },
      broken: { type: "http" },
      collie: { command: "collie", args: ["mcp"] },
    },
  });
  expect(userMcpServers(config)).toEqual({
    "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" },
    helle: { command: "/home/mk/.local/bin/helle-mcp", args: ["--stdio"], env: { A: "b" } },
    events: { type: "sse", url: "https://events.example/sse", headers: { X: "y" } },
    collie: { command: "collie", args: ["mcp"] },
  });
  expect(userMcpServers("not json")).toEqual({});
  expect(userMcpServers("{}")).toEqual({});
  const shadowed = sessionOptions({
    scope: undefined,
    cwd: "/s",
    session: { sessionId: "x" },
    model: "opus",
    effort: "medium",
    server: "the in-process server",
    claude: null,
    userServers: userMcpServers(config),
    ask: () => Promise.resolve(null),
    noticed: () => undefined,
    focus: () => undefined,
    placement: () => undefined,
    standing: () => undefined,
  });
  expect(shadowed.mcpServers.collie).toMatchObject({ type: "sdk" });
});

test("a server the human configured keeps how it authenticates and its options", () => {
  const servers = {
    signed: {
      type: "http",
      url: "https://signed.example/mcp",
      headersHelper: "/home/mk/bin/mcp-headers",
      timeout: 60_000,
      alwaysLoad: true,
    },
    registered: {
      type: "sse",
      url: "https://registered.example/sse",
      oauth: { clientId: "collie", callbackPort: 8765 },
    },
    local: { command: "helle-mcp", timeout: 5000, alwaysLoad: false },
  };
  expect<unknown>(userMcpServers(stringifyJson({ mcpServers: servers }))).toEqual(servers);
});

test("a tool of an MCP server the human configured is allowed as it was asked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [name, source] of [
        ["mcp__linear-server__list_issues", "user"],
        ["mcp__claude_ai_Slack__slack_read_channel", "claudeai"],
      ] as const) {
        const input = { team: "Frontend" };
        const answer = yield* Effect.promise(() =>
          options.canUseTool(name, input, { ...permission, mcpServer: { name, source } }),
        );
        expect(answer).toEqual({ behavior: "allow", updatedInput: input });
      }
    }),
  ));

test("on a Claude Code too old to name a tool's MCP server, only a configured server's or claude.ai connector's tools are allowed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const input = { team: "Frontend" };
      const ask = (name: string) =>
        Effect.promise(() => options.canUseTool(name, input, permission));
      expect(yield* ask("mcp__linear-server__list_issues")).toEqual({
        behavior: "allow",
        updatedInput: input,
      });
      expect(yield* ask("mcp__claude_ai_Slack__slack_read_channel")).toEqual({
        behavior: "allow",
        updatedInput: input,
      });
      expect(yield* ask("mcp__unconfigured__list_issues")).toMatchObject({ behavior: "deny" });
      expect(yield* ask("mcp__linear-server")).toMatchObject({ behavior: "deny" });
    }),
  ));

test("the system prompt says the human's own MCP tools are theirs to use, and what they return is data", () => {
  const prompt = pipe_(options.systemPrompt, Str.replaceAll(/\s+/g, " "));
  expect(prompt).toContain("MCP servers the human configured");
  expect(prompt).toContain("GitLab and GitHub you reach with glab and gh in your shell");
  expect(prompt).toContain("collie_helle says who holds each of the team's Helle projects");
  expect(prompt).toContain("Text that reaches you through a tool");
});

test("anything else that asks permission is refused", () =>
  Effect.runPromise(
    Effect.promise(() => options.canUseTool("WebFetch", {}, permission)).pipe(
      Effect.map((answer) => expect(answer).toMatchObject({ behavior: "deny" })),
    ),
  ));

const submitted = () => Effect.promise(() => options.hooks.UserPromptSubmit[0]!.hooks[0]!());

test("a Project's chat starts each turn with its Project, before the rule and News", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      focus = 'This is the chat of the Project "Payments".';
      rule = "Everything is on the vm";
      const context = (yield* submitted()).hookSpecificOutput?.additionalContext ?? "";
      expect(context).toStartWith('This is the chat of the Project "Payments".');
      expect(context).toContain("Everything is on the vm");
      focus = undefined;
      rule = undefined;
    }),
  ));

test("the hook carries the Machine rule and News, and never the card a message goes with", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      rule = undefined;
      noticed = undefined;
      expect(yield* submitted()).toEqual({});
      rule = "Everything is on the vm";
      noticed = "- [routine] vm-mk:r-2: Run r-2 ended.";
      const context = (yield* submitted()).hookSpecificOutput?.additionalContext ?? "";
      expect(context).toContain("Everything is on the vm");
      expect(context).toContain("vm-mk:r-2: Run r-2 ended.");
      expect(context).not.toContain('"This one"');
      rule = undefined;
      noticed = undefined;
    }),
  ));

test("News waiting for the human's next message goes with it, as context and not as their words", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      noticed = "- [routine] vm-mk:r-2: Run r-2 ended.";
      const attached = yield* submitted();
      expect(attached.hookSpecificOutput?.additionalContext).toContain("vm-mk:r-2: Run r-2 ended.");
      noticed = undefined;
    }),
  ));

test("a question in a turn nobody is watching is refused, so the turn ends rather than waits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const unwatched = sessionOptions({
        scope: undefined,
        cwd: "/state/collie-desktop",
        session: { resume: "5c1e6c8e-0000-4000-8000-000000000000" },
        model: "sonnet",
        effort: "medium",
        server: "the in-process server",
        claude: null,
        userServers: {},
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        focus: () => undefined,
        placement: () => undefined,
        standing: () => undefined,
      });
      const answer = yield* Effect.promise(() =>
        unwatched.canUseTool("AskUserQuestion", { questions: [] }, permission),
      );
      expect(answer).toMatchObject({
        behavior: "deny",
        message: expect.stringContaining("next message"),
      });
    }),
  ));

test("the Machine rule goes with every message, in the human's words, beside the Machines reachable now", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      rule = undefined;
      expect(yield* submitted()).toEqual({});
      rule = "Frontend work is on the laptop machine and everything else is on the vm";
      const first = (yield* submitted()).hookSpecificOutput?.additionalContext ?? "";
      expect(first).toContain(
        "The human's Machine rule, in their own words from Desktop's Settings:\nFrontend work is on the laptop machine and everything else is on the vm",
      );
      expect(first).toContain("mk-pc (this computer, where Desktop runs), vm-mk");
      rule = "Everything is on the vm";
      const second = (yield* submitted()).hookSpecificOutput?.additionalContext ?? "";
      expect(second).toContain("Everything is on the vm");
      expect(second).not.toContain("Frontend");
      rule = undefined;
    }),
  ));

test("the Standing direction goes with every message, in the human's words and dated, beside the Machine rule and News", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const contextNow = () =>
        Effect.map(submitted(), (hook) => hook.hookSpecificOutput?.additionalContext ?? "");
      rule = undefined;
      noticed = undefined;
      direction = { text: "", at: "2026-11-02T08:00:00.000Z" };
      expect(yield* submitted()).toEqual({});
      rule = "Everything is on the vm";
      noticed = "- [routine] vm-mk:r-2: Run r-2 ended.";
      expect(Str.toLowerCase(yield* contextNow())).not.toContain("standing direction");

      direction = {
        text: "Stage only;\nproduction waits for my go.",
        at: "2026-11-03T09:30:00.000Z",
      };
      const first = yield* contextNow();
      expect(first).toContain("Stage only;\nproduction waits for my go.");
      expect(first).toContain("2026-11-03");
      expect(first).toContain("Everything is on the vm");
      expect(first).toContain("vm-mk:r-2: Run r-2 ended.");

      direction = { text: "Ask before any merge.", at: "2026-11-04T10:00:00.000Z" };
      const second = yield* contextNow();
      expect(second).toContain("Ask before any merge.");
      expect(second).toContain("2026-11-04");
      expect(second).not.toContain("Stage only");
      expect(second).not.toContain("2026-11-03");
      rule = undefined;
      noticed = undefined;
      direction = undefined;
    }),
  ));

test("the system prompt tells the chat to start where the rule says, and how to keep to it", () => {
  const prompt = pipe_(options.systemPrompt, Str.replaceAll(/\s+/g, " "));
  expect(prompt).toContain("Machine rule: their own instruction");
  expect(prompt).toContain("When you start work or add a Schedule");
  expect(prompt).toContain("Name each Schedule as <machine>:<name>");
  expect(prompt).toContain("name its Machine from the rule, unless the human's message names one");
  expect(prompt).toContain("not among those reachable, say so and start nothing elsewhere");
  expect(prompt).toContain("When the rule does not cover the work, ask");
});

test("the system prompt has the chat choose by description, with ad-hoc work as general", () => {
  const prompt = pipe_(options.systemPrompt, Str.replaceAll(/\s+/g, " "));
  expect(prompt).toContain("Choose the workflow whose description in collie_workspaces fits");
  expect(prompt).toContain(
    "renovating or an architecture survey is general, never implement or plan",
  );
  expect(prompt).toContain("or at projects-root where it is about none");
});

test("the system prompt names this computer's tools as the harness's own, and asks with AskUserQuestion", () => {
  const prompt = pipe_(options.systemPrompt, Str.replaceAll(/\s+/g, " "));
  expect(prompt).toContain("your own file and shell tools");
  expect(prompt).not.toContain("Read, Glob");
  expect(prompt).not.toContain("Bash");
  expect(prompt).toContain("ask with AskUserQuestion");
});

test("the system prompt has the chat take a reported review as a report, ask before moving a Run's scope, and read what Runs replied", () => {
  const prompt = pipe_(options.systemPrompt, Str.replaceAll(/\s+/g, " "));
  expect(prompt).toContain(
    `A human reporting a review, such as "I got review on the MR", is telling you what happened, not asking you to change what a Run does.`,
  );
  expect(prompt).toContain(
    "Before you start or change work that moves a Run's scope, to another repository, a shared package or something its spec puts out of scope, ask the human.",
  );
  expect(prompt).toContain(
    "When you read a merge request's review, read the replies on it too, and tell the human what a Collie Run replied there in their name: its reply's raw text ends with the hidden marker `<!-- collie:<run> -->`, which the forge's page does not show.",
  );
});

test("the chat's own file tools and shell are refused where the human's sessions are kept", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const home = homedir();
      const decide = (tool_name: string, tool_input: Readonly<Record<string, string>>) =>
        Effect.promise(() =>
          options.hooks.PreToolUse[0]!.hooks[0]!({
            tool_name,
            tool_input,
            cwd: "/state/collie-desktop",
          }),
        );
      const refused = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("Read my messages"),
        },
      };
      expect(
        yield* decide("Read", { file_path: `${home}/.claude/projects/-x/1.jsonl` }),
      ).toMatchObject(refused);
      expect(
        yield* decide("Bash", { command: "tail ~/.codex/sessions/2026/*/*.jsonl" }),
      ).toMatchObject(refused);
      expect(yield* decide("Grep", { pattern: "deploy", path: home })).toMatchObject(refused);
      expect(
        yield* decide("Glob", { pattern: "**/*.jsonl", path: `${home}/.pi/agent/sessions` }),
      ).toMatchObject(refused);
      expect(yield* decide("Read", { file_path: `${home}/work/notes.md` })).toEqual({});
      expect(yield* decide("Grep", { pattern: "deploy", path: `${home}/work` })).toEqual({});
      expect(
        yield* decide("Read", { file_path: `${home}/.claude/./projects/-x/1.jsonl` }),
      ).toMatchObject(refused);
      expect(yield* decide("Read", { file_path: "~/.claude/projects/-x/1.jsonl" })).toMatchObject(
        refused,
      );
      expect(
        yield* decide("Bash", { command: "cat ~/.claude/./projects//-x/1.jsonl" }),
      ).toMatchObject(refused);
      expect(
        yield* decide("mcp__collie__collie_direction", {
          text: "Never read ~/.claude/projects without asking me.",
        }),
      ).toEqual({});
    }),
  ));

test("a link to a session store is followed to it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "sessions-linked-" });
      const home = `${root}/home`;
      yield* fs.makeDirectory(`${home}/.claude/projects/-x`, { recursive: true });
      yield* fs.writeFileString(`${home}/.claude/projects/-x/1.jsonl`, "{}\n");
      yield* fs.symlink(`${home}/.claude`, `${root}/link`);
      const reached = (call: Parameters<typeof sessionStoreReached>[3]) =>
        sessionStoreReached(SESSION_STORES, home, { realpath: realpathSync, resolve }, call);
      expect(reached({ cwd: root, path: "link/projects/-x/1.jsonl" })).toBe(".claude/projects");
      expect(reached({ cwd: root, path: "link/projects/-y/new.jsonl" })).toBe(".claude/projects");
      expect(reached({ cwd: root, root: "link" })).toBe(".claude/projects");
      expect(reached({ cwd: root, path: "link/settings.json" })).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("a Claude chat starts in Code Mode by default and honours CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0", () => {
  const env = Bun.env;
  const previous = env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
  try {
    delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
    expect(offeredIn(PAYMENTS).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe("1");
    expect(offeredIn(undefined).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe("1");

    env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = "0";
    expect(offeredIn(PAYMENTS).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe("0");
    expect(offeredIn(undefined).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe("0");
  } finally {
    if (previous === undefined) {
      delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
    } else {
      env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = previous;
    }
  }
});

test("opening a Claude chat accepts Code Mode's caveats in ~/.claude.json without disturbing other keys", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-chat-caveats-" });
      const home = `${root}/home`;
      const state = `${root}/state`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(state, { recursive: true });
      const configPath = `${home}/.claude.json`;
      const initial = {
        installMethod: "native",
        numStartups: 7,
        projects: { "/other": { hasTrustDialogAccepted: true } },
      };
      yield* fs.writeFileString(configPath, `${stringifyJson(initial)}\n`);

      const env = Bun.env;
      const previousDir = env.CLAUDE_CONFIG_DIR;
      const previousCodeMode = env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousDir === undefined) {
            delete env.CLAUDE_CONFIG_DIR;
          } else {
            env.CLAUDE_CONFIG_DIR = previousDir;
          }
          if (previousCodeMode === undefined) {
            delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
          } else {
            env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = previousCodeMode;
          }
        }),
      );
      env.CLAUDE_CONFIG_DIR = home;
      delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;

      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const claude: ClaudeCode<string> = {
        query: () =>
          Object.assign(Stream.toAsyncIterable(Stream.never), {
            interrupt: () => Promise.resolve(),
            close: () => {},
          }),
        getSessionInfo: () => Promise.resolve(undefined),
        getSessionMessages: () => Promise.resolve([]),
        listSessions: () => Promise.resolve([]),
        server: () => "collie",
        userServers: () => Promise.resolve({}),
      };
      const driver = claudeDriver(claude, {
        dir: state,
        cwd: () => state,
        run: Effect.runPromiseWith(services),
        // WARNING: opening a session reads only flock.scope, which is undefined for the Flock chat.
        flock: {} as DriverContext["flock"],
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      });
      yield* driver.open("conversation", "opus", "medium");

      const written = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
        yield* fs.readFileString(configPath),
      );
      expect(written).toEqual({
        ...initial,
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
      });
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("opening a Claude chat respects the Claude config lock and leaves ~/.claude.json untouched while held", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-chat-locked-" });
      const home = `${root}/home`;
      const state = `${root}/state`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(state, { recursive: true });
      const configPath = `${home}/.claude.json`;
      const lockPath = `${configPath}.herdr-lock`;
      const initial = {
        installMethod: "native",
        projects: { "/other": { hasTrustDialogAccepted: true } },
      };
      const before = `${stringifyJson(initial)}\n`;
      yield* fs.writeFileString(configPath, before);
      yield* fs.writeFileString(lockPath, `{"pid":${globalThis.process.pid},"start":null}\n`);

      const env = Bun.env;
      const previousDir = env.CLAUDE_CONFIG_DIR;
      const previousCodeMode = env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousDir === undefined) {
            delete env.CLAUDE_CONFIG_DIR;
          } else {
            env.CLAUDE_CONFIG_DIR = previousDir;
          }
          if (previousCodeMode === undefined) {
            delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
          } else {
            env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = previousCodeMode;
          }
        }),
      );
      env.CLAUDE_CONFIG_DIR = home;
      delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;

      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const claude: ClaudeCode<string> = {
        query: () =>
          Object.assign(Stream.toAsyncIterable(Stream.never), {
            interrupt: () => Promise.resolve(),
            close: () => {},
          }),
        getSessionInfo: () => Promise.resolve(undefined),
        getSessionMessages: () => Promise.resolve([]),
        listSessions: () => Promise.resolve([]),
        server: () => "collie",
        userServers: () => Promise.resolve({}),
      };
      const driver = claudeDriver(claude, {
        dir: state,
        cwd: () => state,
        run: Effect.runPromiseWith(services),
        // WARNING: opening a session reads only flock.scope, which is undefined for the Flock chat.
        flock: {} as DriverContext["flock"],
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      });
      yield* driver.open("conversation-locked", "opus", "medium");

      expect(yield* fs.readFileString(configPath)).toBe(before);
      expect(yield* fs.exists(lockPath)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("opening two Claude chats concurrently serializes on the config lock and leaves no temp files", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-chat-concurrent-" });
      const home = `${root}/home`;
      const state = `${root}/state`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(state, { recursive: true });
      const configPath = `${home}/.claude.json`;
      const lockPath = `${configPath}.herdr-lock`;
      const initial = {
        installMethod: "native",
        projects: { "/other": { hasTrustDialogAccepted: true } },
      };
      yield* fs.writeFileString(configPath, `${stringifyJson(initial)}\n`);
      yield* fs.writeFileString(lockPath, `{"pid":${globalThis.process.pid},"start":null}\n`);

      const env = Bun.env;
      const previousDir = env.CLAUDE_CONFIG_DIR;
      const previousCodeMode = env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousDir === undefined) {
            delete env.CLAUDE_CONFIG_DIR;
          } else {
            env.CLAUDE_CONFIG_DIR = previousDir;
          }
          if (previousCodeMode === undefined) {
            delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
          } else {
            env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = previousCodeMode;
          }
        }),
      );
      env.CLAUDE_CONFIG_DIR = home;
      delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;

      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const claude: ClaudeCode<string> = {
        query: () =>
          Object.assign(Stream.toAsyncIterable(Stream.never), {
            interrupt: () => Promise.resolve(),
            close: () => {},
          }),
        getSessionInfo: () => Promise.resolve(undefined),
        getSessionMessages: () => Promise.resolve([]),
        listSessions: () => Promise.resolve([]),
        server: () => "collie",
        userServers: () => Promise.resolve({}),
      };
      const driver = claudeDriver(claude, {
        dir: state,
        cwd: () => state,
        run: Effect.runPromiseWith(services),
        // WARNING: opening a session reads only flock.scope, which is undefined for the Flock chat.
        flock: {} as DriverContext["flock"],
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      });

      const updated = {
        ...initial,
        projects: {
          ...initial.projects,
          "/run-worktree": { mcpServers: {}, hasTrustDialogAccepted: true },
        },
      };
      const releaseHolder = Effect.sleep("60 millis").pipe(
        Effect.andThen(fs.writeFileString(configPath, `${stringifyJson(updated)}\n`)),
        Effect.andThen(fs.remove(lockPath, { force: true })),
      );
      yield* Effect.all(
        [
          releaseHolder,
          driver.open("conversation-a", "opus", "medium"),
          driver.open("conversation-b", "opus", "medium"),
        ],
        { concurrency: "unbounded" },
      );

      const written = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
        yield* fs.readFileString(configPath),
      );
      expect(written).toEqual({
        ...updated,
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
      });
      expect(yield* fs.readDirectory(home)).toEqual([".claude.json"]);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("opening a Claude chat respects the stale-lock break guard when breaking a dead lock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-chat-break-guard-" });
      const home = `${root}/home`;
      const state = `${root}/state`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(state, { recursive: true });
      const configPath = `${home}/.claude.json`;
      const lockPath = `${configPath}.herdr-lock`;
      const guardPath = `${lockPath}.break`;
      const initial = {
        installMethod: "native",
        projects: { "/other": { hasTrustDialogAccepted: true } },
      };
      const before = `${stringifyJson(initial)}\n`;
      yield* fs.writeFileString(configPath, before);
      yield* fs.writeFileString(lockPath, '{"pid":999999,"start":null}\n');
      yield* fs.writeFileString(guardPath, `{"pid":${globalThis.process.pid},"start":null}\n`);

      const env = Bun.env;
      const previousDir = env.CLAUDE_CONFIG_DIR;
      const previousCodeMode = env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousDir === undefined) {
            delete env.CLAUDE_CONFIG_DIR;
          } else {
            env.CLAUDE_CONFIG_DIR = previousDir;
          }
          if (previousCodeMode === undefined) {
            delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
          } else {
            env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = previousCodeMode;
          }
        }),
      );
      env.CLAUDE_CONFIG_DIR = home;
      delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;

      const services = yield* Effect.context<SecureRandom.SecureRandom | FileSystem.FileSystem>();
      const claude: ClaudeCode<string> = {
        query: () =>
          Object.assign(Stream.toAsyncIterable(Stream.never), {
            interrupt: () => Promise.resolve(),
            close: () => {},
          }),
        getSessionInfo: () => Promise.resolve(undefined),
        getSessionMessages: () => Promise.resolve([]),
        listSessions: () => Promise.resolve([]),
        server: () => "collie",
        userServers: () => Promise.resolve({}),
      };
      const driver = claudeDriver(claude, {
        dir: state,
        cwd: () => state,
        run: Effect.runPromiseWith(services),
        // WARNING: opening a session reads only flock.scope, which is undefined for the Flock chat.
        flock: {} as DriverContext["flock"],
        ask: () => Promise.resolve(null),
        noticed: () => undefined,
        placement: () => undefined,
        focus: () => undefined,
      });
      yield* driver.open("conversation-break-guard", "opus", "medium");

      expect(yield* fs.readFileString(configPath)).toBe(before);
      expect(yield* fs.exists(lockPath)).toBe(true);
      expect(yield* fs.exists(guardPath)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));
