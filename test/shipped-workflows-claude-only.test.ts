import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Effect, FileSystem } from "effect";
import { runEffect } from "./support/effect";

const workflows = fileURLToPath(new URL("../workflows/", import.meta.url));

test("every harness a shipped workflow names is claude, since other harnesses belong in local overrides", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const names = Arr.filter(yield* fs.readDirectory(workflows), Str.endsWith(".ts"));
      const others = yield* Effect.forEach(names, (name) =>
        Effect.map(fs.readFileString(workflows + name), (source) =>
          Arr.flatMap(
            Array.from(Str.matchAll(/harness:\s*["'`]([^"'`]+)/g)(source)),
            ([match, harness]) => (harness === "claude" ? [] : [`${name}: ${match}`]),
          ),
        ),
      ).pipe(Effect.map(Arr.flatten));
      expect(others).toEqual([]);
    }),
  ));
