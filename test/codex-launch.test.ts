import { Herdr } from "../src/herdr";
import { isString } from "../src/schema";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import { Effect, FileSystem, Schema, flow, Result } from "effect";
import { Rig } from "./support/recorder";
import type { Call } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { Agents, agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { foundationLayer } from "../src/engine";
import { agentName } from "../src/naming";
import { codexPort } from "../src/compactors";
import type { AgentProfile } from "../src/profile";
import type { StandIn } from "./support/codex-server";
import { fixtureBinary } from "./support/bin";
import * as Layer from "effect/Layer";
import { CommandLine } from "effect/process";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

let rig: Rig;
let dir: string;
let cwd: string;
let serverBinary: string;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      serverBinary = yield* fixtureBinary("codex");
      dir = `${rig.root}/host`;
      cwd = rig.projectDir;
      yield* (yield* FileSystem.FileSystem).makeDirectory(dir, { recursive: true });
    }),
  ),
);

afterEach(() =>
  runLive(
    Effect.gen(function* () {
      const pid = (yield* started())?.pid;
      if (pid !== undefined) {
        kill(pid);
      }
      yield* rig.close();
    }),
  ),
);

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices>) =>
  runLive(
    fastForward(
      Effect.andThen(
        Effect.suspend(() => rig.startCore()),
        effect,
      ),
    ),
  );

const THREAD = "019a0000-0000-7000-8000-00000000c0de";
const config = () => `${rig.root}/codex-server.json`;
const eventsFile = () => `${rig.root}/codex-server.events`;
const quote = flow(CommandLine.quote, Result.getOrThrow);
const server = () => `${quote(serverBinary)} ${quote(config())}`;
const agent = agentName("r1", "build", null, 1);

const hostOf: () => AgentHost = () => ({
  dir,
  env: rig.pluginEnv(),
  herdr: new Herdr(rig.pluginEnv()),
  harness: "codex",
  model: "default",
  permissions: "auto",
  compactAtTokens: 1000,
  pollMs: 20,
  collectMs: 30_000,
  stopMs: 250_000,
  help: () => Effect.succeed("  --dangerously-bypass-hook-trust"),
  ports: { codex: { ...codexPort(server()), gate: Effect.void } },
});

const launched = (over: Partial<StandIn> = {}, host: Partial<AgentHost> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.writeFileString(
      config(),
      asJson({ events: eventsFile(), threads: [{ id: THREAD, cwd }], ...over }),
    );
    const launch = yield* Agents.use((agents) =>
      agents.launch({
        runId: "r1",
        operation: "build",
        role: "implementer",
        workflow: "agent-work",
        agent: null,
        task: null,
        cwd,
        prompt: "Build it.",
        output: `${dir}/agents/r1/build.json`,
        skill: null,
        harness: null,
        model: null,
        effort: null,
        permissions: null,
      }),
    ).pipe(
      Effect.provide(
        agentsLayer({ ...hostOf(), ...host }).pipe(Layer.provideMerge(foundationLayer({ dir }))),
      ),
      Effect.scoped,
    );
    expect(launch.agentSession).toEqual({ kind: "codex", value: THREAD });
  }).pipe(Effect.orDie);

const Started = Schema.Struct({
  pid: Schema.Finite,
  argv: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
const decodeStarted = Schema.decodeUnknownOption(Schema.fromJsonString(Started));
const started = () =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(eventsFile())),
    Effect.orElseSucceed(() => ""),
    Effect.map((text) => {
      for (const line of Str.split(text, "\n")) {
        const one = decodeStarted(line);
        if (one._tag === "Some") {
          return one.value;
        }
      }
      return undefined;
    }),
  );

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

const mcpOverrides = (argv: ReadonlyArray<string>) =>
  Arr.flatMap(argv, (arg, at) =>
    argv[at - 1] === "-c" && pipe_(arg, Str.startsWith("mcp_servers.")) ? [arg] : [],
  );
const agentStartArgs = (calls: ReadonlyArray<Call>) => {
  const argv = Option.getOrUndefined(Arr.findFirst(calls, (call) => call.cmd === "terminal.run"))
    ?.params?.argv;
  return Arr.isArray(argv) ? Arr.filter(argv, isString) : [];
};

const withProfile = (profile: AgentProfile) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(
        `${rig.pluginEnv().userDir}/config.json`,
        asJson({ agent_profile: asJson(profile) }),
      ),
    ),
    Effect.orDie,
  );

const controlCommand = () =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(`${rig.root}/state/compaction/${agent}/control.json`)),
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ command: Schema.String }))),
    ),
    Effect.map((record) => record.command),
    Effect.orDie,
  );

test("a Codex agent's App Server is started with the same Collie MCP server its TUI is given", () =>
  runEffect(
    Effect.gen(function* () {
      yield* withProfile({ implementer: { env: { PROFILE_ONLY: "from the profile" } } });
      yield* launched({ env: ["PROFILE_ONLY"] });

      const tui = mcpOverrides(agentStartArgs(yield* rig.calls()));
      const own = yield* started();
      expect(tui.length).toBeGreaterThan(0);
      expect(mcpOverrides(own?.argv ?? [])).toEqual(tui);
      expect(tui).toContain(`mcp_servers.collie.env.COLLIE_RUN="r1"`);
      expect(tui).toContain(`mcp_servers.collie.env.COLLIE_AGENT="${agent}"`);
      expect(own?.env).toEqual({ PROFILE_ONLY: "from the profile" });
      expect(yield* controlCommand()).toBe(server());
    }),
  ));

const codeModeOn = (argv: ReadonlyArray<string>) =>
  Arr.some(argv, (arg, at) => argv[at - 1] === "-c" && arg === "features.code_mode=true");

test("a Codex agent and its App Server start in Code Mode", () =>
  runEffect(
    Effect.gen(function* () {
      yield* launched();

      expect(codeModeOn(agentStartArgs(yield* rig.calls()))).toBe(true);
      expect(codeModeOn((yield* started())?.argv ?? [])).toBe(true);
    }),
  ));

test("a role whose env sets COLLIE_CODE_MODE=0 starts Codex without Code Mode", () =>
  runEffect(
    Effect.gen(function* () {
      yield* withProfile({ implementer: { env: { COLLIE_CODE_MODE: "0" } } });
      yield* launched();

      expect(codeModeOn(agentStartArgs(yield* rig.calls()))).toBe(false);
      expect(codeModeOn((yield* started())?.argv ?? [])).toBe(false);
    }),
  ));

test("a project directory with a space and a single quote reaches the App Server byte for byte", () =>
  runEffect(
    Effect.gen(function* () {
      cwd = `${rig.root}/the owner's project`;
      yield* launched();

      expect(mcpOverrides((yield* started())?.argv ?? [])).toContain(
        `mcp_servers.collie.env.COLLIE_CWD=${asJson(cwd)}`,
      );
    }),
  ));

test.each(["auto", "bypass", "harness"] as const)(
  "a managed Codex approves enabled hooks independently of %s tool permissions",
  (permissions) =>
    runEffect(
      Effect.gen(function* () {
        yield* launched({}, { permissions });
        const args = agentStartArgs(yield* rig.calls());
        expect(args).toContain("--remote");
        expect(args).toContain("--dangerously-bypass-hook-trust");
        expect(args.includes("--approve-for-me")).toBe(permissions === "auto");
        expect(args.includes("--dangerously-bypass-approvals-and-sandbox")).toBe(
          permissions === "bypass",
        );
      }),
    ),
);

test.each(["", "  --approve-for-me", "  --dangerously-bypass-hook-trust-extra"])(
  "an older Codex starts without the unsupported hook-trust flag (help: %s)",
  (help) =>
    runEffect(
      Effect.gen(function* () {
        yield* launched({}, { help: () => Effect.succeed(help) });
        const args = agentStartArgs(yield* rig.calls());
        expect(args).toContain("--remote");
        expect(args).toContain("--approve-for-me");
        expect(args).not.toContain("--dangerously-bypass-hook-trust");
      }),
    ),
);
