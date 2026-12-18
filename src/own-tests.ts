import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect } from "effect";
import { isGenuineBunTestFailure } from "./bun-tests";
import { shell } from "./mr";
import type { Snapshot, Verification, VerifySpec } from "./verify-model";

export interface FailedTest {
  readonly name: string;
  readonly file: string | null;
}

export interface BranchChange {
  readonly paths: ReadonlyArray<string>;
  readonly added: ReadonlyArray<string>;
}

const SHORTEST_LITERAL = 16;
const LITERAL = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;

const literalsOf = (line: string) =>
  Arr.flatMap(Array.from(pipe(line, Str.matchAll(LITERAL))), (m) =>
    Str.split(pipe(m[1] ?? m[2] ?? m[3] ?? "", Str.replaceAll(/\\(.)/g, "$1")), /\$\{[^}]*\}/),
  );

export const ownTests = (failed: ReadonlyArray<FailedTest>, change: BranchChange) => {
  const strings = Arr.filter(
    Arr.flatMap(change.added, literalsOf),
    (s) => s.length >= SHORTEST_LITERAL,
  );
  return Arr.filter(
    failed,
    (test) =>
      (test.file !== null &&
        Arr.some(
          change.paths,
          (path) => path === test.file || pipe(path, Str.endsWith(`/${test.file}`)),
        )) ||
      Arr.some(strings, (s) => pipe(test.name, Str.includes(s))),
  );
};

const FILE_HEADER = /^(\S+\.[cm]?[jt]sx?):$/;
const FAILED = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/;

export const failedTestsIn = (output: string) => {
  const lines = Str.split(output, "\n");
  const files = Arr.dedupe(
    Arr.flatMap(lines, (line) => FILE_HEADER.exec(Str.trim(line))?.slice(1, 2) ?? []),
  );
  const file = files.length === 1 ? files[0]! : null;
  return Arr.map(
    Arr.dedupe(Arr.flatMap(lines, (line) => FAILED.exec(Str.trim(line))?.slice(1, 2) ?? [])),
    (name) => ({ name, file }),
  );
};

export const branchChange = Effect.fn("OwnTests.branchChange")(function* (
  cwd: string,
  branch: string,
) {
  const git = (...args: Array<string>) => shell("git", args, cwd);
  const remote = yield* git("merge-base", "HEAD", `origin/${branch}`);
  const merged = remote.code === 0 ? remote : yield* git("merge-base", "HEAD", branch);
  const base = Str.trim(merged.stdout);
  if (merged.code !== 0 || base === "") {
    return { paths: [], added: [] } satisfies BranchChange;
  }
  const names = yield* git("diff", "--name-only", "--no-renames", "--diff-filter=AM", base, "HEAD");
  const diff = yield* git("diff", "--no-renames", "--unified=0", base, "HEAD");
  return {
    paths: Arr.filter(Str.split(names.stdout, "\n"), (path) => path !== ""),
    added: Arr.flatMap(Str.split(diff.stdout, "\n"), (line) =>
      pipe(line, Str.startsWith("+")) && !pipe(line, Str.startsWith("+++"))
        ? [pipe(line, Str.slice(1))]
        : [],
    ),
  } satisfies BranchChange;
});

export interface RedBeforeGreenInput {
  readonly changedPaths: ReadonlyArray<string>;
  readonly verifications: ReadonlyArray<Verification>;
  readonly final: Snapshot;
  readonly approved?: ReadonlyArray<Pick<VerifySpec, "executable" | "argv">>;
  readonly claimsNewTests?: boolean;
}

const BUN_TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const NEW_TESTS_CLAIM =
  /\b(?:add(?:ed|ing)?|wr(?:ote|iting)|introduc(?:ed|ing)|new|creat(?:ed|ing))\b[^.!?\n]{0,40}\b(?:unit |integration |regression |e2e )?tests?\b/i;
const UNMEASURED_FINGERPRINTS = new Set(["", "unstable:too-large", "unstable:unmeasured"]);
const NON_PARSEABLE_RUNNERS: ReadonlySet<string> = new Set([
  "pytest",
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "phpunit",
  "playwright",
  "cypress",
  "rspec",
]);
const NON_PARSEABLE_TEST_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "cargo",
  "go",
  "deno",
  "npm",
  "pnpm",
  "yarn",
  "composer",
  "dotnet",
  "mix",
  "mvn",
  "gradle",
  "make",
  "just",
  "mise",
  "uv",
  "php",
  "node",
]);

export const isBunTestFile = (path: string) => BUN_TEST_FILE.test(path);

export interface BuilderClaims {
  readonly changed?: string;
  readonly summary?: string;
  readonly fixed_on_the_way?: ReadonlyArray<string>;
  readonly fixed?: ReadonlyArray<{
    readonly title?: string;
    readonly summary?: string;
    readonly note?: string;
  }>;
}

const textClaimsNewTests = (value: string | undefined) =>
  value !== undefined && (NEW_TESTS_CLAIM.test(value) || BUN_TEST_FILE.test(value));

export const claimsNewTestsIn = (claims: BuilderClaims | undefined) => {
  if (claims === undefined) {
    return false;
  }
  if (textClaimsNewTests(claims.changed) || textClaimsNewTests(claims.summary)) {
    return true;
  }
  if (
    claims.fixed_on_the_way !== undefined &&
    Arr.some(claims.fixed_on_the_way, textClaimsNewTests)
  ) {
    return true;
  }
  return (
    claims.fixed !== undefined &&
    Arr.some(
      claims.fixed,
      (one) =>
        textClaimsNewTests(one.title) ||
        textClaimsNewTests(one.summary) ||
        textClaimsNewTests(one.note),
    )
  );
};

const isNonParseableTestCommand = (executable: string, argv: ReadonlyArray<string>) => {
  const tool = Str.split(executable, "/").at(-1) ?? executable;
  if (tool === "bun") {
    return false;
  }
  if (NON_PARSEABLE_RUNNERS.has(tool)) {
    return true;
  }
  if (!NON_PARSEABLE_TEST_SUBCOMMANDS.has(tool)) {
    return false;
  }
  return Arr.some(
    argv,
    (word) =>
      word === "test" ||
      word === "--test" ||
      NON_PARSEABLE_RUNNERS.has(Str.split(word, "/").at(-1) ?? word),
  );
};

export const isBunTestCommand = (executable: string, argv: ReadonlyArray<string>) => {
  const tool = Str.split(executable, "/").at(-1) ?? executable;
  if (tool !== "bun") {
    return false;
  }
  const first = Arr.findFirst(argv, (word) => !pipe(word, Str.startsWith("-")));
  return first._tag === "Some" && first.value === "test";
};

const positionalAfterTest = (argv: ReadonlyArray<string>) => {
  const testAt = Arr.findFirstIndex(argv, (word) => !pipe(word, Str.startsWith("-")));
  if (testAt._tag === "None") {
    return [];
  }
  return Arr.filter(argv.slice(testAt.value + 1), (word) => !pipe(word, Str.startsWith("-")));
};

const sameAskedCommand = (a: Verification, b: Verification) =>
  (a.asked ?? a.executable) === (b.asked ?? b.executable) &&
  a.cwd === b.cwd &&
  a.argv.length === b.argv.length &&
  Arr.every(a.argv, (word, at) => word === b.argv[at]);

const measuredFingerprint = (fingerprint: string) => !UNMEASURED_FINGERPRINTS.has(fingerprint);

const isGenuineRedRecord = (v: Verification, final: Snapshot) =>
  v.exit !== 0 &&
  v.result !== "unstable" &&
  measuredFingerprint(v.end.fingerprint) &&
  v.end.fingerprint !== final.fingerprint &&
  ((v.failed !== undefined && v.failed.length > 0) ||
    isGenuineBunTestFailure(`${v.tail.stdout}\n${v.tail.stderr}`));

export function redBeforeGreenGap(input: RedBeforeGreenInput) {
  const changedTests = Arr.filter(input.changedPaths, isBunTestFile);
  if (changedTests.length === 0 && input.claimsNewTests !== true) {
    return null;
  }
  const bunRuns = Arr.filter(
    input.verifications,
    (v) => v.test === undefined && isBunTestCommand(v.asked ?? v.executable, v.argv),
  );
  const approvedBun = Arr.some(input.approved ?? [], (spec) =>
    isBunTestCommand(spec.executable, spec.argv),
  );
  const hasNonParseableRunner =
    Arr.some(
      input.verifications,
      (v) => v.test === undefined && isNonParseableTestCommand(v.asked ?? v.executable, v.argv),
    ) ||
    Arr.some(input.approved ?? [], (spec) => isNonParseableTestCommand(spec.executable, spec.argv));
  if (bunRuns.length === 0 && !approvedBun && hasNonParseableRunner) {
    return null;
  }
  const targetsChanged = (v: Verification) => {
    const targets = positionalAfterTest(v.argv);
    return (
      targets.length > 0 &&
      Arr.some(targets, (target) =>
        Arr.some(
          changedTests,
          (file) =>
            file === target ||
            pipe(file, Str.endsWith(`/${target}`)) ||
            pipe(target, Str.endsWith(`/${file}`)),
        ),
      )
    );
  };
  for (let i = 0; i < bunRuns.length; i++) {
    const green = bunRuns[i]!;
    if (
      green.result !== "pass" ||
      green.expect !== "pass" ||
      !measuredFingerprint(green.end.fingerprint) ||
      green.end.fingerprint !== input.final.fingerprint
    ) {
      continue;
    }
    const greenIsBroad = positionalAfterTest(green.argv).length === 0;
    const prior = bunRuns.slice(0, i);
    if (
      Arr.some(
        prior,
        (red) =>
          isGenuineRedRecord(red, input.final) &&
          (sameAskedCommand(red, green) || (greenIsBroad && targetsChanged(red))),
      )
    ) {
      return null;
    }
  }
  const named =
    changedTests.length === 0
      ? "the new tests"
      : Arr.join(changedTests.slice(0, 5), ", ") +
        (changedTests.length > 5 ? ` and ${changedTests.length - 5} more` : "");
  const hadNonGenuineRed = Arr.some(
    bunRuns,
    (v) =>
      v.exit !== 0 &&
      v.result !== "unstable" &&
      v.end.fingerprint !== input.final.fingerprint &&
      !isGenuineRedRecord(v, input.final),
  );
  return hadNonGenuineRed
    ? `Red-before-green proof is missing for ${named}: the earlier failing \`bun test\` verification was not a genuine test failure (missing-file / ENOENT or zero-test errors do not count as red). Record a genuine earlier-tree test failure with \`collie verify --expect fail -- bun test <file>\`, then pass on the fixed tree with \`collie verify -- bun test <file>\`.`
    : `Red-before-green proof is missing for ${named}: no earlier-tree failing \`bun test\` verification precedes the green pass on this tree. Record the new or modified test failing first with \`collie verify --expect fail -- bun test <file>\`, then pass on the fixed tree with \`collie verify -- bun test <file>\`.`;
}
