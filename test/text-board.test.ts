import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Option, Stream } from "effect";
import { textBoard, textBoardStream } from "../src/text-board";
import type { ConnectionAlert } from "../src/connection-model";

const brokenDocker: ConnectionAlert = {
  id: "docker",
  state: "broken",
  detail: "registry.cego.dk JWT expired at 2026-12-18T00:00:00Z",
  fix: "docker login registry.cego.dk",
  since: "2026-12-18T08:00:00Z",
};

const LINE = "Active\timplement\tdemo\tTask\tBuilding";

test("active Connection alerts sit in a prominent strip above the board naming the Connection, cause and fix", () => {
  const shown = textBoard([LINE], [brokenDocker]);
  const rows = Str.split(shown, "\n");
  const strip = Option.getOrElse(
    Arr.findFirst(rows, (row) => Str.includes("Docker")(row)),
    () => "",
  );
  expect(strip).toContain("Docker");
  expect(strip).toContain("registry.cego.dk JWT expired");
  expect(strip).toContain("docker login registry.cego.dk");
  expect(rows).toContain(LINE);
  const at = Option.getOrElse(Str.indexOf(strip)(shown), () => -1);
  const lineAt = Option.getOrElse(Str.indexOf(LINE)(shown), () => -1);
  expect(at).toBeGreaterThanOrEqual(0);
  expect(at).toBeLessThan(lineAt);
});

test("the text board stream clears the alert strip as soon as the alerts stream emits an empty list", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const frames = yield* textBoardStream([LINE], Stream.make([brokenDocker], [])).pipe(
        Stream.runCollect,
      );
      const shown = Arr.fromIterable(frames);
      expect(shown).toEqual([textBoard([LINE], [brokenDocker]), LINE]);
    }),
  ));

test("an empty board with no alerts still says nothing on the board", () => {
  expect(textBoard([], [])).toBe("nothing on the board");
});
