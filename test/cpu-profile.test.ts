import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { rankProfile } from "../src/cpu-profile";

const frame = (functionName: string, url: string, lineNumber: number, columnNumber: number) => ({
  functionName,
  scriptId: "1",
  url,
  lineNumber,
  columnNumber,
});

const profile = {
  startTime: 0,
  endTime: 11_000,
  nodes: [
    { id: 1, callFrame: frame("(root)", "", -1, -1), children: [2, 4] },
    { id: 2, callFrame: frame("main", "file:///app/main.ts", 0, 0), children: [3] },
    { id: 3, callFrame: frame("parse", "file:///app/parse.ts", 9, 2), children: [5] },
    { id: 4, callFrame: frame("(idle)", "", -1, -1) },
    { id: 5, callFrame: frame("parse", "file:///app/parse.ts", 9, 2) },
  ],
  samples: [3, 2, 3, 5, 4, 3],
  timeDeltas: [100, 2000, 1000, 500, 5000, 1500],
};

test("a profile's functions are ranked by the time from each of their samples to the next, at most two sampling intervals, recursion counted once", () => {
  const ranked = rankProfile(profile, 10);
  expect(Arr.map(ranked, (one) => one.name)).toEqual(["parse", "(idle)", "main"]);
  expect(Arr.map(ranked, (one) => one.location)).toEqual([
    "/app/parse.ts:10:3",
    null,
    "/app/main.ts:1:1",
  ]);
  expect(ranked[0]!.selfMs).toBeCloseTo(5.4, 6);
  expect(ranked[1]!.selfMs).toBeCloseTo(1.5, 6);
  expect(ranked[2]!.selfMs).toBeCloseTo(1.0, 6);
  expect(ranked[0]!.share).toBeCloseTo(5.4 / 7.9, 6);
  expect(ranked[1]!.share).toBeCloseTo(1.5 / 7.9, 6);
  expect(ranked[2]!.share).toBeCloseTo(1.0 / 7.9, 6);
});

test("only the top functions asked for are answered", () => {
  expect(Arr.map(rankProfile(profile, 1), (one) => one.name)).toEqual(["parse"]);
});
