import { Effect, FileSystem, Schema } from "effect";
import { stringifyJson } from "../../src/json";

// WARNING: Bun hardlinks installed files to its cache; detach a file before a fixture edits it.
export const testBunfig = `[install]
prefer = "offline"
`;

const root = new URL("../../", import.meta.url).pathname;

export const offlineToolchain = Effect.fn(function* (
  dir: string,
  versions: { readonly effect: string; readonly typescript: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const lock = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      lockfileVersion: Schema.Finite,
      configVersion: Schema.Finite,
      packages: Schema.Record(Schema.String, Schema.Json),
    }),
  )(Bun.JSON5.parse(yield* fs.readFileString(`${root}bun.lock`)));
  yield* fs.makeDirectory(`${dir}/node_modules`, { recursive: true });
  for (const name of ["effect", "typescript", "@typescript"]) {
    yield* fs.symlink(`${root}node_modules/${name}`, `${dir}/node_modules/${name}`);
  }
  yield* fs.writeFileString(`${dir}/bunfig.toml`, "[install]\noffline = true\n");
  yield* fs.writeFileString(
    `${dir}/bun.lock`,
    stringifyJson({
      ...lock,
      workspaces: {
        "": {
          name: "collie-workflows",
          dependencies: { effect: versions.effect },
          devDependencies: { typescript: versions.typescript },
        },
      },
    }),
  );
});
