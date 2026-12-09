import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import { buildCachesSweeper, keptVerdicts } from "../src/cleanup";
import { FakeBin } from "./support/bin";
import { runEffect } from "./support/effect";
import { runFacts } from "./support/records";

const checkoutFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const checkout = `${root}/checkout`;
  const cache = `${checkout}/target`;
  yield* fs.makeDirectory(`${checkout}/.git`, { recursive: true });
  yield* fs.writeFileString(
    `${root}/CACHEDIR.TAG`,
    "Signature: 8a477f597d28d172789f06886806bc55\n",
  );
  const made = yield* fs.stat(`${checkout}/.git`);
  const run = runFacts({
    id: "run-live",
    cwd: checkout,
    worktree: {
      path: checkout,
      branch: "work",
      managed_by: "git",
      workspace_id: null,
      created_by_collie: true,
      created_branch: true,
      created_on: null,
      made_at: Option.getOrNull(made.mtime)?.getTime() ?? null,
      root_tab_id: null,
      root_pane_id: null,
    },
  });
  const bin = yield* Effect.acquireRelease(FakeBin.make(`${root}/bin`), (bin) => bin.restore());
  const judge = buildCachesSweeper(Effect.succeed([run]), keptVerdicts()).judge.pipe(
    Effect.provideService(Clock.Clock, yield* TestClock.make()),
  );
  return { root, checkout, cache, bin, judge };
});

test("a cache created after Git lists the checkout appears on the next sweep", () =>
  runEffect(
    Effect.gen(function* () {
      const { root, cache, bin, judge } = yield* checkoutFixture;
      yield* bin.add(
        "git",
        String.raw`if [ -d target ]; then
  printf '%b' 'target/\000'
else
  mkdir target && cp "${root}/CACHEDIR.TAG" target/CACHEDIR.TAG && touch -t 202001010000 .
fi`,
      );
      expect(yield* judge).toEqual({ remove: [], keep: [] });
      expect((yield* judge).keep).toEqual([
        { kind: "build-cache", target: cache, reason: "run-live still works in this checkout" },
      ]);
    }),
  ));

test("a checkout that goes off disk is listed afresh if it returns", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, checkout, cache, bin, judge } = yield* checkoutFixture;
      yield* fs.makeDirectory(cache);
      yield* fs.copyFile(`${root}/CACHEDIR.TAG`, `${cache}/CACHEDIR.TAG`);
      yield* bin.add(
        "git",
        String.raw`printf '%s\n' "$PWD" >> "${root}/listed"
printf '%b' 'target/\000'`,
      );
      const first = yield* judge;
      expect(first.keep).toEqual([
        { kind: "build-cache", target: cache, reason: "run-live still works in this checkout" },
      ]);
      yield* fs.rename(checkout, `${root}/away`);
      expect(yield* judge).toEqual({ remove: [], keep: [] });
      yield* fs.rename(`${root}/away`, checkout);
      expect(yield* judge).toEqual(first);
      expect(yield* fs.readFileString(`${root}/listed`)).toBe(`${checkout}\n${checkout}\n`);
    }),
  ));
