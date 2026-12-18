import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, PlatformError } from "effect";
import { atomicWriteString } from "../src/atomic-write";
import { stringifyJson } from "../src/json";
import { runEffect } from "./support/effect";

const tmpFilesIn = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(dir);
    return Arr.filter(entries, (name) => pipe(name, Str.endsWith(".tmp")));
  });

const injectedError = (method: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    description: `injected ${method} failure`,
  });

test("concurrent fibers writing to the same path never collide, leave a complete payload, and leave no temp files", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-race-" });
      const target = `${dir}/state.json`;

      const seenTemps = new Set<string>();
      const yieldingFs: FileSystem.FileSystem = {
        ...realFs,
        writeFileString: (path, data, options) => {
          seenTemps.add(path);
          return realFs.writeFileString(path, data, options).pipe(Effect.tap(Effect.yieldNow));
        },
        rename: (oldPath, newPath) =>
          Effect.yieldNow.pipe(Effect.andThen(realFs.rename(oldPath, newPath))),
      };

      const payloads = Arr.map(
        Arr.range(1, 32),
        (i) => `${stringifyJson({ writer: i, padding: pipe("x", Str.repeat(256)) })}\n`,
      );

      yield* Effect.forEach(payloads, (payload) => atomicWriteString(target, payload), {
        concurrency: "unbounded",
      }).pipe(Effect.provideService(FileSystem.FileSystem, yieldingFs));

      expect(seenTemps.size).toBe(payloads.length);
      const finalContent = yield* realFs.readFileString(target);
      expect(payloads).toContain(finalContent);
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("cleans up temp files and preserves the existing target when write, chmod, or rename fails", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-fail-" });
      const target = `${dir}/target.txt`;
      yield* realFs.writeFileString(target, "original\n");

      const failingWriteFs: FileSystem.FileSystem = {
        ...realFs,
        writeFileString: (path, data, options) =>
          realFs
            .writeFileString(path, pipe(data, Str.slice(0, 3)), options)
            .pipe(Effect.andThen(Effect.fail(injectedError("writeFileString")))),
      };
      const writeErr = yield* atomicWriteString(target, "replacement\n").pipe(
        Effect.provideService(FileSystem.FileSystem, failingWriteFs),
        Effect.flip,
      );
      expect(writeErr._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
      expect(yield* realFs.readFileString(target)).toBe("original\n");

      const failingChmodFs: FileSystem.FileSystem = {
        ...realFs,
        chmod: () => Effect.fail(injectedError("chmod")),
      };
      const chmodErr = yield* atomicWriteString(target, "secret\n", { mode: 0o600 }).pipe(
        Effect.provideService(FileSystem.FileSystem, failingChmodFs),
        Effect.flip,
      );
      expect(chmodErr._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
      expect(yield* realFs.readFileString(target)).toBe("original\n");

      const failingRenameFs: FileSystem.FileSystem = {
        ...realFs,
        rename: () => Effect.fail(injectedError("rename")),
      };
      const renameErr = yield* atomicWriteString(target, "replacement\n").pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs),
        Effect.flip,
      );
      expect(renameErr._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
      expect(yield* realFs.readFileString(target)).toBe("original\n");
    }),
  ));

test("cleans up temp file when interrupted before rename completes", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-interrupt-" });
      const target = `${dir}/target.txt`;
      yield* realFs.writeFileString(target, "before\n");

      const enteredRename = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();

      const blockingRenameFs: FileSystem.FileSystem = {
        ...realFs,
        rename: (oldPath, newPath) =>
          Deferred.succeed(enteredRename, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(realFs.rename(oldPath, newPath)),
          ),
      };

      const fiber = yield* atomicWriteString(target, "after\n").pipe(
        Effect.provideService(FileSystem.FileSystem, blockingRenameFs),
        Effect.forkChild,
      );

      yield* Deferred.await(enteredRename);
      expect((yield* tmpFilesIn(dir)).length).toBe(1);

      yield* Fiber.interrupt(fiber);

      expect(yield* tmpFilesIn(dir)).toEqual([]);
      expect(yield* realFs.readFileString(target)).toBe("before\n");
    }),
  ));

test("enforces mode 0o600 on the renamed file regardless of a looser umask", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-mode-" });
      const target = `${dir}/peers.json`;

      const looseWriteFs: FileSystem.FileSystem = {
        ...realFs,
        writeFileString: (path, data) => realFs.writeFileString(path, data, { mode: 0o666 }),
      };

      const previousUmask = process.umask(0o000);
      try {
        yield* atomicWriteString(target, '{"peers":[]}\n', { mode: 0o600 }).pipe(
          Effect.provideService(FileSystem.FileSystem, looseWriteFs),
        );
      } finally {
        process.umask(previousUmask);
      }

      const info = yield* realFs.stat(target);
      expect(info.mode & 0o777).toBe(0o600);
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("creates missing parent directories when makeDirectory is true", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-atomic-mkdir-" });
      const target = `${dir}/nested/deep/file.json`;

      yield* atomicWriteString(target, '{"ok":true}\n', { makeDirectory: true });

      expect(yield* fs.readFileString(target)).toBe('{"ok":true}\n');
      expect(yield* tmpFilesIn(`${dir}/nested/deep`)).toEqual([]);
    }),
  ));
