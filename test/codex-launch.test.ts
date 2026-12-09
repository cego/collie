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
import { agentWork, agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { asRun, enveloped } from "./support/enveloped";
import { foundationLayer } from "../src/engine";
import { agentName } from "../src/naming";
import { codexPort } from "../src/compactors";
import type { AgentProfile } from "../src/profile";
import type { StandIn } from "./support/codex-server";
import * as Layer from "effect/Layer";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

let rig: Rig;
let dir: string;
let cwd: string;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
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

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  note: Schema.String,
});
const work = enveloped({ name: "agent-work", input: { skip: Schema.Boolean }, success: Verdict });
const body = work.toLayer((payload) =>
  agentWork({
    operation: "build",
    role: "implementer",
    workflow: "agent-work",
    cwd,
    instructions: "Build it.",
    output: Verdict,
  }).pipe(asRun(payload)),
);

const SERVER = `${import.meta.dir}/support/codex-server.ts`;
const config = () => `${rig.root}/codex-server.json`;
const eventsFile = () => `${rig.root}/codex-server.events`;
const server = () => `bun ${SERVER} ${config()}`;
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
    yield* fs.writeFileString(config(), asJson({ events: eventsFile(), threads: [], ...over }));
    yield* rig.queueOutputs([{ verdict: "clean", note: "done" }]);
    yield* work.execute({ runId: "r1", input: { skip: false } }).pipe(
      Effect.result,
      Effect.provide(
        body.pipe(
          Layer.provideMerge(agentsLayer({ ...hostOf(), ...host })),
          Layer.provideMerge(
            foundationLayer({
              dir,
            }),
          ),
        ),
      ),
      Effect.scoped,
    );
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
