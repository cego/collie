import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Path, flow, Result } from "effect";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import {
  approvedFor,
  approvedFrom,
  approvedIn,
  checkNameOf,
  givenVerifications,
  rememberedFile,
  renderApproved,
  updateApproved,
  PROJECT_FILE,
} from "../src/verify-spec";
import { DEFAULT_AUTHORITY, readIntent, seedIntent, writeIntent } from "../src/intent";
import { VerifySpecSchema } from "../src/verify-spec";
import { stringifyJson } from "../src/json";
import type { VerifySpec } from "../src/verify-spec";
import { Schema } from "effect";

const encodeSpecs = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Array(VerifySpecSchema))),
  Result.getOrThrow,
);

let cwd: string;
let userDir: string;

const TESTS: VerifySpec = { name: "tests", executable: "bun", argv: ["test"], cwd: "." };
const LINT: VerifySpec = { name: "lint", executable: "bun", argv: ["run", "lint"], cwd: "." };

const writeText = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, text);
  });

const write = (file: string, specs: ReadonlyArray<VerifySpec>) =>
  writeText(file, encodeSpecs(specs));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      cwd = yield* fs.makeTempDirectory({ prefix: "hw-approved-cwd-" });
      userDir = yield* fs.makeTempDirectory({ prefix: "hw-approved-config-" });
    }),
  ),
);

afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(cwd, { recursive: true, force: true });
      yield* fs.remove(userDir, { recursive: true, force: true });
    }),
  ),
);

test("no file anywhere approves nothing, which is not an error", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* approvedFrom({ cwd, userDir })).toEqual([]);
    }),
  ));

test("the user's file is used when the project has none", () =>
  runEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* write(path.join(userDir, "verify.json"), [LINT]);
      expect(yield* approvedFrom({ cwd, userDir })).toEqual([LINT]);
    }),
  ));

test("the project's file wins whole, and the user's is not merged into it", () =>
  runEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* write(path.join(userDir, "verify.json"), [LINT]);
      yield* write(path.join(cwd, PROJECT_FILE), [TESTS]);
      // WARNING: not [TESTS, LINT]: the user's global verifications would run a command neither file names.
      expect(yield* approvedFrom({ cwd, userDir })).toEqual([TESTS]);
    }),
  ));

test("a file that does not decode names itself, and never reads as approving nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const file = path.join(cwd, PROJECT_FILE);
      yield* writeText(file, `[{"name":"tests","executable":"bun"}]`);
      const result = yield* approvedFrom({ cwd, userDir }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(String(result.failure)).toContain(file);
      }
    }),
  ));

const REPO = "example.test/team/app";
const rememberedOf = (dir: string) => `${dir}/verify/example.test/team/app.json`;

test("a repository's remembered file is used when the project has none", () =>
  runEffect(
    Effect.gen(function* () {
      yield* write(rememberedOf(userDir), [TESTS]);
      expect(yield* approvedFrom({ cwd, userDir, project: REPO })).toEqual([TESTS]);
    }),
  ));

test("the project's file wins over the repository's remembered one", () =>
  runEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* write(rememberedOf(userDir), [LINT]);
      yield* write(path.join(cwd, PROJECT_FILE), [TESTS]);
      expect(yield* approvedFrom({ cwd, userDir, project: REPO })).toEqual([TESTS]);
    }),
  ));

test("the repository's remembered file wins whole over the user's", () =>
  runEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* write(path.join(userDir, "verify.json"), [LINT]);
      yield* write(rememberedOf(userDir), [TESTS]);
      expect(yield* approvedFrom({ cwd, userDir, project: REPO })).toEqual([TESTS]);
    }),
  ));

test("a checkout with no remote never reads a remembered file", () =>
  runEffect(
    Effect.gen(function* () {
      yield* write(rememberedOf(userDir), [TESTS]);
      expect(yield* approvedFrom({ cwd, userDir, project: null })).toEqual([]);
    }),
  ));

test("a remembered file that does not decode names itself", () =>
  runEffect(
    Effect.gen(function* () {
      const file = rememberedOf(userDir);
      yield* writeText(file, `[{"name":"tests"}]`);
      const result = yield* approvedFrom({ cwd, userDir, project: REPO }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(String(result.failure)).toContain(file);
      }
    }),
  ));

test("a remote whose path would leave verify/ has no remembered file", () => {
  expect(rememberedFile("/u", "example.test/team/app")).toBe(
    "/u/verify/example.test/team/app.json",
  );
  expect(rememberedFile("/u", "example.test/../../etc")).toBeNull();
});

test("an Intent's authority is the set; the seed is only for a Run with no Intent", () => {
  const intent = (specs: Array<VerifySpec>) => ({
    authority: { ...DEFAULT_AUTHORITY, run_verification: specs },
  });
  expect(approvedFor([TESTS], null)).toEqual([TESTS]);
  expect(approvedFor([TESTS], intent([LINT]))).toEqual([LINT]);
  // WARNING: an Intent that grants nothing is a Run that may run nothing; the seed does not put a human-removed entry back.
  expect(approvedFor([TESTS], intent([]))).toEqual([]);
  const seeded = seedIntent("r1", { runVerification: [TESTS] });
  expect(seeded.authority.run_verification).toEqual([TESTS]);
  expect(approvedFor([LINT], seeded)).toEqual([TESTS]);
  expect(seedIntent("r1", {}).authority.run_verification).toEqual([]);
});

test("a Run's checks render as the commands a human would recognise", () => {
  expect(renderApproved([])).toContain("no check is named");
  const rendered = renderApproved([TESTS, LINT]);
  expect(rendered).toContain("tests: bun test");
  expect(rendered).toContain("lint: bun run lint");
});

const NUXI: VerifySpec = {
  name: "nuxi",
  executable: "bunx",
  argv: ["nuxi", "typecheck"],
  cwd: ".",
  ci: "nuxi-typecheck",
};

test("a check left to CI keeps its job from every Checks source, and into the Run's frozen Checks", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* write(path.join(userDir, "verify.json"), [NUXI, LINT]);
      expect(yield* approvedFrom({ cwd, userDir })).toEqual([NUXI, LINT]);
      yield* write(rememberedOf(userDir), [NUXI]);
      expect(yield* approvedFrom({ cwd, userDir, project: REPO })).toEqual([NUXI]);
      yield* write(path.join(cwd, PROJECT_FILE), [TESTS, NUXI]);
      const project = yield* approvedFrom({ cwd, userDir, project: REPO });
      expect(project).toEqual([TESTS, NUXI]);
      expect("ci" in project[0]!).toBe(false);

      const evidence = yield* fs.makeTempDirectoryScoped({ prefix: "hw-approved-frozen-" });
      yield* updateApproved(evidence, () => project);
      expect(yield* approvedIn(evidence)).toEqual([TESTS, NUXI]);
    }),
  ));

test("a check left to CI is listed as its job, which nobody runs", () => {
  const rendered = renderApproved([TESTS, NUXI]);
  expect(rendered).toContain("- tests: bun test (in .)");
  expect(rendered).toContain("- nuxi: left to CI (job nuxi-typecheck), do not run it");
  expect(rendered).not.toContain("nuxi typecheck");
});

test("a Run keeps the set it started with, whatever the file says later", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-approved-run-" });
      yield* write(path.join(cwd, PROJECT_FILE), [TESTS]);

      yield* writeIntent(
        dir,
        seedIntent("r1", { runVerification: yield* approvedFrom({ cwd, userDir }) }),
      );

      // WARNING: a permission that moved under a Run is not a permission, so the Run is unchanged.
      yield* write(path.join(cwd, PROJECT_FILE), [LINT]);
      const now = yield* approvedFrom({ cwd, userDir });
      expect(now).toEqual([LINT]);
      expect(approvedFor(now, yield* readIntent(dir))).toEqual([TESTS]);
    }),
  ));

test("a check is named by the script it runs, else the tool and its subcommand, else the tool", () => {
  const named = (command: string) => {
    const [executable, ...argv] = Str.split(command, " ");
    return checkNameOf(executable, argv);
  };
  expect(named("bun run typecheck")).toBe("typecheck");
  expect(named("npm run lint")).toBe("lint");
  expect(named("pnpm run test")).toBe("test");
  expect(named("bun test ./x.test.ts")).toBe("bun test");
  expect(named("tsc --noEmit")).toBe("tsc");
  expect(named("/usr/local/bin/tsc --noEmit")).toBe("tsc");
  expect(named("bun --silent run lint")).toBe("lint");
  expect(named("bun run --cwd pkg typecheck")).toBe("typecheck");
  expect(named("npm run test -- --watch")).toBe("test");
  expect(named("npm --version")).toBe("npm");
});

test("multi-toolchain commands derive distinct descriptive Check names rather than bare executables", () => {
  const named = (command: string) => {
    const [executable, ...argv] = Str.split(command, " ");
    return checkNameOf(executable, argv);
  };
  expect(named("cargo test")).toBe("cargo test");
  expect(named("cargo clippy -- -D warnings")).toBe("cargo clippy");
  expect(named("cargo +nightly check --all-targets")).toBe("cargo check");
  expect(named("go test ./...")).toBe("go test");
  expect(named("go vet ./...")).toBe("go vet");
  expect(named("mise run lint")).toBe("mise lint");
  expect(named("mise run typecheck")).toBe("mise typecheck");
  expect(named("mise exec -- cargo test")).toBe("cargo test");
  expect(named("composer test")).toBe("composer test");
  expect(named("composer run-script phpstan")).toBe("composer phpstan");
  expect(named("php artisan test")).toBe("php artisan test");
  expect(named("php artisan migrate:status")).toBe("php artisan migrate:status");
  expect(named("pytest tests/unit/test_auth.py")).toBe("pytest tests/unit/test_auth.py");
  expect(named("pytest tests/integration")).toBe("pytest tests/integration");
  expect(named("pytest -k auth tests/a.py")).toBe("pytest tests/a.py");
  expect(named("php -d memory_limit=-1 artisan test")).toBe("php artisan test");
  expect(named("uv run --with pytest pytest")).toBe("uv pytest");
  expect(named("make -C sub")).toBe("make");
  expect(named("make test")).toBe("make test");
  expect(named("make -C sub V=1 lint")).toBe("make lint");
  expect(named("just test")).toBe("just test");
  expect(named("just --justfile other.just check")).toBe("just check");
  expect(named("uv run pytest")).toBe("uv pytest");
  expect(named("uv run ruff check")).toBe("uv ruff check");
  expect(named("uv sync")).toBe("uv sync");
  expect(named("bun tools/foo.ts")).toBe("bun tools/foo.ts");
  expect(named("bun ./tools/bar.ts --check")).toBe("bun tools/bar.ts");
});

test("an approved check renders as a line a shell runs with the same words", () =>
  runEffect(
    Effect.gen(function* () {
      const spec: VerifySpec = {
        name: "echoes",
        executable: "printf",
        argv: [String.raw`%s\0`, "two words", "$HOME costs"],
        cwd: "/",
      };
      const line = pipe_(renderApproved([spec]), Str.slice("- echoes: ".length, -" (in /)".length));
      const ran = yield* exec(["/bin/sh", "-c", line]);
      expect(Str.split(ran.stdout, "\0").slice(0, -1)).toEqual(spec.argv.slice(1));
    }),
  ));

test("a check marked to run before review decodes, an unmarked one decodes as before, and one left to CI cannot be marked", () => {
  const given = (spec: VerifySpec) => givenVerifications([stringifyJson(spec)]);
  expect(given({ ...TESTS, before_review: true })).toEqual({
    ok: true,
    specs: [{ ...TESTS, before_review: true }],
  });
  expect(given(TESTS)).toEqual({ ok: true, specs: [TESTS] });
  const both = given({ ...TESTS, ci: "test", before_review: true });
  expect(both.ok).toBe(false);
  expect(!both.ok && both.error).toContain("a check left to CI cannot run before review");
});
