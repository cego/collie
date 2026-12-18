import { expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, FileSystem } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { shell } from "../src/mr";
import {
  clearVerifyCache,
  collect,
  environmentOf,
  installedAt,
  verifyCacheSizes,
} from "../src/verify";
import { runEffect } from "./support/effect";
import { until } from "./support/host";

const makeRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-conc-" });
  const git = (args: ReadonlyArray<string>) => shell("git", [...args], repo);
  yield* git(["init", "-q"]);
  yield* git(["config", "user.email", "t@e.com"]);
  yield* git(["config", "user.name", "t"]);
  yield* fs.writeFileString(`${repo}/.gitignore`, "node_modules/\n");
  yield* fs.writeFileString(`${repo}/package.json`, "{}\n");
  yield* git(["add", "-A"]);
  yield* git(["commit", "-qm", "init"]);
  yield* fs.makeDirectory(`${repo}/node_modules/pkg-a`, { recursive: true });
  yield* fs.writeFileString(`${repo}/node_modules/pkg-a/package.json`, "{}\n");
  return repo;
});

const makeTool = (dir: string, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const at = `${dir}/${name}`;
    yield* fs.writeFileString(at, `#!/bin/sh\n${body}\n`);
    yield* fs.chmod(at, 0o755);
    return at;
  });

test("installedAt leader interruption does not interrupt sibling waiter and clearVerifyCache blocks stale writes", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const repo = yield* makeRepo;
      const modulesDir = `${repo}/node_modules`;

      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let scans = 0;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === modulesDir
            ? Effect.gen(function* () {
                scans += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return yield* realFs.readDirectory(target, options);
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const leader = yield* Effect.forkChild(installedAt(repo));
        yield* Deferred.await(started);

        const waiter = yield* Effect.forkChild(installedAt(repo));
        yield* Effect.yieldNow;

        yield* Fiber.interrupt(leader);
        expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);

        yield* Deferred.succeed(gate, undefined);
        const result = yield* Fiber.join(waiter);
        expect(result).toContain("pkg-a:");
        expect(scans).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));

      clearVerifyCache();
      const clearStarted = yield* Deferred.make<void>();
      const clearGate = yield* Deferred.make<void>();
      let blockFirst = true;

      const clearFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === modulesDir && blockFirst
            ? Effect.gen(function* () {
                blockFirst = false;
                const snapshot = yield* realFs.readDirectory(target, options);
                yield* Deferred.succeed(clearStarted, undefined);
                yield* Deferred.await(clearGate);
                return snapshot;
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const stale = yield* Effect.forkChild(installedAt(repo));
        yield* Deferred.await(clearStarted);

        yield* realFs.makeDirectory(`${repo}/node_modules/pkg-b`, { recursive: true });
        clearVerifyCache();

        const fresh = yield* installedAt(repo);
        expect(fresh).toContain("pkg-b:");

        yield* Deferred.succeed(clearGate, undefined);
        const staleResult = yield* Fiber.join(stale);
        expect(staleResult).not.toContain("pkg-b:");

        expect(yield* installedAt(repo)).toContain("pkg-b:");
      }).pipe(Effect.provideService(FileSystem.FileSystem, clearFs));
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("environmentOf and packageRoots leader interruption do not interrupt concurrent waiters", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* makeRepo;
      const runDir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-verify-env-" });
      const execA = yield* makeTool(runDir, "tool-a", "exit 0 # a");
      const execB = yield* makeTool(runDir, "tool-b", "exit 0 # b");

      const envStarted = yield* Deferred.make<void>();
      const envGate = yield* Deferred.make<void>();
      const modulesDir = `${repo}/node_modules`;
      let envScans = 0;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === modulesDir
            ? Effect.gen(function* () {
                envScans += 1;
                yield* Deferred.succeed(envStarted, undefined);
                yield* Deferred.await(envGate);
                return yield* realFs.readDirectory(target, options);
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const leader = yield* Effect.forkChild(environmentOf(execA, repo));
        yield* Deferred.await(envStarted);

        const waiter = yield* Effect.forkChild(environmentOf(execA, repo));
        yield* Effect.sleep("30 millis");

        yield* Fiber.interrupt(leader);
        expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);

        yield* Deferred.succeed(envGate, undefined);
        const env = yield* Fiber.join(waiter);
        expect(env).toBeString();
        expect(envScans).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));

      clearVerifyCache();
      const pkgStarted = yield* Deferred.make<void>();
      const pkgGate = yield* Deferred.make<void>();
      let lsFilesCalls = 0;

      const gatedSpawner = ChildProcessSpawner.make((command) => {
        if (
          command._tag === "StandardCommand" &&
          command.command === "git" &&
          command.args[0] === "ls-files"
        ) {
          return Effect.gen(function* () {
            lsFilesCalls += 1;
            yield* Deferred.succeed(pkgStarted, undefined);
            yield* Deferred.await(pkgGate);
            return yield* realSpawner.spawn(command);
          });
        }
        return realSpawner.spawn(command);
      });

      yield* Effect.gen(function* () {
        const leader = yield* Effect.forkChild(environmentOf(execA, repo));
        yield* Deferred.await(pkgStarted);

        const waiter = yield* Effect.forkChild(environmentOf(execB, repo));
        yield* Effect.sleep("50 millis");

        yield* Fiber.interrupt(leader);
        expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);

        yield* Deferred.succeed(pkgGate, undefined);
        const env = yield* Fiber.join(waiter);
        expect(env).toBeString();
        expect(lsFilesCalls).toBe(1);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner));
    }),
  ));

test("collect exits waiter promptly on waiter interruption without looping, while leader completes normally", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* makeRepo;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-collect-" });
      const runDir = `${tmp}/run`;
      const startedFile = `${tmp}/started`;
      const releaseFile = `${tmp}/release`;

      const what = {
        run: "r1",
        name: "slow-check",
        executable: "sh",
        argv: [
          "-c",
          `touch ${startedFile}; while [ ! -f ${releaseFile} ]; do sleep 0.02; done; exit 0`,
        ],
        cwd: repo,
        by: "collie" as const,
      };

      const leader = yield* Effect.forkScoped(collect(runDir, what));
      yield* until(() => fs.exists(startedFile), Boolean);

      const waiterSaid = yield* Deferred.make<void>();
      let saidCount = 0;
      const silentWaiter = yield* Effect.forkChild(collect(runDir, what));
      const echoWaiter = yield* Effect.forkChild(
        collect(runDir, what, {
          stdout: () => Effect.void,
          stderr: () => Effect.void,
          said: () =>
            Effect.sync(() => {
              saidCount += 1;
            }).pipe(Effect.andThen(Deferred.succeed(waiterSaid, undefined))),
        }),
      );
      yield* Deferred.await(waiterSaid);
      yield* Effect.sleep("50 millis");

      yield* Fiber.interrupt(echoWaiter).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(echoWaiter))).toBe(true);
      expect(saidCount).toBe(1);

      yield* Fiber.interrupt(silentWaiter).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(silentWaiter))).toBe(true);

      yield* fs.writeFileString(releaseFile, "");
      const record = yield* Fiber.join(leader);
      expect(record.result).toBe("pass");
      expect(record.answered).toBeUndefined();
    }),
  ));

test("packageRoots replaces its entry per root when the git index changes instead of leaking per stamp", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* makeRepo;
      const runDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-roots-" });
      const exec = yield* makeTool(runDir, "tool", "exit 0");

      yield* environmentOf(exec, repo);
      expect(verifyCacheSizes().packageRoots).toBe(1);

      yield* fs.makeDirectory(`${repo}/packages/a`, { recursive: true });
      yield* fs.writeFileString(`${repo}/packages/a/package.json`, "{}\n");
      yield* shell("git", ["add", "-A"], repo);

      yield* environmentOf(exec, repo);
      expect(verifyCacheSizes().packageRoots).toBe(1);

      yield* fs.makeDirectory(`${repo}/packages/b`, { recursive: true });
      yield* fs.writeFileString(`${repo}/packages/b/package.json`, "{}\n");
      yield* shell("git", ["add", "-A"], repo);

      yield* environmentOf(exec, repo);
      expect(verifyCacheSizes().packageRoots).toBe(1);
    }),
  ));

test("collect removes a waiter asker if interrupted during echo.said", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* makeRepo;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-echo-" });
      const runDir = `${tmp}/run`;
      const startedFile = `${tmp}/started`;
      const releaseFile = `${tmp}/release`;

      const what = {
        run: "r1",
        name: "slow-echo-check",
        executable: "sh",
        argv: [
          "-c",
          `touch ${startedFile}; while [ ! -f ${releaseFile} ]; do sleep 0.02; done; exit 0`,
        ],
        cwd: repo,
        by: "collie" as const,
      };

      const leader = yield* Effect.forkScoped(collect(runDir, what));
      yield* until(() => fs.exists(startedFile), Boolean);

      const inEcho = yield* Deferred.make<void>();
      const waiter = yield* Effect.forkChild(
        collect(runDir, what, {
          stdout: () => Effect.void,
          stderr: () => Effect.void,
          said: () => Deferred.succeed(inEcho, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      );
      yield* Deferred.await(inEcho);

      yield* Fiber.interrupt(waiter).pipe(Effect.timeout("500 millis"));
      expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);

      yield* fs.writeFileString(releaseFile, "");
      const record = yield* Fiber.join(leader);
      expect(record.result).toBe("pass");
      expect(record.answered).toBeUndefined();
    }),
  ));

test("packageRoots starts a fresh flight when the git index stamp changes during an older flight", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* makeRepo;
      const runDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-stamp-" });
      const execA = yield* makeTool(runDir, "tool-a", "exit 0 # a");
      const execB = yield* makeTool(runDir, "tool-b", "exit 0 # b");

      const firstStarted = yield* Deferred.make<void>();
      const firstGate = yield* Deferred.make<void>();
      let lsFilesCalls = 0;

      const gatedSpawner = ChildProcessSpawner.make((command) => {
        if (
          command._tag === "StandardCommand" &&
          command.command === "git" &&
          command.args[0] === "ls-files"
        ) {
          lsFilesCalls += 1;
          if (lsFilesCalls === 1) {
            return Effect.gen(function* () {
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(firstGate);
              return yield* realSpawner.spawn(command);
            });
          }
        }
        return realSpawner.spawn(command);
      });

      yield* Effect.gen(function* () {
        const older = yield* Effect.forkChild(environmentOf(execA, repo));
        yield* Deferred.await(firstStarted);

        yield* fs.makeDirectory(`${repo}/packages/added`, { recursive: true });
        yield* fs.writeFileString(`${repo}/packages/added/package.json`, "{}\n");
        yield* fs.makeDirectory(`${repo}/packages/added/node_modules/pkg-c`, { recursive: true });
        yield* shell("git", ["add", "-A"], repo);

        const newerEnv = yield* environmentOf(execB, repo).pipe(Effect.timeout("2 seconds"));
        expect(lsFilesCalls).toBe(2);
        expect(newerEnv).toBeString();

        yield* Deferred.succeed(firstGate, undefined);
        yield* Fiber.join(older);

        const cachedEnv = yield* environmentOf(execB, repo);
        expect(cachedEnv).toBe(newerEnv);
        expect(lsFilesCalls).toBe(2);
        expect(verifyCacheSizes().packageRoots).toBe(1);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, gatedSpawner));
    }),
  ));
