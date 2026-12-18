import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Random } from "effect";

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly makeDirectory?: boolean;
}

let nextSeq = 0;

const parentDir = (file: string) => {
  const slash = pipe(file, Str.lastIndexOf("/"));
  if (slash._tag === "None") {
    return ".";
  }
  return slash.value === 0 ? "/" : pipe(file, Str.slice(0, slash.value));
};

export const atomicWriteString = Effect.fn("AtomicWrite.writeString")(function* (
  file: string,
  content: string,
  options?: AtomicWriteOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  if (options?.makeDirectory) {
    yield* fs.makeDirectory(parentDir(file), { recursive: true });
  }
  const rand = (yield* Random.nextInt) >>> 0;
  const tmp = `${file}.${process.pid}.${++nextSeq}.${rand}.tmp`;
  let renamed = false;
  yield* Effect.gen(function* () {
    yield* options?.mode !== undefined
      ? fs.writeFileString(tmp, content, { mode: options.mode })
      : fs.writeFileString(tmp, content);
    if (options?.mode !== undefined) {
      yield* fs.chmod(tmp, options.mode);
    }
    yield* fs.rename(tmp, file);
    renamed = true;
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        renamed ? Effect.void : fs.remove(tmp, { force: true }).pipe(Effect.ignore),
      ),
    ),
  );
});
