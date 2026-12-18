import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { Effect, FileSystem, Option, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PluginEnv } from "./env";
import { isJsonObject, isString } from "./schema";
import type { JsonObject } from "./schema";
import { autoCompactWindowOf, PERMISSION_MODES } from "./settings";
import type { AutoCompactWindow } from "./settings";
import { agyForbidsBypass } from "./antigravity";
import { agyTrust, claudeTrust } from "./trust";
import type { Trust } from "./trust";
import { DEFAULT_MODEL, HARNESS_MODELS } from "./harness-choice";
import type { HarnessModels } from "./harness-choice";
import type { YamlValue } from "./yaml";
import { stringifyJson } from "./json";
import { codexCodeModeArgs } from "./codex";
import { CLAUDE_CODE_MODE_ENV, piCodeModeArgs } from "./code-mode";

export {
  DEFAULT_MODEL,
  harnessNames,
  knownModel,
  modelHint,
  preferencesIn,
  preferencesFromOptions,
  ceilingIn,
  foldPreferences,
  resolveChoice,
  foldCeiling,
  chainEntry,
  said,
  resolveWithRoom,
  pinned,
  type Preferences,
  type AgentChoice,
  type Room,
  type Chosen,
} from "./harness-choice";

export type PermissionMode = (typeof PERMISSION_MODES)[number];

const PERMISSION_MODE_SET: ReadonlySet<string> = new Set(PERMISSION_MODES);

export function isPermissionMode(value: string | undefined): value is PermissionMode {
  return value !== undefined && PERMISSION_MODE_SET.has(value);
}

// WARNING: Kept as written even when not a string: a dropped `permissions: false` would fall back to auto and approve its own calls.
export function permissionsAsWritten(value: YamlValue | undefined) {
  if (value === undefined) {
    return undefined;
  }
  return isString(value) ? value : stringifyJson(value);
}

const ManagedSettingsJson = Schema.fromJsonString(
  Schema.Struct({
    permissions: Schema.optional(
      Schema.Struct({ disableBypassPermissionsMode: Schema.optional(Schema.String) }),
    ),
  }),
);

// WARNING: Organisation managed settings forbid bypass, and no flag overrides them.
export const claudeForbidsBypass = Effect.fn("Harness.claudeForbidsBypass")(function* (
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dropIns = yield* fs
    .readDirectory(`${dir}/managed-settings.d`)
    .pipe(Effect.orElseSucceed(() => []));
  const files = [
    `${dir}/managed-settings.json`,
    ...Arr.map(
      Arr.filter(dropIns, (name) => pipe_(name, Str.endsWith(".json"))),
      (name) => `${dir}/managed-settings.d/${name}`,
    ),
  ];
  const decodeManagedSettings = Schema.decodeOption(ManagedSettingsJson);
  for (const file of files) {
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const settings = decodeManagedSettings(text);
    if (
      Option.isSome(settings) &&
      settings.value.permissions?.disableBypassPermissionsMode === "disable"
    ) {
      return true;
    }
  }
  return false;
});

export interface McpLaunch {
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly config: string;
  readonly extension: string;
  readonly settings?: JsonObject;
  readonly effort?: string | null;
  readonly model?: string | undefined;
}

export interface HarnessAdapter extends HarnessModels {
  id: string;
  kind: string;
  modelArgs(model: string): Array<string>;
  // WARNING: Takes a path, not the text: herdr rejects agent arguments it cannot encode for the shell.
  personaArgs?(personaFile: string): Array<string>;
  dirArgs?(dir: string): Array<string>;
  effortArgs?(effort: string): Array<string>;
  permissionArgs?: {
    readonly auto?: ReadonlyArray<string>;
    readonly bypass?: ReadonlyArray<string>;
  };
  bypassForbidden?(env: PluginEnv): Effect.Effect<boolean, never, FileSystem.FileSystem>;
  autoCompactFlag?: string;
  autoCompactPlugin?: boolean;
  // WARNING: an agent_profile env value overrides these.
  env?: Readonly<Record<string, string>>;
  codeModeArgs?(env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string>;
  trust?(home: string, backupDir: string): Trust;
  mcpTools?: boolean;
  mcp(launch: McpLaunch): {
    readonly args: Array<string>;
    readonly env: Readonly<Record<string, string>>;
  };
  // WARNING: Only for starting a skill: nothing expands a slash command in a prompt, so mention one with skillMention.
  skillCommand(name: string): string;
  stuckHint?: string;
}

export interface Harnesses {
  readonly [name: string]: HarnessAdapter;
}

export const HARNESSES: Harnesses = {
  claude: {
    id: "claude",
    kind: "claude",
    mcp: ({ config }) => ({ args: ["--mcp-config", config], env: {} }),
    skillCommand: (name) => `/${name}`,
    stuckHint:
      "check your background shells with `/bashes`, read or kill any that will not finish (`BashOutput`, `KillShell`), and continue from there.",
    modelArgs: (model) => ["--model", model],
    personaArgs: (file) => ["--append-system-prompt-file", file],
    dirArgs: (dir) => ["--add-dir", dir],
    effortArgs: (effort) => ["--effort", effort],
    permissionArgs: {
      auto: ["--permission-mode", "auto"],
      bypass: ["--permission-mode", "bypassPermissions"],
    },
    bypassForbidden: (env) => claudeForbidsBypass(env.claudeManagedDir),
    autoCompactFlag: "--autocompact",
    env: CLAUDE_CODE_MODE_ENV,
    trust: claudeTrust,
    ...HARNESS_MODELS.claude!,
  },
  codex: {
    id: "codex",
    kind: "codex",
    mcp: ({ command, env, effort }) => ({
      args: [
        ...(effort == null ? [] : ["-c", `model_reasoning_effort=${stringifyJson(effort)}`]),
        "-c",
        `mcp_servers.collie.command=${stringifyJson(command[0])}`,
        "-c",
        `mcp_servers.collie.args=${stringifyJson([...command.slice(1), "mcp"])}`,
        "-c",
        'mcp_servers.collie.default_tools_approval_mode="approve"',
        ...Arr.flatMap(Rec.toEntries(env), ([key, value]) => [
          "-c",
          `mcp_servers.collie.env.${key}=${stringifyJson(value)}`,
        ]),
      ],
      env: {},
    }),
    skillCommand: (name) => `the ${stringifyJson(name)} skill`,
    modelArgs: (model) => ["-m", model],
    codeModeArgs: codexCodeModeArgs,
    permissionArgs: {
      auto: ["--approve-for-me"],
      bypass: ["--dangerously-bypass-approvals-and-sandbox"],
    },
    ...HARNESS_MODELS.codex!,
  },
  pi: {
    id: "pi",
    kind: "pi",
    mcp: ({ extension }) => ({ args: ["-e", extension], env: {} }),
    skillCommand: (name) => `/skill:${name}`,
    modelArgs: (model) => ["--model", model],
    codeModeArgs: piCodeModeArgs,
    // WARNING: pi reads a path here as file contents, so the persona file is passed directly.
    personaArgs: (file) => ["--append-system-prompt", file],
    effortArgs: (effort) => ["--thinking", effort],
    // WARNING: No permissionArgs: pi has no tool-approval prompt, and its --approve only trusts project-local files.
    ...HARNESS_MODELS.pi!,
  },
  opencode: {
    id: "opencode",
    kind: "opencode",
    mcp: ({ command, env, settings = {}, model }) => {
      const prior = settings.mcp;
      const priorObj: JsonObject = isJsonObject(prior) ? prior : {};
      const priorServers: JsonObject = isJsonObject(priorObj.servers) ? priorObj.servers : priorObj;
      const selectedModel =
        model !== undefined && model !== "" && model !== DEFAULT_MODEL ? model : undefined;
      const mcpConfig = {
        servers: {
          ...priorServers,
          collie: {
            type: "local",
            command: [...command, "mcp"],
            environment: env,
            disabled: false,
          },
        },
      };
      const content: JsonObject =
        selectedModel === undefined
          ? { ...settings, mcp: mcpConfig }
          : { ...settings, model: selectedModel, mcp: mcpConfig };
      return {
        args: [],
        env: {
          OPENCODE_CONFIG_CONTENT: stringifyJson(content),
        },
      };
    },
    skillCommand: (name) => `the ${stringifyJson(name)} skill`,
    // WARNING: OpenCode v2 removed the root --model flag; the selected model is passed via OPENCODE_CONFIG_CONTENT.
    modelArgs: () => [],
    // WARNING: No auto mode: opencode's --auto approves every call rather than reviewing it.
    permissionArgs: { bypass: ["--auto"] },
    autoCompactPlugin: true,
    ...HARNESS_MODELS.opencode!,
  },
  antigravity: {
    id: "antigravity",
    kind: "agy",
    // WARNING: agy --settings rejects mcpServers; per-agent MCP is env-gated via ~/.gemini/config/mcp_config.json.
    mcp: ({ extension }) => ({ args: [], env: { COLLIE_AGY_MCP: extension } }),
    skillCommand: (name) => `/${name}`,
    modelArgs: (model) => ["--model", model],
    dirArgs: (dir) => ["--add-dir", dir],
    effortArgs: (effort) => ["--effort", effort],
    permissionArgs: {
      auto: ["--mode", "auto"],
      bypass: ["--dangerously-skip-permissions"],
    },
    bypassForbidden: (env) => agyForbidsBypass(env.home),
    trust: agyTrust,
    ...HARNESS_MODELS.antigravity!,
  },
};

export const harnessBinary = (harness: string) => HARNESSES[harness]?.kind ?? harness;

export const supportsMcpTools = (harness: string) => {
  const adapter = HARNESSES[harness];
  return adapter !== undefined && adapter.mcpTools !== false;
};

export const OPENCODE_PLUGIN_PACKAGE = stringifyJson({
  name: "collie-opencode-plugin",
  type: "module",
  main: "index.js",
  exports: { ".": "./index.js", "./tui": "./tui.js" },
});

export const opencodeReporter = (files: {
  sessionFile: string;
  tty: string;
  session?: string;
  reportIdle?: boolean;
}) => `import { linkSync, unlinkSync, writeFileSync } from "node:fs";

const tty = ${stringifyJson(files.tty)};
const sessionFile = ${stringifyJson(files.sessionFile)};
let own = null;

const report = (state) => {
  try {
    writeFileSync(tty, \`\\x1b]7501;state=\${state}:app=opencode\\x1b\\\\\`, { flag: "a" });
  } catch {}
};

const keep = (id) => {
  own = id;
  const written = \`\${sessionFile}.\${process.pid}\`;
  try {
    writeFileSync(written, own);
    linkSync(written, sessionFile);
  } catch {}
  try {
    unlinkSync(written);
  } catch {}
};

// A subagent's session has a parent, and is not the agent's.
const record = (id, parentID) => {
  if (own === null && id && !parentID) keep(id);
};

const resumed = ${stringifyJson(files.session ?? null)};
const reportIdle = ${stringifyJson(files.reportIdle ?? true)};

export const handleEvent = (event) => {
  if (!event) return;
  const data = event.data ?? {};
  switch (event.type) {
    case "session.created":
      record(data.sessionID, data.parentID);
      break;
    case "session.execution.started":
      if (data.sessionID === own) report("working");
      break;
    case "session.execution.succeeded":
    case "session.execution.interrupted":
      if (data.sessionID === own) report("idle");
      break;
    case "session.execution.failed":
      if (data.sessionID === own) report("error");
      break;
    case "permission.asked":
      report("blocked:kind=permission");
      break;
    case "form.created":
      report("blocked:kind=question");
      break;
    case "permission.replied":
    case "form.replied":
    case "form.cancelled":
      report("working");
      break;
  }
};

export default {
  id: "collie.status",
  setup(api) {
    // A resumed session says nothing of itself until it is prompted.
    if (resumed !== null) {
      keep(resumed);
      if (reportIdle) report("idle");
    }
    const unsubscribe = api?.data?.listen?.(({ details }) => handleEvent(details));
    return () => {
      if (typeof unsubscribe === "function") unsubscribe();
    };
  },
};
`;

export const opencodeUsage = (
  file: string,
  autoCompactWindow: AutoCompactWindow | null = null,
) => `import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const file = ${stringifyJson(file)};
const autoCompactWindow = ${stringifyJson(autoCompactWindow === "auto" ? null : autoCompactWindow)};
try {
  mkdirSync(dirname(file), { recursive: true });
} catch {}
const parents = new Map();
const steps = new Map();
const write = (line) => {
  try {
    appendFileSync(file, JSON.stringify(line) + "\\n");
  } catch {}
};

export const handleEvent = (event) => {
  if (!event) return;
  const data = event.data ?? {};
  switch (event.type) {
    case "session.created":
      if (data.sessionID && data.parentID) parents.set(data.sessionID, data.parentID);
      break;
    case "session.step.started":
      if (data.assistantMessageID) {
        steps.set(data.assistantMessageID, {
          modelID: data.model?.id ?? null,
          created: data.started ?? event.created ?? Date.now(),
        });
      }
      break;
    case "session.step.ended": {
      const step = steps.get(data.assistantMessageID);
      steps.delete(data.assistantMessageID);
      write({
        type: "message",
        parent: parents.get(data.sessionID) ?? null,
        info: {
          id: data.assistantMessageID,
          sessionID: data.sessionID,
          role: "assistant",
          modelID: step?.modelID ?? null,
          time: { created: step?.created ?? event.created ?? Date.now() },
          tokens: data.tokens ?? null,
        },
      });
      break;
    }
    case "session.compaction.ended":
      write({
        type: "message",
        parent: parents.get(data.sessionID) ?? null,
        info: {
          id: event.id ?? \`compaction-\${event.created ?? Date.now()}\`,
          sessionID: data.sessionID,
          role: "assistant",
          mode: "compaction",
          summary: true,
          modelID: data.model?.id ?? null,
          time: { created: event.created ?? Date.now() },
          tokens: data.tokens ?? null,
        },
      });
      break;
    case "session.tool.success": {
      const content = Array.isArray(data.content) ? data.content : [];
      let chars = 0;
      for (const item of content) {
        if (typeof item?.text === "string") chars += item.text.length;
      }
      write({
        type: "part",
        parent: parents.get(data.sessionID) ?? null,
        role: "assistant",
        chars,
        part: {
          id: data.id,
          sessionID: data.sessionID,
          messageID: data.assistantMessageID,
          type: "tool",
          callID: data.id,
        },
      });
      break;
    }
  }
};

export default {
  id: "collie.usage",
  async setup(api) {
    let active = true;
    const stream = api?.event?.subscribe?.();
    if (stream && typeof stream[Symbol.asyncIterator] === "function") {
      (async () => {
        try {
          for await (const event of stream) {
            if (!active) break;
            handleEvent(event);
          }
        } catch {}
      })();
    }
    if (
      typeof autoCompactWindow === "number" &&
      autoCompactWindow > 0 &&
      typeof api?.model?.transform === "function"
    ) {
      try {
        await api.model.transform((registry) => {
          for (const model of registry.list()) {
            if (!model?.limit) continue;
            const context = model.limit.context;
            const input = model.limit.input;
            if (
              (typeof context === "number" && context > autoCompactWindow) ||
              (typeof input === "number" && input > autoCompactWindow)
            ) {
              registry.update(model.providerID, model.id, (next) => {
                next.limit = {
                  ...next.limit,
                  ...(typeof context === "number" && context > autoCompactWindow
                    ? { context: autoCompactWindow }
                    : {}),
                  ...(typeof input === "number" && input > autoCompactWindow
                    ? { input: autoCompactWindow }
                    : {}),
                };
              });
            }
          }
        });
        if (typeof api.model.reload === "function") {
          await api.model.reload();
        }
      } catch {}
    }
    return () => {
      active = false;
    };
  },
};
`;

export function startArgs(
  harness: HarnessAdapter,
  model: string,
  personaFile: string,
  effort?: string,
  permissions: PermissionMode = "auto",
  autoCompactWindow?: AutoCompactWindow,
) {
  const selectedModel = model === DEFAULT_MODEL ? harness.defaultModel : model;
  return [
    ...(selectedModel ? harness.modelArgs(selectedModel) : []),
    ...(effort ? (harness.effortArgs?.(effort) ?? []) : []),
    ...(harness.personaArgs?.(personaFile) ?? []),
    ...(permissions === "harness" ? [] : (harness.permissionArgs?.[permissions] ?? [])),
    ...(harness.autoCompactFlag && autoCompactWindow !== undefined
      ? [harness.autoCompactFlag, String(autoCompactWindow)]
      : []),
  ];
}

// WARNING: Cached per process: the binary does not change under a running host.
const helps = new Map<string, string>();

// WARNING: Empty, and not cached, where the harness cannot be run.
export const installedHelp = Effect.fn("Harness.installedHelp")(function* (kind: string) {
  const known = helps.get(kind);
  if (known !== undefined) {
    return known;
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const help = yield* spawner
    .string(ChildProcess.make(kind, ["--help"], { extendEnv: true }))
    .pipe(Effect.orElseSucceed(() => ""));
  if (help !== "") {
    helps.set(kind, help);
  }
  return help;
});

export const autoCompactWindowFor = Effect.fn("Harness.autoCompactWindowFor")(function* (
  harness: HarnessAdapter,
  written: number | string,
  help: typeof installedHelp,
) {
  const flag = harness.autoCompactFlag;
  if (flag === undefined && harness.autoCompactPlugin !== true) {
    return { passed: null, leftOff: null };
  }
  const window = autoCompactWindowOf(String(written));
  if ("refused" in window) {
    return window;
  }
  if (flag === undefined) {
    return { passed: window.window, leftOff: null };
  }
  return new RegExp(`${flag}(?![\\w-])`).test(yield* help(harness.kind))
    ? { passed: window.window, leftOff: null }
    : { passed: null, leftOff: `${harness.kind} --help does not list ${flag}` };
});

export function personaPrefix(harness: HarnessAdapter, persona: string) {
  return harness.personaArgs ? "" : persona;
}

export interface StartSession {
  readonly id: string;
  readonly resumed: boolean;
}

export interface SessionArgs {
  readonly lead: ReadonlyArray<string>;
  readonly tail: ReadonlyArray<string>;
}

export const sessionArgs = (harness: string, session: StartSession) => {
  const { id } = session;
  if (!session.resumed) {
    return { lead: [], tail: ["--session-id", id] };
  }
  switch (harness) {
    case "codex":
      return { lead: ["resume", id], tail: [] };
    case "claude":
      return { lead: [], tail: ["--resume", id] };
    case "opencode":
      return { lead: [], tail: ["--session", id] };
    case "antigravity":
      return { lead: [], tail: ["--resume", id] };
    default:
      return { lead: [], tail: ["--session-id", id] };
  }
};
