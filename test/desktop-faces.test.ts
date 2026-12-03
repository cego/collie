import { expect, test } from "bun:test";
import { Effect, Option, Stream } from "effect";
import { openDoors } from "../desktop/src/bun/machine";

const bridge = [process.execPath, `${import.meta.dir}/fixtures/faces-bridge.ts`];

const firstBoardFrom = (...flags: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const opened = yield* openDoors({ profile: "vm", name: "vm-mk" }, () => [...bridge, ...flags]);
    const head = yield* opened.board.pipe(Stream.runHead, Effect.timeout("5 seconds"));
    return Option.map(head, (message) => (message._tag === "Snapshot" ? message.build : null));
  }).pipe(Effect.scoped);

test("Desktop reads a host's card faces where it serves them, and a previous-version host's whole board", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* firstBoardFrom("--faces")).toEqual(Option.some("faces"));
      expect(yield* firstBoardFrom()).toEqual(Option.some("board"));
    }),
  ));
