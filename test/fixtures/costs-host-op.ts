import { Effect, FileSystem } from "effect";
import { countCosts, countsNow } from "../../src/costs";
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
    for (const name of ["one", "two", "three"]) {
      yield* fs.readFileString(`${dir}/${name}.txt`);
    }
    yield* shell("true", [], dir!);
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
process.stdout.write(`${stringifyJson(countsNow() ?? null)}\n`);
