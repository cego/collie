import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Path, Semaphore } from "effect";
import type { ManagerOpened, ProjectView } from "./board-model";
import { mcpConfig, piExtension } from "./chat";
import { configValue, readConfig } from "./config";
import type { PluginEnv } from "./env";
import type { YamlMap, YamlValue } from "./yaml";
import { selfCommand } from "./env";
import { DEFAULT_MODEL } from "./harness-choice";
import { HARNESSES, isPermissionMode, permissionsAsWritten, startArgs } from "./harness";
import { Herdr, MANAGER_LABEL } from "./herdr";
import type { ManagerTerminal } from "./herdr";
import { envValues, parseProfile, roleProfile } from "./profile";
import { hostInstallation } from "./project";
import type { ProjectRecord } from "./project";
import type { Asker } from "./proposals";
import { isString } from "./schema";
import { MANAGER_AGENT, MANAGER_EFFORT } from "./settings";
import { TOOLS } from "./tools";
import shipped from "../prompts/manager.md" with { type: "text" };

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
  const [harness = "claude", ...rest] = Str.split(agent, "/");
  const model = rest.length === 0 ? DEFAULT_MODEL : Arr.join(rest, "/");
  return { harness, model, effort, raw };
});

export const managerFace = (running: ManagerTerminal | undefined, overridden: boolean) => {
  if (running === undefined) {
    return undefined;
  }
  const face: NonNullable<ProjectView["manager"]> = {
    terminal: running.terminal,
    harness: running.harness,
    model: running.model,
    effort: running.effort,
    state:
      running.status === "working"
        ? "working"
        : running.status === "blocked"
          ? "waiting"
          : "asleep",
    overridden,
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
export const openManager = (env: PluginEnv, project: ProjectRecord) =>
  opening.withPermits(1)(
    Effect.gen(function* () {
      const herdr = new Herdr(env);
      const live = yield* herdr.manager(project.id);
      if (live !== undefined) {
        return answer(live);
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { harness, model, effort, raw } = yield* managerAgent(env, project);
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
      const extension = path.join(own, "collie.ts");
      yield* fs.writeFileString(config, mcpConfig(self, serverEnv));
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
      const mcp = adapter.mcp({ command: self, env: serverEnv, config, extension, effort });
      const written = permissionsAsWritten(raw.permissions);
      const permissions = isPermissionMode(written) ? written : "auto";
      const profiled = parseProfile(isString(raw.agent_profile) ? raw.agent_profile : "");
      const profile = "profile" in profiled ? roleProfile(profiled.profile, "manager") : {};
      const profileEnv = yield* envValues(profile.env ?? {}, env.home);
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
          ...startArgs(adapter, model_, prompt, effort, permissions),
          ...mcp.args,
        ],
        cwd,
        env: { ...homeOf, ...serverEnv, ...adapter.env, ...mcp.env, ...profileEnv },
        labels: { [MANAGER_LABEL]: project.id, harness: adapter.id, model: model_, effort },
      });
      return answer({ terminal, harness: adapter.id, model: model_, effort });
    }),
  );

// WARNING: ADR-0059's endAgent is a Run agent's; a Manager has no Run, so its terminal is killed on core.
export const endManager = Effect.fn("Manager.end")(function* (env: PluginEnv, project: string) {
  const herdr = new Herdr(env);
  const live = yield* herdr.manager(project);
  if (live !== undefined) {
    yield* herdr.terminalKill(live.terminal);
  }
});
