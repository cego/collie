import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem, Path, Schema, Semaphore } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { CommandLine } from "effect/process";
import type { ManagerOpened, ProjectView } from "./board-model";
import { agyAutoSettings, agyHookScript, agyMcpScript, ensureAgyConfig } from "./antigravity";
import { mcpConfig, piExtension } from "./chat";
import {
  harnessCacheLaunch,
  mergeCacheTtlPolicies,
  parseCacheTtl,
  readCacheTtlConfig,
  resolveCacheTtlTier,
} from "./cache-ttl-model";
import { readOperatorClaudeSettings } from "./cache-ttl";
import { configValue, loadDefaults, readConfig } from "./config";
import type { PluginEnv } from "./env";
import type { YamlMap, YamlValue } from "./yaml";
import { selfCommand } from "./env";
import { DEFAULT_MODEL } from "./harness-choice";
import {
  autoCompactWindowFor,
  HARNESSES,
  installedHelp,
  isPermissionMode,
  OPENCODE_PLUGIN_PACKAGE,
  opencodeReporter,
  opencodeUsage,
  permissionsAsWritten,
  startArgs,
} from "./harness";
import { OPENCODE_USAGE, servedEndpoint } from "./compactors";
import { ALLOW_ALL_PERMISSIONS, createSession } from "./opencode";
import { processOf, startedOf, terminate } from "./processes";
import { stringifyJson } from "./json";
import { Herdr, MANAGER_LABEL } from "./herdr";
import type { ManagerTerminal } from "./herdr";
import {
  envFileProblems,
  envValues,
  mergeClaudeSettings,
  parseProfile,
  roleProfile,
} from "./profile";
import { hostInstallation } from "./project";
import type { ProjectRecord } from "./project";
import type { Asker } from "./proposals";
import { isString } from "./schema";
import type { JsonObject } from "./schema";
import {
  AUTO_COMPACT_LEAST,
  AUTO_COMPACT_MOST,
  COMPACT_AT_TOKENS,
  MANAGER_AGENT,
  MANAGER_EFFORT,
} from "./settings";
import { TOOLS } from "./tools";
import shipped from "../prompts/manager.md" with { type: "text" };

const OperatorsSettings = Schema.fromJsonString(Schema.JsonObject);
const ManagerServerJson = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Finite,
    command: Schema.String,
    started: Schema.NullOr(Schema.String),
    endpoint: Schema.String,
  }),
);
const MANAGER_SERVER_FILE = "server.json";
const OPENCODE_SERVER = "opencode serve";
const OPENCODE_SERVER_MATCH = "serve --hostname 127.0.0.1";
const OPENCODE_LISTENING = /http:\/\/127\.0\.0\.1:(\d+)/;
const OPENCODE_START_MS = 30_000;

const stopManagerServer = Effect.fn("Manager.stopServer")(function* (own: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(own, MANAGER_SERVER_FILE);
  if (!(yield* fs.exists(file))) {
    return;
  }
  const parsed = yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ManagerServerJson)),
    Effect.orElseSucceed(() => null),
  );
  if (parsed !== null) {
    const running = yield* processOf(parsed.pid);
    if (
      running !== null &&
      pipe(running.command, Str.includes(parsed.command)) &&
      (parsed.started === null || running.started === parsed.started)
    ) {
      yield* terminate(parsed.pid);
    }
  }
  yield* fs.remove(file, { force: true }).pipe(Effect.ignore);
});
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isEntries = Schema.is(Schema.Array(Schema.String));

export const managerTerminal = (project: string) => `collie-manager-${project}`;

// WARNING: who it is comes from its launch, as a Run agent's does; it only narrows what the caller may do.
export const managerDoor = Effect.fn("Manager.door")(function* (env: PluginEnv) {
  const id = env.raw.COLLIE_MANAGER ?? "";
  const installation = id === "" ? null : yield* hostInstallation(env.stateDir);
  const returned: Asker | null =
    installation === null ? null : { origin: "agent", project: { installation, id } };
  return returned;
});

const textOf = (value: YamlValue | undefined) =>
  isString(value) && Str.trim(value) !== "" ? value : undefined;

export const managerAgent = Effect.fn("Manager.agent")(function* (
  env: PluginEnv,
  project: ProjectRecord,
) {
  const raw = yield* readConfig(env.userDir).pipe(
    Effect.orElseSucceed(() => {
      const none: YamlMap = {};
      return none;
    }),
  );
  const agent =
    project.manager?.agent ?? textOf(configValue(raw, "manager.agent")) ?? MANAGER_AGENT;
  const effort =
    project.manager?.effort ?? textOf(configValue(raw, "manager.effort")) ?? MANAGER_EFFORT;
  const listed = project.manager?.fallbacks ?? configValue(raw, "manager.fallbacks");
  const fallbacks = isEntries(listed) ? listed : [];
  const [harness, ...rest] = Str.split(agent, "/");
  const model = rest.length === 0 ? DEFAULT_MODEL : Arr.join(rest, "/");
  return { harness, model, effort, fallbacks, raw };
});

type Face = NonNullable<ProjectView["manager"]>;

export const managerFace = (
  running: ManagerTerminal | undefined,
  project: Pick<ProjectRecord, "manager" | "wake">,
  told:
    | (Pick<Face, "woke" | "lastTurnEnded" | "held" | "rotated"> & {
        readonly fallback?: Face["fallback"] | undefined;
      })
    | undefined,
  raised: boolean,
) => {
  if (running === undefined) {
    return undefined;
  }
  const woke = told?.woke;
  const ended = told?.lastTurnEnded;
  const fallback = told?.fallback;
  const rotated = told?.rotated;
  const face: Face = {
    terminal: running.terminal,
    harness: running.harness,
    model: running.model,
    effort: running.effort,
    state:
      running.status === "working"
        ? woke !== undefined && (ended === undefined || woke.at > ended)
          ? "woken"
          : "working"
        : running.status === "blocked" || raised
          ? "waiting"
          : "asleep",
    overridden: project.manager !== undefined,
    ...(project.manager !== undefined && { agentOverride: project.manager }),
    held: told?.held ?? 0,
    paused: project.wake?.paused === true,
    ...(woke !== undefined && { woke }),
    ...(ended !== undefined && { lastTurnEnded: ended }),
    ...(fallback !== undefined && { fallback }),
    ...(rotated !== undefined && { rotated }),
  };
  return face;
};

const answer = (running: Pick<ManagerTerminal, "terminal" | "harness" | "model" | "effort">) => {
  const returned: ManagerOpened = {
    terminal: running.terminal,
    harness: running.harness,
    model: running.model,
    effort: running.effort,
    attach: `hc attach ${running.terminal}`,
  };
  return returned;
};

const opening = Semaphore.makeUnsafe(1);

// WARNING: at most one Manager per Project: core's roster is asked under the lock before a launch.
export const openManager = (
  env: PluginEnv,
  project: ProjectRecord,
  chosen?: { readonly harness: string; readonly model: string; readonly effort: string },
) =>
  opening.withPermits(1)(
    Effect.gen(function* () {
      const herdr = new Herdr(env);
      const live = yield* herdr.manager(project.id);
      if (live !== undefined) {
        return answer(live);
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agent = yield* managerAgent(env, project);
      const { harness, model, effort } = chosen ?? agent;
      const raw = agent.raw;
      const adapter = HARNESSES[harness];
      if (adapter === undefined) {
        return yield* Effect.fail(`no harness ${harness} carries a Project Manager`);
      }
      const model_ = model === DEFAULT_MODEL ? (adapter.defaultModel ?? DEFAULT_MODEL) : model;
      const cwd = path.join(env.stateDir, "projects", project.id);
      const own = path.join(cwd, "manager");
      yield* fs.makeDirectory(own, { recursive: true });
      const prompt = path.join(own, "system-prompt.md");
      yield* fs.writeFileString(
        prompt,
        Str.replaceAll(
          "{{project}}",
          project.id,
        )(Str.replaceAll("{{name}}", project.name)(shipped)),
      );
      const self = selfCommand();
      const serverEnv = {
        COLLIE_ROOT: env.pluginRoot,
        COLLIE_STATE_DIR: env.stateDir,
        COLLIE_USER_DIR: env.userDir,
        COLLIE_MANAGER: project.id,
      };
      const config = path.join(own, "mcp.json");
      const extension =
        adapter.id === "antigravity" ? path.join(own, "agy-mcp.sh") : path.join(own, "collie.ts");
      yield* fs.writeFileString(config, mcpConfig(self, serverEnv));
      const agyEnv: Record<string, string> = {};
      if (adapter.id === "antigravity") {
        yield* ensureAgyConfig(env.home).pipe(Effect.ignore);
        yield* fs.writeFileString(extension, agyMcpScript(self, serverEnv));
        yield* fs.chmod(extension, 0o700);
        const hookFile = path.join(own, "agy-hook.sh");
        yield* fs.writeFileString(
          hookFile,
          agyHookScript(self, "", path.join(own, "session"), "/dev/tty"),
        );
        yield* fs.chmod(hookFile, 0o700);
        agyEnv.COLLIE_AGY_HOOK = hookFile;
      }
      if (adapter.id === "pi") {
        yield* fs.writeFileString(
          extension,
          piExtension(
            self,
            Arr.map(TOOLS, (tool) => ({
              name: tool.name,
              label: tool.title,
              description: tool.description,
              parameters: tool.input,
            })),
            serverEnv,
            "",
            "",
          ),
        );
      }
      const profiled = parseProfile(isString(raw.agent_profile) ? raw.agent_profile : "");
      if ("refused" in profiled) {
        return yield* Effect.fail(`${profiled.refused} in ${env.userDir}/config.json`);
      }
      const profile = roleProfile(profiled.profile, "manager");
      const unreadable = yield* envFileProblems(profile.env ?? {}, env.home);
      if (unreadable.length > 0) {
        return yield* Effect.fail(
          `agent_profile for the Manager: ${Arr.join(unreadable, "; ")}. Hold each value in a file of this Machine with mode 0600`,
        );
      }
      const profileEnv = yield* envValues(profile.env ?? {}, env.home);
      const storedCacheTtl = parseCacheTtl(isString(raw.cache_ttl) ? raw.cache_ttl : "");
      const cachePolicy = mergeCacheTtlPolicies(
        "policy" in storedCacheTtl ? storedCacheTtl.policy : {},
        yield* readCacheTtlConfig,
      );
      const operatorClaude = adapter.id === "claude" ? yield* readOperatorClaudeSettings(env) : {};
      const cacheLaunch = harnessCacheLaunch({
        harness: adapter.id,
        tier: resolveCacheTtlTier(cachePolicy, "pm", adapter.id),
        operatorEnv: env.raw,
        profileEnv,
        ...(adapter.id === "claude" && {
          claudeSettings: { ...operatorClaude, ...(profile.claude ?? {}) },
        }),
      });
      const settingsArgs: Array<string> = [];
      if (adapter.id === "claude") {
        const settings = path.join(own, "settings.json");
        yield* fs.writeFileString(
          settings,
          stringifyJson({
            ...cacheLaunch.claudeSettings,
            ...mergeClaudeSettings({}, profile.claude ?? {}),
          }),
        );
        settingsArgs.push("--settings", settings);
      }
      const { compactAtTokens } = yield* loadDefaults(env.userDir).pipe(
        Effect.orElseSucceed(() => ({ compactAtTokens: COMPACT_AT_TOKENS })),
      );
      // WARNING: twice compact_at_tokens leaves a turn room to pass it, so the size rotation comes before the harness compacts.
      const compacts = yield* autoCompactWindowFor(
        adapter,
        Math.min(AUTO_COMPACT_MOST, Math.max(AUTO_COMPACT_LEAST, 2 * compactAtTokens)),
        installedHelp,
      );
      const autoCompact = "passed" in compacts ? (compacts.passed ?? undefined) : undefined;
      let reported: JsonObject | undefined = undefined;
      if (adapter.id === "opencode") {
        const settings = yield* Schema.decodeEffect(OperatorsSettings)(
          env.raw.OPENCODE_CONFIG_CONTENT ?? "{}",
        );
        const withCache =
          harnessCacheLaunch({
            harness: adapter.id,
            tier: resolveCacheTtlTier(cachePolicy, "pm", adapter.id),
            operatorEnv: env.raw,
            profileEnv,
            opencodeSettings: settings,
          }).opencodeSettings ?? settings;
        const pluginDir = path.join(own, "collie-plugin");
        yield* fs.makeDirectory(pluginDir, { recursive: true });
        yield* fs.writeFileString(path.join(pluginDir, "package.json"), OPENCODE_PLUGIN_PACKAGE);
        yield* fs.writeFileString(
          path.join(pluginDir, "index.js"),
          opencodeUsage(path.join(own, OPENCODE_USAGE), autoCompact ?? null),
        );
        yield* fs.writeFileString(
          path.join(pluginDir, "tui.js"),
          opencodeReporter({ sessionFile: path.join(own, "session"), tty: "/dev/tty" }),
        );
        const plugins = isJsonArray(withCache.plugins)
          ? withCache.plugins
          : isJsonArray(withCache.plugin)
            ? withCache.plugin
            : [];
        reported = { ...withCache, plugins: [...plugins, pluginDir] };
      }
      const mcp = adapter.mcp({
        command: self,
        env: serverEnv,
        config,
        extension,
        effort,
        settings: reported,
        model: model_,
      });
      const opencodeArgs: Array<string> = [];
      const opencodeEnv: Record<string, string> = {};
      if (adapter.id === "opencode") {
        yield* stopManagerServer(own);
        const password = yield* (yield* SecureRandom.SecureRandom).uuidV4();
        const serverLines = yield* Effect.forEach(
          Rec.toEntries({
            ...serverEnv,
            ...adapter.env,
            ...mcp.env,
            ...profileEnv,
            OPENCODE_SERVER_PASSWORD: password,
          }),
          ([key, value]) =>
            Effect.orDie(Effect.fromResult(CommandLine.quote(value))).pipe(
              Effect.map((quoted) => `export ${key}=${quoted}`),
            ),
        );
        const served = yield* servedEndpoint({
          cwd,
          log: path.join(own, "server.log"),
          command: `${OPENCODE_SERVER} --hostname 127.0.0.1 --port 0`,
          listening: OPENCODE_LISTENING,
          startMs: OPENCODE_START_MS,
          what: OPENCODE_SERVER,
          env: serverLines,
        });
        const base = `http://127.0.0.1:${served.found}`;
        const session = yield* createSession(base, password, ALLOW_ALL_PERMISSIONS).pipe(
          Effect.onError(() => terminate(served.pid)),
        );
        yield* fs.writeFileString(
          path.join(own, "collie-plugin", "tui.js"),
          opencodeReporter({
            sessionFile: path.join(own, "session"),
            tty: "/dev/tty",
            session,
          }),
        );
        const started = yield* startedOf(served.pid);
        yield* fs.writeFileString(
          path.join(own, MANAGER_SERVER_FILE),
          stringifyJson({
            pid: served.pid,
            command: OPENCODE_SERVER_MATCH,
            started,
            endpoint: base,
          }),
        );
        opencodeArgs.push("--server", base, "--session", session);
        opencodeEnv.OPENCODE_SERVER_PASSWORD = password;
      }
      const written = permissionsAsWritten(raw.permissions);
      const asked = isPermissionMode(written) ? written : "bypass";
      const forbidden =
        asked === "bypass" && adapter.bypassForbidden !== undefined
          ? yield* adapter.bypassForbidden(env)
          : false;
      const permissions = forbidden ? "auto" : asked;
      if (adapter.id === "antigravity" && permissions === "auto") {
        const agySettingsFile = path.join(own, "agy-settings.json");
        yield* fs.writeFileString(
          agySettingsFile,
          stringifyJson(yield* agyAutoSettings(env.home), 2),
        );
        settingsArgs.push("--settings", agySettingsFile);
      }
      const trust = raw.trust === "never" ? undefined : adapter.trust?.(env.home, env.stateDir);
      if (trust !== undefined) {
        yield* trust.state(cwd).pipe(
          Effect.flatMap((state) => (state === "untrusted" ? trust.grant(cwd) : Effect.void)),
          Effect.ignore,
        );
      }
      const terminal = managerTerminal(project.id);
      const homeOf: Record<string, string> = {};
      if (adapter.id === "claude") {
        homeOf.HOME = env.home;
      }
      yield* herdr.agentLaunch({
        name: terminal,
        argv: [
          adapter.kind,
          ...startArgs(adapter, model_, prompt, effort, permissions, autoCompact),
          ...settingsArgs,
          ...opencodeArgs,
          ...mcp.args,
        ],
        cwd,
        env: {
          ...homeOf,
          ...serverEnv,
          ...adapter.env,
          ...cacheLaunch.env,
          ...mcp.env,
          ...opencodeEnv,
          ...agyEnv,
          ...profileEnv,
        },
        labels: { [MANAGER_LABEL]: project.id, harness: adapter.id, model: model_, effort },
      });
      return answer({ terminal, harness: adapter.id, model: model_, effort });
    }),
  );

// WARNING: ADR-0059's endAgent is a Run agent's; a Manager has no Run, so its terminal is killed on core.
export const endManager = Effect.fn("Manager.end")(function* (env: PluginEnv, project: string) {
  const path = yield* Path.Path;
  const own = path.join(env.stateDir, "projects", project, "manager");
  yield* stopManagerServer(own);
  const herdr = new Herdr(env);
  const live = yield* herdr.manager(project);
  if (live !== undefined) {
    yield* herdr.terminalKill(live.terminal);
  }
});
