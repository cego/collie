import { expect, test } from "bun:test";
import { isGenuineBunTestFailure } from "../src/bun-tests";
import {
  claimsNewTestsIn,
  disclaimsNewTestsIn,
  isBunTestFile,
  ownTests,
  redBeforeGreenGap,
} from "../src/own-tests";
import type { Verification } from "../src/verify-model";

const CHANGE = {
  paths: ["test/new-thing.test.ts", "test/ci-job.test.ts", "test/support/baseline.ts"],
  added: [
    `scenario("a retried pass of the branch's own test is a failed job", () =>`,
    `  const short = "tiny name";`,
  ],
};

test("a test in a file the branch adds or modifies is its own", () => {
  expect(
    ownTests(
      [
        { name: "a new thing works", file: "test/new-thing.test.ts" },
        { name: "an old ci-job behaviour", file: "test/ci-job.test.ts" },
      ],
      CHANGE,
    ),
  ).toEqual([
    { name: "a new thing works", file: "test/new-thing.test.ts" },
    { name: "an old ci-job behaviour", file: "test/ci-job.test.ts" },
  ]);
});

test("a test elsewhere whose name holds a long string the branch adds, CI's suffix and all, is its own", () => {
  const failed = {
    name: "a retried pass of the branch's own test is a failed job [shard 3]",
    file: null,
  };
  expect(ownTests([failed], CHANGE)).toEqual([failed]);
});

test("a test whose name only holds a string shorter than 16 characters, or that the branch does not touch, is not its own", () => {
  expect(
    ownTests(
      [
        { name: "the tiny name test", file: "test/other.test.ts" },
        { name: "an untouched test fails", file: "test/untouched.test.ts" },
        { name: "an unpaired test fails", file: null },
      ],
      CHANGE,
    ),
  ).toEqual([]);
});

const FINAL = { head_sha: "final-sha", fingerprint: "tree-final" };
const EARLIER = { head_sha: "earlier-sha", fingerprint: "tree-earlier" };

const record = (over: Partial<Verification> = {}) =>
  ({
    id: "v1",
    run: "r1",
    name: "bun test",
    executable: "/usr/bin/bun",
    asked: "bun",
    argv: ["test", "test/new-thing.test.ts"],
    cwd: "/repo",
    start: FINAL,
    end: FINAL,
    exit: 0,
    seconds: 0.2,
    tail: { stdout: "", stderr: "1 pass\n0 fail\nRan 1 test across 1 file." },
    expect: "pass",
    result: "pass",
    at: "2026-12-18T15:00:00Z",
    by: "agent",
    ...over,
  }) satisfies Verification;

const GENUINE_FAIL_STDERR = `test/new-thing.test.ts:
(fail) new thing works [1.00ms]
 0 pass
 1 fail
Ran 1 test across 1 file.`;

const ENOENT_STDERR = `error: ENOENT: No such file or directory: test/new-thing.test.ts
 0 pass
 0 fail
Ran 0 tests across 0 files.`;

test("isGenuineBunTestFailure accepts real test failures and rejects ENOENT or zero-test errors", () => {
  expect(isGenuineBunTestFailure(GENUINE_FAIL_STDERR)).toBe(true);
  expect(isGenuineBunTestFailure(ENOENT_STDERR)).toBe(false);
  expect(isGenuineBunTestFailure("error: File not found: test/missing.test.ts")).toBe(false);
  expect(isGenuineBunTestFailure("No tests found")).toBe(false);
});

test("redBeforeGreenGap blocks when bun test files change without a prior genuine failing verification", () => {
  const greenOnly = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts", "src/new-thing.ts"],
    verifications: [record()],
    final: FINAL,
  });
  expect(greenOnly).not.toBeNull();
  expect(greenOnly).toContain("test/new-thing.test.ts");

  const enoentOnly = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts"],
    verifications: [
      record({
        id: "v-enoent",
        start: EARLIER,
        end: EARLIER,
        exit: 1,
        expect: "fail",
        result: "pass",
        at: "2026-12-18T14:59:00Z",
        tail: { stdout: "", stderr: ENOENT_STDERR },
      }),
      record({ id: "v-green", at: "2026-12-18T15:00:00Z" }),
    ],
    final: FINAL,
  });
  expect(enoentOnly).not.toBeNull();
  expect(enoentOnly).toContain("ENOENT");
});

const GENUINE_ENOENT_ASSERTION_STDERR = `test/new-thing.test.ts:
error: expect(received).toContain(expected)
Expected substring: "ENOENT"
Received string:    "OK"
(fail) rejects ENOENT errors [1.00ms]
 0 pass
 1 fail
Ran 1 test across 1 file.`;

test("redBeforeGreenGap passes when a genuine earlier-tree bun test failure precedes the green pass", () => {
  const passed = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts"],
    verifications: [
      record({
        id: "v-red",
        start: EARLIER,
        end: EARLIER,
        exit: 1,
        expect: "fail",
        result: "pass",
        at: "2026-12-18T14:59:00Z",
        tail: { stdout: "", stderr: GENUINE_FAIL_STDERR },
      }),
      record({ id: "v-green", at: "2026-12-18T15:00:00Z" }),
    ],
    final: FINAL,
  });
  expect(passed).toBeNull();

  expect(isGenuineBunTestFailure(GENUINE_ENOENT_ASSERTION_STDERR)).toBe(true);
  const genuineWithEnoentText = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts"],
    verifications: [
      record({
        id: "v-red-enoent-text",
        start: EARLIER,
        end: EARLIER,
        exit: 1,
        expect: "fail",
        result: "pass",
        at: "2026-12-18T14:59:00Z",
        tail: { stdout: "", stderr: GENUINE_ENOENT_ASSERTION_STDERR },
      }),
      record({ id: "v-green", at: "2026-12-18T15:00:00Z" }),
    ],
    final: FINAL,
  });
  expect(genuineWithEnoentText).toBeNull();
});

test("redBeforeGreenGap leaves non-parseable runners reviewer-checked, but blocks when no test verification was recorded", () => {
  const pytestRun = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts", "tests/test_auth.py"],
    verifications: [
      record({
        name: "pytest tests/test_auth.py",
        executable: "/usr/bin/pytest",
        asked: "pytest",
        argv: ["tests/test_auth.py"],
        tail: { stdout: "1 passed", stderr: "" },
      }),
    ],
    final: FINAL,
  });
  expect(pytestRun).toBeNull();

  const typecheckOnly = redBeforeGreenGap({
    changedPaths: ["test/new-thing.test.ts"],
    verifications: [
      record({
        name: "typecheck",
        executable: "/usr/bin/bun",
        asked: "bun",
        argv: ["run", "typecheck"],
        tail: { stdout: "", stderr: "" },
      }),
    ],
    final: FINAL,
  });
  expect(typecheckOnly).not.toBeNull();
  expect(typecheckOnly).toContain("Red-before-green proof is missing");
});

test("isBunTestFile and redBeforeGreenGap recognize _test and _spec bun test filenames", () => {
  expect(isBunTestFile("test/auth_test.ts")).toBe(true);
  expect(isBunTestFile("test/auth_spec.tsx")).toBe(true);
  const gap = redBeforeGreenGap({
    changedPaths: ["test/auth_test.ts"],
    verifications: [record({ argv: ["test", "test/auth_test.ts"] })],
    final: FINAL,
  });
  expect(gap).not.toBeNull();
  expect(gap).toContain("test/auth_test.ts");
});

test("claimsNewTestsIn ignores negations, unrelated clauses, and echoed finding titles", () => {
  expect(claimsNewTestsIn({ changed: "No new tests were needed; existing coverage holds." })).toBe(
    false,
  );
  expect(claimsNewTestsIn({ changed: "Did not add tests because the change is docs-only." })).toBe(
    false,
  );
  expect(claimsNewTestsIn({ changed: "Added a null guard; existing tests cover it." })).toBe(false);
  expect(claimsNewTestsIn({ summary: "Didn't write new tests; covered by existing suite." })).toBe(
    false,
  );
  expect(
    claimsNewTestsIn({
      fixed: [
        {
          title: "Branch-added tests lacked failing-first runs",
          note: "No new tests were added; existing coverage holds.",
        },
        {
          title: "new or modified bun tests lack red-before-green verification",
          note: "Existing tests cover this.",
        },
      ],
    }),
  ).toBe(false);

  expect(claimsNewTestsIn({ changed: "Added unit tests for parser" })).toBe(true);
  expect(claimsNewTestsIn({ summary: "Wrote 2 regression tests so it does not regress" })).toBe(
    true,
  );
  expect(
    claimsNewTestsIn({
      fixed: [{ title: "Missing coverage", note: "Added a new integration test for checkout." }],
    }),
  ).toBe(true);

  expect(
    disclaimsNewTestsIn({ summary: "No new tests were added; existing coverage holds." }),
  ).toBe(true);
  expect(
    disclaimsNewTestsIn({ changed: "Did not add tests because the change is docs-only." }),
  ).toBe(true);
  expect(disclaimsNewTestsIn({ summary: "Fixed the review findings." })).toBe(false);
});
