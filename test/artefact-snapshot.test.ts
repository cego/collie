import { expect, test } from "bun:test";
import { ByteSize, Effect, FileSystem, Option } from "effect";
import * as Arr from "effect/Array";
import * as PlatformError from "effect/PlatformError";
import * as Str from "effect/String";
import { ArtefactHasher, Artefacts } from "../src/artefacts";
import { ATTACHMENT_BYTES, sha256Hex } from "../src/attachments";
import { PART_BYTES } from "../src/board-model";
import { madeRun } from "./support/records";
import { runEffect } from "./support/effect";

test("unstable copies fail in bounded attempts and preserve the prior snapshot with its failure", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const run = yield* madeRun(dir);
      const catalogue = yield* Artefacts;
      const file = `${dir}/changing.txt`;
      yield* fs.writeFileString(file, "good");
      const first = yield* catalogue.register(run, "inst", { path: file }, "first", {
        origin: "cli",
        requestId: "first",
      });
      let reads = 0;
      let hashes = 0;
      const racing = {
        ...fs,
        readFile: (path: string) =>
          fs
            .readFile(path)
            .pipe(
              Effect.tap(() =>
                path === file
                  ? fs.writeFileString(file, Str.repeat(++reads + 4)("x"))
                  : Effect.void,
              ),
            ),
      };
      const refused = yield* catalogue
        .register(run, "inst", { path: file }, "racing", { origin: "cli", requestId: "racing" })
        .pipe(
          Effect.provideService(FileSystem.FileSystem, racing),
          Effect.provideService(ArtefactHasher, (bytes) => {
            hashes += 1;
            return sha256Hex(bytes);
          }),
          Effect.flip,
        );
      expect(refused._tag).toBe("HostRefused");
      expect(reads).toBe(3);
      expect(hashes).toBe(0);
      const held = (yield* catalogue.list(run.id))[0]!;
      expect(held).toMatchObject({
        revision: 1,
        digest: first.item.digest,
        sourceAvailability: "refresh-failed",
      });
      expect(held.reason).toContain("changed");
      expect(
        Buffer.from((yield* catalogue.read(run, first.item.id, 1, 0)).content, "base64").toString(),
      ).toBe("good");
      yield* fs.writeFileString(file, "safe");
      const final = yield* catalogue.register(run, "inst", { path: file }, "racing", {
        origin: "cli",
        requestId: "racing",
      });
      expect(final.item.revision).toBe(2);
    }),
  ));

test("invalid sources cannot publish blobs and later access or size failures keep retained bytes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const run = yield* madeRun(dir);
      const catalogue = yield* Artefacts;
      const file = `${dir}/allowed.txt`;
      yield* fs.writeFileString(file, "allowed");
      const one = yield* catalogue.register(run, "inst", { path: file }, "one", {
        origin: "cli",
        requestId: "one",
      });
      yield* fs.makeDirectory(`${dir}/links`);
      yield* fs.symlink(file, `${dir}/links/escape.txt`);
      for (const path of [dir, "/dev/null", `${dir}/../escape.txt`, `${dir}/links/escape.txt`]) {
        const result = yield* catalogue
          .register(run, "inst", { path }, path, { origin: "cli", requestId: path })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
      }
      const overCap = {
        ...fs,
        stat: (path: string) =>
          fs
            .stat(path)
            .pipe(
              Effect.map((info) =>
                path === file ? { ...info, size: ByteSize.bytes(ATTACHMENT_BYTES + 1) } : info,
              ),
            ),
      };
      const failed = yield* catalogue
        .register(run, "inst", { path: file }, "huge", { origin: "cli", requestId: "huge" })
        .pipe(Effect.provideService(FileSystem.FileSystem, overCap), Effect.result);
      expect(failed._tag).toBe("Failure");
      const denied = {
        ...fs,
        access: (path: string, options?: Parameters<typeof fs.access>[1]) =>
          path === file
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "access",
                }),
              )
            : fs.access(path, options),
      };
      yield* catalogue.reconcile(run).pipe(Effect.provideService(FileSystem.FileSystem, denied));
      expect((yield* catalogue.list(run.id))[0]?.sourceAvailability).toBe("denied");
      expect(
        Buffer.from((yield* catalogue.read(run, one.item.id, 1, 0)).content, "base64").toString(),
      ).toBe("allowed");
      expect(yield* catalogue.list(run.id)).toHaveLength(1);
    }),
  ));

test("a read keeps its revision across parts while a newer revision is retained", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const run = yield* madeRun(dir);
      const catalogue = yield* Artefacts;
      const file = `${dir}/large.bin`;
      const first = Buffer.concat([Buffer.alloc(PART_BYTES, "a"), Buffer.from("first tail")]);
      const second = Buffer.concat([Buffer.alloc(PART_BYTES, "b"), Buffer.from("second tail")]);
      yield* fs.writeFile(file, first);
      const { item } = yield* catalogue.register(run, "inst", { path: file }, "one", {
        origin: "cli",
        requestId: "one",
      });
      const head = yield* catalogue.read(run, item.id, 1, 0);
      yield* fs.writeFile(file, second);
      yield* catalogue.reconcile(run);
      expect((yield* catalogue.list(run.id))[0]?.revision).toBe(2);
      const tail = yield* catalogue.read(run, item.id, 1, PART_BYTES);
      expect(head.size).toBe(first.length);
      expect(
        Buffer.concat([Buffer.from(head.content, "base64"), Buffer.from(tail.content, "base64")]),
      ).toEqual(first);
      expect(
        Buffer.from(
          (yield* catalogue.read(run, item.id, 2, PART_BYTES)).content,
          "base64",
        ).toString(),
      ).toBe("second tail");
    }),
  ));

test("retain reads and hashes a stable file once and retries cleanly on mid-read stat changes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const run = yield* madeRun(dir);
      const catalogue = yield* Artefacts;
      const file = `${dir}/retained.txt`;
      const actor = { origin: "cli", requestId: "single-read" } as const;

      yield* fs.writeFileString(file, "stable bytes");
      let reads = 0;
      let hashes = 0;
      const counting = {
        ...fs,
        readFile: (path: string) => {
          if (path === file) {
            reads += 1;
          }
          return fs.readFile(path);
        },
      };
      const countHash = (bytes: Uint8Array) => {
        hashes += 1;
        return sha256Hex(bytes);
      };
      const first = yield* catalogue
        .register(run, "inst", { path: file }, "stable", actor)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, counting),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(1);
      expect(hashes).toBe(1);
      expect(first.item.digest).toBe(sha256Hex("stable bytes"));
      expect(
        Buffer.from((yield* catalogue.read(run, first.item.id, 1, 0)).content, "base64").toString(),
      ).toBe("stable bytes");

      reads = 0;
      hashes = 0;
      const sizeRace = {
        ...fs,
        readFile: (path: string) =>
          fs.readFile(path).pipe(
            Effect.tap(() => {
              if (path !== file) {
                return Effect.void;
              }
              reads += 1;
              return reads === 1 ? fs.writeFileString(file, "updated longer bytes") : Effect.void;
            }),
          ),
      };
      const retried = yield* catalogue
        .register(run, "inst", { path: file }, "retry-size", actor)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, sizeRace),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(2);
      expect(hashes).toBe(1);
      expect(retried.item.revision).toBe(2);
      expect(retried.item.digest).toBe(sha256Hex("updated longer bytes"));
      expect(
        Buffer.from(
          (yield* catalogue.read(run, retried.item.id, 2, 0)).content,
          "base64",
        ).toString(),
      ).toBe("updated longer bytes");

      reads = 0;
      hashes = 0;
      yield* fs.utimes(file, 1_700_000_000, 1_700_000_000);
      const mtimeRace = {
        ...fs,
        readFile: (path: string) =>
          fs.readFile(path).pipe(
            Effect.tap(() => {
              if (path !== file) {
                return Effect.void;
              }
              reads += 1;
              return reads === 1
                ? fs
                    .writeFileString(file, "same-size-other-data")
                    .pipe(Effect.andThen(fs.utimes(file, 1_700_000_010, 1_700_000_010)))
                : Effect.void;
            }),
          ),
      };
      const retriedMtime = yield* catalogue
        .register(run, "inst", { path: file }, "retry-mtime", actor)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, mtimeRace),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(2);
      expect(hashes).toBe(1);
      expect(retriedMtime.item.revision).toBe(3);
      expect(retriedMtime.item.digest).toBe(sha256Hex("same-size-other-data"));
    }),
  ));

test("observeFile reads and hashes a stable file once and retries cleanly on mid-read stat changes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const planRun = yield* madeRun(dir, { id: "r-plan" });
      const evidenceRun = yield* madeRun(dir, { id: "r-evidence" });
      const catalogue = yield* Artefacts;

      yield* fs.makeDirectory(`${planRun.dir}/plan`, { recursive: true });
      const planFile = `${planRun.dir}/plan/SPEC.md`;
      yield* fs.writeFileString(planFile, "# Plan v1\n");
      let reads = 0;
      let hashes = 0;
      const countHash = (bytes: Uint8Array) => {
        hashes += 1;
        return sha256Hex(bytes);
      };
      const countFor = (target: string) => ({
        ...fs,
        readFile: (path: string) => {
          if (path === target) {
            reads += 1;
          }
          return fs.readFile(path);
        },
      });
      const planned = yield* catalogue
        .observePlan(planRun)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, countFor(planFile)),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(1);
      expect(hashes).toBe(1);
      expect(planned).toHaveLength(1);
      expect(planned[0]!.digest).toBe(sha256Hex("# Plan v1\n"));
      expect(
        Buffer.from(
          (yield* catalogue.read(planRun, planned[0]!.id, 1, 0)).content,
          "base64",
        ).toString(),
      ).toBe("# Plan v1\n");

      const report = `${evidenceRun.evidence}/report.md`;
      yield* fs.writeFileString(report, "v1");
      reads = 0;
      hashes = 0;
      const sizeRace = {
        ...fs,
        readFile: (path: string) =>
          fs.readFile(path).pipe(
            Effect.tap(() => {
              if (path !== report) {
                return Effect.void;
              }
              reads += 1;
              return reads === 1 ? fs.writeFileString(report, "report v2 longer") : Effect.void;
            }),
          ),
      };
      const discovered = yield* catalogue
        .reconcile(evidenceRun)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, sizeRace),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(2);
      expect(hashes).toBe(1);
      const item = Option.getOrThrow(
        Arr.findFirst(discovered.items, (one) => one.ref === "evidence:report.md"),
      );
      expect(item.revision).toBe(1);
      expect(item.digest).toBe(sha256Hex("report v2 longer"));
      expect(
        Buffer.from(
          (yield* catalogue.read(evidenceRun, item.id, 1, 0)).content,
          "base64",
        ).toString(),
      ).toBe("report v2 longer");

      reads = 0;
      hashes = 0;
      let reportStats = 0;
      const inoRace = {
        ...fs,
        readFile: (path: string) => {
          if (path === report) {
            reads += 1;
          }
          return fs.readFile(path);
        },
        stat: (path: string) =>
          fs.stat(path).pipe(
            Effect.map((info) => {
              if (path !== report) {
                return info;
              }
              reportStats += 1;
              return reportStats === 2
                ? { ...info, ino: Option.map(info.ino, (value) => value + 1n) }
                : info;
            }),
          ),
      };
      yield* catalogue
        .reconcile(evidenceRun)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, inoRace),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(2);
      expect(hashes).toBe(1);

      reads = 0;
      hashes = 0;
      const persistentRace = {
        ...fs,
        readFile: (path: string) =>
          fs
            .readFile(path)
            .pipe(
              Effect.tap(() =>
                path === report
                  ? fs.writeFileString(report, Str.repeat(++reads + 20)("r"))
                  : Effect.void,
              ),
            ),
      };
      const failed = yield* catalogue
        .reconcile(evidenceRun)
        .pipe(
          Effect.provideService(FileSystem.FileSystem, persistentRace),
          Effect.provideService(ArtefactHasher, countHash),
        );
      expect(reads).toBe(3);
      expect(hashes).toBe(0);
      const held = Option.getOrThrow(
        Arr.findFirst(failed.items, (one) => one.ref === "evidence:report.md"),
      );
      expect(held).toMatchObject({
        revision: 1,
        digest: item.digest,
        sourceAvailability: "refresh-failed",
      });
      expect(held.reason).toContain("changed");
      expect(
        Buffer.from(
          (yield* catalogue.read(evidenceRun, item.id, 1, 0)).content,
          "base64",
        ).toString(),
      ).toBe("report v2 longer");
    }),
  ));
