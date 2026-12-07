import { Effect, FileSystem, Stream } from "effect";
import { countCosts } from "../../src/costs";
import { keepQueued } from "../../src/delivery-queue";
import { foregroundFileSystem } from "../../src/foreground";
import { platformLayer } from "../../src/platform";

const [dir] = Bun.argv.slice(2);
await Effect.runPromise(
  Effect.gen(function* () {
    yield* countCosts;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.readFileString(`${dir}/one.txt`);
    yield* Effect.scoped(
      Effect.flatMap(fs.open(`${dir}/two.txt`, { flag: "r" }), (handle) => handle.readAlloc(3)),
    );
    yield* Stream.runDrain(fs.stream(`${dir}/three.txt`));
    yield* Effect.scoped(fs.open(`${dir}/written.txt`, { flag: "w" }));
    yield* fs.copyFile(`${dir}/one.txt`, `${dir}/copied.txt`);
    yield* fs.copy(`${dir}/tree`, `${dir}/tree-copy`);
    yield* fs.copy(`${dir}/tree-link`, `${dir}/tree-link-copy`);
    yield* fs.copyFile(`${dir}/one-link.txt`, `${dir}/one-link-copy.txt`);
    yield* fs.copy(`${dir}/two.txt`, `${dir}/copied.txt`);
    yield* fs.copy(`${dir}/one.txt`, `${dir}/dangling`);
    yield* fs.copy(`${dir}/tree`, `${dir}/partly-copied`);
    yield* fs.copy(`${dir}/tree`, `${dir}/tree-copy`, { overwrite: true });
    yield* keepQueued(`${dir}/run`, {
      runId: "run-1",
      request: "request-1",
      text: "hi",
      result: null,
    });
  }).pipe(
    Effect.updateService(FileSystem.FileSystem, foregroundFileSystem),
    Effect.provide(platformLayer),
  ),
);
