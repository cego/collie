import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import type { CleanupReport } from "../src/board-model";
import { CardRows } from "../src/card-rows";
import { cleanupLines, cleanupSummaryLines } from "../src/cleanup";
import { callTool } from "../src/tools";
import { runEffect } from "./support/effect";
import { openHost } from "./support/host";
import { Rig } from "./support/recorder";
import { recordsAt } from "./support/records";

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

test("cleanupSummaryLines groups and caps large kept backlogs while cleanupLines still lists every individual entry", () => {
  const report: CleanupReport = {
    remove: [{ kind: "generation", target: "/cache/gen-1", bytes: 4096, reason: "unused 10d" }],
    keep: [
      ...Arr.makeBy(120, (i) => ({
        kind: "worktree",
        target: `/worktrees/repo/feat-${i}`,
        reason: "still on the remote",
      })),
      ...Arr.makeBy(40, (i) => ({
        kind: "worktree",
        target: `/worktrees/repo/dirty-${i}`,
        reason: "uncommitted changes",
      })),
      ...Arr.makeBy(15, (i) => ({
        kind: "task",
        target: `task-${i}`,
        reason: `archived ${i + 1} day(s) ago`,
      })),
    ],
    bytes: 4096,
  };

  const full = cleanupLines(report, false);
  const fullLines = Str.split(full, "\n");
  expect(fullLines).toHaveLength(177);
  expect(full).toContain("/worktrees/repo/feat-119");
  expect(full).toContain("/worktrees/repo/dirty-39");

  const summary = cleanupSummaryLines(report, false);
  const summaryLines = Str.split(summary, "\n");
  expect(summaryLines.length).toBeLessThan(25);
  expect(summary).toContain("would remove\tgeneration\t/cache/gen-1");
  expect(summary).toContain("120 items");
  expect(summary).toContain("…and 117 more");
  expect(summary).toContain("40 items");
  expect(summary).toContain("…and 37 more");
  expect(summary).toContain("…and 5 more groups");
  expect(summary).toContain("would free\t4.0 KiB");
  expect(summary).not.toContain("/worktrees/repo/feat-119");
});

test("collie_installation groups and caps large kept backlogs from the live host", () =>
  runEffect(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const archived = Arr.makeBy(25, (i) => ({
        task: `task-kept-${i}`,
        at: now - 5 * 24 * 60 * 60_000,
      }));
      yield* CardRows.use((rows) => rows.write([], [], archived)).pipe(
        Effect.provide(recordsAt(rig.stateDir)),
      );

      yield* openHost(rig.stateDir);
      const text = yield* callTool(rig.pluginEnv(), "collie_installation", {});

      expect(text).toContain("25 items");
      expect(text).toContain("…and 22 more");
      expect(text).toContain("would free\t");
      expect(text).not.toContain("task-kept-24");
    }),
  ));
