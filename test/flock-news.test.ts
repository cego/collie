import * as Option from "effect/Option";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { NEWS_BATCH } from "../src/board-model";
import {
  flockBatch,
  flockNewsText,
  guidedQuestions,
  newsKey,
  worthSpeaking,
} from "../desktop/src/bun/flock-tools";

const item = (
  key: string,
  significance: "routine" | "try-it" | "decision" | "consequential",
  at: string,
) => ({
  key,
  run: Str.split(key, ":")[0],
  text: `${key} happened.`,
  at,
  significance,
});

test("every Herd on every Machine is one batch, what matters most first and then by time", () => {
  const batch = flockBatch([
    {
      machine: "mk-pc",
      herd: "h1",
      items: [
        item("r1:ended", "consequential", "2026-10-05T10:00:00Z"),
        item("r2:ready", "try-it", "2026-10-05T09:00:00Z"),
      ],
    },
    {
      machine: "vm-mk",
      herd: "h1",
      items: [item("r3:asking", "decision", "2026-10-05T11:00:00Z")],
    },
    {
      machine: "vm-mk",
      herd: "h2",
      items: [item("r4:ended", "consequential", "2026-10-05T08:00:00Z")],
    },
  ]);
  expect(Arr.map(batch.items, ({ machine, item }) => `${machine}:${item.key}`)).toEqual([
    "vm-mk:r3:asking",
    "vm-mk:r4:ended",
    "mk-pc:r1:ended",
    "mk-pc:r2:ready",
  ]);
  expect(flockNewsText(batch)).toContain("- [decision] vm-mk:r3: r3:asking happened.");
});

test("a batch is a screen's worth, and says per Machine what it left out", () => {
  const many = Array.from({ length: NEWS_BATCH + 7 }, (_, n) =>
    item(`r${n}:ended`, "routine", `2026-10-05T10:${pipe(String(n), Str.padStart(2, "0"))}:00Z`),
  );
  const batch = flockBatch([
    {
      machine: "mk-pc",
      herd: "h1",
      items: [item("rx:asking", "decision", "2026-10-01T00:00:00Z")],
    },
    { machine: "vm-mk", herd: "h1", items: many },
  ]);
  expect(batch.items).toHaveLength(NEWS_BATCH);
  expect(batch.items[0]!.item.key).toBe("rx:asking");
  expect(flockNewsText(batch)).toContain("and 8 older or less pressing items on vm-mk");
  expect(flockNewsText(batch)).not.toContain("on mk-pc");
});

test("waiting Escalations do not crowd other urgent News out of the batch or the spoken turn", () => {
  const question = (n: number) => ({
    ...item(`escalation:p-${n}`, "decision", "2026-10-05T12:00:00Z"),
    run: "",
    escalation: {
      proposal: `p-${n}`,
      hash: `h-${n}`,
      question: `Question ${n}?`,
      options: [
        { id: "wait", title: "Wait", detail: "Leave it alone." },
        { id: "go", title: "Go", detail: "Do it.", recommended: true },
      ],
    },
  });
  const questions = Array.from({ length: NEWS_BATCH }, (_, n) => question(n));
  const halt = item("r9:halt", "consequential", "2026-10-05T09:00:00Z");
  const batch = flockBatch([{ machine: "m", herd: "h", items: [...questions, halt] }]);
  expect(Arr.map(worthSpeaking(batch, new Set())?.items ?? [], ({ item }) => item.key)).toEqual([
    "r9:halt",
  ]);
  expect(guidedQuestions(batch)).toHaveLength(NEWS_BATCH);
});

test("a turn nobody asked for is about the decisions and consequential items not yet spoken of", () => {
  const batch = flockBatch([
    {
      machine: "m",
      herd: "h",
      items: [
        item("a", "try-it", "t1"),
        item("b", "routine", "t2"),
        item("c", "consequential", "t3"),
        item("d", "decision", "t4"),
      ],
    },
  ]);
  const about = worthSpeaking(batch, new Set());
  expect(
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(about), (present) =>
        Arr.map(present.items, ({ item }) => item.key),
      ),
    ),
  ).toEqual(["d", "c"]);
  expect(about?.omitted.size).toBe(0);
  expect(
    worthSpeaking(
      batch,
      new Set(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(about), (present_) => Arr.map(present_.items, newsKey)),
        ),
      ),
    ),
  ).toBeNull();
  expect(
    worthSpeaking(
      flockBatch([
        { machine: "m", herd: "h", items: [item("a", "try-it", "t"), item("b", "routine", "t")] },
      ]),
      new Set(),
    ),
  ).toBeNull();
});
