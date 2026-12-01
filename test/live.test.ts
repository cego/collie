import * as Arr from "effect/Array";
import { Effect, FileSystem, Path, Schema, flow, Result } from "effect";
import { DriftReportSchema } from "../src/evaluator";
import { expect, test } from "bun:test";
import { pendingReportsPath, readPendingReports } from "../src/live";
import { runEffect } from "./support/effect";

const encodeReport = flow(
  Schema.encodeResult(Schema.fromJsonString(DriftReportSchema)),
  Result.getOrThrow,
);

const rig = Effect.fn("live.rig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const runDir = path.join(stateDir, "runs", "r1");
  yield* fs.makeDirectory(runDir, { recursive: true });
  return { stateDir, runDir };
});

test("an undelivered report is read for its Run and never delivered by reading it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* rig();
      const file = yield* pendingReportsPath(stateDir, "herd1", "r1");
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(
        file,
        `${encodeReport({
          id: "d9",
          at: "2026-09-10T11:00:00.000Z",
          run: "r1",
          intent_version: 2,
          constraint: "the sibling repo's API must not change",
          kind: "semantic",
          severity: "warn",
          evidence: [],
          evidence_truncated: false,
          resolution: "open",
        })}\n`,
      );
      const reports = yield* readPendingReports(stateDir, "herd1", "r1");
      expect(Arr.map(reports, (r) => r.constraint)).toEqual([
        "the sibling repo's API must not change",
      ]);
      expect(yield* fs.exists(file)).toBe(true);
    }),
  ));
