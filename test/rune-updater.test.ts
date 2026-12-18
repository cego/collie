import type * as Platform from "../desktop/core/platform";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as zlib from "node:zlib";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import * as Str from "effect/String";
import { Effect, FileSystem, Schema } from "effect";
import { bundleUpdater } from "../desktop/src/bun/bundle-updater";
import { restartToUpdate, updatesOf } from "../desktop/src/bun/updates";
import { runEffect } from "./support/effect";

const FIXTURES = new URL("../desktop/fixtures/update/", import.meta.url).pathname;
const OS = process.platform === "darwin" ? "macos" : "linux";
const PLATFORM = `${OS}-${process.arch}`;
const ARCHIVE = `stable-${PLATFORM}-collie-desktop.tar.zst`;
const KEY = await Bun.file(`${FIXTURES}release-test.pub`).text();
const TAR = await Bun.file(`${FIXTURES}bundle.tar`).bytes();

let signature = await Bun.file(`${FIXTURES}bundle.tar.sig`).text();
let hash = "new0131";
let published = "0.131.0";
let signatureStatus = 200;
let archiveBody: Uint8Array | null = null;
let signatureAsked = false;
const responseOf = (url: URL) => {
  const path = Str.replace(/^\/cego\/collie\/releases/, "")(url.pathname);
  if (path === `/latest/download/stable-${PLATFORM}-update.json`) {
    return Response.json({
      schemaVersion: 1,
      identifier: "dk.cego.collie.desktop",
      channel: "stable",
      platform: OS,
      arch: process.arch,
      version: published,
      hash,
      artifact: { file: ARCHIVE },
    });
  }
  if (path === `/latest/download/${ARCHIVE}`) {
    return new Response(archiveBody ?? Bun.zstdCompressSync(TAR));
  }
  if (path === `/download/0.131.0/stable-${PLATFORM}-collie-desktop.tar.sig`) {
    signatureAsked = true;
    return new Response(signature, { status: signatureStatus });
  }
  return new Response("not found", { status: 404 });
};

const network = setupServer(
  http.all("*", ({ request }) => {
    const url = new URL(request.url);
    expect(request.redirect).toBe("manual");
    if (url.origin !== "https://github.com") {
      return HttpResponse.error();
    }
    return responseOf(url);
  }),
);
network.listen({ onUnhandledRequest: "error" });

const VersionJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    channel: Schema.String,
    identifier: Schema.String,
    baseUrl: Schema.String,
    hash: Schema.String,
  }),
);

let install = "";
let standIn: typeof Platform;
beforeAll(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      install = yield* fs.makeTempDirectory({ prefix: "collie-rune-updater-" });
      yield* fs.makeDirectory(`${install}/collie-desktop`);
      yield* fs.writeFileString(
        `${install}/collie-desktop/version.json`,
        yield* Schema.encodeEffect(VersionJson)({
          version: "0.130.0",
          channel: "stable",
          identifier: "dk.cego.collie.desktop",
          baseUrl: "https://github.com/cego/collie/releases/latest/download",
          hash: "old0130",
        }),
      );
      Bun.env.COLLIE_RUNE_VERSION = `${install}/collie-desktop/version.json`;
      Bun.env.COLLIE_RUNE_STAGED = `${install}/.update/collie-desktop.tar`;
      Bun.env.COLLIE_RUNE_USER_DATA = `${install}/data`;
      standIn = yield* Effect.promise(() => import("../desktop/core/platform"));
    }),
  ),
);
afterAll(() =>
  runEffect(
    Effect.gen(function* () {
      network.close();
      yield* (yield* FileSystem.FileSystem).remove(install, { recursive: true, force: true });
    }),
  ),
);

const releasedAt = (baseUrl: string) =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).writeFileString(
      `${install}/collie-desktop/version.json`,
      yield* Schema.encodeEffect(VersionJson)({
        version: "0.130.0",
        channel: "stable",
        identifier: "dk.cego.collie.desktop",
        baseUrl,
        hash: "old0130",
      }),
    );
  });

const checked = Effect.gen(function* () {
  const port = yield* bundleUpdater(standIn.Updater);
  const updates = yield* updatesOf(port, "0.130.0", KEY);
  const news = yield* updates.check;
  return { port, news };
});

test("a release Desktop's updates verify is staged, and the restart to it accepted, for the shell", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { port, news } = yield* checked;
      expect(news).toEqual({ _tag: "Ready", version: "0.131.0" });
      expect(yield* fs.exists(`${install}/.update`)).toBe(false);
      yield* restartToUpdate(port, KEY);
      expect(yield* fs.readFile(`${install}/.update/collie-desktop.tar`)).toEqual(TAR);
      expect(yield* fs.readFileString(`${install}/.update/collie-desktop.tar.sig`)).toBe(signature);
    }),
  ));

test("a release whose signature does not match is refused and nothing is staged", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/.update`, { recursive: true, force: true });
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      signature = yield* fs.readFileString(`${FIXTURES}truncated.tar.sig`);
      const { news } = yield* checked;
      expect(news).toMatchObject({ _tag: "Refused", version: "0.131.0" });
      expect(yield* fs.exists(`${install}/.update`)).toBe(false);
    }),
  ));

test("a release whose hash names a path is refused before anything is written", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      hash = "../../victim";
      const { news } = yield* checked;
      expect(news).not.toMatchObject({ _tag: "Ready" });
      expect(yield* fs.exists(`${install}/victim.tar`)).toBe(false);
      expect(yield* fs.exists(`${install}/data/self-extraction`)).toBe(false);
    }),
  ));

test("an update source outside Collie's releases is refused before download", () =>
  runEffect(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).writeFileString(
        `${install}/collie-desktop/version.json`,
        yield* Schema.encodeEffect(VersionJson)({
          version: "0.130.0",
          channel: "stable",
          identifier: "dk.cego.collie.desktop",
          baseUrl: "http://localhost:12345/latest/download",
          hash: "old0130",
        }),
      );
      const result = yield* Effect.promise(() => standIn.Updater.checkForUpdate());
      expect(result.updateAvailable).toBe(false);
      expect(result.error).toContain("not a Collie release");
    }),
  ));

test("a release that is not newer than this Desktop is not offered", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      hash = "new0131";
      signature = yield* fs.readFileString(`${FIXTURES}bundle.tar.sig`);
      for (const older of ["0.129.0", "0.130.0"]) {
        published = older;
        const found = yield* Effect.promise(() => standIn.Updater.checkForUpdate());
        expect(found).toMatchObject({ error: "", updateAvailable: false });
      }
      published = "0.131.0";
    }),
  ));

test("a signature the release could not serve fails the check instead of refusing the update", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      signatureStatus = 503;
      const { news } = yield* checked.pipe(
        Effect.ensuring(Effect.sync(() => (signatureStatus = 200))),
      );
      expect(news).toMatchObject({ _tag: "Failed" });
      expect(news._tag === "Failed" && news.reason).toContain("503");
      expect(yield* fs.exists(`${install}/data/self-extraction`)).toBe(true);
    }),
  ));

test("a release published without a signature is refused as unsigned and nothing is staged", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/.update`, { recursive: true, force: true });
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      signatureStatus = 404;
      const { news } = yield* checked.pipe(
        Effect.ensuring(Effect.sync(() => (signatureStatus = 200))),
      );
      expect(news).toEqual({
        _tag: "Refused",
        version: "0.131.0",
        reason: "the download is unsigned, so it was refused",
      });
      expect(yield* fs.exists(`${install}/.update`)).toBe(false);
    }),
  ));

const compressWithoutFrameContentSize = (totalBytes: number) =>
  Effect.callback<Uint8Array, Error>((resume) => {
    const compressor = zlib.createZstdCompress();
    const chunks: Array<Buffer> = [];
    compressor.on("data", (chunk: Buffer) => chunks.push(chunk));
    compressor.on("end", () => resume(Effect.succeed(new Uint8Array(Buffer.concat(chunks)))));
    compressor.on("error", (error) => resume(Effect.fail(error)));
    const block = new Uint8Array(1024 * 1024);
    for (let written = 0; written < totalBytes; written += block.byteLength) {
      const remaining = totalBytes - written;
      compressor.write(remaining >= block.byteLength ? block : block.subarray(0, remaining));
    }
    compressor.end();
  });

const repeatFrame = (frame: Uint8Array, repeats: number) => {
  const out = new Uint8Array(frame.byteLength * repeats);
  for (let index = 0; index < repeats; index += 1) {
    out.set(frame, index * frame.byteLength);
  }
  return out;
};

test("Desktop Core rejects a 600 MiB zstd bomb without Frame_Content_Size without allocating the full payload and cleans up partial files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const frame = yield* compressWithoutFrameContentSize(1024 * 1024);
      expect((frame[4] ?? 0xff) & 0xe0).toBe(0);
      const bomb = repeatFrame(frame, 600);
      expect(bomb.byteLength).toBeLessThan(64 * 1024);

      yield* fs.remove(`${install}/.update`, { recursive: true, force: true });
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      hash = "bomb0131";
      signature = yield* fs.readFileString(`${FIXTURES}bundle.tar.sig`);
      archiveBody = bomb;
      signatureAsked = false;

      const port = yield* bundleUpdater(standIn.updaterOf({ maxUncompressedBytes: 256 * 1024 }));
      const updates = yield* updatesOf(port, "0.130.0", KEY);
      const rssBefore = process.memoryUsage.rss();
      const news = yield* updates.check.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            archiveBody = null;
            hash = "new0131";
          }),
        ),
      );
      const rssAfter = process.memoryUsage.rss();

      expect(news).toMatchObject({ _tag: "Failed" });
      expect(news._tag === "Failed" && news.reason).toContain("exceeds");
      expect(rssAfter - rssBefore).toBeLessThan(64 * 1024 * 1024);
      expect(signatureAsked).toBe(false);
      expect(yield* fs.exists(`${install}/data/self-extraction/bomb0131.tar`)).toBe(false);
      expect(yield* fs.exists(`${install}/data/self-extraction/bomb0131.tar.partial`)).toBe(false);
      expect(
        yield* fs.exists(`${install}/data/self-extraction/.electrobun-prepared-update.json`),
      ).toBe(false);
      expect(yield* fs.exists(`${install}/.update`)).toBe(false);
    }),
  ));

test("Desktop Core rejects a compressed archive exceeding the compressed cap before signature verification", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/.update`, { recursive: true, force: true });
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      const random = new Uint8Array(64 * 1024);
      crypto.getRandomValues(random);
      archiveBody = Bun.zstdCompressSync(random);
      expect(archiveBody.byteLength).toBeGreaterThan(32 * 1024);
      hash = "comp0131";
      signatureAsked = false;

      const port = yield* bundleUpdater(
        standIn.updaterOf({ maxCompressedBytes: 16 * 1024, maxUncompressedBytes: 256 * 1024 }),
      );
      const updates = yield* updatesOf(port, "0.130.0", KEY);
      const news = yield* updates.check.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            archiveBody = null;
            hash = "new0131";
          }),
        ),
      );

      expect(news).toMatchObject({ _tag: "Failed" });
      expect(news._tag === "Failed" && news.reason).toContain("exceeds");
      expect(signatureAsked).toBe(false);
      expect(yield* fs.exists(`${install}/data/self-extraction/comp0131.tar`)).toBe(false);
      expect(yield* fs.exists(`${install}/data/self-extraction/comp0131.tar.partial`)).toBe(false);
    }),
  ));

test("Desktop Core writes a valid archive atomically with no leftover partial file", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${install}/.update`, { recursive: true, force: true });
      yield* fs.remove(`${install}/data`, { recursive: true, force: true });
      yield* releasedAt("https://github.com/cego/collie/releases/latest/download");
      hash = "atom0131";
      signature = yield* fs.readFileString(`${FIXTURES}bundle.tar.sig`);
      archiveBody = null;

      const port = yield* bundleUpdater(
        standIn.updaterOf({ maxUncompressedBytes: TAR.byteLength }),
      );
      const updates = yield* updatesOf(port, "0.130.0", KEY);
      const news = yield* updates.check.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            hash = "new0131";
          }),
        ),
      );

      expect(news).toEqual({ _tag: "Ready", version: "0.131.0" });
      expect(yield* fs.readFile(`${install}/data/self-extraction/atom0131.tar`)).toEqual(TAR);
      expect(yield* fs.exists(`${install}/data/self-extraction/atom0131.tar.partial`)).toBe(false);
    }),
  ));
