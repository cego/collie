import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema, Stream, SubscriptionRef, pipe } from "effect";
import type { ProjectView } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { processAbsent, terminate } from "../src/processes";
import type { Action } from "../src/actions";
import type { FakeHc } from "./support/fake-hc";
import { stopHost, until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Logged = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        terminal: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);
type Logged = typeof Logged.Type;

const hostEnvOf = (world: World, core: FakeHc) => ({
  HC_SOCKET: core.socketPath,
  HERDR_SOCKET_PATH: `${world.home}/herdr.sock`,
});

const calls = (core: FakeHc) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Logged)(line));
  });

const launchesOf = (core: FakeHc, project: string) =>
  Effect.map(calls(core), (all) =>
    Arr.filter(
      all,
      (call) => call.cmd === "terminal.run" && call.params?.name === `collie-manager-${project}`,
    ),
  );

const flagOf = (argv: ReadonlyArray<string>, flag: string) =>
  argv.includes(flag) ? (argv[argv.indexOf(flag) + 1] ?? "") : undefined;

const act = (world: World, action: Action, request: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [done] = yield* door.act({ actions: [action], request });
    return done;
  });

const projectNamed = (world: World, name: string) =>
  Effect.map(
    act(world, { kind: "project_create", name }, `create-${name}`),
    (done) => done?.project ?? "",
  );

const open = (world: World, project: string, request: string) =>
  act(world, { kind: "manager_open", project }, request);

const lastLaunch = (core: FakeHc, project: string, count: number) =>
  Effect.map(
    until(
      () => launchesOf(core, project),
      (launches) => launches.length === count,
    ),
    (launches) => launches.at(-1)!.params!,
  );

test("manager_open twice launches one Manager on core, in the Project's folder, with Collie tools, on Claude Code and Opus at high effort", () =>
  proves(
    "collie-manager-open-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Payments");
        const first = yield* open(world, project, "open-1");
        const second = yield* open(world, project, "open-2");
        expect(first?.state).toBe("applied");
        expect(first?.manager).toMatchObject({
          terminal: `collie-manager-${project}`,
          harness: "claude",
          model: "opus",
          effort: "high",
          attach: `hc attach collie-manager-${project}`,
        });
        expect(second?.manager?.terminal).toBe(first?.manager?.terminal);

        const launches = yield* launchesOf(core, project);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!.params!;
        expect(launch.cwd).toBe(`${world.state}/projects/${project}`);
        expect(Arr.some(Rec.values(launch.labels ?? {}), (value) => value === project)).toBe(true);
        const argv = launch.argv ?? [];
        expect(argv).toContain("claude");
        expect(flagOf(argv, "--model")).toBe("opus");
        expect(flagOf(argv, "--effort")).toBe("high");
        expect(yield* fs.readFileString(flagOf(argv, "--mcp-config") ?? "")).toContain('"mcp"');
      }),
    [],
  ));

test("the Manager's agent is manager.agent, a Project's override moves a live Manager onto it, and default moves it back", () =>
  proves(
    "collie-manager-agent-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Ledger");
        const terminal = `collie-manager-${project}`;
        const reopen = (count: number) =>
          Effect.gen(function* () {
            yield* core.exit(terminal, 0);
            yield* until(
              () => open(world, project, `open-${count}`),
              () => true,
            );
            return yield* lastLaunch(core, project, count);
          });

        yield* open(world, project, "open-1");
        yield* writeConfigValue(world.config, "manager.agent", "pi/kimi-k2");
        const shared = yield* reopen(2);
        expect(shared.argv?.[shared.argv.indexOf("pi")]).toBe("pi");
        expect(flagOf(shared.argv ?? [], "--model")).toBe("kimi-k2");

        const set = yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "codex/gpt-5.5",
            effort: "low",
          },
          "set-1",
        );
        expect(set?.state).toBe("applied");
        const overridden = yield* lastLaunch(core, project, 3);
        expect(overridden.argv).toContain("codex");
        expect(flagOf(overridden.argv ?? [], "-m")).toBe("gpt-5.5");
        expect(overridden.argv).toContain('model_reasoning_effort="low"');

        expect(
          (yield* act(world, { kind: "manager_set", project, default: true }, "set-2"))?.state,
        ).toBe("applied");
        yield* core.report(terminal, "idle");
        const restored = yield* lastLaunch(core, project, 4);
        expect(restored.argv).toContain("pi");
        expect(flagOf(restored.argv ?? [], "--model")).toBe("kimi-k2");
        expect(flagOf(restored.argv ?? [], "--thinking")).toBe("high");
      }),
    [],
  ));

test("manager_set refuses an agent no harness carries and leaves the override as it was", () =>
  proves(
    "collie-manager-refused-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Refusals");
        const refused = yield* act(
          world,
          { kind: "manager_set", project, agent: "cursor/x" },
          "s-1",
        );
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("names no harness");
        yield* open(world, project, "open-1");
        expect((yield* launchesOf(core, project))[0]?.params?.argv).toContain("claude");
      }),
    [],
  ));

test("a Manager starts with the operator's agent profile, and a secret file not held at 0600 stops its launch", () =>
  proves(
    "collie-manager-profile-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Profiled");
        const secret = `${world.home}/manager-token`;
        yield* fs.writeFileString(secret, "s3cret\n");
        yield* fs.chmod(secret, 0o644);
        yield* writeConfigValue(
          world.config,
          "agent_profile",
          stringifyJson({
            "*": {
              env: { MANAGER_TOKEN: { file: secret } },
              claude: { disableClaudeAiConnectors: true },
            },
          }),
        );
        const refused = yield* open(world, project, "open-1");
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("not 0600");
        expect(yield* launchesOf(core, project)).toHaveLength(0);

        yield* fs.chmod(secret, 0o600);
        expect((yield* open(world, project, "open-2"))?.state).toBe("applied");
        const launch = yield* lastLaunch(core, project, 1);
        expect(launch.env?.MANAGER_TOKEN).toBe("s3cret");
        const settings = yield* fs.readFileString(flagOf(launch.argv ?? [], "--settings") ?? "");
        expect(settings).toContain('"disableClaudeAiConnectors":true');
      }),
    [],
  ));

test("a Manager whose agent_profile is not JSON is not started", () =>
  proves(
    "collie-manager-bad-profile-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Unreadable");
        yield* writeConfigValue(world.config, "agent_profile", "{not json");
        const refused = yield* open(world, project, "open-1");
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("agent_profile is not JSON");
        expect(yield* launchesOf(core, project)).toHaveLength(0);
      }),
    [],
  ));

const OpencodeConfig = Schema.fromJsonString(
  Schema.Struct({
    model: Schema.String,
    plugins: Schema.Array(Schema.String),
  }),
);

test("an OpenCode Manager carries Collie's status reporter and attaches to its per-manager server", () =>
  proves(
    "collie-manager-opencode-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const bin = `${world.home}/fake-bin`;
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          `${bin}/opencode`,
          `#!${process.execPath}
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/api/session") {
      return Response.json({ data: { id: "ses_mgr", location: { directory: process.cwd() } } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("server listening on http://127.0.0.1:" + srv.port);
process.on("SIGTERM", () => { srv.stop(true); process.exit(0); });
setInterval(() => {}, 60_000);
`,
          { mode: 0o755 },
        );
        yield* connect(world.state, {
          hostEnv: { ...hostEnvOf(world, core), PATH: `${bin}:${Bun.env.PATH ?? ""}` },
        });
        const project = yield* projectNamed(world, "Reported");
        yield* writeConfigValue(world.config, "manager.agent", "opencode/openai/gpt-5.5");
        yield* open(world, project, "open-1");
        const launch = yield* lastLaunch(core, project, 1);
        expect(launch.argv).toContain("--server");
        expect(launch.argv).toContain("--session");
        expect(launch.argv).not.toContain("--model");
        expect(launch.env?.OPENCODE_SERVER_PASSWORD).toBeDefined();
        const { model, plugins } = yield* Schema.decodeUnknownEffect(OpencodeConfig)(
          launch.env?.OPENCODE_CONFIG_CONTENT,
        );
        expect(model).toBe("openai/gpt-5.5");
        const pluginDir = plugins.at(-1) ?? "";
        const source = yield* fs.readFileString(`${pluginDir}/tui.js`);
        const probeDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-mgr-probe-" });
        const probeTty = `${probeDir}/tty`;
        const probeSession = `${probeDir}/session`;
        yield* fs.writeFileString(probeTty, "");
        const rewritten = pipe(
          source,
          Str.replace('"/dev/tty"', stringifyJson(probeTty)),
          Str.replace(
            stringifyJson(`${pipe(pluginDir, Str.replace(/\/collie-plugin$/, ""))}/session`),
            stringifyJson(probeSession),
          ),
        );
        yield* fs.writeFileString(`${probeDir}/tui.js`, rewritten);
        const reporter = yield* Effect.promise(() => {
          const returned: Promise<{
            readonly default: {
              readonly setup: (api: {
                data: { listen: (fn: (ev: { details: Schema.Json }) => void) => () => void };
              }) => () => void;
            };
          }> = import(`${probeDir}/tui.js`);
          return returned;
        });
        let listener: (ev: { details: Schema.Json }) => void = () => {};
        reporter.default.setup({
          data: {
            listen: (fn) => {
              listener = fn;
              return () => {
                listener = () => {};
              };
            },
          },
        });
        expect(yield* fs.readFileString(probeSession)).toBe("ses_mgr");
        expect(yield* fs.readFileString(probeTty)).toBe(
          "\u001b]7501;state=idle:app=opencode\u001b\\",
        );
        listener({
          details: { type: "session.execution.started", data: { sessionID: "ses_other" } },
        });
        listener({
          details: { type: "session.execution.started", data: { sessionID: "ses_mgr" } },
        });
        listener({
          details: { type: "session.execution.succeeded", data: { sessionID: "ses_mgr" } },
        });
        expect(yield* fs.readFileString(probeTty)).toBe(
          "\u001b]7501;state=idle:app=opencode\u001b\\\u001b]7501;state=working:app=opencode\u001b\\\u001b]7501;state=idle:app=opencode\u001b\\",
        );
      }),
    [],
  ));

const projectsDrawn = (world: World) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const drawn = yield* SubscriptionRef.make<ReadonlyArray<ProjectView>>([]);
    yield* door.board().pipe(
      Stream.runForEach((message) =>
        message._tag === "Snapshot" || message._tag === "Projects"
          ? SubscriptionRef.set(drawn, message.projects ?? [])
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    return (wanted: (project: ProjectView | undefined) => boolean, id: string) =>
      until(
        () =>
          Effect.map(SubscriptionRef.get(drawn), (all) =>
            Option.getOrUndefined(Arr.findFirst(all, (one) => one.id === id)),
          ),
        wanted,
      );
  });

test("a Project's view carries its Manager once opened, in the state core reports for its terminal", () =>
  proves(
    "collie-manager-board-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Watched");
        const projectWhen = yield* projectsDrawn(world);
        const before = yield* projectWhen((one) => one !== undefined, project);
        expect(before?.manager).toBeUndefined();
        expect(before?.grants?.start).toBe("own");

        const terminal = (yield* open(world, project, "open-1"))?.manager?.terminal ?? "";
        yield* core.report(terminal, "working");
        const working = yield* projectWhen((one) => one?.manager?.state === "working", project);
        expect(working?.manager).toMatchObject({
          terminal,
          harness: "claude",
          model: "opus",
          effort: "high",
          overridden: false,
        });
        yield* core.report(terminal, "blocked");
        yield* projectWhen((one) => one?.manager?.state === "waiting", project);
        yield* core.report(terminal, "idle");
        yield* projectWhen((one) => one?.manager?.state === "asleep", project);
      }),
    [],
  ));

test("effort null on an override holding only an effort removes the override, and the Manager follows the manager settings", () =>
  proves(
    "collie-manager-effort-only-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        yield* writeConfigValue(world.config, "manager.effort", "medium");
        const project = yield* projectNamed(world, "Effortless");
        const projectWhen = yield* projectsDrawn(world);
        yield* act(world, { kind: "manager_set", project, effort: "low" }, "s-1");
        yield* open(world, project, "open-1");
        yield* projectWhen((one) => one?.manager?.overridden === true, project);
        expect(
          (yield* act(world, { kind: "manager_set", project, effort: null }, "s-2"))?.state,
        ).toBe("applied");
        const followed = yield* projectWhen(
          (one) => one?.manager?.overridden === false && one.manager.effort === "medium",
          project,
        );
        expect(followed?.manager).toMatchObject({
          harness: "claude",
          model: "opus",
          effort: "medium",
        });
      }),
    [],
  ));

test("regression guard: a Project's override survives a host restart and leaves a second Project on the manager settings", () =>
  proves(
    "collie-manager-persists-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const kept = yield* projectNamed(world, "Kept over");
        const other = yield* projectNamed(world, "Left alone");
        yield* act(
          world,
          { kind: "manager_set", project: kept, agent: "codex/gpt-5.5", effort: "low" },
          "s-1",
        );
        yield* stopHost(world.state);
        yield* connect(world.state, { hostEnv });
        const door = yield* frontDoor(socketOf(world.state));
        const chosen = (project: string) =>
          Effect.map(door.manager({ project }), ({ agent: [head] }) => [
            head?.harness,
            head?.model,
          ]);
        const launched = (project: string, request: string) =>
          Effect.map(open(world, project, request), (done) => ({
            harness: done?.manager?.harness,
            model: done?.manager?.model,
            effort: done?.manager?.effort,
          }));
        expect(yield* chosen(kept)).toEqual(["codex", "gpt-5.5"]);
        expect(yield* launched(kept, "open-1")).toEqual({
          harness: "codex",
          model: "gpt-5.5",
          effort: "low",
        });
        expect(yield* chosen(other)).toEqual(["claude", "opus"]);
        expect(yield* launched(other, "open-2")).toEqual({
          harness: "claude",
          model: "opus",
          effort: "high",
        });
      }),
    [],
  ));

const asManager = (
  world: World,
  core: FakeHc,
  launch: Logged["params"],
  input: {
    readonly actions: ReadonlyArray<Action>;
    readonly request_id: string;
  },
) =>
  Effect.gen(function* () {
    const said = yield* collie(
      world,
      ["tools", "call", "collie_do", "--input", stringifyJson(input)],
      { ...hostEnvOf(world, core), ...launch?.env },
    );
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
      said.envelope.data,
    );
  });

const managed = (world: World, core: FakeHc) =>
  Effect.gen(function* () {
    yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
    const project = yield* projectNamed(world, "Kept");
    const terminal = (yield* open(world, project, "open-1"))?.manager?.terminal ?? "";
    const launch = yield* lastLaunch(core, project, 1);
    return { project, terminal, launch };
  });

test("the Manager's own Collie calls act within its Project only", () =>
  proves(
    "collie-manager-authority-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, launch } = yield* managed(world, core);
        const elsewhere = yield* projectNamed(world, "Elsewhere");
        const taskIn = (name: string, where: string) =>
          Effect.map(
            act(world, { kind: "create_task", instruction: name, project: where }, `t-${name}`),
            (done) => done?.task ?? "",
          );
        const own = yield* taskIn("Own work", project);
        const other = yield* taskIn("Other work", elsewhere);

        const posted = yield* asManager(world, core, launch, {
          actions: [
            { kind: "task_post", task: own, text: "Looked at it." },
            { kind: "task_post", task: other, text: "Not mine." },
          ],
          request_id: "m-1",
        });
        expect(posted.text).toContain("task_post: applied");
        expect(posted.text).toContain(`${other} is not in this Project`);
      }),
    [],
  ));

test("the Manager cannot archive its Project, while a human archives it and ends its terminal", () =>
  proves(
    "collie-manager-archive-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, launch } = yield* managed(world, core);
        const archived = yield* asManager(world, core, launch, {
          actions: [{ kind: "project_archive", project }],
          request_id: "m-3",
        });
        expect(archived.text).toContain("end its Manager");
        expect(Arr.some(yield* calls(core), (call) => call.cmd === "terminal.kill")).toBe(false);

        const desk = yield* frontDoor(socketOf(world.state));
        yield* desk.declare({ frontDoor: "desktop" });
        const [byHuman] = yield* desk.act({
          actions: [{ kind: "project_archive", project }],
          request: "h-1",
        });
        expect(byHuman?.state).toBe("applied");
        yield* until(
          () => calls(core),
          (all) =>
            Arr.some(
              all,
              (call) => call.cmd === "terminal.kill" && call.params?.terminal === terminal,
            ),
        );
      }),
    [],
  ));

const Opened = Schema.Struct({
  terminal: Schema.String,
  attach: Schema.String,
});
const Listed = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      manager: Schema.optionalKey(
        Schema.Struct({
          agent: Schema.optionalKey(Schema.String),
          effort: Schema.optionalKey(Schema.String),
          fallbacks: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
});

test("collie project manager opens the Manager and says how to attach", () =>
  proves(
    "collie-manager-cli-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "From a shell");
        const opened = yield* collie(world, ["project", "manager", project], hostEnv);
        expect(opened.envelope.ok).toBe(true);
        const said = yield* Schema.decodeUnknownEffect(Opened)(opened.envelope.data);
        expect(said.terminal).toBe(`collie-manager-${project}`);
        expect(said.attach).toBe(`hc attach collie-manager-${project}`);
      }),
    [],
  ));

test("collie project manager --set edits the Project's override", () =>
  proves(
    "collie-manager-cli-set-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "Set from a shell");
        yield* open(world, project, "open-1");
        const projectWhen = yield* projectsDrawn(world);
        const set = yield* collie(
          world,
          [
            "project",
            "manager",
            project,
            "--set",
            "agent=codex/gpt-5.5",
            "--set",
            "fallbacks=claude/sonnet, pi",
          ],
          hostEnv,
        );
        expect(set.envelope.ok).toBe(true);
        const listed = yield* collie(world, ["project", "list"], hostEnv);
        const { projects } = yield* Schema.decodeUnknownEffect(Listed)(listed.envelope.data);
        expect(
          Option.getOrUndefined(Arr.findFirst(projects, (one) => one.id === project))?.manager,
        ).toEqual({
          agent: "codex/gpt-5.5",
          fallbacks: ["claude/sonnet", "pi"],
        });
        yield* projectWhen((one) => one?.manager?.overridden === true, project);
      }),
    [],
  ));

test("collie project manager --grant sets a grant and answers with every one", () =>
  proves(
    "collie-manager-cli-grant-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "Granted from a shell");
        const granted = yield* collie(
          world,
          ["project", "manager", project, "--grant", "heal=ask", "--grant", "answer=ask"],
          hostEnv,
        );
        expect(granted.envelope.ok).toBe(true);
        expect(granted.envelope.data).toMatchObject({
          project,
          grants: {
            start: "own",
            follow_up: "own",
            heal: "ask",
            answer: "ask",
            past_usage: "own",
          },
        });
        const read = yield* collie(world, ["project", "manager", project], hostEnv);
        expect(read.envelope.ok).toBe(true);
        expect(read.envelope.data).toMatchObject({
          project,
          grants: {
            heal: "ask",
            answer: "ask",
            start: "own",
            release: "locked",
          },
        });
        const wrong = yield* collie(
          world,
          ["project", "manager", project, "--grant", "heal=maybe"],
          hostEnv,
        );
        expect(wrong.envelope.ok).toBe(false);
      }),
    [],
  ));

test("collie project manager --set effort= drops only the override's effort, while an empty agent= is refused", () =>
  proves(
    "collie-manager-cli-effort-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "Effort from a shell");
        yield* act(
          world,
          { kind: "manager_set", project, agent: "codex/gpt-5.5", effort: "low" },
          "set-1",
        );
        const dropped = yield* collie(
          world,
          ["project", "manager", project, "--set", "effort="],
          hostEnv,
        );
        expect(dropped.exit).toBe(0);
        expect(dropped.envelope.ok).toBe(true);
        const listed = yield* collie(world, ["project", "list"], hostEnv);
        const { projects } = yield* Schema.decodeUnknownEffect(Listed)(listed.envelope.data);
        expect(
          Option.getOrUndefined(Arr.findFirst(projects, (one) => one.id === project))?.manager,
        ).toEqual({ agent: "codex/gpt-5.5" });
        const refused = yield* collie(
          world,
          ["project", "manager", project, "--set", "agent="],
          hostEnv,
        );
        expect(refused.envelope.ok).toBe(false);
      }),
    [],
  ));

test("collie project manager --set default drops the Project's override", () =>
  proves(
    "collie-manager-cli-default-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "Reset from a shell");
        yield* open(world, project, "open-1");
        yield* act(world, { kind: "manager_set", project, agent: "codex/gpt-5.5" }, "set-1");
        const projectWhen = yield* projectsDrawn(world);
        yield* projectWhen((one) => one?.manager?.overridden === true, project);
        const cleared = yield* collie(
          world,
          ["project", "manager", project, "--set", "default"],
          hostEnv,
        );
        expect(cleared.envelope.ok).toBe(true);
        yield* projectWhen((one) => one?.manager?.overridden === false, project);
      }),
    [],
  ));

test("openManager terminates served.pid and cleans up server.json when agentLaunch fails after servedEndpoint", () =>
  proves(
    "collie-manager-opencode-rollback-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const bin = `${world.home}/fake-bin`;
        const pidFile = `${world.home}/opencode.pid`;
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          `${bin}/opencode`,
          `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${stringifyJson(pidFile)}, String(process.pid));
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/api/session") {
      return Response.json({ data: { id: "ses_mgr", location: { directory: process.cwd() } } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("server listening on http://127.0.0.1:" + srv.port);
process.on("SIGTERM", () => { srv.stop(true); process.exit(0); });
setInterval(() => {}, 60_000);
`,
          { mode: 0o755 },
        );
        yield* connect(world.state, {
          hostEnv: { ...hostEnvOf(world, core), PATH: `${bin}:${Bun.env.PATH ?? ""}` },
        });
        const project = yield* projectNamed(world, "Rollback");
        yield* writeConfigValue(world.config, "manager.agent", "opencode/openai/gpt-5.5");
        core.startable("opencode", false);
        const opened = yield* open(world, project, "open-fail");
        expect(opened?.state).toBe("failed");

        const servedPid = Number(Str.trim(yield* fs.readFileString(pidFile)));
        expect(Number.isInteger(servedPid)).toBe(true);
        yield* Effect.gen(function* () {
          const gone = yield* until(
            () => processAbsent(servedPid),
            (absent) => absent,
          ).pipe(Effect.orElseSucceed(() => false));
          expect(gone).toBe(true);
          expect(yield* fs.exists(`${world.state}/projects/${project}/manager/server.json`)).toBe(
            false,
          );
        }).pipe(Effect.ensuring(terminate(servedPid)));
      }),
    [],
  ));
