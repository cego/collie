import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import * as zlib from "node:zlib";
import { BunServices } from "@effect/platform-bun";
import type { Path, Scope } from "effect";
import { Effect, FileSystem, Schema, flow, Result } from "effect";
import { dataHomeOf, updateDesktop } from "../src/desktop";
import { upgrade } from "../src/operations";
import { signRelease } from "../src/signing";
import { FakeBin } from "./support/bin";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import manifest from "../package.json";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
};

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const TAR = new TextEncoder().encode("the 0.34.0 bundle");
const ARTIFACT = "stable-linux-x64-collie-desktop.tar.zst";
const ROOT = "dk.cego.collie.desktop/stable";

const serveRelease = (
  signature: string | null,
  tar: Uint8Array = TAR,
  version = "0.34.0",
  compressed?: Uint8Array,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const asked: Array<string> = [];
      const files = new Map<string, string | Uint8Array>([
        [
          "stable-linux-x64-update.json",
          asJson({
            schemaVersion: 1,
            identifier: "dk.cego.collie.desktop",
            channel: "stable",
            version,
            hash: "new34",
            platform: "linux",
            arch: "x64",
            artifact: { file: ARTIFACT },
          }),
        ],
        [ARTIFACT, compressed ?? Bun.zstdCompressSync(tar)],
      ]);
      if (signature !== null) {
        files.set("stable-linux-x64-collie-desktop.tar.sig", signature);
      }
      const server = Bun.serve({
        port: 0,
        fetch: (request) => {
          const name = pipe_(
            new URL(request.url).pathname,
            Str.replace(`/download/${version}/`, ""),
          );
          asked.push(name);
          const body = files.get(name);
          return body === undefined ? new Response("", { status: 404 }) : new Response(body);
        },
      });
      return { server, asked };
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  ).pipe(
    Effect.map(({ server, asked }) => ({
      base: `http://localhost:${server.port}`,
      asked,
    })),
  );

const install = (data: string, base: string, version: string, channel = "stable") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const resources = `${data}/dk.cego.collie.desktop/${channel}/app/Resources`;
    yield* fs.makeDirectory(resources, { recursive: true });
    yield* fs.writeFileString(
      `${resources}/version.json`,
      asJson({
        version,
        hash: "old33",
        channel,
        identifier: "dk.cego.collie.desktop",
        name: "collie-desktop",
        baseUrl: `${base}/latest/download`,
      }),
    );
  });

const run = <A, E>(
  effect: (data: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* effect(yield* fs.makeTempDirectoryScoped());
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const staged = (data: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const record = `${data}/${ROOT}/self-extraction/.electrobun-prepared-update.json`;
    if (!(yield* fs.exists(record))) {
      return null;
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
      yield* fs.readFileString(record),
    );
  });

test("an older released Desktop gets the new version staged, verified, as the old updater's download would leave it", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      yield* install(data, release.base, "0.33.0");

      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
      });

      expect(step).toEqual({
        step: "desktop",
        state: "done",
        detail: "Desktop 0.33.0 → 0.34.0 installs when Desktop next starts",
      });
      const tar = `${data}/${ROOT}/self-extraction/new34.tar`;
      expect(yield* staged(data)).toEqual({
        schema_version: 1,
        identifier: "dk.cego.collie.desktop",
        channel: "stable",
        version: "0.34.0",
        hash: "new34",
        platform: "linux",
        arch: "x64",
        retained_tar_path: tar,
        artifact_file: ARTIFACT,
      });
      expect(yield* fs.readFile(tar)).toEqual(TAR);
    }),
  );
});

test("a running Desktop is never replaced underneath it: the update applies on restart", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      yield* install(data, release.base, "0.33.0");

      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: (app) => Effect.succeed(app === `${data}/${ROOT}/app`),
      });

      expect(step?.detail).toBe("Desktop 0.33.0 → 0.34.0 applies when you restart Desktop");
      expect(yield* staged(data)).toMatchObject({ version: "0.34.0" });
    }),
  );
});

test("a tampered or unsigned Desktop update is never staged, and says why", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const tampered = yield* serveRelease(
        signRelease(TAR, key.privateKey),
        new TextEncoder().encode("something else"),
      );
      yield* install(data, tampered.base, "0.33.0");
      const refused = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
      });
      expect(refused).toMatchObject({ step: "desktop", state: "failed" });
      expect(refused?.detail).toContain("does not match");
      expect(yield* staged(data)).toBeNull();

      const unsigned = yield* serveRelease(null);
      yield* install(data, unsigned.base, "0.33.0");
      const said = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
      });
      expect(said?.detail).toContain("unsigned");
      expect(yield* staged(data)).toBeNull();
    }),
  );
});

test("Desktop already at the version, as when it upgrades Local to its own, is left alone without a download", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      yield* install(data, release.base, "0.34.0");

      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(true),
      });

      expect(step).toEqual({
        step: "desktop",
        state: "already in place",
        detail: "Desktop is at 0.34.0",
      });
      expect(release.asked).toEqual([]);
      expect(yield* staged(data)).toBeNull();
    }),
  );
});

const stageEarlier = (data: string, version: string, hash: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const extraction = `${data}/${ROOT}/self-extraction`;
    yield* fs.makeDirectory(extraction, { recursive: true });
    yield* fs.writeFileString(`${extraction}/${hash}.tar`, "an earlier bundle");
    yield* fs.writeFileString(
      `${extraction}/.electrobun-prepared-update.json`,
      asJson({
        schema_version: 1,
        identifier: "dk.cego.collie.desktop",
        channel: "stable",
        version,
        hash,
        platform: "linux",
        arch: "x64",
        retained_tar_path: `${extraction}/${hash}.tar`,
        artifact_file: ARTIFACT,
      }),
    );
    return `${extraction}/${hash}.tar`;
  });

test("a newer update already staged is never replaced by an older one", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      yield* install(data, release.base, "0.33.0");
      const newer = yield* stageEarlier(data, "0.35.0", "new35");

      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(true),
      });

      expect(step?.detail).toBe("Desktop 0.33.0 → 0.35.0 applies when you restart Desktop");
      expect(release.asked).toEqual([]);
      expect(yield* staged(data)).toMatchObject({ version: "0.35.0" });
      expect(yield* fs.exists(newer)).toBe(true);
    }),
  );
});

test("an older update staged before is replaced, and its tar removed", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      yield* install(data, release.base, "0.33.0");
      const older = yield* stageEarlier(data, "0.33.5", "old335");

      yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
      });

      expect(yield* staged(data)).toMatchObject({ version: "0.34.0", hash: "new34" });
      expect(yield* fs.exists(older)).toBe(false);
    }),
  );
});

test("no released Desktop, a development Desktop or a platform with no Desktop release is skipped quietly", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const release = yield* serveRelease(signRelease(TAR, key.privateKey));
      const options = {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
      };
      expect(yield* updateDesktop("0.34.0", options)).toBeNull();

      yield* install(data, release.base, "0.33.0", "dev");
      expect(yield* updateDesktop("0.34.0", options)).toBeNull();

      yield* install(data, release.base, "0.33.0");
      expect(yield* updateDesktop("0.34.0", { ...options, platform: "darwin-arm64" })).toBeNull();
      expect(release.asked).toEqual([]);
    }),
  );
});

test("collie upgrade shows the Desktop step in its text and steps, and stages nothing Collie's own release key does not verify", () => {
  const other = pair();
  return runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      yield* bin.add("git", `exit 1`);
      yield* bin.add("sh", `echo "prepare: runner: done"`);
      const release = yield* serveRelease(
        signRelease(TAR, other.privateKey),
        TAR,
        manifest.version,
      );
      const data = `${rig.root}/.local/share`;
      yield* install(data, release.base, "0.33.0");

      const tree = `${rig.root}/carried`;
      yield* Effect.promise(() => Bun.write(`${tree}/prepare.sh`, ""));
      const collieDir = `${rig.root}/collie-dir`;

      const upgraded = yield* upgrade(
        { ...rig.pluginEnv(), pluginRoot: `${collieDir}/release`, collieDir },
        { carried: { tree, runner: `${tree}/prepare.sh` }, to: manifest.version },
      );

      expect(upgraded.ok && upgraded.data.steps.at(-1)).toMatchObject({
        step: "desktop",
        state: "failed",
      });
      expect(upgraded.ok && upgraded.human).toMatch(
        new RegExp(
          `desktop\\s+failed — Desktop ${manifest.version} was not staged: .*does not match`,
        ),
      );
      expect(yield* staged(data)).toBeNull();
      yield* bin.restore();
    }).pipe(Effect.scoped),
  );
});

test("Desktop's data is looked for where the old updater keeps it: XDG on Linux, Application Support on macOS", () => {
  expect(dataHomeOf("/home/mk", undefined, "linux")).toBe("/home/mk/.local/share");
  expect(dataHomeOf("/home/mk", "/data", "linux")).toBe("/data");
  expect(dataHomeOf("/home/mk", "relative", "linux")).toBe("/home/mk/.local/share");
  expect(dataHomeOf("/Users/mk", "/data", "darwin")).toBe("/Users/mk/Library/Application Support");
});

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

test("a 600 MiB zstd bomb without Frame_Content_Size is rejected before signature verification without allocating the full payload", () => {
  const key = pair();
  return run((data) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const frame = yield* compressWithoutFrameContentSize(1024 * 1024);
      expect((frame[4] ?? 0xff) & 0xe0).toBe(0);
      const bomb = repeatFrame(frame, 600);
      expect(bomb.byteLength).toBeLessThan(64 * 1024);

      const release = yield* serveRelease(signRelease(TAR, key.privateKey), TAR, "0.34.0", bomb);
      yield* install(data, release.base, "0.33.0");

      const rssBefore = process.memoryUsage.rss();
      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
        bounds: { maxUncompressedBytes: 256 * 1024 },
      });
      const rssAfter = process.memoryUsage.rss();

      expect(step).toMatchObject({ step: "desktop", state: "failed" });
      expect(step?.detail).toContain("exceeds");
      expect(rssAfter - rssBefore).toBeLessThan(64 * 1024 * 1024);
      expect(release.asked).not.toContain("stable-linux-x64-collie-desktop.tar.sig");
      expect(yield* staged(data)).toBeNull();
      expect(yield* fs.exists(`${data}/${ROOT}/self-extraction`)).toBe(false);
    }),
  );
});

test("a compressed Desktop update exceeding the compressed download cap is rejected before signature verification", () => {
  const key = pair();
  const payload = new Uint8Array(64 * 1024);
  crypto.getRandomValues(payload);
  const compressed = Bun.zstdCompressSync(payload);
  expect(compressed.byteLength).toBeGreaterThan(32 * 1024);

  return run((data) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = yield* serveRelease(
        signRelease(payload, key.privateKey),
        payload,
        "0.34.0",
        compressed,
      );
      yield* install(data, release.base, "0.33.0");

      const step = yield* updateDesktop("0.34.0", {
        dataHome: data,
        key: key.publicKey,
        platform: "linux-x64",
        running: () => Effect.succeed(false),
        bounds: { maxCompressedBytes: 16 * 1024, maxUncompressedBytes: 256 * 1024 },
      });

      expect(step).toMatchObject({ step: "desktop", state: "failed" });
      expect(step?.detail).toContain("exceeds");
      expect(release.asked).not.toContain("stable-linux-x64-collie-desktop.tar.sig");
      expect(yield* staged(data)).toBeNull();
      expect(yield* fs.exists(`${data}/${ROOT}/self-extraction`)).toBe(false);
    }),
  );
});
