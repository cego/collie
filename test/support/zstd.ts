import * as zlib from "node:zlib";
import { Effect } from "effect";

export const repeatFrame = (frame: Uint8Array, repeats: number) => {
  const out = new Uint8Array(frame.byteLength * repeats);
  for (let index = 0; index < repeats; index += 1) {
    out.set(frame, index * frame.byteLength);
  }
  return out;
};

export const compressWithoutFrameContentSize = (totalBytes: number) =>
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
