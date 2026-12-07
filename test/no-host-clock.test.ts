import { expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { stringifyJson } from "../src/json";
import { hostClockOverrides } from "../tools/oxlint/collie/host-clocks";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const lint = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-clock-" });
    yield* fs.writeFileString(
      `${dir}/.oxlintrc.json`,
      stringifyJson({
        plugins: [],
        categories: { correctness: "off" },
        jsPlugins: [{ name: "collie", specifier: `${root}tools/oxlint/collie/index.ts` }],
        overrides: hostClockOverrides,
      }),
    );
    for (const [path, text] of Rec.toEntries(files)) {
      yield* fs.makeDirectory(paths.dirname(`${dir}/${path}`), { recursive: true });
      yield* fs.writeFileString(`${dir}/${path}`, text);
    }
    const ran = yield* exec(
      [`${root}node_modules/.bin/oxlint`, "-c", ".oxlintrc.json", "--format", "unix", "src"],
      { cwd: dir },
    );
    return Arr.flatMap(Str.split(ran.stdout, "\n"), (line) => {
      const found = /^(src\/[^:]+):\d+:\d+: (.*?) is a clock/.exec(line);
      return found === null ? [] : [{ file: found[1], what: found[2] }];
    });
  }).pipe(Effect.scoped);

const spaced = `import { Effect, Schedule } from "effect";
export const look = Effect.void.pipe(Effect.repeat(Schedule.spaced("5 seconds")));
`;

test("a Schedule.spaced in a host module fails lint, and the same in a syncer module passes", () =>
  runEffect(
    Effect.map(lint({ "src/side-jobs.ts": spaced, "src/syncers/forge.ts": spaced }), (found) => {
      expect(found).toEqual([{ file: "src/side-jobs.ts", what: "Effect.repeat with a schedule" }]);
    }),
  ));

test("a sleep in a loop, a setInterval and a Stream.tick in a host module each fail lint", () =>
  runEffect(
    Effect.map(
      lint({
        "src/engine.ts": `import { Effect, Stream } from "effect";
export const loop = Effect.gen(function* () {
  for (;;) {
    yield* Effect.sleep("1 second");
  }
});
export const once = Effect.sleep("1 second");
export const tick = Stream.tick("1 second");
setInterval(() => {}, 1000);
`,
      }),
      (found) =>
        expect(Arr.map(found, (one) => one.what)).toEqual([
          "A sleep in a loop",
          "Stream.tick",
          "setInterval",
        ]),
    ),
  ));

test("a command, which runs in the caller and not the host, may keep a clock", () =>
  runEffect(
    Effect.map(lint({ "src/commands/run.ts": spaced }), (found) => expect(found).toEqual([])),
  ));

test("Effect loops cannot repeat a sleep in a host module", () =>
  runEffect(
    Effect.map(
      lint({
        "src/engine.ts": `import { Effect } from "effect";
export const piped = Effect.sleep("1 second").pipe(Effect.forever);
export const direct = Effect.forever(Effect.sleep("1 second"));
export const generated = Effect.gen(function* () {
  yield* Effect.sleep("1 second");
}).pipe(Effect.repeat({ until: () => false }));
`,
      }),
      (found) =>
        expect(Arr.map(found, (one) => one.what)).toEqual([
          "A sleep in a loop",
          "A sleep in a loop",
          "A sleep in a loop",
        ]),
    ),
  ));
