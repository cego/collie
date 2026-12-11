import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema, Stream, SubscriptionRef } from "effect";
import type { ProjectView } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import type { Action } from "../src/actions";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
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

test("the Manager's agent is manager.agent, a Project's override wins over it, and default gives it back", () =>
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
          { kind: "manager_set", project, agent: "codex/gpt-5.5", effort: "low" },
          "set-1",
        );
        expect(set?.state).toBe("applied");
        const overridden = yield* reopen(3);
        expect(overridden.argv).toContain("codex");
        expect(flagOf(overridden.argv ?? [], "-m")).toBe("gpt-5.5");
        expect(overridden.argv).toContain('model_reasoning_effort="low"');

        expect(
          (yield* act(world, { kind: "manager_set", project, default: true }, "set-2"))?.state,
        ).toBe("applied");
        const restored = yield* reopen(4);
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

const asManager = (
  world: World,
  core: FakeHc,
  launch: Logged["params"],
  input: { readonly actions: ReadonlyArray<Action>; readonly request_id: string },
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

test("the Manager's own Collie calls act within its Project only, and cannot archive it, while a human archives it and ends its terminal", () =>
  proves(
    "collie-manager-authority-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project = yield* projectNamed(world, "Kept");
        const elsewhere = yield* projectNamed(world, "Elsewhere");
        const taskIn = (name: string, where: string) =>
          Effect.map(
            act(world, { kind: "create_task", instruction: name, project: where }, `t-${name}`),
            (done) => done?.task ?? "",
          );
        const own = yield* taskIn("Own work", project);
        const other = yield* taskIn("Other work", elsewhere);
        const terminal = (yield* open(world, project, "open-1"))?.manager?.terminal ?? "";
        const launch = yield* lastLaunch(core, project, 1);

        const posted = yield* asManager(world, core, launch, {
          actions: [
            { kind: "task_post", task: own, text: "Looked at it." },
            { kind: "task_post", task: other, text: "Not mine." },
          ],
          request_id: "m-1",
        });
        expect(posted.text).toContain("task_post: applied");
        expect(posted.text).toContain(`${other} is not in this Project`);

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

const Opened = Schema.Struct({ terminal: Schema.String, attach: Schema.String });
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

test("collie project manager opens the Manager and says how to attach, and --set edits its override", () =>
  proves(
    "collie-manager-cli-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const project = yield* projectNamed(world, "From a shell");
        const projectWhen = yield* projectsDrawn(world);
        const opened = yield* collie(world, ["project", "manager", project], hostEnv);
        expect(opened.envelope.ok).toBe(true);
        const said = yield* Schema.decodeUnknownEffect(Opened)(opened.envelope.data);
        expect(said.terminal).toBe(`collie-manager-${project}`);
        expect(said.attach).toBe(`hc attach collie-manager-${project}`);

        const overrideOf = Effect.gen(function* () {
          const listed = yield* collie(world, ["project", "list"], hostEnv);
          const { projects } = yield* Schema.decodeUnknownEffect(Listed)(listed.envelope.data);
          return Option.getOrUndefined(Arr.findFirst(projects, (one) => one.id === project))
            ?.manager;
        });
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
        expect(yield* overrideOf).toEqual({
          agent: "codex/gpt-5.5",
          fallbacks: ["claude/sonnet", "pi"],
        });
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
