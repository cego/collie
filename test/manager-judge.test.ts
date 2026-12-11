import { expect, test } from "bun:test";
import { judge } from "../src/manager-wake";

const MINUTE = 60_000;
const NOW = 1000 * MINUTE;
const NOON = 12 * 60;
const warm = {
  policy: {},
  status: "idle" as const,
  lastTurnEnded: NOW - 2 * MINUTE,
  now: NOW,
  minute: NOON,
  warmMs: 5 * MINUTE,
};

test("a routine item wakes a Manager idle within five minutes of its last turn, and is held after", () => {
  expect(judge({ ...warm, items: ["routine"] })).toBe("wake");
  expect(judge({ ...warm, items: ["try-it"] })).toBe("wake");
  expect(judge({ ...warm, items: ["routine"], lastTurnEnded: NOW - 6 * MINUTE })).toBe("hold");
  expect(judge({ ...warm, items: ["routine"], lastTurnEnded: undefined })).toBe("hold");
});

test("an urgent item wakes a cold or absent Manager, and waits out a turn in progress", () => {
  expect(judge({ ...warm, items: ["decision"], lastTurnEnded: undefined })).toBe("wake");
  expect(judge({ ...warm, items: ["consequential"], status: undefined })).toBe("wake");
  expect(judge({ ...warm, items: ["decision"], status: "working" })).toBe("hold");
  expect(judge({ ...warm, items: ["routine"], status: "working" })).toBe("hold");
  expect(judge({ ...warm, items: ["routine"], status: undefined })).toBe("hold");
});

test("routine: next holds a routine item even while warm, and an urgent one beside it wakes", () => {
  const next = { ...warm, policy: { routine: "next" as const } };
  expect(judge({ ...next, items: ["routine"] })).toBe("hold");
  expect(judge({ ...next, items: ["routine", "decision"] })).toBe("wake");
});

test("quiet hours hold routine, wrap past midnight, and let urgent through", () => {
  const quiet = { ...warm, policy: { quiet: { from: "22:00", to: "07:00" } } };
  expect(judge({ ...quiet, items: ["routine"], minute: 23 * 60 })).toBe("hold");
  expect(judge({ ...quiet, items: ["routine"], minute: 6 * 60 + 59 })).toBe("hold");
  expect(judge({ ...quiet, items: ["routine"], minute: 7 * 60 })).toBe("wake");
  expect(judge({ ...quiet, items: ["decision"], minute: 23 * 60 })).toBe("wake");
  const day = { ...warm, policy: { quiet: { from: "09:00", to: "17:00" } } };
  expect(judge({ ...day, items: ["routine"], minute: NOON })).toBe("hold");
  expect(judge({ ...day, items: ["routine"], minute: 18 * 60 })).toBe("wake");
});

test("a paused Manager is woken by nothing, and nothing held wakes nobody", () => {
  expect(judge({ ...warm, policy: { paused: true }, items: ["decision"] })).toBe("hold");
  expect(judge({ ...warm, items: [] })).toBe("hold");
});
