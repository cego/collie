import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Duration, Effect, FileSystem, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { acceptOutput, acceptedFor, carriedFor, outputOf, recordCarried } from "../src/step-output";
import {
  HAND_IN_RECEIPTS,
  awaitOutput,
  awaitingCount,
  forgetAwaited,
  submitOutput,
  takeOutput,
} from "../src/output-submit";
import { RunRecords } from "../src/run-records";
import { runEffect } from "./support/effect";
import { recordsAt } from "./support/records";
import { hostDatabase } from "../src/records";

let stateDir: string;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectory({
        prefix: "hw-step-output-",
      });
    }),
  ),
);
afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(stateDir, { recursive: true, force: true });
    }),
  ),
);

const fileAt = () => `${stateDir}/agents/r1/review.json`;
const withRecords = <A, E>(effect: Effect.Effect<A, E, RunRecords | FileSystem.FileSystem>) =>
  Effect.provide(effect, recordsAt(stateDir));
const writeFile = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${stateDir}/agents/r1`, { recursive: true });
    yield* fs.writeFileString(fileAt(), text);
  });

test("a step this build dispatched reads only the fact, and a file its agent wrote is not its Output", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        yield* writeFile(`{"verdict":"clean","note":"from the file"}`);
        expect(
          yield* outputOf(records, { runId: "r1", output: fileAt(), submitOnly: true }),
        ).toBeNull();
        yield* acceptOutput(
          records,
          { runId: "r1", output: fileAt(), submitOnly: true },
          "submitted",
        );
        expect(
          yield* outputOf(records, { runId: "r1", output: fileAt(), submitOnly: true }),
        ).toMatchObject({
          text: "submitted",
          file: false,
        });
      }),
    ),
  ));

test("a step an older build dispatched reads the file its agent wrote, and keeps it behind a fact", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        expect(yield* outputOf(records, { runId: "r1", output: fileAt() })).toBeNull();
        yield* writeFile(`{"verdict":"clean","note":"from the file"}`);
        const before = yield* outputOf(records, { runId: "r1", output: fileAt() });
        expect(before?.file).toBe(true);
        expect(before?.text).toContain("from the file");
        yield* acceptOutput(records, { runId: "r1", output: fileAt() }, "submitted");
        expect(yield* outputOf(records, { runId: "r1", output: fileAt() })).toMatchObject({
          text: "submitted",
          file: false,
        });
      }),
    ),
  ));

test("a step registered again after a restart accepts the same Output, refuses a different one, and keeps the fact", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null);
        expect(yield* submitOutput("r1", "a", "first")).toBe("accepted");
        const accepted = yield* outputOf(records, step);
        yield* awaitOutput("r1", "a", fileAt(), () => null);
        expect(yield* submitOutput("r1", "a", "first")).toBe("accepted");
        expect(yield* submitOutput("r1", "a", "second")).toContain("differs from it");
        expect(yield* outputOf(records, step)).toEqual(accepted);
        expect(yield* records.fact("r1", "accepted/review.json")).not.toBeNull();
      }),
    ),
  ));

test("an Output submitted again after its step collected it is still accepted, and writes nothing", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt() };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000");
        expect(yield* submitOutput("r1", "a", { summary: "kept" })).toBe("accepted");
        const held = (yield* outputOf(records, step))!;
        yield* takeOutput(step, "kept");
        expect(yield* submitOutput("r1", "a", { summary: "kept" })).toBe("accepted");
        expect(yield* outputOf(records, step)).toEqual(held);
      }),
    ),
  ));

test("a differing submit after the step took its Output writes nothing", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const step = { runId: "r1", output: fileAt() };
        yield* awaitOutput("r1", "a", fileAt(), () => null);
        expect(yield* submitOutput("r1", "a", { summary: "kept" })).toBe("accepted");
        yield* takeOutput(step, "kept");
        expect(yield* submitOutput("r1", "a", { summary: "later" })).toContain(
          "differs from what it took",
        );
        expect((yield* outputOf(yield* RunRecords, step))?.text).toContain("kept");
      }),
    ),
  ));

test("the same Output submitted again is accepted without moving its time", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const step = { runId: "r1", output: fileAt() };
        const records = yield* RunRecords;
        yield* awaitOutput("r1", "a", fileAt(), () => null);
        yield* submitOutput("r1", "a", { summary: "kept" });
        const first = (yield* outputOf(records, step))!.at;
        expect(yield* submitOutput("r1", "a", { summary: "kept" })).toBe("accepted");
        expect((yield* outputOf(records, step))!.at).toBe(first);
      }),
    ),
  ));

test("a replay of the dispatch whose Output was collected cannot replace it", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        expect(yield* submitOutput("r1", "a", "first")).toBe("accepted");
        yield* takeOutput(step, "first");
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        expect(yield* submitOutput("r1", "a", "second")).toContain("differs from it");
        expect((yield* outputOf(records, step))?.text).toBe("first");
      }),
    ),
  ));

test("a step dispatched again in a new round takes its new Output", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        yield* submitOutput("r1", "a", "first");
        yield* takeOutput(step, "first");
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@2");
        expect(yield* submitOutput("r1", "a", "second")).toBe("accepted");
        expect((yield* outputOf(records, step))?.text).toBe("second");
      }),
    ),
  ));

test("a new round refuses a differing submit once it has accepted one of its own", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        yield* submitOutput("r1", "a", "first");
        yield* takeOutput(step, "first");
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@2");
        expect(yield* submitOutput("r1", "a", "second")).toBe("accepted");
        expect(yield* submitOutput("r1", "a", "different")).toContain("differs from it");
        expect((yield* outputOf(records, step))?.text).toBe("second");
      }),
    ),
  ));

test("a reader at a new dispatch does not read the round before it", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        yield* submitOutput("r1", "a", "first");
        yield* takeOutput(step, "first");
        const next = { ...step, dispatch: "review@2" };
        expect(yield* outputOf(records, next)).toBeNull();
      }),
    ),
  ));

test("a step's time is when its Output was accepted, not when a file beside it was written", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        yield* writeFile(`{"verdict":"clean","note":"from the file"}`);
        const file = (yield* outputOf(records, { runId: "r1", output: fileAt() }))!;
        yield* acceptOutput(records, { runId: "r1", output: fileAt() }, "submitted");
        const accepted = (yield* outputOf(records, { runId: "r1", output: fileAt() }))!;
        expect(accepted.text).toBe("submitted");
        expect(accepted.file).toBe(false);
        expect(accepted.at).toBeGreaterThanOrEqual(file.at);
      }),
    ),
  ));

test("a submit from a round that is over is not accepted as this round's Output", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true, dispatch: "review@2000" };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@2000");
        expect(yield* submitOutput("r1", "a", "later")).toBe("accepted");
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000");
        expect(yield* submitOutput("r1", "a", "later")).toContain("over");
        expect(yield* outputOf(records, step)).toMatchObject({ text: "later" });
      }),
    ),
  ));

test("a blank plain-text Output is refused, so what is accepted always completes", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000");
        expect(yield* submitOutput("r1", "a", "  \n ")).toContain("blank");
        expect(yield* records.fact("r1", "accepted/review.json")).toBeNull();
      }),
    ),
  ));

test("taking a step's Output records no second copy of it", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000");
        yield* submitOutput("r1", "a", "kept");
        expect(yield* takeOutput(step, "kept")).toBe("kept");
        expect(yield* records.fact("r1", "collected/review.json")).toBeNull();
      }),
    ),
  ));

test("a submission whose database another writer holds is retried, not lost", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-contention-" });
      yield* Effect.provide(
        Effect.gen(function* () {
          const locked = yield* Deferred.make<void>();
          yield* Effect.forkScoped(
            Effect.provide(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`BEGIN IMMEDIATE`;
                yield* Deferred.succeed(locked, undefined);
                yield* Effect.sleep(Duration.millis(150));
                yield* sql`COMMIT`;
              }),
              Layer.orDie(hostDatabase(dir)),
            ),
          );
          yield* Deferred.await(locked);
          yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000");
          expect(yield* submitOutput("r1", "a", "kept")).toBe("accepted");
          expect(
            (yield* outputOf(yield* RunRecords, { runId: "r1", output: fileAt() }))?.text,
          ).toBe("kept");
        }),
        // WARNING: a writer that waits out the lock on this one event loop would stall the holder's commit.
        recordsAt(dir, { busyTimeout: Duration.millis(20) }),
      );
    }),
  ));

test("a carried Output is a copy, kept apart from what the step accepted", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true };
        yield* recordCarried(records, step, "the parent's words", "the-parent");
        expect(yield* outputOf(records, step)).toBeNull();
        expect(yield* carriedFor(records, step)).toMatchObject({
          text: "the parent's words",
          from: "the-parent",
        });
      }),
    ),
  ));

test("a stale dispatch cannot replace the round that has already handed in", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const step = { runId: "r1", output: fileAt(), submitOnly: true, dispatch: "review@2" };
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@2");
        expect(yield* submitOutput("r1", "a", "the new round")).toBe("accepted");
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1");
        expect(yield* submitOutput("r1", "a", "the round before")).toContain("differs from it");
        expect((yield* outputOf(records, step))?.text).toBe("the new round");
      }),
    ),
  ));

test("a hand-in retried after its agent was given another step writes nothing for the new one", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const first = fileAt();
        const second = `${stateDir}/agents/r1/build.json`;
        yield* awaitOutput("r1", "a", first, () => null, "review@1000", "hand-1");
        expect(yield* submitOutput("r1", "a", "the first answer", "hand-1")).toBe("accepted");
        yield* takeOutput({ runId: "r1", output: first }, "the first answer");
        yield* awaitOutput("r1", "a", second, () => null, "build@2000", "hand-2");
        expect(yield* submitOutput("r1", "a", "the first answer", "hand-1")).toBe("accepted");
        expect(yield* acceptedFor(records, { runId: "r1", output: second })).toBeNull();
        expect(yield* submitOutput("r1", "a", "the second answer", "hand-2")).toBe("accepted");
        expect((yield* acceptedFor(records, { runId: "r1", output: second }))?.text).toBe(
          "the second answer",
        );
      }),
    ),
  ));

test("a submit that names no hand_in is taken only for a dispatch that named none", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const older = `${stateDir}/agents/r1/older.json`;
        yield* awaitOutput("r1", "b", older, () => null, "build@1000");
        expect(yield* submitOutput("r1", "b", "an older answer")).toBe("accepted");
        expect((yield* acceptedFor(records, { runId: "r1", output: older }))?.text).toBe(
          "an older answer",
        );
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000", "hand-1");
        expect(yield* submitOutput("r1", "a", "an unnamed answer")).toBe(
          "Your step's Output is asked for with its `hand_in`: `hand-1`. Nothing was written: submit it again with it.",
        );
        expect(yield* acceptedFor(records, { runId: "r1", output: fileAt() })).toBeNull();
      }),
    ),
  ));

test("a collected Output is remembered as a receipt and no longer held for collection", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000", "hand-1");
        expect(yield* submitOutput("r1", "a", "an answer", "hand-1")).toBe("accepted");
        expect(awaitingCount()).toBe(1);
        yield* takeOutput({ runId: "r1", output: fileAt() }, "an answer");
        expect(awaitingCount()).toBe(0);
        expect(yield* submitOutput("r1", "a", "an answer", "hand-1")).toBe("accepted");
        expect((yield* acceptedFor(records, { runId: "r1", output: fileAt() }))?.text).toBe(
          "an answer",
        );
      }),
    ),
  ));

test("a hand-in retried after a restart is answered from the accepted fact", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        yield* awaitOutput("r1", "a", fileAt(), () => null, "review@1000", "hand-1");
        expect(yield* submitOutput("r1", "a", "an answer", "hand-1")).toBe("accepted");
        yield* takeOutput({ runId: "r1", output: fileAt() }, "an answer");
        yield* forgetAwaited;
        expect(yield* submitOutput("r1", "a", "an answer", "hand-1")).toBe("accepted");
        expect(yield* submitOutput("r1", "a", "another answer", "hand-1")).toContain(
          "differs from what it took",
        );
        expect((yield* acceptedFor(records, { runId: "r1", output: fileAt() }))?.text).toBe(
          "an answer",
        );
      }),
    ),
  ));

test("only the recent collected hand-ins are remembered for a retry", () =>
  runEffect(
    withRecords(
      Effect.gen(function* () {
        const records = yield* RunRecords;
        const at = (n: number) => `${stateDir}/agents/r1/review-${n}.json`;
        for (let n = 0; n <= HAND_IN_RECEIPTS + 1; n++) {
          yield* awaitOutput("r1", "a", at(n), () => null, `review@${1000 + n}`, `hand-${n}`);
          expect(yield* submitOutput("r1", "a", `answer ${n}`, `hand-${n}`)).toBe("accepted");
          yield* takeOutput({ runId: "r1", output: at(n) }, `answer ${n}`);
        }
        expect(yield* submitOutput("r1", "a", "answer 0", "hand-0")).toBe("accepted");
        expect(yield* submitOutput("r1", "a", "a different answer", "hand-0")).toContain(
          "differs from what it took",
        );
        const newest = HAND_IN_RECEIPTS + 1;
        expect(yield* submitOutput("r1", "a", `answer ${newest}`, `hand-${newest}`)).toBe(
          "accepted",
        );
        expect((yield* acceptedFor(records, { runId: "r1", output: at(0) }))?.text).toBe(
          "answer 0",
        );
      }),
    ),
  ));
