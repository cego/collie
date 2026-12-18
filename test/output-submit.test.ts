import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { awaitOutput, evictRunOutputs, outputCollected, submitOutput } from "../src/output-submit";
import { runEffect } from "./support/effect";

test("outputCollected releases the validator closure while preserving digest-based idempotency and conflict detection", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-out-submit-" });
      const outputPath = `${dir}/result.json`;
      const runId = "run-gc-1";

      let captured: { readonly payload: Uint8Array } | null = {
        payload: new Uint8Array(4096),
      };
      const weak = new WeakRef(captured);
      const validator = (() => {
        const held = captured;
        return (text: string) => (held.payload.length > 0 && text.length > 0 ? null : "empty");
      })();
      captured = null;

      yield* awaitOutput(runId, "builder", outputPath, validator);
      const firstSubmit = yield* submitOutput(runId, "builder", { ok: true, count: 1 });
      expect(firstSubmit).toBe("accepted");

      const written = yield* fs.readFileString(outputPath);
      yield* outputCollected(runId, "builder", written);

      expect(yield* submitOutput(runId, "builder", { ok: true, count: 1 })).toBe("accepted");

      const conflict = yield* submitOutput(runId, "builder", { ok: true, count: 2 });
      expect(conflict).toContain("was already collected, and this Output differs");

      for (let i = 0; i < 5; i++) {
        Bun.gc(true);
        yield* Effect.yieldNow;
      }
      expect(weak.deref()).toBeUndefined();
    }).pipe(Effect.scoped),
  ));

test("awaiting entries are LRU-bounded across many Runs while hot entries remain accepted", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-out-lru-" });
      const hotRun = "run-hot-1";
      const coldRun = "run-cold-1";
      const hotPath = `${dir}/hot.json`;

      yield* awaitOutput(coldRun, "builder", `${dir}/cold.json`, () => null);
      yield* awaitOutput(hotRun, "builder", hotPath, () => null);
      yield* outputCollected(hotRun, "builder", '{"hot":true}');

      for (let i = 0; i < 600; i++) {
        yield* awaitOutput(`run-fill-${i}`, "builder", `${dir}/f${i}.json`, () => null);
        if (i % 100 === 0) {
          expect(yield* submitOutput(hotRun, "builder", { hot: true })).toBe("accepted");
        }
      }

      const coldReply = yield* submitOutput(coldRun, "builder", { cold: true });
      expect(coldReply).toContain(`No step of ${coldRun} is waiting`);

      expect(yield* submitOutput(hotRun, "builder", { hot: true })).toBe("accepted");

      yield* evictRunOutputs(hotRun);
      expect(yield* submitOutput(hotRun, "builder", { hot: true })).toContain(
        `No step of ${hotRun} is waiting`,
      );
    }).pipe(Effect.scoped),
  ));

test("concurrent submitOutput calls stage to distinct temporary filenames before atomic rename", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-out-race-" });
      const outputPath = `${dir}/out.json`;
      const runId = "run-race-1";

      yield* awaitOutput(runId, "builder", outputPath, () => null);

      const stagedPaths: Array<string> = [];
      const renamedFrom: Array<string> = [];
      const bothWritten = yield* Deferred.make<void>();
      const releaseRename = yield* Deferred.make<void>();

      const wrappedFs: FileSystem.FileSystem = {
        ...realFs,
        writeFileString: (path, data, options) =>
          Effect.gen(function* () {
            stagedPaths.push(path);
            yield* realFs.writeFileString(path, data, options);
            if (stagedPaths.length === 2) {
              yield* Deferred.succeed(bothWritten, undefined);
            }
            yield* Deferred.await(releaseRename);
          }),
        rename: (from, to) =>
          Effect.gen(function* () {
            renamedFrom.push(from);
            yield* realFs.rename(from, to);
          }),
      };

      const first = yield* Effect.forkChild(
        submitOutput(runId, "builder", { attempt: 1 }).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        ),
      );
      const second = yield* Effect.forkChild(
        submitOutput(runId, "builder", { attempt: 2 }).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        ),
      );

      yield* Deferred.await(bothWritten).pipe(Effect.timeout("3 seconds"));
      yield* Deferred.succeed(releaseRename, undefined);

      expect(yield* Fiber.join(first)).toBe("accepted");
      expect(yield* Fiber.join(second)).toBe("accepted");

      expect(stagedPaths).toHaveLength(2);
      expect(stagedPaths[0]).not.toBe(stagedPaths[1]);
      expect(stagedPaths[0]).not.toBe(`${outputPath}.submitted`);
      expect(stagedPaths[1]).not.toBe(`${outputPath}.submitted`);
      expect(renamedFrom).toEqual(expect.arrayContaining(stagedPaths));
    }).pipe(Effect.scoped),
  ));
