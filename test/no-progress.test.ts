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
