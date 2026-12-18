import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { clearVerifyCache, environmentOf, installedAt, verifyCacheSizes } from "../src/verify";
import { runEffect } from "./support/effect";

const makeTool = (dir: string, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const at = `${dir}/${name}`;
    yield* fs.writeFileString(at, `#!/bin/sh\n${body}\n`);
    yield* fs.chmod(at, 0o755);
    return at;
  });

test("installedStamp detects additions and changes in node_modules/.bin", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-bin-" });
      yield* fs.makeDirectory(`${root}/node_modules/.bin`, { recursive: true });
      yield* fs.writeFileString(`${root}/node_modules/.bin/tool-a`, "#!/bin/sh\nexit 0\n");

      const first = yield* installedAt(root);
      expect(first).toContain(".bin:");

      yield* fs.writeFileString(`${root}/node_modules/.bin/tool-b`, "#!/bin/sh\nexit 0\n");
      const second = yield* installedAt(root);
      expect(second).not.toBe(first);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("installedStamp detects changes in symlinked packages under node_modules and @scope", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "collie-verify-symlink-" });
      const root = `${base}/repo`;
      const targetPkg = `${base}/target-pkg`;
      const targetScoped = `${base}/target-scoped`;

      yield* fs.makeDirectory(`${root}/node_modules/@acme`, { recursive: true });
      yield* fs.makeDirectory(targetPkg, { recursive: true });
      yield* fs.makeDirectory(targetScoped, { recursive: true });
      yield* fs.writeFileString(`${targetPkg}/package.json`, '{"version":"1.0.0"}\n');
      yield* fs.writeFileString(`${targetScoped}/package.json`, '{"version":"1.0.0"}\n');
      yield* fs.symlink(targetPkg, `${root}/node_modules/linked-pkg`);
      yield* fs.symlink(targetScoped, `${root}/node_modules/@acme/linked-sub`);

      const first = yield* installedAt(root);

      yield* fs.writeFileString(`${targetPkg}/added.js`, "export const x = 1;\n");
      const second = yield* installedAt(root);
      expect(second).not.toBe(first);

      yield* fs.writeFileString(`${targetScoped}/added.js`, "export const y = 2;\n");
      const third = yield* installedAt(root);
      expect(third).not.toBe(second);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("installedAt refuses to cache a scan when node_modules mutates mid-scan", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-verify-toctou-" });
      const modulesDir = `${root}/node_modules`;
      yield* realFs.makeDirectory(`${modulesDir}/pkg-a`, { recursive: true });

      const readDone = yield* Deferred.make<void>();
      const resumeScan = yield* Deferred.make<void>();
      let intercept = true;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === modulesDir && intercept
            ? Effect.gen(function* () {
                intercept = false;
                const snapshot = yield* realFs.readDirectory(target, options);
                yield* Deferred.succeed(readDone, undefined);
                yield* Deferred.await(resumeScan);
                return snapshot;
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(installedAt(root));
        yield* Deferred.await(readDone);

        yield* realFs.makeDirectory(`${modulesDir}/pkg-b`, { recursive: true });
        yield* Deferred.succeed(resumeScan, undefined);

        const midScanResult = yield* Fiber.join(fiber);
        expect(midScanResult).not.toContain("pkg-b:");

        expect(verifyCacheSizes().installed).toBe(0);

        const fresh = yield* installedAt(root);
        expect(fresh).toContain("pkg-b:");
        expect(verifyCacheSizes().installed).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("installedAt refuses to cache a scan when a @scope directory mutates mid-scan", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-verify-scope-toctou-" });
      const acmeDir = `${root}/node_modules/@acme`;
      const betaDir = `${root}/node_modules/@beta`;
      yield* realFs.makeDirectory(`${acmeDir}/pkg-a`, { recursive: true });
      yield* realFs.makeDirectory(`${betaDir}/pkg-b`, { recursive: true });

      const acmeDone = yield* Deferred.make<void>();
      const betaPaused = yield* Deferred.make<void>();
      const resumeBeta = yield* Deferred.make<void>();
      let pausedBeta = false;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) => {
          if (target === acmeDir) {
            return realFs
              .readDirectory(target, options)
              .pipe(Effect.tap(() => Deferred.succeed(acmeDone, undefined)));
          }
          if (target === betaDir && !pausedBeta) {
            pausedBeta = true;
            return Effect.gen(function* () {
              const snapshot = yield* realFs.readDirectory(target, options);
              yield* Deferred.succeed(betaPaused, undefined);
              yield* Deferred.await(resumeBeta);
              return snapshot;
            });
          }
          return realFs.readDirectory(target, options);
        },
      };

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(installedAt(root));
        yield* Deferred.await(acmeDone);
        yield* Deferred.await(betaPaused);
        yield* Effect.sleep("25 millis");

        yield* realFs.makeDirectory(`${acmeDir}/pkg-new`, { recursive: true });
        yield* Deferred.succeed(resumeBeta, undefined);

        const midScan = yield* Fiber.join(fiber);
        expect(midScan).not.toContain("@acme/pkg-new:");
        expect(verifyCacheSizes().installed).toBe(0);

        const fresh = yield* installedAt(root);
        expect(fresh).toContain("@acme/pkg-new:");
        expect(verifyCacheSizes().installed).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }),
  ));

test("installedAt refuses to cache a scan when a symlink target mutates mid-scan", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({
        prefix: "collie-verify-symlink-toctou-",
      });
      const root = `${base}/repo`;
      const targetPkg = `${base}/target-pkg`;
      const betaDir = `${root}/node_modules/@beta`;
      yield* realFs.makeDirectory(`${betaDir}/pkg-b`, { recursive: true });
      yield* realFs.makeDirectory(targetPkg, { recursive: true });
      yield* realFs.writeFileString(`${targetPkg}/package.json`, '{"version":"1.0.0"}\n');
      yield* realFs.symlink(targetPkg, `${root}/node_modules/a-linked`);

      const betaPaused = yield* Deferred.make<void>();
      const resumeBeta = yield* Deferred.make<void>();
      let pausedBeta = false;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) => {
          if (target === betaDir && !pausedBeta) {
            pausedBeta = true;
            return Effect.gen(function* () {
              const snapshot = yield* realFs.readDirectory(target, options);
              yield* Deferred.succeed(betaPaused, undefined);
              yield* Deferred.await(resumeBeta);
              return snapshot;
            });
          }
          return realFs.readDirectory(target, options);
        },
      };

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(installedAt(root));
        yield* Deferred.await(betaPaused);

        yield* realFs.writeFileString(`${targetPkg}/added.js`, "export const x = 1;\n");
        yield* Deferred.succeed(resumeBeta, undefined);

        const midScan = yield* Fiber.join(fiber);
        expect(verifyCacheSizes().installed).toBe(0);

        const fresh = yield* installedAt(root);
        expect(fresh).not.toBe(midScan);
        expect(verifyCacheSizes().installed).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("verification caches are bounded and clearVerifyCache clears digests", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-verify-bounds-" });

      for (let i = 0; i < 270; i += 1) {
        yield* installedAt(`${base}/missing-root-${i}`);
      }
      expect(verifyCacheSizes().installed).toBeLessThanOrEqual(256);

      const tool = yield* makeTool(base, "my-tool", "exit 0");
      let toolReads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFile: (path) =>
          Effect.suspend(() => {
            if (path === tool) {
              toolReads += 1;
            }
            return realFs.readFile(path);
          }),
      };

      yield* Effect.gen(function* () {
        yield* environmentOf(tool, base, { prepare: undefined });
        expect(toolReads).toBe(1);

        yield* environmentOf(tool, base, { prepare: undefined });
        expect(toolReads).toBe(1);

        clearVerifyCache();
        yield* environmentOf(tool, base, { prepare: undefined });
        expect(toolReads).toBe(2);
      }).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
    }).pipe(Effect.provide(TestClock.layer())),
  ));
