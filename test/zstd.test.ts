import { expect, test } from "bun:test";
import * as zlib from "node:zlib";
import { Effect, FileSystem, Path, Result } from "effect";
import {
  decompressZstdStream,
  decompressZstdStreamToFile,
  MAX_DESKTOP_ARCHIVE_BYTES,
  MAX_DESKTOP_COMPRESSED_BYTES,
} from "../src/zstd";
import { runEffect } from "./support/effect";

const streamOf = (bytes: Uint8Array, chunkSize = 4096) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  });

const repeatFrame = (frame: Uint8Array, repeats: number) => {
  const out = new Uint8Array(frame.byteLength * repeats);
  for (let index = 0; index < repeats; index += 1) {
    out.set(frame, index * frame.byteLength);
  }
  return out;
};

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

const countedStreamOf = (bytes: Uint8Array, chunkSize: number) => {
  let offset = 0;
  let pulledBytes = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const slice = bytes.subarray(offset, offset + chunkSize);
      offset += slice.byteLength;
      pulledBytes += slice.byteLength;
      controller.enqueue(slice);
    },
  });
  return {
    stream,
    pulled: () => pulledBytes,
  };
};

test("default Desktop archive caps are 512 MiB for both compressed and uncompressed bytes", () => {
  expect(MAX_DESKTOP_ARCHIVE_BYTES).toBe(512 * 1024 * 1024);
  expect(MAX_DESKTOP_COMPRESSED_BYTES).toBe(512 * 1024 * 1024);
});

test("decompressZstdStream accepts payloads up to the exact uncompressed cap and rejects one byte over", () =>
  runEffect(
    Effect.gen(function* () {
      const exact = new Uint8Array(32 * 1024);
      exact.fill(0x41);
      const exactOut = yield* decompressZstdStream(streamOf(Bun.zstdCompressSync(exact)), {
        maxUncompressedBytes: exact.byteLength,
      });
      expect(exactOut).toEqual(exact);

      const over = new Uint8Array(exact.byteLength + 1);
      over.fill(0x41);
      const failed = yield* decompressZstdStream(streamOf(Bun.zstdCompressSync(over)), {
        maxUncompressedBytes: exact.byteLength,
        label: "bundle.tar.zst",
      }).pipe(Effect.result);
      expect(Result.isFailure(failed)).toBe(true);
      if (Result.isFailure(failed)) {
        expect(failed.failure).toContain("bundle.tar.zst uncompressed archive exceeds");
      }
    }),
  ));

test("decompressZstdStream rejects 600 MiB bombs with and without Frame_Content_Size without allocating the full payload", () =>
  runEffect(
    Effect.gen(function* () {
      const frameBytes = 1024 * 1024;
      const repeats = 600;
      const withFcsFrame = Bun.zstdCompressSync(new Uint8Array(frameBytes));
      expect((withFcsFrame[4] ?? 0) & 0xe0).not.toBe(0);
      const withFcs = repeatFrame(withFcsFrame, repeats);

      const withoutFcsFrame = yield* compressWithoutFrameContentSize(frameBytes);
      expect((withoutFcsFrame[4] ?? 0xff) & 0xe0).toBe(0);
      const withoutFcs = repeatFrame(withoutFcsFrame, repeats);

      for (const bomb of [withFcs, withoutFcs]) {
        const source = countedStreamOf(bomb, 256);
        const rssBefore = process.memoryUsage.rss();
        const failed = yield* decompressZstdStream(source.stream, {
          maxUncompressedBytes: 256 * 1024,
          label: "bomb.tar.zst",
        }).pipe(Effect.result);
        const rssAfter = process.memoryUsage.rss();

        expect(Result.isFailure(failed)).toBe(true);
        if (Result.isFailure(failed)) {
          expect(failed.failure).toContain("bomb.tar.zst uncompressed archive exceeds");
        }
        expect(source.pulled()).toBeLessThan(bomb.byteLength / 4);
        expect(rssAfter - rssBefore).toBeLessThan(64 * 1024 * 1024);
      }
    }),
  ));

test("decompressZstdStream enforces the compressed cap via both contentLength and streaming byte count", () =>
  runEffect(
    Effect.gen(function* () {
      let pulled = false;
      const unread = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled = true;
          controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      });

      const declared = yield* decompressZstdStream(unread, {
        maxCompressedBytes: 1024,
        contentLength: 2048,
        label: "declared.tar.zst",
      }).pipe(Effect.result);
      expect(Result.isFailure(declared)).toBe(true);
      if (Result.isFailure(declared)) {
        expect(declared.failure).toContain("declared.tar.zst compressed download exceeds");
      }
      expect(pulled).toBe(false);

      const random = new Uint8Array(64 * 1024);
      crypto.getRandomValues(random);
      const compressed = Bun.zstdCompressSync(random);
      const streamed = yield* decompressZstdStream(streamOf(compressed, 2048), {
        maxCompressedBytes: 8 * 1024,
        maxUncompressedBytes: 256 * 1024,
        label: "streamed.tar.zst",
      }).pipe(Effect.result);
      expect(Result.isFailure(streamed)).toBe(true);
      if (Result.isFailure(streamed)) {
        expect(streamed.failure).toContain("streamed.tar.zst compressed download exceeds");
      }
    }),
  ));

test("decompressZstdStreamToFile writes atomically on success and removes partial files on failure without touching existing targets", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-zstd-" });
      const target = path.join(dir, "nested", "release.tar");
      const payload = new TextEncoder().encode("valid desktop archive bytes");

      const written = yield* decompressZstdStreamToFile(
        streamOf(Bun.zstdCompressSync(payload)),
        target,
        { maxUncompressedBytes: 1024 },
      );
      expect(written).toBe(payload.byteLength);
      expect(yield* fs.readFile(target)).toEqual(payload);
      expect(yield* fs.exists(`${target}.partial`)).toBe(false);

      const bomb = yield* compressWithoutFrameContentSize(4 * 1024 * 1024);
      const bombFailed = yield* decompressZstdStreamToFile(streamOf(bomb), target, {
        maxUncompressedBytes: 64 * 1024,
        label: "bomb.tar.zst",
      }).pipe(Effect.result);
      expect(Result.isFailure(bombFailed)).toBe(true);
      if (Result.isFailure(bombFailed)) {
        expect(bombFailed.failure).toContain("bomb.tar.zst uncompressed archive exceeds");
      }
      expect(yield* fs.exists(`${target}.partial`)).toBe(false);
      expect(yield* fs.readFile(target)).toEqual(payload);

      yield* fs.writeFileString(target, "previous");
      const corruptFailed = yield* decompressZstdStreamToFile(
        streamOf(new TextEncoder().encode("corrupt data")),
        target,
        {
          maxUncompressedBytes: 64 * 1024,
          label: "corrupt.tar.zst",
        },
      ).pipe(Effect.result);
      expect(Result.isFailure(corruptFailed)).toBe(true);
      if (Result.isFailure(corruptFailed)) {
        expect(corruptFailed.failure).toContain("corrupt.tar.zst is not a valid zstd archive");
      }
      expect(yield* fs.exists(`${target}.partial`)).toBe(false);
      expect(yield* fs.readFileString(target)).toBe("previous");
    }).pipe(Effect.scoped),
  ));
