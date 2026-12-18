import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Effect, FileSystem, PlatformError, Schema } from "effect";
import { AUDIT_FILE, AuditLine, readAudit, recordAudit, trimAudit } from "../src/audit";
import { readJournalWhole } from "../src/journal";
import { runEffect } from "./support/effect";

const AuditJson = Schema.fromJsonString(AuditLine);
const NewsResult = Schema.Struct({ n: Schema.Finite });

const appendLine = (dir: string, n: number) =>
  recordAudit(dir, {
    operation: "news",
    request: `req-${n}`,
    origin: "desktop",
    result: NewsResult,
    value: { n },
  });

const tmpFilesIn = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(dir);
    return Arr.filter(entries, (name) => pipe(name, Str.endsWith(".tmp")));
  });

test("concurrent appends and trims against one trail succeed with valid JSONL and no leftover temp files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-audit-race-" });
      const trail = `${dir}/news`;

      for (let i = 0; i < 40; i++) {
        yield* appendLine(trail, i);
      }

      const keep = 25;
      yield* Effect.forEach(
        Arr.range(40, 99),
        (i) =>
          Effect.all(
            [
              appendLine(trail, i).pipe(Effect.andThen(trimAudit(trail, keep))),
              trimAudit(trail, keep),
            ],
            { concurrency: "unbounded" },
          ),
        { concurrency: "unbounded" },
      );

      const journal = yield* readJournalWhole(`${trail}/${AUDIT_FILE}`, AuditJson);
      expect(journal.corrupt).toBe(0);
      expect(journal.lines.length).toBe(keep);
      expect(yield* tmpFilesIn(trail)).toEqual([]);

      const decoded = yield* readAudit(trail);
      expect(decoded.length).toBe(keep);
      expect(new Set(Arr.map(decoded, (line) => line.request)).size).toBe(keep);
    }),
  ));

test("concurrent trims on the same trail coalesce to one rewrite and skip when within bounds", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-audit-coalesce-" });
      const trail = `${dir}/news`;

      for (let i = 0; i < 40; i++) {
        yield* appendLine(trail, i);
      }

      let renames = 0;
      let reads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (path, encoding) => {
          if (pipe(path, Str.endsWith(AUDIT_FILE))) {
            reads += 1;
          }
          return realFs.readFileString(path, encoding);
        },
        rename: (oldPath, newPath) => {
          renames += 1;
          return realFs.rename(oldPath, newPath);
        },
      };

      const keep = 15;
      yield* Effect.forEach(Arr.range(1, 20), () => trimAudit(trail, keep), {
        concurrency: "unbounded",
      }).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));

      expect(renames).toBe(1);
      expect(reads).toBe(1);
      expect(yield* tmpFilesIn(trail)).toEqual([]);

      const lines = yield* readAudit(trail);
      expect(Arr.map(lines, (line) => line.request)).toEqual(
        Arr.map(Arr.range(25, 39), (i) => `req-${i}`),
      );

      yield* trimAudit(trail, keep).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
      expect(renames).toBe(1);
    }),
  ));

test("a failing rename cleans up its temp file and preserves the existing trail", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-audit-cleanup-" });
      const trail = `${dir}/news`;

      for (let i = 0; i < 10; i++) {
        yield* appendLine(trail, i);
      }

      const failingFs: FileSystem.FileSystem = {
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
      };

      const error = yield* trimAudit(trail, 5).pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
        Effect.flip,
      );
      expect(error._tag).toBe("PlatformError");
      expect(yield* tmpFilesIn(trail)).toEqual([]);
      expect((yield* readAudit(trail)).length).toBe(10);
    }),
  ));

test("trim sees lines written outside recordAudit once prior callers have finished", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-audit-external-" });
      const trail = `${dir}/news`;

      for (let i = 0; i < 12; i++) {
        yield* appendLine(trail, i);
      }
      yield* trimAudit(trail, 10);
      expect((yield* readAudit(trail)).length).toBe(10);

      const existing = yield* fs.readFileString(`${trail}/${AUDIT_FILE}`);
      const firstLine = Arr.head(Str.split(Str.trimEnd(existing), "\n"));
      if (firstLine._tag === "Some") {
        yield* fs.writeFileString(
          `${trail}/${AUDIT_FILE}`,
          `${firstLine.value}\n${firstLine.value}\n${firstLine.value}\n`,
          { flag: "a" },
        );
      }

      yield* trimAudit(trail, 10);
      expect((yield* readAudit(trail)).length).toBe(10);
    }),
  ));

test("knownLines avoids redundant reads across consecutive operations when stat is unchanged", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-audit-persist-" });
      const trail = `${dir}/news`;

      for (let i = 0; i < 12; i++) {
        yield* appendLine(trail, i);
      }

      let reads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (path, encoding) => {
          if (pipe(path, Str.endsWith(AUDIT_FILE))) {
            reads += 1;
          }
          return realFs.readFileString(path, encoding);
        },
      };

      yield* Effect.gen(function* () {
        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);

        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);

        yield* appendLine(trail, 100);
        yield* trimAudit(trail, 12);
        expect(reads).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
    }),
  ));

test("knownLines self-heals after external append, truncation, file replacement, and failed write", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-audit-self-heal-" });
      const trail = `${dir}/news`;
      const file = `${trail}/${AUDIT_FILE}`;

      for (let i = 0; i < 10; i++) {
        yield* appendLine(trail, i);
      }

      let reads = 0;
      let failNextWrite = false;
      const wrappedFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (path, encoding) => {
          if (pipe(path, Str.endsWith(AUDIT_FILE))) {
            reads += 1;
          }
          return realFs.readFileString(path, encoding);
        },
        writeFileString: (path, data, options) => {
          if (failNextWrite && pipe(path, Str.endsWith(AUDIT_FILE))) {
            failNextWrite = false;
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "writeFileString",
                description: "injected write failure",
              }),
            );
          }
          return realFs.writeFileString(path, data, options);
        },
      };

      const sampleLine = Arr.head(Str.split(Str.trimEnd(yield* realFs.readFileString(file)), "\n"));
      expect(sampleLine._tag).toBe("Some");
      const oneLine = sampleLine._tag === "Some" ? sampleLine.value : "";

      yield* Effect.gen(function* () {
        yield* trimAudit(trail, 10);
        expect(reads).toBe(0);

        yield* realFs.writeFileString(file, `${oneLine}\n${oneLine}\n`, { flag: "a" });
        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);
        expect((yield* readAudit(trail)).length).toBe(10);

        yield* realFs.writeFileString(file, `${oneLine}\n${oneLine}\n`);
        reads = 0;
        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);
        expect((yield* readAudit(trail)).length).toBe(2);

        const replacement = `${trail}/replacement.jsonl`;
        yield* realFs.writeFileString(
          replacement,
          Arr.join(
            Arr.map(Arr.range(1, 12), () => `${oneLine}\n`),
            "",
          ),
        );
        yield* realFs.rename(replacement, file);
        reads = 0;
        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);
        expect((yield* readAudit(trail)).length).toBe(10);

        failNextWrite = true;
        const writeErr = yield* appendLine(trail, 999).pipe(Effect.flip);
        expect(writeErr._tag).toBe("PlatformError");
        reads = 0;
        yield* trimAudit(trail, 10);
        expect(reads).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, wrappedFs));
    }),
  ));
