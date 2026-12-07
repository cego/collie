import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import {
  Config,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schedule,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect, test } from "bun:test";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { openHost, workspace } from "./support/host";
import { FakeBin } from "./support/bin";
import { recordsAt } from "./support/records";
import { Herdr } from "../src/herdr";
import { CHAT_TERMINAL, startChat } from "../src/chat";
import { Agents, configuredAgents } from "../src/agents";
import { foundationLayer } from "../src/engine";
import { hostCheckProcesses } from "../src/check-processes";
import { THREAD_VARIABLES, threadEnv } from "../src/cores";
import { WorkSlice, makeWorkSlice } from "../src/work-slice";

const IN_WORK_SLICE = [
  "systemd-run",
  "--user",
  "--scope",
  "--quiet",
  "--expand-environment=no",
  "--slice=collie-work.slice",
  "--",
];
const IN_OLD_WORK_SLICE = Arr.filter(IN_WORK_SLICE, (word) => word !== "--expand-environment=no");
const ENTERED = [
  "busctl",
  "--user",
  "call",
  "org.freedesktop.systemd1",
  "/org/freedesktop/systemd1",
  "org.freedesktop.systemd1.Manager",
  "StartTransientUnit",
  "ssa(sv)a(sa(sv))",
  "collie-host-4242.scope",
  "fail",
  "2",
  "PIDs",
  "au",
  "1",
  "4242",
  "Slice",
  "s",
  "collie.slice",
  "0",
];
const WEIGHED = [
  "systemctl",
  "--user",
  "set-property",
  "--runtime",
  "collie-work.slice",
  "CPUWeight=20",
];

interface Recorded {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const ended = (code: number, stderr: string, stdout = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.make(new TextEncoder().encode(stderr)),
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

const said = (word: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(word) ? Redacted.value(word) : word;

// WARNING: as systemd-run 258's --scope does by default, and 255's does not.
const expandedBySystemd =
  (env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>) =>
  (word: string) =>
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This replacement depends on each match; Effect String accepts only string replacements.
    word.replaceAll(/\$(\$|\{(\w+)\}|(\w+))/g, (_, all: string, braced?: string, bare?: string) => {
      const name = braced ?? bare;
      const value = name === undefined ? undefined : env[name];
      return all === "$" ? "$" : value === undefined ? "" : said(value);
    });

type Systemd = "258" | "252" | "258 without a user manager";
type Mover =
  | "moves"
  | "moves it into collie-work.slice"
  | "cannot reach the manager"
  | "fails and its cgroup cannot be read";

// WARNING: systemd here is recorded, not real: a wrapped command runs without its scope, and the host is moved only in the proc directory.
const recording = (systemd: Systemd, weight: "set" | "denied", mover: Mover, proc: string) =>
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const recorded: Array<Recorded> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") {
        return real.spawn(command);
      }
      const argv = [command.command, ...Arr.map(command.args, said)];
      recorded.push({
        argv,
        env: Rec.map(command.options.env ?? {}, (value) =>
          value === undefined ? value : said(value),
        ),
      });
      if (command.command === "systemctl") {
        return Effect.succeed(
          weight === "set"
            ? ended(0, "")
            : ended(1, "Failed to set unit properties on collie-work.slice: Access denied"),
        );
      }
      if (command.command === "busctl") {
        const pid = argv[14] ?? "";
        const movedTo = (cgroup: string) =>
          fs
            .makeDirectory(`${proc}/${pid}`, { recursive: true })
            .pipe(
              Effect.andThen(fs.writeFileString(`${proc}/${pid}/cgroup`, `0::${cgroup}\n`)),
              Effect.orDie,
              Effect.as(ended(0, "")),
            );
        return mover === "moves"
          ? movedTo(`/user.slice/user@1000.service/collie.slice/collie-host-${pid}.scope`)
          : mover === "moves it into collie-work.slice"
            ? movedTo(
                `/user.slice/user@1000.service/collie.slice/collie-work.slice/collie-host-${pid}.scope`,
              )
            : mover === "fails and its cgroup cannot be read"
              ? fs
                  .remove(`${proc}/${pid}/cgroup`)
                  .pipe(Effect.orDie, Effect.as(ended(1, "Call failed: Connection refused")))
              : Effect.succeed(ended(1, "Call failed: Connection refused"));
      }
      if (command.command !== "systemd-run") {
        return real.spawn(command);
      }
      if (Arr.contains(argv, "--version")) {
        return Effect.succeed(ended(0, "", `systemd ${systemd === "252" ? 252 : 258}\n+PAM\n`));
      }
      const literal = Arr.contains(argv, "--expand-environment=no");
      if (systemd === "258 without a user manager") {
        return Effect.succeed(ended(1, "Failed to connect to bus: No medium found"));
      }
      if (systemd === "252" && literal) {
        return Effect.succeed(
          ended(1, "systemd-run: unrecognized option '--expand-environment=no'"),
        );
      }
      if (!Arr.contains(argv, "--")) {
        return Effect.succeed(ended(0, ""));
      }
      const inner = argv.slice(argv.indexOf("--") + 1);
      const expanded =
        literal || systemd === "252"
          ? inner
          : Arr.map(inner, expandedBySystemd(command.options.env ?? {}));
      return real.spawn(ChildProcess.make(expanded[0] ?? "", expanded.slice(1), command.options));
    });
    return { spawner, recorded };
  });

const StringArray = Schema.Array(Schema.String);
const StringRecord = Schema.Record(Schema.String, Schema.String);

const BUDGET_SCRIPT =
  'printf %s "$GOMAXPROCS $RAYON_NUM_THREADS $UV_THREADPOOL_SIZE $VITEST_MAX_WORKERS" >"$0"';

const SUPERVISOR = [process.execPath, new URL("../src/main.ts", import.meta.url).pathname];

const launchedEverything = (
  platform: NodeJS.Platform,
  systemd: Systemd,
  weight: "set" | "denied" = "set",
  mover: Mover = "moves",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const rig = yield* Rig.scoped();
    yield* rig.startCore();
    const dir = `${rig.root}/host`;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    const env = rig.pluginEnv();
    yield* fs.makeDirectory(env.userDir, { recursive: true });
    yield* fs.writeFileString(
      `${env.userDir}/config.json`,
      '{ "compact_at_tokens": 0, "trust": "never" }',
    );
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (made) =>
      made.restore(),
    );
    yield* bin.add("codex", "exit 1");
    yield* bin.add("claude", "exit 0");
    yield* rig.queueOutputs([null]);

    const { spawner, recorded } = yield* recording(systemd, weight, mover, `${rig.root}/proc`);
    const slice = yield* makeWorkSlice(platform).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            COLLIE_SYSTEMD_RUN: "systemd-run",
            COLLIE_PROC: `${rig.root}/proc`,
          }),
        ),
      ),
    );
    const placed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(WorkSlice, slice),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    const configured = ConfigProvider.layer(
      ConfigProvider.fromUnknown({ ...env.raw, COLLIE_HOST: "true" }),
    );

    yield* fs.makeDirectory(`${rig.root}/proc/4242`, { recursive: true });
    yield* fs.writeFileString(
      `${rig.root}/proc/4242/cgroup`,
      "0::/user.slice/user@1000.service/app.slice/app-terminal.scope\n",
    );
    yield* slice.enter(4242);

    const launched = yield* placed(
      Effect.gen(function* () {
        yield* (yield* Agents).launch({
          runId: "r-slice",
          operation: "build",
          role: "implementer",
          workflow: "builds",
          task: null,
          agent: null,
          cwd: rig.projectDir,
          prompt: "Build it.",
          output: `${dir}/output.json`,
          skill: null,
          harness: "codex",
          model: null,
          effort: null,
          permissions: null,
        });
      }).pipe(
        Effect.result,
        Effect.provide(
          Layer.unwrap(configuredAgents(dir, Effect.succeed([]))).pipe(
            Layer.provideMerge(foundationLayer({ dir })),
            Layer.provideMerge(configured),
          ),
        ),
        Effect.scoped,
        Effect.provide(recordsAt(dir)),
      ),
    );

    const checked = (supervisor?: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const wrote = `${rig.root}/threads-${supervisor === undefined ? "plain" : "supervised"}`;
        const exit = yield* placed(
          Effect.gen(function* () {
            const checks = yield* hostCheckProcesses({
              dir,
              installation: `work-slice-test-${process.pid}`,
              sweep: false,
              threads: Effect.succeed(threadEnv(3)),
              ...(supervisor !== undefined && { supervisor }),
            });
            const running = yield* checks.run(
              { run: "r0", name: "unit", by: "collie" },
              {
                executable: "/bin/sh",
                argv: ["-c", BUDGET_SCRIPT, wrote],
                cwd: rig.root,
              },
            );
            return yield* running.exit;
          }).pipe(Effect.scoped, Effect.provide(recordsAt(dir))),
        );
        return {
          argv: Option.getOrElse(
            Option.map(
              Arr.findFirst(recorded, (one) => Arr.contains(one.argv, wrote)),
              (one) => one.argv,
            ),
            () => [],
          ),
          exit,
          wrote: yield* fs.readFileString(wrote).pipe(Effect.orElseSucceed(() => "")),
        };
      });
    const plain = yield* checked();
    const supervised = yield* checked(SUPERVISOR);

    yield* placed(
      startChat(
        new Herdr(env),
        env,
        "herd-slice",
        () => Effect.void,
        ["/bin/collie"],
        () => Effect.succeed(""),
      ),
    );

    const runs = Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.run");
    const named = (chat: boolean) =>
      Option.getOrUndefined(
        Arr.findFirst(runs, (call) => (call.params?.name === CHAT_TERMINAL) === chat),
      );
    const agent = named(false);
    return {
      recorded,
      launched: launched._tag,
      placement: yield* slice.placement,
      plain,
      supervised,
      agentArgv: yield* Schema.decodeUnknownEffect(StringArray)(agent?.params?.argv ?? []),
      agentEnv: yield* Schema.decodeUnknownEffect(StringRecord)(agent?.params?.env ?? {}),
      chatArgv: yield* Schema.decodeUnknownEffect(StringArray)(named(true)?.params?.argv ?? []),
    };
  }).pipe(Effect.scoped);

const systemdCalls = (recorded: ReadonlyArray<Recorded>, command: string) =>
  Arr.map(
    Arr.filter(recorded, (one) => one.argv[0] === command),
    (one) => one.argv,
  );

for (const [systemd, prefix] of [
  ["258", IN_WORK_SLICE],
  ["252", IN_OLD_WORK_SLICE],
] as const) {
  test(`with systemd ${systemd}'s scopes, each agent and Check, supervised or not, runs in its own scope in collie-work.slice weighed 20 once with its thread budget, the host enters collie.slice, and a chat is not placed`, () =>
    runEffect(
      Effect.gen(function* () {
        const seen = yield* launchedEverything("linux", systemd);
        expect(seen.placement).toEqual({ placed: true });
        expect(systemdCalls(seen.recorded, "busctl")).toEqual([ENTERED]);
        expect(systemdCalls(seen.recorded, "systemd-run").slice(0, 2)).toEqual([
          ["systemd-run", "--version"],
          [...Arr.filter(prefix.slice(0, -2), (word) => word !== "--quiet"), "true"],
        ]);

        expect(seen.launched).toBe("Success");
        expect(seen.agentArgv.slice(0, prefix.length)).toEqual(prefix);
        expect(seen.agentArgv[prefix.length]).toBe("codex");
        for (const name of THREAD_VARIABLES) {
          expect(seen.agentEnv[name]).toMatch(/^[0-9]+$/);
        }

        expect(seen.plain.argv).toEqual([
          ...prefix,
          "/bin/sh",
          "-c",
          BUDGET_SCRIPT,
          expect.any(String),
        ]);
        expect(seen.supervised.argv.slice(0, prefix.length + SUPERVISOR.length)).toEqual([
          ...prefix,
          ...SUPERVISOR,
        ]);
        for (const check of [seen.plain, seen.supervised]) {
          expect([check.exit, check.wrote]).toEqual([0, "3 3 3 3"]);
        }

        expect(systemdCalls(seen.recorded, "systemctl")).toEqual([WEIGHED]);
        expect(seen.chatArgv[0]).toBe("claude");
      }),
    ));
}

test("where the work slice's weight cannot be set, its work runs unplaced at normal weight and the placement says why", () =>
  runEffect(
    Effect.gen(function* () {
      const seen = yield* launchedEverything("linux", "258", "denied");
      expect(seen.placement).toEqual({
        placed: false,
        why: expect.stringContaining("Access denied"),
      });
      expect(seen.agentArgv[0]).toBe("codex");
      expect(seen.plain.argv[0]).toBe("/bin/sh");
      expect(seen.supervised.argv[0]).toBe(process.execPath);
      for (const check of [seen.plain, seen.supervised]) {
        expect([check.exit, check.wrote]).toEqual([0, "3 3 3 3"]);
      }
    }),
  ));

test("where the host cannot be moved into collie.slice, its work runs unplaced and the placement says why", () =>
  runEffect(
    Effect.gen(function* () {
      const seen = yield* launchedEverything("linux", "258", "set", "cannot reach the manager");
      expect(seen.placement).toEqual({
        placed: false,
        why: expect.stringContaining("Connection refused"),
      });
      expect(seen.agentArgv[0]).toBe("codex");
      expect(seen.plain.argv[0]).toBe("/bin/sh");
      expect(seen.supervised.argv[0]).toBe(process.execPath);
      for (const check of [seen.plain, seen.supervised]) {
        expect([check.exit, check.wrote]).toEqual([0, "3 3 3 3"]);
      }
    }),
  ));

for (const [mover, why] of [
  ["moves it into collie-work.slice", "collie-work.slice/collie-host-4242.scope"],
  ["fails and its cgroup cannot be read", "/proc/4242/cgroup could not be read"],
] as const) {
  test(`where busctl ${mover}, the host is not in its own scope in collie.slice and its work runs unplaced`, () =>
    runEffect(
      Effect.gen(function* () {
        const seen = yield* launchedEverything("linux", "258", "set", mover);
        expect(seen.placement).toEqual({
          placed: false,
          why: expect.stringContaining(why),
        });
        expect(seen.agentArgv[0]).toBe("codex");
        expect(seen.plain.argv[0]).toBe("/bin/sh");
      }),
    ));
}

test("a systemd 258 whose scope fails to start is never used without --expand-environment=no", () =>
  runEffect(
    Effect.gen(function* () {
      const seen = yield* launchedEverything("linux", "258 without a user manager");
      expect(systemdCalls(seen.recorded, "systemd-run")).toEqual([
        ["systemd-run", "--version"],
        ["systemd-run", "--user", "--scope", "--expand-environment=no", "true"],
      ]);
      expect(seen.placement).toEqual({
        placed: false,
        why: expect.stringContaining("No medium found"),
      });
      expect(seen.plain.argv[0]).toBe("/bin/sh");
    }),
  ));

for (const [platform, systemd] of [
  ["linux", "258 without a user manager"],
  ["darwin", "258"],
] as const) {
  test(`on ${platform} with systemd ${systemd}, nothing is placed in a scope and no weight is set, and agents and Checks still run`, () =>
    runEffect(
      Effect.gen(function* () {
        const seen = yield* launchedEverything(platform, systemd);
        expect(seen.placement.placed).toBe(false);
        expect(
          Arr.filter(
            Arr.map(seen.recorded, (one) => one.argv),
            (argv) => Arr.contains(["systemctl", "busctl"], argv[0] ?? ""),
          ),
        ).toEqual([]);
        expect(seen.launched).toBe("Success");
        expect(seen.agentArgv[0]).toBe("codex");
        expect(seen.plain.argv[0]).toBe("/bin/sh");
        expect(seen.supervised.argv[0]).toBe(process.execPath);
        for (const check of [seen.plain, seen.supervised]) {
          expect([check.exit, check.wrote]).toEqual([0, "3 3 3 3"]);
        }
      }),
    ));
}

const runtimeDir = await runEffect(
  Config.String("XDG_RUNTIME_DIR").pipe(Config.withDefault(""), Effect.orDie),
);
const userManager =
  process.platform === "linux" &&
  (await runEffect(
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${runtimeDir}/systemd/private`)),
  ));

test.skipIf(!userManager)(
  "a host started with the documented `collie host --dir` runs in its own scope in collie.slice",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-work-slice-host-");
        const host = yield* openHost(state, { env: { XDG_RUNTIME_DIR: runtimeDir } });
        const fs = yield* FileSystem.FileSystem;
        const cgroup = yield* fs
          .readFileString(`/proc/${host.child.pid}/cgroup`)
          .pipe(
            Effect.filterOrFail(Str.includes("collie.slice/")),
            Effect.retry({ times: 100, schedule: Schedule.spaced("20 millis") }),
          );
        expect(cgroup).toContain(`/collie.slice/collie-host-${host.child.pid}.scope`);
        yield* host.stop;
      }),
    ),
);
