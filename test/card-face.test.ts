import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Effect } from "effect";
import type { NarrativeReport } from "../src/narrative-model";
import { detailOf, faceOf, fullOf } from "../src/card-face";
import { encodeBoardMessage } from "../src/publication";
import { runEffect } from "./support/effect";
import { task } from "./support/task";

const TAIL = ["bun test v1.4.5", "  12 pass", "  1 fail: seeds the prod catalogue"];
const tails = (log: string | null) => Effect.succeed(log === "/runs/r1/lint.log" ? TAIL : []);

const report = (revision: number, summary: string) =>
  ({
    key: "build",
    title: "Build",
    summary,
    blocker: null,
    nextAction: null,
    state: "ready",
    reason: null,
    address: { installation: "i1", run: "r1", id: "report-1", revision, step: "build" },
    origin: { installation: "i1", run: "r1", step: "build" },
    at: "2026-09-16T12:00:00.000Z",
    observedAt: `2026-09-16T12:0${revision}:00.000Z`,
  }) satisfies NarrativeReport;

const checking = (narratives: ReadonlyArray<NarrativeReport>) =>
  task({
    narratives: [
      { ...report(1, "Planned the seeder."), key: "plan", title: "Plan" },
      ...narratives,
    ],
    check: {
      name: "lint",
      pass: "gate",
      round: null,
      revision: "abc",
      base: null,
      elapsedMs: 4000,
      usualMs: null,
      others: 0,
      sentence: "Collie is running lint.",
      log: "/runs/r1/lint.log",
    },
  });

test("a card's encoded face holds no report or Check tail", () => {
  const wire = encodeBoardMessage({
    _tag: "Upsert",
    seq: 1,
    task: faceOf(checking([report(1, "Seeded the catalogue.")])),
  });
  expect(wire).not.toContain("report-1");
  expect(wire).not.toContain("/runs/r1/lint.log");
  expect(wire).not.toContain("Planned the seeder.");
  expect(wire).toContain("Seeded the catalogue.");
  expect(wire).toContain("Collie is running lint.");
});

test("the detail holds the Check tail and every report the face leaves out", () =>
  runEffect(
    Effect.gen(function* () {
      const view = checking([report(1, "Seeded the catalogue.")]);
      const detail = yield* detailOf(view, tails);
      expect(detail.task).toBe("t1");
      expect(detail.check).toEqual({ name: "lint", log: "/runs/r1/lint.log", lastLines: TAIL });
      expect(Arr.map(detail.narratives, (one) => one.address?.id)).toEqual([
        "report-1",
        "report-1",
      ]);
    }),
  ));

test("a changed report moves the detail's revision, not the face's", () =>
  runEffect(
    Effect.gen(function* () {
      const before = checking([report(1, "Seeded the catalogue.")]);
      const after = checking([report(2, "Seeded the catalogue.")]);
      expect(faceOf(after)).toEqual(faceOf(before));
      expect((yield* detailOf(after, tails)).revision).not.toBe(
        (yield* detailOf(before, tails)).revision,
      );
    }),
  ));

test("a changed report the face shows moves the face", () => {
  const before = checking([report(1, "Seeded the catalogue.")]);
  const after = checking([report(2, "Seeding failed on the prod catalogue.")]);
  expect(faceOf(after)).not.toEqual(faceOf(before));
});

test("a card for a previous-version client carries its Check tail as before", () =>
  runEffect(
    Effect.gen(function* () {
      const full = yield* fullOf(checking([report(1, "Seeded the catalogue.")]), tails);
      expect(full.check?.lastLines).toEqual(TAIL);
      expect(full.check?.log).toBe("/runs/r1/lint.log");
      expect(full.narratives?.[1]?.address?.id).toBe("report-1");
    }),
  ));

test("a card that was not rebuilt keeps its face and reads its Check tail once", () =>
  runEffect(
    Effect.gen(function* () {
      const view = checking([report(1, "Seeded the catalogue.")]);
      expect(faceOf(view)).toBe(faceOf(view));
      let read = 0;
      const counted = (log: string | null) => Effect.sync(() => (read++, TAIL));
      const first = yield* fullOf(view, counted);
      expect(yield* fullOf(view, counted)).toBe(first);
      expect(read).toBe(1);
    }),
  ));
