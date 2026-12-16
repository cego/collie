import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import type { Duration } from "effect";
import { Config, Effect, Fiber, FileSystem, Option, Schedule, Schema } from "effect";
import { connect, frontDoor, ownerOf, socketOf } from "../src/host";
import { parseJson, stringifyJson } from "../src/json";
import { holderLives, processStartTime } from "../src/lock";
import { exec, startDetached } from "./support/command";
import { runEffect, suiteEnv } from "./support/effect";
import { stopHost } from "./support/host";
import { collieCommand } from "./support/world";

const ROOT = new URL("../", import.meta.url).pathname;

const answers = (state: string, within: Duration.Input) =>
  Effect.scoped(
    frontDoor(socketOf(state)).pipe(Effect.flatMap((door) => door.declare({ frontDoor: "cli" }))),
  ).pipe(
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.timeoutOption(within),
    Effect.map(Option.isSome),
  );

const answeringPid = (state: string) =>
  Effect.scoped(connect(state).pipe(Effect.flatMap((client) => client.identity()))).pipe(
    Effect.map((who) => who.pid),
  );

const stateDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-restart-" });
  const state = `${home}/state`;
  yield* fs.makeDirectory(state);
  yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
  const env = {
    PATH: yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin")),
    HOME: home,
    ...(yield* suiteEnv),
    COLLIE_ROOT: ROOT,
    COLLIE_STATE_DIR: state,
  };
  return { home, state, env };
});

const holdMarker = (state: string, pid: number, start: string | null) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.writeFileString(`${state}/host.restarting`, `${stringifyJson({ pid, start })}\n`),
  );

const Said = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
});
const Seen = Schema.Struct({ pid: Schema.Int });
const Restarted = Schema.Struct({
  data: Schema.Struct({ before: Schema.NullOr(Seen), after: Seen }),
});

const collieJson = (
  args: ReadonlyArray<string>,
  home: string,
  env: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const ran = yield* exec([...(yield* collieCommand), "--json", ...args], { cwd: home, env });
    return { exitCode: ran.exitCode, said: parseJson(Said, ran.stdout), stdout: ran.stdout };
  });

test.skipIf(process.platform !== "linux")(
  "a client that finds a restart's marker held starts no host and is answered by the host started after",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { home, state, env } = yield* stateDir;
        yield* holdMarker(state, process.pid, yield* processStartTime(process.pid));
        const client = yield* collieJson(["task", "list"], home, env).pipe(Effect.forkScoped);

        expect(yield* answers(state, "8 seconds")).toBe(false);

        const host = yield* startDetached([
          "env",
          ...Arr.map(Rec.toEntries(env), ([name, value]) => `${name}=${value}`),
          ...(yield* collieCommand),
          "host",
          "--dir",
          state,
        ]);
        expect((yield* Fiber.join(client)).said.ok).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(host);
      }).pipe(Effect.scoped),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a marker whose holder is dead does not hold a client off",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { home, state, env } = yield* stateDir;
        yield* holdMarker(state, process.pid, "not this process's start");

        expect((yield* collieJson(["task", "list"], home, env)).said.ok).toBe(true);
      }).pipe(Effect.scoped),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a client waiting on a marker whose holder dies starts a host itself",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { home, state, env } = yield* stateDir;
        const pid = yield* startDetached(["sleep", "4"]);
        const start = yield* processStartTime(pid);
        expect(yield* holderLives({ pid, start })).toBe(true);
        yield* holdMarker(state, pid, start);

        expect(
          (yield* collieJson(["task", "list"], home, env)).said.error?.message,
        ).toBeUndefined();
      }).pipe(Effect.scoped),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a client that finds the marker unreadable says so instead of waiting",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, state, env } = yield* stateDir;
        yield* holdMarker(state, process.pid, yield* processStartTime(process.pid));
        yield* fs.chmod(`${state}/host.restarting`, 0o000);

        const listed = yield* collieJson(["task", "list"], home, env);

        expect(listed.said.error?.message).toContain(`${state}/host.restarting cannot be read`);
      }).pipe(Effect.scoped),
    ),
);

const gated = (gate: string, collie: ReadonlyArray<string>) =>
  stringifyJson([
    "/bin/sh",
    "-c",
    'touch "$0.waiting"; until [ -e "$0" ]; do sleep 0.05; done; exec "$@"',
    gate,
    ...collie,
  ]);

test.skipIf(process.platform !== "linux")(
  "a restart begun while a client's host is starting reports its own host, with its environment",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, state, env } = yield* stateDir;
        const collie = yield* collieCommand;
        const clientGate = `${home}/client.gate`;
        const restartGate = `${home}/restart.gate`;
        const exists = (path: string) =>
          fs.exists(path).pipe(
            Effect.flatMap((there) => (there ? Effect.void : Effect.fail("absent"))),
            Effect.retry(Schedule.spaced("20 millis")),
          );

        const client = yield* collieJson(["task", "list"], home, {
          ...env,
          COLLIE_HOST: gated(clientGate, collie),
        }).pipe(Effect.forkScoped);
        yield* exists(`${clientGate}.waiting`).pipe(Effect.timeout("10 seconds"));
        const restart = yield* collieJson(["host", "restart"], home, {
          ...env,
          COLLIE_HOST: gated(restartGate, collie),
          COLLIE_RESTART_PROBE: "carried",
        }).pipe(Effect.forkScoped);
        yield* exists(`${restartGate}.waiting`).pipe(Effect.timeoutOption("2 seconds"));
        yield* fs.writeFileString(clientGate, "");
        yield* Fiber.join(client);
        yield* fs.writeFileString(restartGate, "");
        const restarted = yield* Fiber.join(restart);

        expect(restarted.said.error?.message).toBeUndefined();
        const { after } = parseJson(Restarted, restarted.stdout).data;
        expect((yield* ownerOf(state))?.pid).toBe(after.pid);
        expect(yield* answeringPid(state)).toBe(after.pid);
        const environ = Str.split(yield* fs.readFileString(`/proc/${after.pid}/environ`), "\0");
        expect(environ).toContain("COLLIE_RESTART_PROBE=carried");
      }).pipe(Effect.scoped),
    ),
);

test.skipIf(process.platform !== "linux")(
  "a restart whose host answers under another pid than the one it started says so",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { home, state, env } = yield* stateDir;
        const wrapped = ["/bin/sh", "-c", '"$@" & wait', "sh", ...(yield* collieCommand)];

        const restarted = yield* collieJson(["host", "restart"], home, {
          ...env,
          COLLIE_HOST: stringifyJson(wrapped),
        });

        expect(restarted.exitCode).not.toBe(0);
        const owner = yield* ownerOf(state);
        expect(owner).not.toBeNull();
        expect(restarted.said.error?.message).toContain(
          `pid ${owner?.pid} answers for ${state} but did not start with this restart's environment`,
        );
      }).pipe(Effect.scoped),
    ),
);

test("stopping a host whose holder died without releasing its lock ends at once", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-dead-holder-" });
      const gone = Bun.spawn(["true"]);
      yield* Effect.promise(() => gone.exited);
      yield* fs.writeFileString(`${state}/host.lock`, `{"pid":${gone.pid},"start":null}\n`);

      const stopped = yield* stopHost(state).pipe(Effect.timeoutOption("2 seconds"));

      expect(Option.isSome(stopped)).toBe(true);
    }).pipe(Effect.scoped),
  ));

const envValue = (environ: ReadonlyArray<string>, name: string) =>
  Option.getOrUndefined(
    Option.map(
      Arr.findFirst(environ, (entry) => Str.startsWith(`${name}=`)(entry)),
      Str.slice(name.length + 1),
    ),
  );

test.skipIf(process.platform !== "linux")(
  "initial start and restart launch the host through a login shell, preserving arguments and owning PID",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-login-" });
        const state = `${home}/state dir`;
        const extraBin = `${home}/extra-bin`;
        const probe = `${extraBin}/collie-login-probe`;
        const fakeShell = `${home}/fake-shell`;
        yield* fs.makeDirectory(state);
        yield* fs.makeDirectory(extraBin);
        yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
        yield* fs.writeFileString(probe, "#!/bin/sh\necho ok\n");
        yield* fs.chmod(probe, 0o755);
        yield* fs.writeFileString(
          fakeShell,
          `#!/bin/sh\n[ "$1" = "-lc" ] || exit 99\nshift\nexport PATH="${extraBin}:$PATH"\nexec /bin/sh -c "$@"\n`,
        );
        yield* fs.chmod(fakeShell, 0o755);
        const env = {
          PATH: yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin")),
          HOME: home,
          SHELL: fakeShell,
          ...(yield* suiteEnv),
          COLLIE_ROOT: ROOT,
          COLLIE_STATE_DIR: state,
        };

        const initial = yield* collieJson(["task", "list"], home, env);
        expect(initial.said.error?.message).toBeUndefined();
        const firstOwner = yield* ownerOf(state);
        expect(firstOwner).not.toBeNull();
        const firstPid = firstOwner?.pid ?? 0;
        const firstEnv = Str.split(yield* fs.readFileString(`/proc/${firstPid}/environ`), "\0");
        const firstPath = envValue(firstEnv, "PATH") ?? "";
        expect(Bun.which("collie-login-probe", { PATH: firstPath })).toBe(probe);
        const firstCmd = Arr.filter(
          Str.split(yield* fs.readFileString(`/proc/${firstPid}/cmdline`), "\0"),
          Boolean,
        );
        expect(firstCmd.slice(-3)).toEqual(["host", "--dir", yield* fs.realPath(state)]);

        const restarted = yield* collieJson(["host", "restart"], home, env);
        expect(restarted.said.error?.message).toBeUndefined();
        const { before, after } = parseJson(Restarted, restarted.stdout).data;
        expect(before?.pid).toBe(firstPid);
        expect(after.pid).not.toBe(firstPid);
        expect((yield* ownerOf(state))?.pid).toBe(after.pid);
        expect(yield* answeringPid(state)).toBe(after.pid);
        const nextEnv = Str.split(yield* fs.readFileString(`/proc/${after.pid}/environ`), "\0");
        const nextPath = envValue(nextEnv, "PATH") ?? "";
        expect(Bun.which("collie-login-probe", { PATH: nextPath })).toBe(probe);
        const nextCmd = Arr.filter(
          Str.split(yield* fs.readFileString(`/proc/${after.pid}/cmdline`), "\0"),
          Boolean,
        );
        expect(nextCmd.slice(-3)).toEqual(["host", "--dir", yield* fs.realPath(state)]);
      }).pipe(Effect.scoped),
    ),
);

test.skipIf(process.platform !== "linux")(
  "the host still starts with the caller's environment when SHELL is unset or unsupported",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, state, env } = yield* stateDir;

        const initial = yield* collieJson(["task", "list"], home, {
          ...env,
          COLLIE_CALLER_PROBE: "from-caller",
        });
        expect(initial.said.error?.message).toBeUndefined();
        const firstPid = (yield* ownerOf(state))?.pid ?? 0;
        const firstEnv = Str.split(yield* fs.readFileString(`/proc/${firstPid}/environ`), "\0");
        expect(firstEnv).toContain("COLLIE_CALLER_PROBE=from-caller");

        const fish = `${home}/fish`;
        yield* fs.writeFileString(fish, "#!/bin/sh\nexit 99\n");
        yield* fs.chmod(fish, 0o755);
        const restarted = yield* collieJson(["host", "restart"], home, {
          ...env,
          SHELL: fish,
          COLLIE_CALLER_PROBE: "from-unsupported",
        });
        expect(restarted.said.error?.message).toBeUndefined();
        const { after } = parseJson(Restarted, restarted.stdout).data;
        const nextEnv = Str.split(yield* fs.readFileString(`/proc/${after.pid}/environ`), "\0");
        expect(nextEnv).toContain("COLLIE_CALLER_PROBE=from-unsupported");
      }).pipe(Effect.scoped),
    ),
);
