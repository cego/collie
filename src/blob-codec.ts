import * as Predicate from "effect/Predicate";

const decoder = new TextDecoder();

export type BlobValue = string | Uint8Array;

export const encodeBlob = (text: string) => Bun.zstdCompressSync(text);

export const decodeBlob = (raw: BlobValue) =>
  Predicate.isString(raw) ? raw : decoder.decode(Bun.zstdDecompressSync(raw));

export const decodeOptionalBlob = (raw: BlobValue | null | undefined) =>
  raw === null || raw === undefined ? null : decodeBlob(raw);
