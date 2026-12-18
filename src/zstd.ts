import * as Str from "effect/String";
import { Effect, FileSystem, Path, Stream } from "effect";

export const MAX_DESKTOP_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_DESKTOP_COMPRESSED_BYTES = 512 * 1024 * 1024;

export interface ZstdBounds {
  readonly maxCompressedBytes?: number;
  readonly maxUncompressedBytes?: number;
}

export interface ZstdOptions extends ZstdBounds {
  readonly label?: string;
  readonly contentLength?: number | undefined;
}

export interface ZstdResponseSource {
  readonly stream: Stream.Stream<Uint8Array, unknown>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

const createZstdDecompressor = () => {
  const format: string = "zstd";
  // WARNING: DOM lib's CompressionFormat omits "zstd", which Bun's DecompressionStream supports natively.
  return new DecompressionStream(format as ConstructorParameters<typeof DecompressionStream>[0]);
};

const toArrayBufferBytes = (chunk: Uint8Array) =>
  chunk.buffer instanceof ArrayBuffer
    ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    : new Uint8Array(chunk);

const parseContentLength = (raw: string | undefined) => {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = Str.trim(raw);
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

const boundedZstdStream = (source: ReadableStream<Uint8Array>, options?: ZstdOptions) => {
  const maxCompressedBytes = options?.maxCompressedBytes ?? MAX_DESKTOP_COMPRESSED_BYTES;
  const maxUncompressedBytes = options?.maxUncompressedBytes ?? MAX_DESKTOP_ARCHIVE_BYTES;
  const label = options?.label ?? "zstd archive";

  if (
    options?.contentLength !== undefined &&
    Number.isFinite(options.contentLength) &&
    options.contentLength > maxCompressedBytes
  ) {
    return Stream.fromEffect(
      Effect.promise(() => source.cancel().catch(() => {})).pipe(
        Effect.andThen(
          Effect.fail(`${label} compressed download exceeds the ${maxCompressedBytes}-byte limit`),
        ),
      ),
    );
  }

  let limitFailure: string | undefined;
  let compressedBytes = 0;
  let uncompressedBytes = 0;

  const compressedCap = new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      compressedBytes += chunk.byteLength;
      if (compressedBytes > maxCompressedBytes) {
        limitFailure = `${label} compressed download exceeds the ${maxCompressedBytes}-byte limit`;
        controller.error(new Error(limitFailure));
        return;
      }
      controller.enqueue(toArrayBufferBytes(chunk));
    },
  });

  const uncompressedCap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      uncompressedBytes += chunk.byteLength;
      if (uncompressedBytes > maxUncompressedBytes) {
        limitFailure = `${label} uncompressed archive exceeds the ${maxUncompressedBytes}-byte limit`;
        controller.error(new Error(limitFailure));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  return Stream.fromReadableStream({
    evaluate: () =>
      source
        .pipeThrough(compressedCap)
        .pipeThrough(createZstdDecompressor())
        .pipeThrough(uncompressedCap),
    onError: (error) => {
      if (limitFailure !== undefined) {
        return limitFailure;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return `${label} is not a valid zstd archive: ${detail}`;
    },
  });
};

export const decompressZstdStream = (source: ReadableStream<Uint8Array>, options?: ZstdOptions) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    yield* Stream.runForEach(boundedZstdStream(source, options), (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
        total += chunk.byteLength;
      }),
    );
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  });

export const decompressZstdStreamToFile = (
  source: ReadableStream<Uint8Array>,
  targetPath: string,
  options?: ZstdOptions,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const partial = `${targetPath}.partial`;
    yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
    let committed = false;
    let total = 0;
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        const decompressed = boundedZstdStream(source, options).pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              total += chunk.byteLength;
            }),
          ),
        );
        yield* Stream.run(decompressed, fs.sink(partial));
        yield* fs.rename(partial, targetPath);
        committed = true;
        return total;
      }),
      Effect.suspend(() =>
        committed ? Effect.void : fs.remove(partial, { force: true }).pipe(Effect.ignore),
      ),
    );
  }).pipe(Effect.mapError(String));

export const decompressHttpResponse = (
  response: ZstdResponseSource,
  options?: ZstdBounds & { readonly label?: string },
) =>
  decompressZstdStream(Stream.toReadableStream(response.stream), {
    ...options,
    contentLength: parseContentLength(response.headers["content-length"]),
  });

export const decompressHttpResponseToFile = (
  response: ZstdResponseSource,
  targetPath: string,
  options?: ZstdBounds & { readonly label?: string },
) =>
  decompressZstdStreamToFile(Stream.toReadableStream(response.stream), targetPath, {
    ...options,
    contentLength: parseContentLength(response.headers["content-length"]),
  });
