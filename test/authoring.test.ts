import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { checkModule, createEntry, describeModule, forkEntry } from "../src/authoring";
import { discover, searchPath } from "../src/discovery";
import type { EntryLayer } from "../src/discovery";
import {
  TOOLCHAIN,
  loadEntry,
  provisionToolchain,
  refreshToolchain,
  revisionOf,
  stageGeneration,
  clearGenerations,
  typecheckEntries,
  typecheckEntry,
} from "../src/engine";
import { runEffect } from "./support/effect";
import { exec } from "./support/command";
import { stopHost } from "./support/host";
import { offlineToolchain } from "./support/packages";
import { collie, proves as provesWith } from "./support/world";

const fixtures = new URL("./fixtures/workflows/", import.meta.url).pathname;

test("provisioning inherits the author's environment and removes the installer's temporary files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-env-" });
      yield* offlineToolchain(dir, TOOLCHAIN);
      const pkg = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))({
        name: "collie-workflows",
        scripts: { postinstall: `${process.execPath} record.ts` },
      }).pipe(Effect.orDie);
      yield* fs.writeFileString(`${dir}/package.json`, pkg);
      yield* fs.writeFileString(
        `${dir}/record.ts`,
        `await Bun.write("environment.json", JSON.stringify({
  home: process.env.HOME ?? null,
  marker: process.env.COLLIE_TEST_ROOT ?? null,
  tmp: process.env.TMPDIR ?? null
}));
await Bun.write(process.env.TMPDIR + "/installer-temporary-file", "temporary");
`,
      );
      yield* provisionToolchain(dir);
      const recorded = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            home: Schema.NullOr(Schema.String),
            marker: Schema.NullOr(Schema.String),
            tmp: Schema.NullOr(Schema.String),
          }),
        ),
      )(yield* fs.readFileString(`${dir}/environment.json`));
      expect(recorded.home).toBe(Bun.env.HOME ?? null);
      expect(recorded.marker).toBe(Bun.env.COLLIE_TEST_ROOT ?? null);
      expect(recorded.tmp).not.toBeNull();
      expect(yield* fs.exists(`${recorded.tmp}/installer-temporary-file`)).toBe(false);
    }).pipe(Effect.scoped),
  ));

test("a registry that never answers leaves the toolchain unavailable within one install deadline", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-stalled-" });
      const reached = yield* Deferred.make<void>();
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
              open: () => void Deferred.doneUnsafe(reached, Effect.void),
              data: () => undefined,
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      );
      yield* fs.writeFileString(
        `${dir}/bunfig.toml`,
        `[install]\nregistry = "http://127.0.0.1:${registry.port}/"\n`,
      );
      const provisioning = yield* Effect.forkChild(provisionToolchain(dir).pipe(Effect.result));
      yield* Deferred.await(reached);
      yield* TestClock.adjust("15 seconds");
      const provisioned = yield* TestClock.withLive(
        Fiber.join(provisioning).pipe(Effect.timeoutOption("5 seconds")),
      );
      expect(provisioned).toMatchObject({ _tag: "Some", value: { _tag: "Failure" } });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("an install that omits the compiler or keeps an older Effect is an unavailable toolchain", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-restricted-" });
      yield* fs.writeFileString(`${dir}/bunfig.toml`, "[install]\ndev = false\n");
      const omitted = yield* provisionToolchain(dir).pipe(Effect.result);
      expect(omitted._tag).toBe("Failure");

      yield* fs.writeFileString(`${dir}/bunfig.toml`, "[install]\ndev = true\n");
      yield* provisionToolchain(dir);
      const installed = `${dir}/node_modules/effect/package.json`;
      const pkg = yield* fs.readFileString(installed);
      const shared = `${dir}/shared-package.json`;
      yield* fs.link(installed, shared);
      // WARNING: Bun hardlinks this file to its package cache: replace the entry before writing, or the cache is corrupted.
      yield* fs.remove(installed);
      yield* fs.writeFileString(
        installed,
        pipe_(pkg, Str.replace(/"version"\s*:\s*"[^"]+"/, '"version": "0.0.0"')),
      );
      expect(yield* fs.readFileString(shared)).toBe(pkg);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const before = Bun.env.BUN_CONFIG_SKIP_INSTALL_PACKAGES;
          Bun.env.BUN_CONFIG_SKIP_INSTALL_PACKAGES = "1";
          return before;
        }),
        (before) =>
          Effect.sync(() => {
            if (before === undefined) {
              delete Bun.env.BUN_CONFIG_SKIP_INSTALL_PACKAGES;
            } else {
              Bun.env.BUN_CONFIG_SKIP_INSTALL_PACKAGES = before;
            }
          }),
      );
      const stale = yield* provisionToolchain(dir).pipe(Effect.result);
      expect(stale._tag).toBe("Failure");
    }).pipe(Effect.scoped),
  ));

const layers = Effect.fn("AuthoringTest.layers")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix });
  const roots = searchPath({
    pluginRoot: `${dir}/install`,
    userDir: `${dir}/install/user`,
    project: `${dir}/project`,
  });
  for (const root of roots) {
    yield* fs.makeDirectory(root.dir, { recursive: true });
  }
  const dirOf = (layer: EntryLayer) =>
    Option.getOrUndefined(Arr.findFirst(roots, (root) => root.layer === layer))!.dir;
  return {
    roots,
    dirOf,
    copy: (layer: EntryLayer, name: string) =>
      fs
        .copyFile(`${fixtures}${name}`, `${dirOf(layer)}/${name}`)
        .pipe(Effect.as(`${dirOf(layer)}/${name}`)),
  };
});

test("a module is read as its public id, where it came from, and the shapes on both ends", () =>
  runEffect(
    Effect.gen(function* () {
      const where = yield* layers("collie-authoring-describe-");
      const path = yield* where.copy("user", "echo.workflow.ts");

      const described = describeModule(yield* loadEntry(path), { layer: "user", path });

      expect(described.id).toBe("echo");
      expect(described.layer).toBe("user");
      expect(described.path).toBe(path);
      expect(described.broken).toBeNull();
      expect(Arr.map(described.inputs, (one) => [one.name, one.required, one.strategy])).toEqual([
        ["text", true, "work-source"],
        ["times", true, null],
      ]);
      expect(described.inputs[0]?.schema).toMatchObject({ type: "string" });
      expect(described.success.schema).toMatchObject({ type: "string" });
      expect(described.error.schema).toMatchObject({ $defs: { WorkflowErrorEncoded: {} } });
      expect(Arr.map(described.options, (one) => one.name)).toContain("branch");
      expect(described.metadata).toMatchObject({
        hints: { text: "work-source" },
        selectable: ["feature", "docs"],
      });
    }).pipe(Effect.scoped),
  ));

test("checking reads the module and the compiler, and keeps the three answers apart", () =>
  runEffect(
    Effect.gen(function* () {
      const where = yield* layers("collie-authoring-check-");
      const good = yield* where.copy("user", "plain.workflow.ts");
      const conflicted = yield* where.copy("user", "conflicted.workflow.ts");

      const unchecked = yield* checkModule({ layer: "user", path: good });
      expect(unchecked.problems).toEqual([]);
      expect(unchecked.toolchain).toContain("no typechecker");

      const refused = yield* checkModule({ layer: "user", path: conflicted });
      expect(Arr.join(refused.problems, " ")).toContain("outcome");
      expect(refused.id).toBe("conflicted");
    }).pipe(Effect.scoped),
  ));

test("the authoring setup is merged into an author's own package and compiler settings", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-merge-" });
      yield* fs.writeFileString(
        `${dir}/package.json`,
        '{"name":"mine","dependencies":{"zod":"^3.0.0"},"scripts":{"x":"y"}}',
      );
      yield* fs.writeFileString(
        `${dir}/tsconfig.json`,
        '{"compilerOptions":{"strict":false,"paths":{"~/*":["./src/*"]}}}',
      );
      yield* provisionToolchain(dir).pipe(Effect.result);

      const pkg = yield* fs.readFileString(`${dir}/package.json`);
      expect(pkg).toContain('"zod": "^3.0.0"');
      expect(pkg).toContain('"scripts"');
      expect(pkg).toContain(`"effect": "${TOOLCHAIN.effect}"`);
      expect(pkg).toContain(`"typescript": "${TOOLCHAIN.typescript}"`);
      const tsconfig = yield* fs.readFileString(`${dir}/tsconfig.json`);
      expect(tsconfig).toContain('"strict": false');
      expect(tsconfig).toContain('"~/*"');
      expect(tsconfig).toContain('"collie": [');
      expect(yield* fs.exists(`${dir}/collie.d.ts`)).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("an author's own Effect is set to the one the host runs", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-effect-" });
      yield* fs.writeFileString(`${dir}/package.json`, '{"dependencies":{"effect":"^3.0.0"}}');
      yield* provisionToolchain(dir).pipe(Effect.result);

      const pkg = yield* fs.readFileString(`${dir}/package.json`);
      expect(pkg).toContain(`"effect": "${TOOLCHAIN.effect}"`);
      expect(pkg).not.toContain("^3.0.0");
    }).pipe(Effect.scoped),
  ));

test("checking a module where an older Effect was provisioned moves it to the host's, and reports the old path", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-stale-" });
      yield* provisionToolchain(dir);
      // WARNING: a release of Effect 4.0.0-rc.117 left this shape; keep it as shipped.
      const pkg = yield* fs.readFileString(`${dir}/package.json`);
      yield* fs.writeFileString(
        `${dir}/package.json`,
        pipe_(pkg, Str.replace(`"effect": "${TOOLCHAIN.effect}"`, '"effect": "4.0.0-rc.117"')),
      );
      const tmp = `${dir}/tmp`;
      yield* fs.makeDirectory(tmp);
      expect(
        (yield* exec([process.execPath, "install"], {
          cwd: dir,
          env: { ...process.env, TMPDIR: tmp },
        })).exitCode,
      ).toBe(0);
      yield* fs.writeFileString(
        `${dir}/stale-type.workflow.ts`,
        Arr.join(
          [
            `import { defineWorkflow } from "collie";`,
            `import { Effect, Schema } from "effect";`,
            `import type * as BeforeActivity from "effect/unstable/workflow/Activity";`,
            `export default defineWorkflow({`,
            `  id: "stale-type",`,
            `  output: Schema.String,`,
            `  run: () => Effect.succeed("ok" as unknown as typeof BeforeActivity extends never ? string : string),`,
            `});`,
          ],
          "\n",
        ),
      );

      const checked = yield* checkModule({ path: `${dir}/stale-type.workflow.ts`, layer: "user" });

      const installed = yield* fs.readFileString(`${dir}/node_modules/effect/package.json`);
      expect(installed).toContain(`"version": "${TOOLCHAIN.effect}"`);
      expect(checked.toolchain).toBeNull();
      expect(Arr.join(checked.problems, "\n")).toContain("effect/unstable/workflow/Activity");
    }).pipe(Effect.scoped),
  ));

test("a toolchain on the host's Effect, or with none installed, is not provisioned again", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const current = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-current-" });
      yield* fs.makeDirectory(`${current}/node_modules/effect`, { recursive: true });
      yield* fs.writeFileString(
        `${current}/node_modules/effect/package.json`,
        `{"version":"${TOOLCHAIN.effect}"}`,
      );
      const bare = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-bare-" });

      for (const dir of [current, bare]) {
        yield* refreshToolchain(dir);
        expect(yield* fs.exists(`${dir}/package.json`)).toBe(false);
        expect(yield* fs.exists(`${dir}/collie.d.ts`)).toBe(false);
      }
    }).pipe(Effect.scoped),
  ));

test("a typechecker that falls over is no typechecker, not a clean module", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-crash-" });
      yield* fs.makeDirectory(`${dir}/node_modules/typescript/lib`, { recursive: true });
      yield* fs.writeFileString(
        `${dir}/node_modules/typescript/lib/tsc.js`,
        'console.error("could not initialise"); process.exit(99);\n',
      );
      yield* fs.writeFileString(`${dir}/tsconfig.json`, "{}");
      yield* fs.writeFileString(`${dir}/plain.workflow.ts`, "export const id = 1;\n");
      const checked = yield* typecheckEntry({ dir, file: `${dir}/plain.workflow.ts` }).pipe(
        Effect.flip,
      );
      expect(checked.code).toBe("toolchain_unavailable");
      expect(checked.message).toContain("could not initialise");
    }).pipe(Effect.scoped),
  ));

test("one typecheck of a directory gives each entry the errors in it and in the helpers it imports", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-batch-" });
      yield* fs.makeDirectory(`${dir}/node_modules`);
      yield* fs.symlink(
        new URL("../node_modules/typescript", import.meta.url).pathname,
        `${dir}/node_modules/typescript`,
      );
      yield* fs.writeFileString(
        `${dir}/tsconfig.json`,
        '{"compilerOptions":{"strict":true,"noEmit":true,"types":[]}}',
      );
      yield* fs.writeFileString(`${dir}/helper.ts`, 'export const h: number = "x";\n');
      yield* fs.writeFileString(`${dir}/deep.ts`, 'export { h } from "./helper";\n');
      yield* fs.writeFileString(
        `${dir}/uses.workflow.ts`,
        'import { h } from "./deep";\nexport const id = h;\n',
      );
      yield* fs.writeFileString(`${dir}/own.workflow.ts`, "export const id: string = 1;\n");
      yield* fs.writeFileString(`${dir}/clean.workflow.ts`, "export const id = 1;\n");
      const found = yield* typecheckEntries({
        dir,
        files: Arr.map(["uses", "own", "clean"], (name) => `${dir}/${name}.workflow.ts`),
      });
      expect(found.get(`${dir}/uses.workflow.ts`)).toEqual([
        expect.stringContaining("helper.ts(1,14): error TS2322"),
      ]);
      expect(found.get(`${dir}/own.workflow.ts`)).toEqual([
        expect.stringContaining("own.workflow.ts(1,14): error TS2322"),
      ]);
      expect(found.get(`${dir}/clean.workflow.ts`)).toEqual([]);
    }).pipe(Effect.scoped),
  ));

test("creating writes a module the search path finds, and never over one already there", () =>
  runEffect(
    Effect.gen(function* () {
      const where = yield* layers("collie-authoring-create-");

      const made = yield* createEntry({ dir: where.dirOf("user"), id: "tally" });
      expect(made.ok).toBe(true);
      expect(made.path).toBe(`${where.dirOf("user")}/tally.workflow.ts`);

      const found = yield* discover(where.roots);
      expect(found.problems).toEqual([]);
      expect(Arr.map(found.entries, (one) => [one.id, one.layer])).toEqual([["tally", "user"]]);

      const again = yield* createEntry({ dir: where.dirOf("user"), id: "tally" });
      expect(again.ok).toBe(false);
      expect(again.message).toContain("already exists");
    }).pipe(Effect.scoped),
  ));

test("a fork is a file that imports what it keeps, and claims its own id", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const where = yield* layers("collie-authoring-fork-");
      const parent = yield* where.copy("shipped", "echo.workflow.ts");

      const forked = yield* forkEntry({
        dir: where.dirOf("user"),
        id: "echo-mine",
        from: { path: parent, entry: yield* loadEntry(parent) },
      });
      expect(forked.ok).toBe(true);

      const text = yield* fs.readFileString(forked.path);
      expect(text).toContain(`from "../../workflows/echo.workflow.ts"`);

      const found = yield* discover(where.roots);
      expect(found.problems).toEqual([]);
      expect(Arr.map(found.entries, (one) => [one.id, one.layer])).toEqual([
        ["echo", "shipped"],
        ["echo-mine", "user"],
      ]);
      const mine = Option.getOrUndefined(
        Arr.findFirst(found.entries, (one) => one.id === "echo-mine"),
      )!;
      expect(Arr.map(mine.inputs, (one) => one.name)).toEqual(["text", "times"]);

      const staged = yield* stageGeneration({
        dir: `${where.dirOf("user")}/../state`,
        name: "echo-mine@1",
        entry: forked.path,
      });
      expect((yield* loadEntry(staged)).id).toBe("echo-mine");
    }).pipe(Effect.scoped),
  ));

test("a helper outside a module's directory is part of its revision, and each generation loads it as it is", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-outside-" });
      yield* fs.makeDirectory(`${root}/mod`);
      yield* fs.makeDirectory(`${root}/shared`);
      const entry = `${root}/mod/entry.ts`;
      yield* fs.writeFileString(
        entry,
        Arr.join(
          [
            `import { n } from "../shared/helper";`,
            `export const value = n;`,
            `export const said = "../shared/helper";`,
          ],
          "\n",
        ),
      );
      const helper = (n: number) =>
        fs.writeFileString(`${root}/shared/helper.ts`, `export const n = ${n};\n`);
      const staged = Effect.fn(function* () {
        const revision = yield* revisionOf(`${root}/mod`);
        const file = yield* stageGeneration({
          dir: `${root}/state`,
          name: `mod@${revision}`,
          entry,
        });
        return { revision, module: yield* Effect.promise(() => import(file)) };
      });

      yield* helper(1);
      const first = yield* staged();
      expect(first.module.value).toBe(1);
      expect(first.module.said).toBe("../shared/helper");

      yield* helper(2);
      const second = yield* staged();
      expect(second.revision).not.toBe(first.revision);
      expect(second.module.value).toBe(2);
    }).pipe(Effect.scoped),
  ));

test("a staged helper resolves packages and package imports as it does where its author wrote it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-packages-" });
      const install = Effect.fn(function* (at: string, name: string) {
        yield* fs.makeDirectory(`${at}/node_modules/${name}`, { recursive: true });
        yield* fs.writeFileString(
          `${at}/node_modules/${name}/package.json`,
          `{"name":"${name}","main":"index.js"}`,
        );
        yield* fs.writeFileString(
          `${at}/node_modules/${name}/index.js`,
          `export const from = "${name}";\n`,
        );
      });
      yield* install(`${root}/project`, "collie-probe-above");
      yield* install(`${root}/project/shared`, "collie-probe-beside");
      yield* install(`${root}/project/mod`, "collie-probe-entry");
      yield* fs.writeFileString(
        `${root}/project/shared/package.json`,
        `{"imports":{"#local":"./local.ts"}}`,
      );
      yield* fs.writeFileString(`${root}/project/shared/local.ts`, `export const n = 42;\n`);
      yield* fs.writeFileString(
        `${root}/project/shared/helper.ts`,
        Arr.join(
          [
            `import { from as above } from "collie-probe-above";`,
            `import { from as beside } from "collie-probe-beside";`,
            `import { n } from "#local";`,
            `export const both = [above, beside];`,
            `export const local = n;`,
          ],
          "\n",
        ),
      );
      const entry = `${root}/project/mod/entry.ts`;
      yield* fs.writeFileString(
        entry,
        Arr.join(
          [
            `export { both, local } from "../shared/helper";`,
            `export { from as own } from "collie-probe-entry";`,
          ],
          "\n",
        ),
      );

      const file = yield* stageGeneration({ dir: `${root}/state`, name: "mod@1", entry });
      const staged = yield* Effect.promise(() => import(file));
      expect(staged.both).toEqual(["collie-probe-above", "collie-probe-beside"]);
      expect(staged.local).toBe(42);
      expect(staged.own).toBe("collie-probe-entry");
      const beside = `${root}/project/mod/node_modules`;
      expect(yield* fs.readLink(`${root}/state/generations/mod@1${beside}`)).toBe(beside);
      yield* clearGenerations(`${root}/state`);
      expect(yield* fs.exists(`${root}/project/node_modules/collie-probe-above/index.js`)).toBe(
        true,
      );
    }).pipe(Effect.scoped),
  ));

const Reported = Schema.Struct({
  workflows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      layer: Schema.String,
      problems: Schema.Array(Schema.String),
      toolchain: Schema.NullOr(Schema.String),
    }),
  ),
});
const reportedIn = (envelope: { readonly data?: unknown }) =>
  Schema.decodeUnknownEffect(Reported)(envelope.data).pipe(Effect.orDie);

const Shown = Schema.Struct({
  workflow: Schema.Struct({
    title: Schema.String,
    path: Schema.String,
    inputs: Schema.Array(Schema.Struct({ name: Schema.String, schema: Schema.Json })),
  }),
});
const shownIn = (envelope: { readonly data?: unknown }) =>
  Schema.decodeUnknownEffect(Shown)(envelope.data).pipe(Effect.orDie);

const Started = Schema.Struct({
  runId: Schema.optional(Schema.String),
  run: Schema.optional(Schema.Struct({ status: Schema.Unknown })),
});
const startedIn = (envelope: { readonly data?: unknown }) =>
  Schema.decodeUnknownEffect(Started)(envelope.data).pipe(Effect.orDie);

test("an installation with no workflows writes one, checks it, finds it and runs it", () =>
  provesWith(
    "collie-authoring-loop-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const made = yield* collie(world, ["workflow", "create", "tally", "--request-id", "r1"]);
        expect(made.envelope).toMatchObject({
          ok: true,
          data: { path: `${world.user}/tally.workflow.ts`, toolchain: null },
        });

        const checked = yield* collie(world, ["workflow", "check", "tally"]);
        expect(checked.exit).toBe(0);
        expect((yield* reportedIn(checked.envelope)).workflows).toEqual([
          { id: "tally", layer: "user", problems: [], toolchain: null },
        ]);

        yield* fs.copyFile(`${fixtures}budgeted.workflow.ts`, `${world.user}/budgeted.workflow.ts`);
        const budgeted = yield* collie(world, ["workflow", "check", "budgeted"]);
        expect(budgeted.exit).toBe(0);
        expect((yield* reportedIn(budgeted.envelope)).workflows).toEqual([
          { id: "budgeted", layer: "user", problems: [], toolchain: null },
        ]);

        yield* fs.writeFileString(`${world.user}/half.workflow.ts`, "export const id =\n");
        const both = yield* collie(world, ["workflow", "check"]);
        expect(both.exit).not.toBe(0);
        const report = both.envelope.error?.message ?? "";
        expect(report).toContain("half\tuser\t1 problem(s)");
        expect(report).toContain("tally\tuser\tok");

        const shown = yield* collie(world, ["workflow", "show", "tally"]);
        const wanted = (yield* shownIn(shown.envelope)).workflow;
        const short = yield* collie(world, ["run", "start", "tally", "--request-id", "r0"]);
        expect(short.envelope.error?.code).toBe("needs_input");
        expect(short.envelope.error?.details).toEqual({
          workflow: "tally",
          path: wanted.path,
          inputs: [
            {
              name: "note",
              meaning: "What the Run is for, in the human's own words",
              facts: [],
              question: `${wanted.title} — note?`,
              required: true,
              schema: wanted.inputs[0]!.schema,
              limits: [],
            },
          ],
          requestId: "r0",
        });

        const started = yield* collie(world, [
          "run",
          "start",
          "tally",
          "--input",
          "note=hello",
          "--request-id",
          "r2",
        ]);
        expect(started.envelope.ok).toBe(true);
        const runId = (yield* startedIn(started.envelope)).runId ?? "";
        const finished = yield* collie(world, ["run", "wait", runId]);
        expect((yield* startedIn(finished.envelope)).run?.status).toEqual({
          status: "complete",
          value: "hello",
        });
        yield* stopHost(world.state);
      }),
    [],
  ));

test("checking a module that imports effect/Crypto names the import, and its replacement loads", () =>
  provesWith(
    "collie-authoring-crypto-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.copyFile(`${fixtures}crypto.workflow.ts`, `${world.user}/crypto.workflow.ts`);
        const checked = yield* collie(world, ["workflow", "check", "crypto"]);
        expect(checked.exit).not.toBe(0);
        expect(checked.envelope.error?.message ?? "").toContain("crypto\tuser\t1 problem(s)");
        expect(checked.envelope.error?.message ?? "").toContain("effect/Crypto");

        yield* fs.copyFile(`${fixtures}random.workflow.ts`, `${world.user}/random.workflow.ts`);
        const replaced = yield* collie(world, ["workflow", "check", "random"]);
        expect(replaced.exit).toBe(0);
        yield* stopHost(world.state);
      }),
    [],
  ));

test("reported is the one workflow declaration that closes after its report", () =>
  runEffect(
    Effect.gen(function* () {
      const where = yield* layers("collie-authoring-report-");
      const path = yield* where.copy("user", "reported.workflow.ts");
      expect(
        describeModule(yield* loadEntry(path), { layer: "user", path }).metadata,
      ).toMatchObject({ closes: "reported" });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        path,
        pipe_(
          yield* fs.readFileString(path),
          Str.replace('closes: "reported"', 'closes: "always"'),
        ),
      );
      const bad = yield* loadEntry(path).pipe(Effect.result);
      expect(bad._tag).toBe("Failure");
      if (bad._tag === "Failure") {
        expect(bad.failure.message).toContain("closes");
      }
    }).pipe(Effect.scoped),
  ));
