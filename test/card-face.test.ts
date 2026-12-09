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
      {
        ...report(1, "Planned the seeder."),
        key: "plan",
        title: "Plan",
        address: { installation: "i1", run: "r1", id: "report-plan", revision: 1, step: "plan" },
      },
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
  expect(wire).not.toContain("report-plan");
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
      expect(detail.check).toEqual({
        name: "lint",
        pass: "gate",
        round: null,
        revision: "abc",
        base: null,
        log: "/runs/r1/lint.log",
        lastLines: TAIL,
      });
      expect(Arr.map(detail.narratives, (one) => one.address?.id)).toEqual([
        "report-plan",
        "report-1",
      ]);
    }),
  ));

test("a changed report moves the detail's revision, not the face's", () =>
  runEffect(
    Effect.gen(function* () {
      const before = checking([report(1, "Seeded the catalogue.")]);
      const after = checking([
        { ...report(1, "Seeded the catalogue."), observedAt: "2026-09-16T12:05:00.000Z" },
      ]);
      expect(faceOf(after)).toEqual(faceOf(before));
      expect((yield* detailOf(after, tails)).revision).not.toBe(
        (yield* detailOf(before, tails)).revision,
      );
    }),
  ));

test("a report change the face does not show leaves its encoded face as it was", () => {
  const wire = (view: ReturnType<typeof checking>) =>
    encodeBoardMessage({ _tag: "Upsert", seq: 1, task: faceOf(view) });
  const before = checking([report(1, "Seeded the catalogue.")]);
  const after = checking([
    {
      ...report(1, "Seeded the catalogue."),
      key: "seed",
      reason: "Kept only while a report is not ready.",
      origin: { installation: "i2", run: "r2", step: "seed" },
      at: "2026-09-17T08:00:00.000Z",
    },
  ]);
  expect(wire(after)).toBe(wire(before));
});

test("a report's blocker, readiness and title move the face that shows them", () => {
  const face = (one: NarrativeReport) => faceOf(checking([one]));
  const ready = report(1, "Seeded the catalogue.");
  expect(face({ ...ready, blocker: "The prod catalogue is locked." })).not.toEqual(face(ready));
  expect(face({ ...ready, title: "Seed" })).not.toEqual(face(ready));
  expect(face({ ...ready, state: "failed", reason: "The seeder exited 1." })).not.toEqual(
    face(ready),
  );
});

test("a face of two ready reports alike opens the newest one", () => {
  const newest = {
    ...report(2, "Seeded the catalogue."),
    address: { installation: "i1", run: "r1", id: "report-2", revision: 2, step: "build" },
  };
  expect(
    faceOf(checking([report(1, "Seeded the catalogue."), newest])).latestReport?.address,
  ).toEqual({ installation: "i1", run: "r1", id: "report-2", revision: 2, step: "build" });
});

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

test("a queued card with no Check encodes its face", () => {
  const { check: _, ...queued } = task({ queued: true, run: "", runs: [] });
  const face = faceOf(queued);
  expect("check" in face).toBe(false);
  expect(encodeBoardMessage({ _tag: "Upsert", seq: 1, task: face })).toContain('"queued":true');
});
