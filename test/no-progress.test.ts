import { expect, test } from "bun:test";
import { noProgress } from "../src/no-progress";
import type { Round } from "../src/no-progress";

const lint = { key: "check:lint", files: ["src/a.ts"] };
const round = (
  head: string,
  failures: Round["failures"],
  changedSinceLast: Array<string> = [],
) => ({
  head,
  failures,
  changedSinceLast,
});

test("one failed round goes on", () => {
  expect(noProgress([round("a", [lint])])).toBeNull();
});

test("the same failure with its files untouched stops at round 2", () => {
  expect(noProgress([round("a", [lint]), round("b", [lint], ["src/other.ts"])])).toBe(
    "check:lint failed again at b, and nothing since a changed src/a.ts",
  );
});

test("a named file changed goes on", () => {
  expect(noProgress([round("a", [lint]), round("b", [lint], ["src/a.ts"])])).toBeNull();
});

test("a file only the later reading names counts as touched", () => {
  const later = { key: "check:lint", files: ["src/b.ts"] };
  expect(noProgress([round("a", [lint]), round("b", [later], ["src/b.ts"])])).toBeNull();
});

test("different failures go on", () => {
  const types = { key: "check:types", files: ["src/a.ts"] };
  expect(noProgress([round("a", [lint]), round("b", [types])])).toBeNull();
});

test("a failure naming no files stops on an empty diff and goes on otherwise", () => {
  const unpushed = { key: "unpushed", files: null };
  expect(noProgress([round("a", [unpushed]), round("a", [unpushed])])).toBe(
    "unpushed failed again at a, and nothing changed since a",
  );
  expect(noProgress([round("a", [unpushed]), round("b", [unpushed], ["x.ts"])])).toBeNull();
});

test("rounds whose failures differ go on past three", () => {
  const types = { key: "check:types", files: null };
  const tests = { key: "check:tests", files: null };
  expect(
    noProgress([round("a", [lint]), round("b", [types], ["x"]), round("c", [tests], ["y"])]),
  ).toBeNull();
});

test("three rounds that bring back a failure from the round before stop", () => {
  const touched = ["src/a.ts"];
  expect(
    noProgress([
      round("a", [lint]),
      round("b", [lint], touched),
      round("c", [lint], touched),
      round("d", [lint], touched),
    ]),
  ).toBe("3 rounds brought back a failure from the round before without the Slice accepted");
});

test("six rounds stop", () => {
  const rounds = Array.from({ length: 6 }, (_, at) =>
    round(String(at), [{ key: `review:${at}`, files: null }], ["x"]),
  );
  expect(noProgress(rounds.slice(0, 5))).toBeNull();
  expect(noProgress(rounds)).toBe("6 rounds ended without the Slice accepted");
});

test("editing production, helper, fixture, or config files when a Check cites only test files does not stop at round 2", () => {
  const unit = {
    key: "check:unit",
    files: ["test/foo.test.ts"],
    tests: ["test/foo.test.ts: handles input"],
    count: 1,
    digest: "fail:1",
  };
  for (const edited of [
    ["src/foo.ts"],
    ["src/helpers/parse.ts"],
    ["test/fixtures/sample.json"],
    ["tsconfig.json"],
  ]) {
    expect(noProgress([round("a", [unit]), round("b", [unit], edited)])).toBeNull();
  }
  expect(noProgress([round("a", [unit]), round("a", [unit], [])])).toBe(
    "check:unit failed again at a, and nothing since a changed test/foo.test.ts",
  );
});

test("editing a helper when a single review finding file is cited does not stop at round 2, while an empty diff stops", () => {
  const finding = {
    key: "review:src/api.ts:missing-check",
    kind: "finding" as const,
    files: ["src/api.ts"],
  };
  expect(noProgress([round("a", [finding]), round("b", [finding], ["src/helper.ts"])])).toBeNull();
  expect(noProgress([round("a", [finding]), round("a", [finding], [])])).toBe(
    "review:src/api.ts:missing-check failed again at a, and nothing since a changed src/api.ts",
  );
});

test("shrinking or turning over the failing test set under the same Check name counts as progress", () => {
  const failing = (tests: Array<string>) => ({
    key: "check:unit",
    files: ["test/foo.test.ts"],
    tests,
    count: tests.length,
    digest: "fail:1",
  });
  expect(
    noProgress([
      round("a", [
        failing([
          "test/foo.test.ts: t1",
          "test/foo.test.ts: t2",
          "test/foo.test.ts: t3",
          "test/foo.test.ts: t4",
        ]),
      ]),
      round(
        "b",
        [failing(["test/foo.test.ts: t1", "test/foo.test.ts: t2", "test/foo.test.ts: t3"])],
        ["src/foo.ts"],
      ),
      round("c", [failing(["test/foo.test.ts: t1", "test/foo.test.ts: t2"])], ["src/foo.ts"]),
      round("d", [failing(["test/foo.test.ts: t1"])], ["src/foo.ts"]),
    ]),
  ).toBeNull();

  expect(
    noProgress([
      round("a", [failing(["test/foo.test.ts: t1", "test/foo.test.ts: t2"])]),
      round("b", [failing(["test/foo.test.ts: t3", "test/foo.test.ts: t4"])], ["src/foo.ts"]),
      round("c", [failing(["test/foo.test.ts: t5", "test/foo.test.ts: t6"])], ["src/foo.ts"]),
      round("d", [failing(["test/foo.test.ts: t7", "test/foo.test.ts: t8"])], ["src/foo.ts"]),
    ]),
  ).toBeNull();
});

test("identical non-shrinking failing test signatures repeating across consecutive rounds still stop deterministically", () => {
  const same = {
    key: "check:unit",
    files: ["test/foo.test.ts"],
    tests: ["test/foo.test.ts: t1", "test/foo.test.ts: t2"],
    count: 2,
    digest: "fail:1",
  };
  expect(
    noProgress([
      round("a", [same]),
      round("b", [same], ["src/foo.ts"]),
      round("c", [same], ["src/foo.ts"]),
      round("d", [same], ["src/foo.ts"]),
    ]),
  ).toBe("3 rounds brought back a failure from the round before without the Slice accepted");
});

test("shrinking the blocking review finding set across rounds counts as progress, while identical findings stop", () => {
  const f1 = { key: "review:f1", kind: "finding" as const, files: ["src/a.ts"] };
  const f2 = { key: "review:f2", kind: "finding" as const, files: ["src/b.ts"] };
  const f3 = { key: "review:f3", kind: "finding" as const, files: ["src/c.ts"] };
  const f4 = { key: "review:f4", kind: "finding" as const, files: ["src/d.ts"] };
  expect(
    noProgress([
      round("a", [f1, f2, f3, f4]),
      round("b", [f1, f2, f3], ["src/d.ts"]),
      round("c", [f1, f2], ["src/c.ts"]),
      round("d", [f1], ["src/b.ts"]),
    ]),
  ).toBeNull();

  expect(
    noProgress([
      round("a", [f1, f2]),
      round("b", [f1, f2], ["src/a.ts", "src/b.ts"]),
      round("c", [f1, f2], ["src/a.ts", "src/b.ts"]),
      round("d", [f1, f2], ["src/a.ts", "src/b.ts"]),
    ]),
  ).toBe("3 rounds brought back a failure from the round before without the Slice accepted");
});
