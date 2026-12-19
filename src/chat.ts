import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Option, Order, Path, Result, Schema, flow } from "effect";
import { CommandLine } from "effect/process";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { everyAgentText } from "./agents";
import { agyAutoSettings, agyMcpScript, ensureAgyConfig } from "./antigravity";
import {
  harnessCacheLaunch,
  mergeCacheTtlPolicies,
  readCacheTtlConfig,
  resolveCacheTtlTier,
} from "./cache-ttl-model";
import { readOperatorClaudeSettings } from "./cache-ttl";
import { OPENCODE_USAGE } from "./compactors";
import {
  autoCompactWindowAsWritten,
  FALLBACK_DEFAULTS,
  loadDefaults,
  readConfig,
  standingDirectionOn,
} from "./config";
import { standingDirectionContext } from "./standing-direction";
import { redact } from "./redact";
import { NATIVE, newsPath } from "./news";
import { selfCommand } from "./env";
import type { PluginEnv } from "./env";
import type { Asker } from "./proposals";
import {
  autoCompactWindowFor,
  HARNESSES,
  harnessBinary,
  installedHelp,
  OPENCODE_PLUGIN_PACKAGE,
  opencodeUsage,
} from "./harness";
import { DEFAULT_MODEL } from "./harness-choice";
import type { Herdr } from "./herdr";
import { reason } from "./naming";
import { isJsonObject, isString } from "./schema";
import type { JsonObject } from "./schema";
import type { AutoCompactWindow } from "./settings";
import type { YamlMap } from "./yaml";
import { herdDir, machineHerd } from "./steering";
import { nowIso } from "./time";
import { TOOLS } from "./tools";
import { DELIVERY_TOKEN, typedByCollie } from "./dispatcher";
import { parseJson, stringifyJson } from "./json";

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

export const CHAT_HARNESSES = ["claude", "codex", "pi", "antigravity", "opencode"] as const;
export type ChatHarness = (typeof CHAT_HARNESSES)[number];

export const DEFAULT_CHAT_HARNESS: ChatHarness = "claude";

export const CHAT_HARNESS_KEY = "chat_harness";

export function isChatHarness(value: string | undefined): value is ChatHarness {
  return Arr.some(CHAT_HARNESSES, (harness) => harness === value);
}

export const CHAT_TERMINAL = "collie-chat";
export const CLAUDE_CHAT_MODEL = "opus";

const RecordSchema = Schema.Struct({
  harness: Schema.Literals(CHAT_HARNESSES),
  agent: Schema.String,
  sessions: Schema.Record(Schema.String, Schema.String),
  startedAt: Schema.String,
});
export type ChatRecord = Schema.Schema.Type<typeof RecordSchema>;
const RecordJson = Schema.fromJsonString(RecordSchema);
const encodeRecord = flow(Schema.encodeResult(RecordJson), Result.getOrThrow);

export const chatPath = Effect.fn("Chat.path")(function* (stateDir: string, key: string) {
  const path = yield* Path.Path;
  return path.join(yield* herdDir(stateDir, key), "chat.json");
});

export const readChat = Effect.fn("Chat.read")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  if (Str.trim(raw) === "") {
    return null;
  }
  const decoded = Schema.decodeOption(RecordJson)(raw);
  return decoded._tag === "Some" ? decoded.value : null;
});

export const writeChat = Effect.fn("Chat.write")(function* (file: string, record: ChatRecord) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  yield* fs.writeFileString(tmp, `${encodeRecord(record)}\n`);
  yield* fs.rename(tmp, file);
});

export const chatDir = Effect.fn("Chat.dir")(function* (stateDir: string, key: string) {
  const path = yield* Path.Path;
  return path.join(yield* herdDir(stateDir, key), "chat");
});

export interface LaunchFiles {
  readonly systemPrompt: string;
  readonly mcpConfig: string;
  readonly extension: string;
  readonly settings: string;
  readonly agyMcp?: string;
}

export interface ChatArgOptions {
  readonly self?: ReadonlyArray<string>;
  readonly serverEnv?: Readonly<Record<string, string>>;
  readonly systemPromptText?: string;
  readonly claudeManagedDir?: string;
  readonly bypassForbidden?: boolean;
  readonly agySettings?: string;
  readonly resume?: boolean;
}

const seedPrompt = (systemPromptFile: string) =>
  `Read ${systemPromptFile} and follow it as your instructions for this Collie chat. Confirm briefly that you are ready.`;

// WARNING: every flag is this launch only; nothing rewrites ~/.claude or ~/.pi, and nothing pins a spend.
export function chatArgs(
  harness: ChatHarness,
  sessionId: string,
  files: LaunchFiles,
  autoCompactWindow: AutoCompactWindow | null,
  options: ChatArgOptions = {},
) {
  const flag = HARNESSES[harness]?.autoCompactFlag;
  const window =
    flag === undefined || autoCompactWindow === null ? [] : [flag, String(autoCompactWindow)];
  if (harness === "claude") {
    const permissions =
      options.bypassForbidden === true
        ? ["--permission-mode", "auto"]
        : ["--permission-mode", "bypassPermissions"];
    return [
      // WARNING: never --continue, which reopens the latest conversation in this directory, possibly someone else's.
      ...(options.resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
      "--append-system-prompt-file",
      files.systemPrompt,
      "--mcp-config",
      files.mcpConfig,
      "--settings",
      files.settings,
      "--model",
      CLAUDE_CHAT_MODEL,
      "--effort",
      "medium",
      ...permissions,
      ...window,
    ];
  }
  if (harness === "codex") {
    const mcp = HARNESSES.codex!.mcp({
      command: options.self ?? selfCommand(),
      env: options.serverEnv ?? {},
      config: files.mcpConfig,
      extension: files.extension,
    });
    const instructions =
      options.systemPromptText !== undefined && Str.trim(options.systemPromptText) !== ""
        ? ["-c", `developer_instructions=${stringifyJson(options.systemPromptText)}`]
        : [];
    return [
      "--dangerously-bypass-approvals-and-sandbox",
      "--search",
      ...instructions,
      ...mcp.args,
      ...window,
    ];
  }
  if (harness === "antigravity") {
    const permissions =
      options.bypassForbidden === true
        ? [
            "--mode",
            "auto",
            ...(options.agySettings !== undefined ? ["--settings", options.agySettings] : []),
          ]
        : ["--dangerously-skip-permissions"];
    return [
      ...permissions,
      ...(options.resume
        ? ["--resume", sessionId]
        : ["--prompt-interactive", seedPrompt(files.systemPrompt)]),
      ...window,
    ];
  }
  if (harness === "opencode") {
    return [
      "--standalone",
      "--auto",
      "--session",
      sessionId,
      ...(options.resume ? [] : ["--prompt", seedPrompt(files.systemPrompt)]),
      ...window,
    ];
  }
  return [
    ...(options.resume ? ["--session", sessionId] : ["--session-id", sessionId]),
    // WARNING: pi reads a path given here as file contents.
    "--append-system-prompt",
    files.systemPrompt,
    "-e",
    files.extension,
    // WARNING: no context files, so the role is the appended prompt, not whatever repository the terminal is in.
    "--no-context-files",
    "--tools",
    "*",
  ];
}

export function chatLaunchEnv(
  harness: ChatHarness,
  self: ReadonlyArray<string>,
  serverEnv: Readonly<Record<string, string>>,
  files: LaunchFiles,
  existingOpencodeConfig?: string,
) {
  const adapter = HARNESSES[harness];
  const base = { ...serverEnv, ...adapter?.env };
  if (harness === "antigravity" && files.agyMcp !== undefined) {
    return { ...base, COLLIE_AGY_MCP: files.agyMcp };
  }
  if (harness === "opencode") {
    const parsed =
      existingOpencodeConfig === undefined
        ? null
        : parseJson(Schema.Unknown, existingOpencodeConfig);
    const settings: JsonObject = isJsonObject(parsed) ? parsed : {};
    const mcp = HARNESSES.opencode!.mcp({
      command: self,
      env: serverEnv,
      config: files.mcpConfig,
      extension: files.extension,
      settings,
    });
    return { ...base, ...mcp.env };
  }
  return base;
}

// WARNING: never sendUserMessage, which looks typed by the human; Claude has no push and is told on its next turn.
export function pushable(harness: ChatHarness) {
  return harness === "pi"
    ? {
        attempts: true,
        // WARNING: observed arrival only, never assumed from a flag.
        proven: false,
        how: "Collie's Pi extension hands the batch to Pi's own queue as a custom message, between turns. That the message arrives has not been observed on this installation, so the conversation is still told on its next turn and nothing is marked delivered on the strength of the send.",
      }
    : {
        attempts: false,
        proven: false,
        how: "no push on this installation: Claude's custom channels are an organization opt-in Collie will not consent to on the human's behalf, and the live probe watched an idle pane and saw nothing arrive unasked. News reaches the conversation on its next turn, through collie_news.",
      };
}

// WARNING: reported, not thrown: a chat that will not open must not make the board or Runs unavailable.
export function whyUnavailable(harness: ChatHarness, found: string | null) {
  return found === null
    ? `${harness} is not installed or not on PATH; the board and existing Runs are unaffected`
    : null;
}

export function started(opts: {
  readonly harness: ChatHarness;
  readonly agent: string;
  readonly sessionId: string;
  readonly at: string;
}) {
  return {
    harness: opts.harness,
    agent: opts.agent,
    sessions: { [opts.harness]: opts.sessionId },
    startedAt: opts.at,
  };
}

export function preferredHarness(value: string | undefined) {
  return isChatHarness(value) ? value : DEFAULT_CHAT_HARNESS;
}

// WARNING: independent of the worker harness default; a Herd on Codex still chats in Claude unless told otherwise.
export const chatHarnessOf = Effect.fn("Chat.harnessOf")(function* (userDir: string) {
  const raw = yield* readConfig(userDir);
  const value = raw[CHAT_HARNESS_KEY];
  return preferredHarness(isString(value) ? value : undefined);
});

export const startedNow = Effect.fn("Chat.startedNow")(function* (
  opts: Omit<Parameters<typeof started>[0], "at">,
) {
  return started({ ...opts, at: yield* nowIso });
});

// WARNING: loaded with -e, not installed in ~/.pi, which would change every Pi the human starts.
export function piExtension(
  command: ReadonlyArray<string>,
  tools: ReadonlyArray<PiTool>,
  // WARNING: passed explicitly, never inherited: a pane's env can name another Herd under a probe.
  env: Readonly<Record<string, string>>,
  // WARNING: watch the directory, not the file; the journal is replaced by rename whenever it is trimmed.
  newsDir: string,
  newsFile: string,
  question: (PiTool & { readonly helper: ReadonlyArray<string> }) | null = null,
) {
  return `// Generated by Collie for one chat launch. Do not edit: it is rewritten at launch.
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { promisify } from "node:util";

const COMMAND = ${stringifyJson(command)};
const ENV = ${stringifyJson(env)};
const NEWS_DIR = ${stringifyJson(newsDir)};
const NEWS_FILE = ${stringifyJson(newsFile)};
const TOOLS = ${stringifyJson(tools, 2)};
const QUESTION = ${stringifyJson(question, 2)};
const NO_HOST =
  "No Collie host is running to put your question on your Run. Ask it in your pane instead, and wait for the human's answer there.";

const run = promisify(execFile);
// Never synchronously: a \`collie\` process start on Pi's event loop is Pi's editor
// stopping for as long as the Herd takes to read.
const collie = (args) =>
  run(COMMAND[0], [...COMMAND.slice(1), ...args], {
    encoding: "utf8",
    env: { ...process.env, ...ENV },
  }).catch((cause) => ({ failed: true, stdout: "", stderr: String(cause?.stderr ?? cause) }));

export default function (pi) {
  // What Collie has noticed and nobody has read. Watched, not polled on a timer at a
  // model: a file that has not changed wakes nothing, and an unchanged Herd never writes
  // to it. When it does change, the batch goes in as a **custom message** — never
  // \`sendUserMessage\`, which is the one that appears as if the human typed it — and
  // \`followUp\` so it waits for the agent to finish rather than interrupting a turn or
  // touching a half-typed draft.
  const deliver = async () => {
    const answered = await collie(["chat", "news", "--json"]);
    if (answered.failed) return;
    let batch;
    try {
      batch = JSON.parse(String(answered.stdout ?? "")).data;
    } catch {
      return;
    }
    if (!batch || !batch.text || batch.count === 0) return;
    pi.sendMessage(
      {
        customType: "collie-news",
        content: \`Collie noticed, while you were not asked:\\n\${batch.text}\`,
        display: true,
      },
      // \`followUp\` waits for the agent to finish, so a running turn is never
      // interrupted and a half-typed draft is never touched. \`triggerTurn\` wakes it
      // when it is idle — which is the whole of speaking first: a development nobody
      // asked about has to reach the human without them asking.
      { deliverAs: "followUp", triggerTurn: true },
    );
    // Submitted, and said to be. Whether the conversation read it is what
    // \`collie_news\` settles, and that is a different fact.
    await collie(["chat", "news", "--sent"]);
  };

  // The directory, not the file. There is nothing to watch before the first thing
  // happens, and the journal is trimmed by writing a temporary file and renaming it over
  // the old one — which replaces it, and would leave a file watch attached to something
  // nobody writes to again.
  try {
    watch(NEWS_DIR, { persistent: false }, (_event, name) => {
      // The journal itself, never the \`news.jsonl.<pid>.tmp\` a trim renames over it:
      // one appended item must not be delivered twice.
      if (name === null || name === undefined || String(name) === NEWS_FILE) deliver();
    });
  } catch {
    // No directory yet, or no watch on this platform. The tool read still works.
  }

  // The turn the human typed, so chat's actions carry their words; every other turn carries none.
  const heard = (input) =>
    new Promise((resolve) => {
      const child = execFile(
        COMMAND[0],
        [...COMMAND.slice(1), "chat", "heard"],
        { env: { ...process.env, ...ENV } },
        () => resolve(),
      );
      child.stdin?.end(JSON.stringify(input));
    });
  const sessionOf = (ctx) => ctx?.sessionManager?.getSessionId?.();
  pi.on("input", async (event, ctx) => {
    await heard(
      event?.source === "interactive"
        ? { session_id: sessionOf(ctx), prompt: String(event.text ?? "") }
        : { session_id: sessionOf(ctx) },
    );
  });
  pi.on("agent_settled", async (_event, ctx) => {
    await heard({ session_id: sessionOf(ctx) });
  });

  for (const spec of TOOLS) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(_id, params) {
        const answered = await collie(["tools", "call", spec.name, "--input", JSON.stringify(params ?? {})]);
        // A refusal is something the model can act on; a thrown tool is a dead turn.
        const text = answered.failed
          ? \`Collie could not answer: \${String(answered.stderr ?? "").trim() || "no output"}\`
          : String(answered.stdout ?? "").trimEnd();
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }

  if (QUESTION !== null) {
    const { helper, ...spec } = QUESTION;
    pi.registerTool({
      ...spec,
      async execute(id, params, _signal, _onUpdate, ctx) {
        // The payload Claude's AskUserQuestion hook gets, so a question takes its one path to the Run.
        const payload = JSON.stringify({
          session_id: ctx?.sessionManager?.getSessionId?.(),
          hook_event_name: "PreToolUse",
          tool_name: "AskUserQuestion",
          tool_use_id: id,
          tool_input: params,
        });
        const printed = await new Promise((resolve) => {
          const child = execFile(helper[0], helper.slice(1), { encoding: "utf8" }, (_error, stdout) =>
            resolve(String(stdout ?? "")),
          );
          child.stdin?.end(payload);
        });
        let text = NO_HOST;
        try {
          text = JSON.parse(printed).hookSpecificOutput.permissionDecisionReason ?? NO_HOST;
        } catch {
          // Nothing printed: no live host took it.
        }
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }
}
`;
}

export function mcpConfig(command: ReadonlyArray<string>, env: Readonly<Record<string, string>>) {
  const [bin, ...rest] = command;
  return `${stringifyJson({ mcpServers: { collie: { command: bin ?? "collie", args: [...rest, "mcp"], env } } }, 2)}\n`;
}

const chatHook =
  (command: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  (...sub: ReadonlyArray<string>) =>
    Arr.join(
      [
        ...Arr.map(
          Rec.toEntries(env),
          ([key, value]) => `${key}=${Result.getOrThrow(CommandLine.quote(value))}`,
        ),
        Result.getOrThrow(CommandLine.join([...command, "chat", ...sub])),
      ],
      " ",
    );

// WARNING: a Task chat's turn posts the human's words to the Task and reads its context, as Desktop's does.
export function taskChatSettings(
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  task: string,
  extra?: JsonObject,
) {
  const run = chatHook(command, env);
  const turn = { type: "command", command: run("task-turn", "--task", task) };
  const heard = { type: "command", command: run("heard") };
  return `${stringifyJson(
    {
      ...extra,
      hooks: {
        UserPromptSubmit: [{ hooks: [turn, heard] }],
        Stop: [{ hooks: [heard] }],
      },
    },
    2,
  )}\n`;
}

export function claudeSettings(
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const run = chatHook(command, env);
  const heard = { type: "command", command: run("heard") };
  const hooks = {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: run("context") }, heard] }],
    // WARNING: a turn's words end with its Stop, so an unprompted turn carries none.
    Stop: [{ hooks: [heard] }],
  };
  return `${stringifyJson({ hooks }, 2)}\n`;
}

// WARNING: only UserPromptSubmit carries a prompt; other hooks' input has none.
export const HookInput = Schema.fromJsonString(
  Schema.Struct({ session_id: Schema.String, prompt: Schema.optionalKey(Schema.String) }),
);

const HeardSchema = Schema.Struct({ session: Schema.String, said: Schema.String });
const HeardJson = Schema.fromJsonString(HeardSchema);

export const HEARD_MAX = 2000;

const heardOf = (prompt: string) => {
  const said = redact(prompt);
  return said.length <= HEARD_MAX ? said : `${pipe(said, Str.slice(0, HEARD_MAX - 1))}…`;
};

const taskOfChat = (env: PluginEnv) => {
  const chat = env.raw.COLLIE_CHAT ?? "";
  return pipe(chat, Str.startsWith("task")) ? pipe(chat, Str.replace(/^task:?/, "")) : null;
};

// WARNING: each chat keeps its own turn, checked against its own live session.
const turnOf = Effect.fn("Chat.turnOf")(function* (env: PluginEnv) {
  const path = yield* Path.Path;
  const task = taskOfChat(env);
  if (task !== null) {
    return task === ""
      ? null
      : {
          file: path.join(env.stateDir, "task-chats", task, "heard.json"),
          session: Effect.map(readTaskChatSession(env.stateDir, task), (one) => one?.session),
        };
  }
  const key = yield* machineHerd(env).pipe(Effect.orElseSucceed(() => null));
  return key === null
    ? null
    : {
        file: path.join(yield* chatDir(env.stateDir, key), "heard.json"),
        session: Effect.map(readChat(yield* chatPath(env.stateDir, key)), (running) =>
          running === null ? undefined : running.sessions[running.harness],
        ),
      };
});

const notTyped = (prompt: string) =>
  typedByCollie(prompt) ||
  pipe(prompt, Str.includes(DELIVERY_TOKEN)) ||
  /^<(?:task-notification|agent-message)[\s>]/.test(prompt);

export const hear = Effect.fn("Chat.hear")(function* (env: PluginEnv, input: string) {
  const turn = yield* turnOf(env);
  const given = Schema.decodeOption(HookInput)(input);
  if (turn === null || given._tag === "None") {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const prompt = given.value.prompt;
  if (prompt === undefined || notTyped(prompt)) {
    const kept = Schema.decodeOption(HeardJson)(
      yield* fs.readFileString(turn.file).pipe(Effect.orElseSucceed(() => "")),
    );
    if (kept._tag === "Some" && kept.value.session === given.value.session_id) {
      yield* fs.remove(turn.file, { force: true });
    }
    return;
  }
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(turn.file), { recursive: true });
  const tmp = `${turn.file}.${process.pid}.tmp`;
  yield* fs.writeFileString(
    tmp,
    yield* Schema.encodeEffect(HeardJson)({
      session: given.value.session_id,
      said: heardOf(prompt),
    }).pipe(Effect.orDie),
  );
  yield* fs.rename(tmp, turn.file);
});

export const chatDoor = Effect.fn("Chat.door")(function* (env: PluginEnv) {
  const turn = yield* turnOf(env);
  if (turn === null) {
    const returned: Asker = { origin: "chat" };
    return returned;
  }
  const fs = yield* FileSystem.FileSystem;
  const heard = Schema.decodeOption(HeardJson)(
    yield* fs.readFileString(turn.file).pipe(Effect.orElseSucceed(() => "")),
  );
  const returned: Asker =
    heard._tag === "Some" && heard.value.session === (yield* turn.session)
      ? { origin: "chat", conversation: NATIVE, said: heard.value.said }
      : { origin: "chat", conversation: NATIVE };
  return returned;
});

export interface PiTool {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

export const writeLaunchFiles = Effect.fn("Chat.writeLaunchFiles")(function* (opts: {
  readonly dir: string;
  readonly pluginRoot: string;
  readonly userDir: string;
  readonly home: string;
  readonly self: ReadonlyArray<string>;
  readonly serverEnv: Readonly<Record<string, string>>;
  readonly tools: ReadonlyArray<PiTool>;
  readonly news: string;
  readonly mcpConfig: string;
  readonly atLaunch?: string;
  readonly settings?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(opts.dir, { recursive: true });
  const mcpConfig = path.join(opts.dir, "mcp.json");
  const extension = path.join(opts.dir, "collie.ts");
  const settings = path.join(opts.dir, "settings.json");
  const systemPrompt = path.join(opts.dir, "system-prompt.md");
  const agyMcp = path.join(opts.dir, "agy-mcp.sh");
  const chat = yield* fs
    .readFileString(path.join(opts.pluginRoot, "prompts", "collie-chat.md"))
    .pipe(
      Effect.map(Str.replaceAll("{{prompts}}", path.join(opts.pluginRoot, "prompts"))),
      Effect.orElseSucceed(() => ""),
    );
  const every = yield* everyAgentText({ ...opts, cwd: opts.dir });
  yield* fs.writeFileString(
    systemPrompt,
    `${Arr.join(
      Arr.map(
        Arr.filter(
          [Str.trim(chat), every, opts.atLaunch],
          (part) => part !== null && part !== undefined && part !== "",
        ),
        (part) => (part === null || part === undefined ? "" : globalThis.String(part)),
      ),
      "\n\n",
    )}\n`,
  );
  yield* fs.writeFileString(mcpConfig, opts.mcpConfig);
  yield* fs.writeFileString(settings, opts.settings ?? claudeSettings(opts.self, opts.serverEnv));
  yield* fs.writeFileString(
    extension,
    piExtension(
      opts.self,
      opts.tools,
      opts.serverEnv,
      path.dirname(opts.news),
      path.basename(opts.news),
    ),
  );
  yield* fs.writeFileString(agyMcp, agyMcpScript(opts.self, opts.serverEnv));
  yield* fs.chmod(agyMcp, 0o700);
  const returned: LaunchFiles = {
    systemPrompt,
    mcpConfig,
    extension,
    settings,
    agyMcp,
  };
  return returned;
});

const PLAN_IN_SPEC = `Keep this Task's plan in its Task spec, never only in this conversation: write the whole text with collie_do's \`task_edit_spec\` (its \`base_revision\` is the revision you last read), in this form, which Collie reads as the plan:

# <title>
## Objective
<what the work is for>
## Done when
<how anyone can tell it is done>
## Tickets
### 01 <ticket title>
**Repo:** <the repository it changes>
**Domain:** <frontend | design | backend | devops | performance | general — one primary domain per ticket; split cross-domain work with Blocked by>
**Blocked by:** <the tickets it waits on, where one does>
- [ ] <an acceptance criterion>`;

const BUILD_QUESTIONS =
  "A `[Collie Thread <thread> · turn <n>]` message, or its `· reminder`, is an agent's question from building this Task's work, not the human's words. Answer it with collie_reply on that thread, writing the answer out in full and adding its decision or spec_revision where your answer settles one, or hand it up with collie_escalate. A `reply`, `answered`, `timed_out` or `refused` one only says how a Thread went: do not reply to it.";

const piTools = () =>
  Arr.map(TOOLS, (tool) => ({
    name: tool.name,
    label: tool.title,
    description: tool.description,
    parameters: tool.input,
  }));

export const TaskChatSession = Schema.Struct({
  session: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  cwd: Schema.String,
  lastActiveAt: Schema.String,
});
export type TaskChatSession = typeof TaskChatSession.Type;

const TaskChatSessionJson = Schema.fromJsonString(TaskChatSession);
const decodeTaskChatSession = Schema.decodeUnknownOption(TaskChatSessionJson);
const encodeTaskChatSession = flow(Schema.encodeResult(TaskChatSessionJson), Result.getOrThrow);

const taskChatSessionPath = (path: Path.Path, stateDir: string, task: string) =>
  path.join(stateDir, "task-chats", task, "session.json");

export const readTaskChatSession = Effect.fn("Chat.readTaskChatSession")(function* (
  stateDir: string,
  task: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = taskChatSessionPath(path, stateDir, task);
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  if (text === "") {
    return null;
  }
  const decoded = decodeTaskChatSession(text);
  return Option.isSome(decoded) ? decoded.value : null;
});

export const writeTaskChatSession = Effect.fn("Chat.writeTaskChatSession")(function* (
  stateDir: string,
  task: string,
  record: TaskChatSession,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(stateDir, "task-chats", task);
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    taskChatSessionPath(path, stateDir, task),
    `${encodeTaskChatSession(record)}\n`,
  );
});

export const touchTaskChatSession = Effect.fn("Chat.touchTaskChatSession")(function* (
  stateDir: string,
  task: string,
  at: string,
) {
  const prior = yield* readTaskChatSession(stateDir, task);
  if (prior !== null) {
    yield* writeTaskChatSession(stateDir, task, { ...prior, lastActiveAt: at });
  }
});

export const taskChatTranscriptFile = Effect.fn("Chat.taskChatTranscriptFile")(function* (
  env: PluginEnv,
  task: string,
  record: TaskChatSession,
) {
  const path = yield* Path.Path;
  if (record.harness === "claude") {
    const dir = path.join(
      env.raw.CLAUDE_CONFIG_DIR ?? path.join(env.home, ".claude"),
      "projects",
      Str.replaceAll(/[^A-Za-z0-9]/g, "-")(record.cwd),
    );
    return { path: path.join(dir, `${record.session}.jsonl`), format: "claude" as const };
  }
  if (record.harness === "pi") {
    const fs = yield* FileSystem.FileSystem;
    const dir = path.join(
      env.raw.PI_CODING_AGENT_DIR ?? path.join(env.home, ".pi", "agent"),
      "sessions",
      `--${Str.replaceAll(/[/\\:]/g, "-")(Str.replace(/^\//, "")(record.cwd))}--`,
    );
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const exact = `${record.session}.jsonl`;
    const suffix = `_${record.session}.jsonl`;
    const matches = Arr.sort(
      Arr.filter(entries, (entry) => entry === exact || Str.endsWith(suffix)(entry)),
      Order.String,
    );
    const chosen = Arr.last(matches);
    return Option.isSome(chosen)
      ? { path: path.join(dir, chosen.value), format: "pi" as const }
      : null;
  }
  if (record.harness === "opencode") {
    return {
      path: path.join(env.stateDir, "task-chats", task, OPENCODE_USAGE),
      format: "opencode" as const,
    };
  }
  return null;
});

export const taskChatLaunch = Effect.fn("Chat.taskChatLaunch")(function* (opts: {
  readonly env: PluginEnv;
  readonly task: string;
  readonly context: string;
  readonly checkout: string | undefined;
  readonly resumeSession?: string;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const { env, task } = opts;
  const harness = yield* chatHarnessOf(env.userDir);
  if (harness === "antigravity") {
    yield* ensureAgyConfig(env.home).pipe(Effect.ignore);
  }
  const defaults = yield* loadDefaults(env.userDir).pipe(
    Effect.orElseSucceed(() => FALLBACK_DEFAULTS),
  );
  const cachePolicy = mergeCacheTtlPolicies(defaults.cacheTtl, yield* readCacheTtlConfig);
  const existingOcParsed =
    env.raw.OPENCODE_CONFIG_CONTENT === undefined
      ? null
      : parseJson(Schema.Unknown, env.raw.OPENCODE_CONFIG_CONTENT);
  const existingOcSettings: JsonObject = isJsonObject(existingOcParsed) ? existingOcParsed : {};
  const operatorClaude = harness === "claude" ? yield* readOperatorClaudeSettings(env) : {};
  const cacheLaunch = harnessCacheLaunch({
    harness,
    tier: resolveCacheTtlTier(cachePolicy, "task_chat", harness),
    operatorEnv: env.raw,
    profileEnv: {},
    ...(harness === "claude" && { claudeSettings: operatorClaude }),
    ...(harness === "opencode" && { opencodeSettings: existingOcSettings }),
  });
  const own = path.join(env.stateDir, "task-chats", task);
  const self = selfCommand();
  const serverEnv = {
    COLLIE_STATE_DIR: env.stateDir,
    COLLIE_USER_DIR: env.userDir,
    COLLIE_CHAT: `task:${task}`,
  };
  const standing =
    harness === "claude"
      ? undefined
      : standingDirectionContext(
          yield* standingDirectionOn(env.userDir).pipe(Effect.orElseSucceed(() => undefined)),
        );
  const files = yield* writeLaunchFiles({
    dir: own,
    pluginRoot: env.pluginRoot,
    userDir: env.userDir,
    home: env.home,
    self,
    serverEnv,
    tools: piTools(),
    news: path.join(own, "news.jsonl"),
    mcpConfig: mcpConfig(self, serverEnv),
    atLaunch: Arr.join(
      Arr.filter(
        [PLAN_IN_SPEC, BUILD_QUESTIONS, standing, opts.context],
        (part): part is string => part !== undefined && part !== "",
      ),
      "\n\n",
    ),
    settings: taskChatSettings(self, serverEnv, task, cacheLaunch.claudeSettings),
  });
  const systemPromptText = yield* fs
    .readFileString(files.systemPrompt)
    .pipe(Effect.orElseSucceed(() => ""));
  const adapter = HARNESSES[harness];
  const bypassForbidden =
    adapter?.bypassForbidden !== undefined ? yield* adapter.bypassForbidden(env) : false;
  let agySettings: string | undefined;
  if (harness === "antigravity" && bypassForbidden) {
    agySettings = path.join(own, "agy-settings.json");
    yield* fs.writeFileString(agySettings, stringifyJson(yield* agyAutoSettings(env.home), 2));
  }
  const resumeId =
    opts.resumeSession !== undefined && opts.resumeSession !== "" ? opts.resumeSession : null;
  const resuming = resumeId !== null;
  const session = resumeId !== null ? resumeId : yield* (yield* SecureRandom.SecureRandom).uuidV4();
  let opencodeConfig = env.raw.OPENCODE_CONFIG_CONTENT;
  if (harness === "opencode") {
    const withCache = cacheLaunch.opencodeSettings ?? existingOcSettings;
    const pluginDir = path.join(own, "collie-plugin");
    yield* fs.makeDirectory(pluginDir, { recursive: true });
    yield* fs.writeFileString(path.join(pluginDir, "package.json"), OPENCODE_PLUGIN_PACKAGE);
    yield* fs.writeFileString(
      path.join(pluginDir, "index.js"),
      opencodeUsage(path.join(own, OPENCODE_USAGE), null),
    );
    const plugins = isJsonArray(withCache.plugins)
      ? withCache.plugins
      : isJsonArray(withCache.plugin)
        ? withCache.plugin
        : [];
    opencodeConfig = stringifyJson({ ...withCache, plugins: [...plugins, pluginDir] });
  }
  return {
    harness,
    binary: harnessBinary(harness),
    model: harness === "claude" ? CLAUDE_CHAT_MODEL : DEFAULT_MODEL,
    cwd: opts.checkout ?? own,
    serverEnv: {
      ...chatLaunchEnv(harness, self, serverEnv, files, opencodeConfig),
      ...cacheLaunch.env,
    },
    session,
    resumed: resuming,
    args: chatArgs(harness, session, files, null, {
      self,
      serverEnv,
      systemPromptText,
      claudeManagedDir: env.claudeManagedDir,
      bypassForbidden,
      ...(resuming && { resume: true }),
      ...(agySettings !== undefined && { agySettings }),
    }),
  };
});

export type Started =
  | { readonly kind: "launched"; readonly record: ChatRecord }
  | { readonly kind: "unavailable"; readonly harness: ChatHarness; readonly why: string };

// WARNING: always a new conversation: a resumed one carries its history and model into every turn; never open the other harness instead.
export const startChat = Effect.fn("Chat.start")(function* (
  herdr: Herdr,
  env: PluginEnv,
  key: string,
  log: (line: string) => Effect.Effect<void, never, never>,
  // WARNING: a probe running from source passes its own entrypoint, since selfCommand would name the probe.
  self: ReadonlyArray<string> = selfCommand(),
  help: typeof installedHelp = installedHelp,
) {
  const harness = yield* chatHarnessOf(env.userDir);
  const unavailable = whyUnavailable(
    harness,
    Bun.which(harnessBinary(harness), { PATH: Bun.env.PATH ?? "" }),
  );
  if (unavailable !== null) {
    yield* log(`chat: ${unavailable}`);
    const returned: Started = { kind: "unavailable", harness, why: unavailable };
    return returned;
  }

  const adapter = HARNESSES[harness];
  const window =
    adapter === undefined
      ? { passed: null, leftOff: null }
      : yield* autoCompactWindowFor(
          adapter,
          autoCompactWindowAsWritten(
            (yield* readConfig(env.userDir).pipe(
              Effect.orElseSucceed(() => {
                const none: YamlMap = {};
                return none;
              }),
            )).claude_auto_compact_window,
          ),
          help,
        );
  if ("refused" in window) {
    const why = `${window.refused} in ${env.userDir}/config.json`;
    yield* log(`chat: ${why}`);
    const returned: Started = { kind: "unavailable", harness, why };
    return returned;
  }
  if (window.leftOff !== null) {
    yield* log(`chat: started without an auto-compact window: ${window.leftOff}`);
  }

  if (harness === "antigravity") {
    yield* ensureAgyConfig(env.home).pipe(Effect.ignore);
  }

  const cwd = yield* herdDir(env.stateDir, key);
  // WARNING: one object for both adapters; different answers mean two conversations about different Herds. Empty values read as unset.
  const serverEnv = {
    COLLIE_STATE_DIR: env.stateDir,
    COLLIE_USER_DIR: env.userDir,
    COLLIE_CWD: cwd,
    COLLIE_CHAT: "home",
  };

  const files = yield* writeLaunchFiles({
    dir: yield* chatDir(env.stateDir, key),
    pluginRoot: env.pluginRoot,
    userDir: env.userDir,
    home: env.home,
    self,
    serverEnv,
    tools: piTools(),
    news: yield* newsPath(env.stateDir, key),
    mcpConfig: mcpConfig(self, serverEnv),
    atLaunch:
      harness === "claude"
        ? undefined
        : standingDirectionContext(
            yield* standingDirectionOn(env.userDir).pipe(Effect.orElseSucceed(() => undefined)),
          ),
  });
  const fs = yield* FileSystem.FileSystem;
  const systemPromptText = yield* fs
    .readFileString(files.systemPrompt)
    .pipe(Effect.orElseSucceed(() => ""));

  const bypassForbidden =
    adapter?.bypassForbidden !== undefined ? yield* adapter.bypassForbidden(env) : false;
  let agySettings: string | undefined;
  if (harness === "antigravity" && bypassForbidden) {
    const path = yield* Path.Path;
    const settingsFile = path.join(yield* chatDir(env.stateDir, key), "agy-settings.json");
    yield* fs.writeFileString(settingsFile, stringifyJson(yield* agyAutoSettings(env.home), 2));
    agySettings = settingsFile;
  }

  const sessionId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const failed = yield* herdr
    .agentLaunch({
      name: CHAT_TERMINAL,
      argv: [
        harnessBinary(harness),
        ...chatArgs(harness, sessionId, files, window.passed, {
          self,
          serverEnv,
          systemPromptText,
          claudeManagedDir: env.claudeManagedDir,
          bypassForbidden,
          ...(agySettings !== undefined && { agySettings }),
        }),
      ],
      cwd,
      env: chatLaunchEnv(harness, self, serverEnv, files, env.raw.OPENCODE_CONFIG_CONTENT),
      labels: {},
    })
    .pipe(
      Effect.as(null),
      Effect.catch((cause) => Effect.succeed(reason(cause))),
    );
  if (failed !== null) {
    const why = `core would not start ${harness} as ${CHAT_TERMINAL}: ${failed}`;
    yield* log(`chat: ${why}`);
    const returned: Started = { kind: "unavailable", harness, why };
    return returned;
  }
  const record = yield* startedNow({ harness, agent: CHAT_TERMINAL, sessionId });
  yield* writeChat(yield* chatPath(env.stateDir, key), record);
  yield* log(`chat: started ${harness}; a new conversation`);
  const returned: Started = { kind: "launched", record };
  return returned;
});
