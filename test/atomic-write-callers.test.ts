import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { DateTime, Effect, FileSystem, PlatformError } from "effect";
import { writeChat } from "../src/chat";
import { JOURNAL, sweep } from "../src/cleanup";
import { append as appendConversation } from "../src/conversation";
import { trimUsage } from "../src/desktop";
import { breakStaleLock } from "../src/file-lock";
import { EMPTY_DEFAULTS, writeDefaults } from "../src/intent";
import { stringifyJson } from "../src/json";
import { KEEP as NEWS_KEEP, append as appendNews } from "../src/news";
import { writePeers } from "../src/peers";
import { runEffect } from "./support/effect";
import { recordsAt } from "./support/records";

const tmpFilesIn = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(dir);
    return Arr.filter(entries, (name) => pipe(name, Str.endsWith(".tmp")));
  });

const failingRenameFs = (realFs: FileSystem.FileSystem) =>
  ({
    ...realFs,
    rename: () =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "rename",
          description: "injected rename failure",
        }),
      ),
  }) satisfies FileSystem.FileSystem;

test("chat writeChat leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-chat-" });
      const file = `${dir}/chat.json`;

      const err = yield* writeChat(file, {
        harness: "claude",
        agent: "agent-1",
        sessions: {},
        startedAt: "2026-01-01T00:00:00.000Z",
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)), Effect.flip);

      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("cleanup trimJournal leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-cleanup-" });
      const journal = `${dir}/${JOURNAL}`;
      const oldLine = stringifyJson({
        at: "2020-01-01T00:00:00.000Z",
        by: "host",
        kind: "generation",
        target: `${dir}/old`,
        bytes: 12,
        reason: "old",
      });
      yield* realFs.writeFileString(journal, `${oldLine}\n`);

      yield* sweep([], dir, "host").pipe(
        Effect.provide(recordsAt(dir)),
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
      );

      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("conversation append leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-conversation-" });
      const file = `${dir}/conversation.jsonl`;

      const err = yield* appendConversation(file, { role: "human", text: "hello" }).pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
        Effect.flip,
      );

      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("desktop trimUsage leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-desktop-" });
      const target = `${dir}/usage.jsonl`;
      yield* realFs.writeFileString(target, "before\n");

      yield* trimUsage({ target, kept: ["after"] }).pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
      );

      expect(yield* tmpFilesIn(dir)).toEqual([]);
      expect(yield* realFs.readFileString(target)).toBe("before\n");
    }),
  ));

test("intent writeDefaults leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-intent-" });
      const file = `${dir}/defaults.json`;

      const err = yield* writeDefaults(file, EMPTY_DEFAULTS).pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
        Effect.flip,
      );

      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("peers writePeers enforces mode 0o600 and leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-peers-" });

      const previousUmask = process.umask(0o000);
      try {
        yield* writePeers(dir, []);
      } finally {
        process.umask(previousUmask);
      }

      const info = yield* realFs.stat(`${dir}/peers.json`);
      expect(info.mode & 0o777).toBe(0o600);

      const err = yield* writePeers(dir, []).pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
        Effect.flip,
      );
      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("news trim leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-news-" });
      const file = `${dir}/news.jsonl`;
      const lines = Arr.map(Arr.range(1, NEWS_KEEP + 2), (i) =>
        stringifyJson({
          kind: "item",
          key: `k-${i}`,
          run: "run-1",
          text: `item ${i}`,
          at: "2026-01-01T00:00:00.000Z",
          significance: "routine",
        }),
      );
      const superseded = Arr.map(Arr.range(1, 5), (i) =>
        stringifyJson({
          kind: "superseded",
          key: `k-${i}`,
          at: "2026-01-01T00:00:01.000Z",
        }),
      );
      yield* realFs.writeFileString(file, `${Arr.join([...lines, ...superseded], "\n")}\n`);

      const err = yield* appendNews(file, {
        key: "k-new",
        run: "run-1",
        text: "new item",
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)), Effect.flip);

      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));

test("file-lock breakStaleLock leaves zero orphan .tmp files on rename failure", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-atomic-lock-" });
      const lock = `${dir}/target.lock`;
      const guard = `${lock}.break`;
      yield* realFs.writeFileString(lock, `${stringifyJson({ pid: 999_999, start: null })}\n`);
      yield* realFs.writeFileString(guard, `${stringifyJson({ pid: 999_999, start: null })}\n`);
      const staleTime = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
      yield* realFs.utimes(guard, staleTime, staleTime);

      const err = yield* breakStaleLock(lock).pipe(
        Effect.provideService(FileSystem.FileSystem, failingRenameFs(realFs)),
        Effect.flip,
      );

      expect(err._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(dir)).toEqual([]);
    }),
  ));
