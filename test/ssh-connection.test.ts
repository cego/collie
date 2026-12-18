import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { createConnection, createServer } from "node:net";
import type { Server } from "node:net";
import { Clock, Deferred, Effect, Fiber, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import type { Duration } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  controlPath,
  controlPathOf,
  openConnection,
  resolvedHost,
  sshConnection,
} from "../src/ssh-connection";
import { muxArgv, remoteCollie, riderArgv, viaCommand, viaTarget } from "../src/ssh-argv";
import { withLock } from "../src/lock";
import { runEffect } from "./support/effect";
import { freePort, portOf, silentMaster, writeFakeSsh, socketDir } from "./support/fake-ssh";
import { root } from "./support/host";

const vm = { label: "vm-mk", target: "mk@vm-mk" };

const rig = Effect.gen(function* () {
  const dir = yield* socketDir("ssh-");
  const ssh = `${dir}/ssh`;
  const fake = yield* writeFakeSsh(ssh, dir);
  return { dir, state: `${dir}/state`, ssh, fake };
});

const opens = (state: string, ssh: string, bound: Duration.Input = "2 minutes") =>
  Effect.gen(function* () {
    const stderr: Array<string> = [];
    const opened = yield* openConnection(state, vm, {
      ssh,
      said: (text) => Effect.sync(() => void stderr.push(text)),
      bound,
    });
    return { ...opened, stderr: Arr.join(stderr, "") };
  });

// WARNING: forked, so the test can move its clock; `spoke` settles once ssh has said anything or the open has ended.
const opening = (state: string, ssh: string, bound: Duration.Input) =>
  Effect.gen(function* () {
    const said = yield* Deferred.make<void>();
    const fiber = yield* openConnection(state, vm, {
      ssh,
      said: () => Deferred.succeed(said, undefined).pipe(Effect.asVoid),
      bound,
    }).pipe(Effect.forkChild);
    return { fiber, spoke: Effect.raceFirst(Deferred.await(said), Fiber.await(fiber)) };
  });

// WARNING: polled on the live clock: the test clock may move only once the opener sleeps on it, never while a process or file is under way.
const nextSleep = (before = Infinity) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* () {
      for (;;) {
        const next = Arr.findFirst(clock.stateUnsafe().sleeps, ([at]) => at < before);
        if (Option.isSome(next)) {
          return next.value[0];
        }
        yield* clock.withLive(Effect.sleep("1 millis"));
      }
    }),
  );

const run = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [command, ...args] = argv;
    return Number(
      yield* spawner.exitCode(
        ChildProcess.make(command!, args, { stdin: "ignore", extendEnv: true }),
      ),
    );
  }).pipe(Effect.orDie);

test("a Machine's control path is its own, private, and refused where a socket could not bind it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, state, fake } = yield* rig;
      const path = yield* controlPath(state, vm);
      expect(pipe(path, Str.startsWith(`${state}/ssh/`))).toBe(true);
      expect(pipe(path, Str.slice(`${state}/ssh/`.length))).toMatch(/^[0-9a-f]{16}$/);
      expect((yield* fs.stat(`${state}/ssh`)).mode & 0o777).toBe(0o700);
      expect(controlPathOf(state, { ...vm, label: "other" })).not.toBe(path);
      expect(controlPathOf(state, { ...vm, target: "mk@elsewhere" })).not.toBe(path);
      expect(controlPathOf(`${state}x`, vm).length).toBe(path.length + 1);

      const deep = `${dir}/${pipe("d", Str.repeat(80))}`;
      const refused = yield* controlPath(deep, vm).pipe(Effect.flip);
      expect(refused.reason).toContain(controlPathOf(deep, vm));
      expect(yield* fs.exists(`${deep}/ssh`)).toBe(false);
      const unopened = yield* opens(deep, `${dir}/ssh`).pipe(Effect.flip);
      expect(unopened._tag).toBe("HostRefused");
      expect(yield* fake.calls).toEqual([]);
    }),
  ));

test("the opener starts one master, says what it said, and answers the path once it answers", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh, fake } = yield* rig;
      const opened = yield* opens(state, ssh);
      expect(opened).toMatchObject({
        path: controlPathOf(state, vm),
        opened: true,
      });
      expect(opened.stderr).toContain("Authenticated to mk@vm-mk");
      expect(Arr.filter(yield* fake.calls, (line) => pipe(line, Str.startsWith("master")))).toEqual(
        ["master mk@vm-mk"],
      );

      const again = yield* opens(state, ssh);
      expect(again).toMatchObject({ path: opened.path, opened: false });
      expect(
        Arr.filter(yield* fake.calls, (line) => pipe(line, Str.startsWith("master"))),
      ).toHaveLength(1);
    }),
  ));

test("openers in separate processes that come together start one master between them", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, state, ssh, fake } = yield* rig;
      const opener = `${dir}/opener.ts`;
      // WARNING: Outside the repository a bare import would be auto-installed at another version.
      yield* fs.writeFileString(
        opener,
        `import * as BunServices from "${Bun.resolveSync("@effect/platform-bun/BunServices", root)}";
import { Effect } from "${Bun.resolveSync("effect", root)}";
import { openConnection } from "${root}src/ssh-connection.ts";
const [state, ssh, out] = process.argv.slice(2);
const { opened } = await Effect.runPromise(
  openConnection(state!, { label: "${vm.label}", target: "${vm.target}" }, {
    ssh,
    said: () => Effect.void,
  }).pipe(Effect.provide(BunServices.layer)),
);
await Bun.write(out!, String(opened));
`,
      );
      // WARNING: The master it starts keeps a stdout pipe open, so its answer goes to a file.
      const codes = yield* Effect.all(
        Arr.map([0, 1], (one) =>
          Effect.promise(
            () =>
              Bun.spawn(
                [process.execPath, "--no-install", opener, state, ssh, `${dir}/opened-${one}`],
                {
                  stdio: ["ignore", "ignore", "inherit"],
                  env: { ...process.env, TMPDIR: dir },
                },
              ).exited,
          ),
        ),
        { concurrency: "unbounded" },
      );
      expect(codes).toEqual([0, 0]);
      const opened = yield* Effect.forEach([0, 1], (one) =>
        fs.readFileString(`${dir}/opened-${one}`),
      );
      expect(
        Arr.sortWith(
          opened,
          (value) => value,
          (a, b) => pipe(a, Str.localeCompare(b)),
        ),
      ).toEqual(["false", "true"]);
      expect(Arr.filter(yield* fake.calls, (line) => pipe(line, Str.startsWith("master")))).toEqual(
        ["master mk@vm-mk"],
      );
    }),
  ));

test("a master that never answers within the opener's bound fails with what ssh said", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh, fake } = yield* rig;
      yield* fake.hangs(true);
      const { fiber, spoke } = yield* opening(state, ssh, "1 second");
      // WARNING: the bound passes only once ssh has spoken, however slow the fake is to start.
      yield* spoke;
      yield* TestClock.adjust("1 second");
      const failed = yield* Effect.flip(Fiber.join(fiber));
      expect(failed._tag).toBe("MachineUnreachable");
      if (failed._tag === "MachineUnreachable") {
        expect(failed.machine).toBe("vm-mk");
        expect(failed.seen).toContain("Waiting for SSO login");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("waiting on another opener counts against the opener's bound", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh, fake } = yield* rig;
      yield* fake.hangs(true);
      const path = yield* controlPath(state, vm);
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const other = yield* withLock(
        `${path}.lock`,
        Effect.die("the lock was taken"),
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const { fiber, spoke } = yield* opening(state, ssh, "600 millis");
      // WARNING: below 600 ms only the opener's claims sleep; its checks wait on timeouts at the bound and beyond.
      let next = yield* nextSleep(600);
      while (next < 400) {
        yield* TestClock.setTime(next);
        next = yield* nextSleep(600);
      }
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(other);
      yield* TestClock.setTime(400);
      yield* spoke;
      yield* TestClock.adjust("600 millis");
      const failed = yield* Effect.flip(Fiber.join(fiber));
      expect(failed._tag).toBe("MachineUnreachable");
      if (failed._tag === "MachineUnreachable") {
        expect(failed.seen).toContain("no SSH connection within 200ms");
        expect(failed.seen).toContain("Waiting for SSO login");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a lock held past the opener's bound fails the open at the bound, however slow each claim", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh } = yield* rig;
      const path = yield* controlPath(state, vm);
      const held = yield* Deferred.make<void>();
      yield* withLock(
        `${path}.lock`,
        Effect.die("the lock was taken"),
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const claimed = yield* Deferred.make<void>();
      const started = yield* Clock.currentTimeMillis;
      const fiber = yield* opens(state, ssh, "300 millis").pipe(
        Effect.updateService(FileSystem.FileSystem, (fs) => ({
          ...fs,
          writeFileString: (file, data, options) =>
            Deferred.succeed(claimed, undefined).pipe(
              Effect.andThen(Effect.sleep("20 millis")),
              Effect.andThen(fs.writeFileString(file, data, options)),
            ),
        })),
        Effect.flip,
        Effect.forkChild,
      );
      // WARNING: from its first claim on, the opener sleeps only between claims and in their writes.
      yield* Effect.raceFirst(Deferred.await(claimed), Fiber.await(fiber));
      while (fiber.pollUnsafe() === undefined) {
        yield* Effect.raceFirst(
          nextSleep().pipe(Effect.flatMap(TestClock.setTime)),
          Fiber.await(fiber),
        );
      }
      const failed = yield* Fiber.join(fiber);
      expect(failed._tag).toBe("MachineUnreachable");
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(450);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an opener whose master never answers its check fails within its bound", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh } = yield* rig;
      yield* silentMaster(yield* controlPath(state, vm));
      const started = yield* Clock.currentTimeMillis;
      const failed = yield* opens(state, ssh, "300 millis").pipe(Effect.flip);
      expect(failed._tag).toBe("MachineUnreachable");
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1000);
    }),
  ));

test("the host's handle gives up on a master that never answers", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { state, ssh } = yield* rig;
      const path = yield* controlPath(state, vm);
      yield* silentMaster(path);
      const handle = yield* sshConnection(state, vm, ssh, "200 millis");
      const started = yield* Clock.currentTimeMillis;
      expect(yield* handle.check).toBe(false);
      const refused = yield* Effect.scoped(handle.forward(1, 2)).pipe(Effect.flip);
      expect(refused._tag).toBe("HostRefused");
      yield* handle.exit;
      expect(yield* fs.exists(path)).toBe(false);
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(2000);
    }),
  ));

test("the host's handle forwards and cancels only its own port despite SSH config forwards", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh, fake } = yield* rig;
      const handle = yield* sshConnection(state, vm, ssh);
      expect(yield* handle.check).toBe(false);
      const refused = yield* Effect.scoped(handle.forward(1, 2)).pipe(Effect.flip);
      expect(refused._tag).toBe("HostRefused");
      expect(Arr.every(yield* fake.calls, (line) => pipe(line, Str.startsWith("mux ")))).toBe(true);

      yield* fake.configuredForwards(true);
      yield* opens(state, ssh);
      expect(yield* handle.check).toBe(true);
      const far = yield* Effect.acquireRelease(
        Effect.callback<Server>((resume) => {
          const server = createServer((conn) => conn.end("from afar"));
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      const farPort = portOf(far);
      const local = yield* freePort;
      const heard = yield* Effect.scoped(
        handle.forward(local, farPort).pipe(
          Effect.andThen(
            Effect.callback<string>((resume) => {
              let said = "";
              const conn = createConnection({ host: "127.0.0.1", port: local });
              conn.on("data", (chunk) => (said += chunk.toString("utf8")));
              conn.once("close", () => resume(Effect.succeed(said)));
            }),
          ),
        ),
      );
      expect(heard).toBe("from afar");
      const calls = yield* fake.calls;
      const spec = `127.0.0.1:${local}:127.0.0.1:${farPort}`;
      expect(calls).toContain(`mux forward ${spec} mk@vm-mk`);
      expect(calls.at(-1)).toBe(`mux cancel ${spec} mk@vm-mk`);
      expect(Arr.some(calls, (line) => pipe(line, Str.startsWith("configured ")))).toBe(false);
      expect(Arr.filter(calls, (line) => pipe(line, Str.startsWith("master")))).toHaveLength(1);
      expect(
        Arr.some(
          calls,
          (line) => pipe(line, Str.startsWith("login")) || pipe(line, Str.startsWith("ride")),
        ),
      ).toBe(false);
    }),
  ));

test("`exit` ends an open master and its path, and only removes a path left behind by one that ended", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { state, ssh, fake } = yield* rig;
      const { path } = yield* opens(state, ssh);
      const handle = yield* sshConnection(state, vm, ssh);
      yield* handle.exit;
      expect((yield* fake.calls).at(-1)).toBe("mux exit vm-mk");
      expect(yield* fs.exists(path)).toBe(false);

      yield* fs.writeFileString(path, "");
      yield* handle.exit;
      expect(yield* fs.exists(path)).toBe(false);
      expect(Arr.some(yield* fake.calls, (line) => pipe(line, Str.startsWith("login")))).toBe(
        false,
      );
    }),
  ));

test("a session built from the rider argv rides an open master and never logs in where it has gone", () =>
  runEffect(
    Effect.gen(function* () {
      const { state, ssh, fake } = yield* rig;
      const path = controlPathOf(state, vm);
      expect(yield* run(riderArgv(path, vm.target, "true", ssh))).toBe(255);
      expect(Arr.some(yield* fake.calls, (line) => pipe(line, Str.startsWith("login")))).toBe(
        false,
      );

      yield* opens(state, ssh);
      expect(yield* run(riderArgv(path, vm.target, "true", ssh))).toBe(0);
      expect((yield* fake.calls).at(-1)).toBe("ride mk@vm-mk true");
      expect(riderArgv(path, vm.target, "true")).toEqual([
        "ssh",
        "-S",
        path,
        "-o",
        "ControlMaster=no",
        "-o",
        "ProxyCommand=false",
        "-T",
        "--",
        vm.target,
        "true",
      ]);
    }),
  ));

test("a command for a Machine's login shell is quoted word by word", () => {
  expect(remoteCollie(["machine", "it's"])).toBe(
    `exec "\${SHELL:-/bin/sh}" -lc 'exec collie "$@"' collie machine 'it'\\''s'`,
  );
});

test("SSH argv builders place -- directly before targets so leading-dash targets cannot inject options", () => {
  const injected = "-oProxyCommand=id";
  const path = "/tmp/ssh-ctl";

  expect(riderArgv(path, injected, "true")).toEqual([
    "ssh",
    "-S",
    path,
    "-o",
    "ControlMaster=no",
    "-o",
    "ProxyCommand=false",
    "-T",
    "--",
    injected,
    "true",
  ]);

  expect(viaTarget(viaCommand(path, "mk@vm-mk"))).toBe("mk@vm-mk");
  expect(viaTarget(viaCommand(path, injected))).toBe(injected);
  expect(viaCommand(path, injected)).toEndWith(` -T -- '${injected}'`);

  expect(muxArgv("ssh", path, "check", injected)).toEqual([
    "ssh",
    "-F",
    "/dev/null",
    "-S",
    path,
    "-O",
    "check",
    "--",
    injected,
  ]);
  expect(muxArgv("ssh", path, "forward", injected, "-L", "127.0.0.1:1000:127.0.0.1:2000")).toEqual([
    "ssh",
    "-F",
    "/dev/null",
    "-S",
    path,
    "-O",
    "forward",
    "-L",
    "127.0.0.1:1000:127.0.0.1:2000",
    "--",
    injected,
  ]);
});

test("resolvedHost passes -- before the target to ssh -G", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* socketDir("ssh-resolve-");
      const log = `${dir}/argv.txt`;
      const fakeSsh = `${dir}/ssh`;
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf -- '%s\\n' "$@" > '${log}'\necho 'hostname 10.0.0.5'\n`,
        { mode: 0o755 },
      );
      const injected = "-oProxyCommand=id";
      expect(yield* resolvedHost(injected, fakeSsh)).toBe("10.0.0.5");
      const recorded = Arr.filter(
        Str.split(yield* fs.readFileString(log), "\n"),
        (line) => line !== "",
      );
      expect(recorded).toEqual(["-G", "--", injected]);
    }),
  ));

test("openConnection passes -- before the target when opening the SSH master", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* socketDir("ssh-open-");
      const log = `${dir}/argv.txt`;
      const fakeSsh = `${dir}/ssh`;
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\nprintf -- '%s\\n' "$@" >> '${log}'\necho '---' >> '${log}'\nexit 255\n`,
        { mode: 0o755 },
      );
      const injected = { label: "bad", target: "-oProxyCommand=id" };
      yield* openConnection(`${dir}/state`, injected, {
        ssh: fakeSsh,
        said: () => Effect.void,
        bound: "1 second",
      }).pipe(Effect.flip);
      const blocks = Arr.filter(
        Str.split(yield* fs.readFileString(log), "---\n"),
        (block) => block !== "",
      );
      const masterCall = Arr.findFirst(blocks, (block) => pipe(block, Str.startsWith("-M\n")));
      expect(Option.isSome(masterCall)).toBe(true);
      if (Option.isSome(masterCall)) {
        const argv = Arr.filter(Str.split(masterCall.value, "\n"), (line) => line !== "");
        expect(argv.slice(-2)).toEqual(["--", injected.target]);
      }
    }),
  ));
