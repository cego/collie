import { Effect, FileSystem, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { countCosts, countingSpawner, countsNow } from "../../src/costs";
import { keepQueued } from "../../src/delivery-queue";
import { foregroundFileSystem } from "../../src/foreground";
import { stringifyJson } from "../../src/json";
import { shell } from "../../src/mr";
import { platformLayer } from "../../src/platform";

const [dir] = Bun.argv.slice(2);
await Effect.runPromise(countCosts);
process.stdout.write("ready\n");
await Bun.stdin.stream().getReader().read();
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.readFileString(`${dir}/one.txt`);
    yield* Effect.scoped(
      Effect.flatMap(fs.open(`${dir}/two.txt`, { flag: "r" }), (handle) => handle.readAlloc(3)),
    );
    yield* Stream.runDrain(fs.stream(`${dir}/three.txt`));
    yield* Effect.scoped(fs.open(`${dir}/written.txt`, { flag: "w" }));
    yield* fs.copyFile(`${dir}/one.txt`, `${dir}/copied.txt`);
    yield* fs.copy(`${dir}/tree`, `${dir}/tree-copy`);
    yield* shell("true", [], dir!);
    yield* keepQueued(`${dir}/run`, {
      runId: "run-1",
      request: "request-1",
      text: "hi",
      result: null,
    });
  }).pipe(
    Effect.updateService(FileSystem.FileSystem, foregroundFileSystem),
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
    Effect.provide(platformLayer),
  ),
);
process.stdout.write(`${stringifyJson(countsNow() ?? null)}\n`);
