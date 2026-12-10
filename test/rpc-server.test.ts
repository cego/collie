import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem } from "effect";
import { expect, test } from "bun:test";
import { runEffect } from "./support/effect";

const ROOT = `${import.meta.dir}/..`;
const BUILT_OTHERWISE = /RpcServer\.(layer|layerHttp|make|toHttpEffect)\b/;

test("every RPC server Collie and Desktop serve is built where a defect fails only its own call", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sources = Arr.filter(
        [
          ...new Bun.Glob("src/**/*.ts").scanSync({ cwd: ROOT }),
          ...new Bun.Glob("desktop/src/**/*.ts").scanSync({ cwd: ROOT }),
          ...new Bun.Glob("desktop/core/**/*.ts").scanSync({ cwd: ROOT }),
        ],
        (path) => path !== "src/rpc-server.ts" && !pipe(path, Str.includes("/test/")),
      );
      const offenders = yield* Effect.filter(sources, (path) =>
        Effect.map(fs.readFileString(`${ROOT}/${path}`), (text) => BUILT_OTHERWISE.test(text)),
      );
      expect(offenders).toEqual([]);
      expect(yield* fs.readFileString(`${ROOT}/src/rpc-server.ts`)).toContain(
        "disableFatalDefects: true",
      );
    }),
  ));
