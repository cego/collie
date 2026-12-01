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

test("three rounds stop", () => {
  const types = { key: "check:types", files: null };
  expect(
    noProgress([round("a", [lint]), round("b", [types], ["x"]), round("c", [lint], ["y"])]),
  ).toBe("3 rounds ended without the Slice accepted");
});
