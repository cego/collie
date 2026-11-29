import { Herdr } from "../src/herdr";
import { isString } from "../src/schema";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import { Effect, Fiber, FileSystem, Schema, flow, Result } from "effect";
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

const withProfile = (profile: AgentProfile, settings: Record<string, string> = {}) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(
        `${rig.pluginEnv().userDir}/config.json`,
        asJson({ ...settings, agent_profile: asJson(profile) }),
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

// WARNING: the Codex stand-in never hands in an Output, so a launch never returns; these tests read what it was started with.
const launchUnderway = () =>
  Effect.gen(function* () {
    const tui = mcpOverrides(agentStartArgs(yield* rig.calls()));
    const own = yield* started();
    return tui.length > 0 && own !== undefined ? { tui, own } : null;
  });

const untilStarted = Effect.gen(function* () {
  for (let tries = 0; tries < 400; tries++) {
    const seen = yield* launchUnderway();
    if (seen !== null) {
      return seen;
    }
    yield* Effect.sleep("50 millis");
  }
  return yield* Effect.die(new Error("no Codex launch was recorded"));
});

const startedArgs = (over: Partial<StandIn> = {}, host: Partial<AgentHost> = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* launched(over, host).pipe(Effect.forkScoped);
      yield* untilStarted;
      return agentStartArgs(yield* rig.calls());
    }),
  );

test("a Codex agent's App Server is started with the same Collie MCP server its TUI is given", () =>
  runEffect(
    Effect.gen(function* () {
      yield* withProfile(
        { implementer: { env: { PROFILE_ONLY: "from the profile" } } },
        { output_submit: "tool" },
      );
      const started = yield* Effect.scoped(
        Effect.gen(function* () {
          const running = yield* launched({ env: ["PROFILE_ONLY"] }).pipe(Effect.forkScoped);
          const seen = yield* untilStarted;
          yield* Fiber.interrupt(running);
          return seen;
        }),
      );

      expect(started.tui.length).toBeGreaterThan(0);
      expect(mcpOverrides(started.own.argv)).toEqual(started.tui);
      expect(started.tui).toContain(`mcp_servers.collie.env.COLLIE_RUN="r1"`);
      expect(started.tui).toContain(`mcp_servers.collie.env.COLLIE_AGENT="${agent}"`);
      expect(Arr.join(started.tui, "\n")).not.toContain("COLLIE_OUTPUT_SUBMIT");
      expect(started.own.env).toEqual({ PROFILE_ONLY: "from the profile" });
      expect(yield* controlCommand()).toBe(server());
    }),
  ));

test("a project directory with a space and a single quote reaches the App Server byte for byte", () =>
  runEffect(
    Effect.gen(function* () {
      cwd = `${rig.root}/the owner's project`;
      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* launched().pipe(Effect.forkScoped);
          return yield* untilStarted;
        }),
      );

      expect(mcpOverrides(seen.own.argv)).toContain(
        `mcp_servers.collie.env.COLLIE_CWD=${asJson(cwd)}`,
      );
    }),
  ));

test.each(["auto", "bypass", "harness"] as const)(
  "a managed Codex approves enabled hooks independently of %s tool permissions",
  (permissions) =>
    runEffect(
      Effect.gen(function* () {
        const args = yield* startedArgs({}, { permissions });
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
        const args = yield* startedArgs({}, { help: () => Effect.succeed(help) });
        expect(args).toContain("--remote");
        expect(args).toContain("--approve-for-me");
        expect(args).not.toContain("--dangerously-bypass-hook-trust");
      }),
    ),
);
