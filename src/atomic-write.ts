import { Effect, FileSystem, Path, Random } from "effect";
import type { PlatformError } from "effect";

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly makeDirectory?: boolean;
}

let nextSeq = 0;

const writeAtomic = Effect.fn("AtomicWrite.writeString")(function* (
  file: string,
  content: string,
  mode: number | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const rand = (yield* Random.nextInt) >>> 0;
  const tmp = `${file}.${process.pid}.${++nextSeq}.${rand}.tmp`;
  let renamed = false;
  yield* Effect.gen(function* () {
    yield* mode !== undefined
      ? fs.writeFileString(tmp, content, { mode })
      : fs.writeFileString(tmp, content);
    if (mode !== undefined) {
      yield* fs.chmod(tmp, mode);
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

type AtomicWriteString = {
  (
    file: string,
    content: string,
    options?: { readonly mode?: number; readonly makeDirectory?: false },
  ): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem>;
  (
    file: string,
    content: string,
    options: AtomicWriteOptions,
  ): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
};

// WARNING: when makeDirectory is false or omitted, only writeAtomic runs and needs FileSystem alone.
export const atomicWriteString: AtomicWriteString = ((
  file: string,
  content: string,
  options?: AtomicWriteOptions,
) => {
  if (!options?.makeDirectory) {
    return writeAtomic(file, content, options?.mode);
  }
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* writeAtomic(file, content, options.mode);
  });
}) as AtomicWriteString;
