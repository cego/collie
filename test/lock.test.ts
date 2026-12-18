import { expect, test } from "bun:test";
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Stream,
  flow,
  Result,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  breakStaleLock,
  currentPid,
  holderLives,
  holdsLock,
  lockHolder,
  processStartTime,
  releaseOwnLock,
  withLock,
} from "../src/lock";
import { runEffect } from "./support/effect";

const encodeClaim = flow(
  Schema.encodeResult(
    Schema.fromJsonString(
      Schema.Struct({
        pid: Schema.Finite,
        start: Schema.NullOr(Schema.String),
        token: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  Result.getOrThrow,
);

test("a withLock interrupted just after its claim is written leaves no lock behind", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-claimed-" });
      const lock = `${dir}/held.lock`;
      const claimed = yield* Deferred.make<void>();
      const slowClaim: FileSystem.FileSystem = {
        ...fs,
        writeFileString: (path, data, options) =>
          fs
            .writeFileString(path, data, options)
            .pipe(
              Effect.tap(() =>
                path === lock
                  ? Deferred.succeed(claimed, undefined).pipe(
                      Effect.andThen(Effect.sleep("50 millis")),
                    )
                  : Effect.void,
              ),
            ),
      };

      const holding = yield* Effect.forkChild(
        withLock(lock, Effect.void, Effect.never).pipe(
          Effect.provideService(FileSystem.FileSystem, slowClaim),
        ),
      );
      yield* Deferred.await(claimed);
      yield* Fiber.interrupt(holding);

      expect(yield* fs.exists(lock)).toBe(false);
    }),
  ));

test("a withLock waiting minutes on a live holder ends within a second of being interrupted", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-waiting-" });
      const lock = `${dir}/held.lock`;
      const holder = yield* spawner.spawn(
        ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
      );
      const start = yield* processStartTime(holder.pid);
      yield* fs.writeFileString(lock, `${encodeClaim({ pid: holder.pid, start })}\n`);

      const waiting = yield* Effect.forkChild(
        withLock(lock, Effect.void, Effect.void, Duration.minutes(5)),
      );
      yield* Effect.sleep("200 millis");
      const ended = yield* Fiber.interrupt(waiting).pipe(Effect.timeoutOption("1 second"));

      expect(ended._tag).toBe("Some");
      expect(yield* fs.readFileString(lock)).toContain(`"pid":${holder.pid}`);
    }),
  ));

test("a lock holder that has exited is not living while it waits to be reaped", () =>
  runEffect(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const parent = yield* spawner.spawn(
        ChildProcess.make("sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], { stderr: "ignore" }),
      );
      const line = yield* parent.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runHead,
      );
      const pid = Number(Option.getOrThrow(line));
      const start = yield* processStartTime(pid);
      yield* Effect.sleep("200 millis");

      expect(yield* holderLives({ pid, start })).toBe(false);
    }).pipe(Effect.scoped),
  ));

test("holdsLock and releaseOwnLock distinguish two racing fibers in the same process via token", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-token-" });
      const lock = `${dir}/held.lock`;
      const me = yield* currentPid;
      const start = yield* processStartTime(me);
      yield* fs.writeFileString(lock, `${encodeClaim({ pid: me, start, token: "fiber-a" })}\n`);

      expect(yield* holdsLock(lock, "fiber-a")).toBe(true);
      expect(yield* holdsLock(lock, "fiber-b")).toBe(false);

      yield* releaseOwnLock(lock, "fiber-b");
      expect(yield* fs.exists(lock)).toBe(true);

      yield* releaseOwnLock(lock, "fiber-a");
      expect(yield* fs.exists(lock)).toBe(false);
    }),
  ));

test("holdsLock and releaseOwnLock reject stale holders whose PID was reused with a different start time", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-pid-reuse-" });
      const lock = `${dir}/held.lock`;
      const me = yield* currentPid;
      yield* fs.writeFileString(
        lock,
        `${encodeClaim({ pid: me, start: "1970-01-01T00:00:00.000Z-prior-pid", token: "same" })}\n`,
      );

      expect(yield* holdsLock(lock)).toBe(false);
      expect(yield* holdsLock(lock, "same")).toBe(false);

      yield* releaseOwnLock(lock, "same");
      expect(yield* fs.exists(lock)).toBe(true);
    }),
  ));

test("lockHolder, holdsLock, and releaseOwnLock stay backward-compatible with tokenless lock files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-legacy-" });
      const lock = `${dir}/held.lock`;
      const me = yield* currentPid;
      const start = yield* processStartTime(me);
      yield* fs.writeFileString(lock, `${encodeClaim({ pid: me, start })}\n`);

      const holder = yield* lockHolder(lock);
      expect(holder).toEqual({ pid: me, start });
      expect(yield* holdsLock(lock)).toBe(true);
      expect(yield* holdsLock(lock, "fiber-a")).toBe(false);

      yield* releaseOwnLock(lock, "fiber-a");
      expect(yield* fs.exists(lock)).toBe(true);

      yield* releaseOwnLock(lock);
      expect(yield* fs.exists(lock)).toBe(false);
    }),
  ));

test("breakStaleLock checks holderLives before honoring or overriding a break-guard", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-lock-guard-" });

      const dead = yield* spawner.spawn(
        ChildProcess.make("true", [], { stdout: "ignore", stderr: "ignore" }),
      );
      yield* dead.exitCode;
      const deadClaim = `${encodeClaim({ pid: dead.pid, start: null })}\n`;

      const lockA = `${dir}/a.lock`;
      yield* fs.writeFileString(lockA, deadClaim);
      yield* fs.writeFileString(`${lockA}.break`, deadClaim);
      expect(yield* breakStaleLock(lockA)).toBe(true);
      expect(yield* fs.exists(lockA)).toBe(false);

      const lockB = `${dir}/b.lock`;
      const me = yield* currentPid;
      const start = yield* processStartTime(me);
      yield* fs.writeFileString(lockB, deadClaim);
      yield* fs.writeFileString(
        `${lockB}.break`,
        `${encodeClaim({ pid: me, start, token: "live-breaker" })}\n`,
      );
      const old = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
      yield* fs.utimes(`${lockB}.break`, old, old);

      expect(yield* breakStaleLock(lockB)).toBe(false);
      expect(yield* fs.exists(lockB)).toBe(true);
    }).pipe(Effect.scoped),
  ));
