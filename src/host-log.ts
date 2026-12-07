import * as Arr from "effect/Array";
import { Effect, Fiber, FileSystem, Logger, Queue } from "effect";

const MAX_BYTES = 1024 * 1024;

export const hostLogger = (file: string, maxBytes: number = MAX_BYTES) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const append = (lines: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const bytes = new TextEncoder().encode(`${Arr.join(lines, "\n")}\n`);
        const size = yield* fs.stat(file).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        if (size > 0 && size + bytes.length > maxBytes) {
          yield* fs.rename(file, `${file}.1`);
        }
        yield* fs.writeFile(file, bytes, { flag: "a" });
      }).pipe(Effect.ignore);
    let buffer: Array<string> = [];
    const waiting = yield* Queue.unbounded<void>();
    const flush = Effect.suspend(() => {
      const lines = buffer;
      buffer = [];
      return lines.length === 0 ? Effect.void : append(lines);
    }).pipe(Effect.uninterruptible);
    // WARNING: written as lines arrive, those logged during a write in the next: a host stopped past its grace loses only what is unwritten.
    const flushing = yield* Queue.take(waiting).pipe(
      Effect.andThen(flush),
      Effect.forever,
      Effect.forkDetach,
    );
    yield* Effect.addFinalizer(() => Effect.andThen(Fiber.interrupt(flushing), flush));
    return Logger.make((options) => {
      buffer.push(Logger.formatLogFmt.log(options));
      if (buffer.length === 1) {
        Queue.offerUnsafe(waiting, undefined);
      }
    });
  });

// WARNING: Copied and emptied in place: a rename would leave the writer on the old file.
export const rotateInPlace = (file: string, maxBytes: number = MAX_BYTES) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const size = Number((yield* fs.stat(file)).size);
    if (size <= maxBytes) {
      return;
    }
    yield* fs.copyFile(file, `${file}.1`);
    yield* fs.truncate(file);
  }).pipe(Effect.ignore);
