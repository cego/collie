import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, DateTime, Effect, FileSystem, Option, Path, Schema } from "effect";
import {
  JOURNAL,
  stateSweeper,
  sweep,
  worktreeArchivesSweeper,
  worktreesSweeper,
} from "../src/cleanup";
import { Herdr } from "../src/herdr";
import { stringifyJson } from "../src/json";
import { shell } from "../src/mr";
import type { RunFacts } from "../src/runs";
import {
  NOTHING_SETTLING,
  WORKTREE_ABANDON_CLEAN_MS,
  WORKTREE_ABANDON_DIRTY_MS,
  WORKTREE_ARCHIVES_DIR,
  WorktreeArchiveManifestJson,
  judgeWorktrees,
  onBranch,
} from "../src/worktree";
import type { Settling } from "../src/worktree";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { runFacts } from "./support/records";

const DAY_MS = 24 * 60 * 60_000;
const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const decodeManifest = Schema.decodeUnknownEffect(WorktreeArchiveManifestJson);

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

const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const res = yield* shell("git", [...args], cwd);
    if (res.code !== 0) {
      throw new Error(`git ${Arr.join(args, " ")} failed (${res.code}): ${res.stderr}`);
    }
    return Str.trim(res.stdout);
  });

const initRepoWithRemote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const remote = path.join(rig.root, "remote.git");
  const repo = path.join(rig.root, "repo");
  yield* fs.makeDirectory(remote, { recursive: true });
  yield* fs.makeDirectory(repo, { recursive: true });
  yield* git(["init", "--bare", remote], rig.root);
  yield* git(["init", "-b", "main"], repo);
  yield* git(["config", "user.email", "test@example.com"], repo);
  yield* git(["config", "user.name", "Test User"], repo);
  yield* fs.writeFileString(path.join(repo, "README.md"), "hello\n");
  yield* git(["add", "README.md"], repo);
  yield* git(["commit", "-m", "initial"], repo);
  yield* git(["remote", "add", "origin", remote], repo);
  yield* git(["push", "-u", "origin", "main"], repo);
  return { remote, repo };
});

const addWorktree = (repo: string, wtPath: string, branch: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(["worktree", "add", "-b", branch, "--", wtPath, "main"], repo);
    const info = yield* fs.stat(path.join(wtPath, ".git"));
    const now = yield* Clock.currentTimeMillis;
    return info.mtime._tag === "Some" ? info.mtime.value.getTime() : now;
  });

const worktreeRun = (opts: {
  id: string;
  task: string;
  repo: string;
  wtPath: string;
  branch: string;
  madeAt: number;
  state?: RunFacts["state"];
  createdByCollie?: boolean;
  finished?: string | null;
}) =>
  runFacts({
    id: opts.id,
    task: opts.task,
    project: opts.repo,
    cwd: opts.wtPath,
    branch: opts.branch,
    state: opts.state ?? "succeeded",
    finished: opts.finished ?? isoOf(opts.madeAt),
    worktree: {
      path: opts.wtPath,
      branch: opts.branch,
      created_by_collie: opts.createdByCollie ?? true,
      created_branch: true,
      created_on: null,
      managed_by: "git",
      workspace_id: null,
      made_at: opts.madeAt,
      root_tab_id: null,
      root_pane_id: null,
    },
  });

test("clean pushed Collie worktree past 14d TTL is removed without --force while protected/live/open-MR/non-Collie worktrees stay untouched", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* initRepoWithRemote;
      const wtDir = path.join(rig.root, "wts");
      yield* fs.makeDirectory(wtDir, { recursive: true });

      const cleanPath = path.join(wtDir, "clean-abandoned");
      const cleanMade = yield* addWorktree(repo, cleanPath, "feat/clean-abandoned");
      yield* git(["push", "-u", "origin", "feat/clean-abandoned"], cleanPath);

      const livePath = path.join(wtDir, "live-run");
      const liveMade = yield* addWorktree(repo, livePath, "feat/live-run");
      yield* git(["push", "-u", "origin", "feat/live-run"], livePath);

      const openMrPath = path.join(wtDir, "open-mr");
      const openMrMade = yield* addWorktree(repo, openMrPath, "feat/open-mr");
      yield* git(["push", "-u", "origin", "feat/open-mr"], openMrPath);

      const pluginPath = path.join(wtDir, "plugin-root");
      const pluginMade = yield* addWorktree(repo, pluginPath, "feat/plugin-root");
      yield* git(["push", "-u", "origin", "feat/plugin-root"], pluginPath);

      const hostCwdPath = path.join(wtDir, "host-cwd");
      const hostCwdMade = yield* addWorktree(repo, hostCwdPath, "feat/host-cwd");
      yield* git(["push", "-u", "origin", "feat/host-cwd"], hostCwdPath);

      const nonColliePath = path.join(wtDir, "non-collie");
      const nonCollieMade = yield* addWorktree(repo, nonColliePath, "feat/non-collie");
      yield* git(["push", "-u", "origin", "feat/non-collie"], nonColliePath);

      const repoGitStat = yield* fs.stat(path.join(repo, ".git"));
      const repoMade = Option.getOrThrow(repoGitStat.mtime).getTime();

      const runs = [
        worktreeRun({
          id: "r-main",
          task: "t-main",
          repo,
          wtPath: repo,
          branch: "main",
          madeAt: repoMade,
          createdByCollie: true,
        }),
        worktreeRun({
          id: "r-clean",
          task: "t-clean",
          repo,
          wtPath: cleanPath,
          branch: "feat/clean-abandoned",
          madeAt: cleanMade,
        }),
        worktreeRun({
          id: "r-live",
          task: "t-live",
          repo,
          wtPath: livePath,
          branch: "feat/live-run",
          madeAt: liveMade,
          state: "running",
          finished: null,
        }),
        worktreeRun({
          id: "r-mr",
          task: "t-mr",
          repo,
          wtPath: openMrPath,
          branch: "feat/open-mr",
          madeAt: openMrMade,
        }),
        worktreeRun({
          id: "r-plugin",
          task: "t-plugin",
          repo,
          wtPath: pluginPath,
          branch: "feat/plugin-root",
          madeAt: pluginMade,
        }),
        worktreeRun({
          id: "r-host",
          task: "t-host",
          repo,
          wtPath: hostCwdPath,
          branch: "feat/host-cwd",
          madeAt: hostCwdMade,
        }),
        worktreeRun({
          id: "r-human",
          task: "t-human",
          repo,
          wtPath: nonColliePath,
          branch: "feat/non-collie",
          madeAt: nonCollieMade,
          createdByCollie: false,
        }),
      ];

      const settling: Settling = {
        ...NOTHING_SETTLING,
        openOn: new Map([[onBranch(repo, "feat/open-mr"), "!42"]]),
        protect: new Set([pluginPath]),
      };

      const herdr = new Herdr(rig.pluginEnv());
      const commands: Array<ReadonlyArray<string>> = [];
      const trackingRun: typeof shell = (cmd, args, cwd) => {
        if (cmd === "git") {
          commands.push(args);
        }
        return shell(cmd, args, cwd);
      };

      const early = yield* judgeWorktrees({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: hostCwdPath,
        settling,
        now: cleanMade + WORKTREE_ABANDON_CLEAN_MS - DAY_MS,
        run: trackingRun,
      });
      expect(yield* fs.exists(cleanPath)).toBe(true);
      expect(Arr.findFirst(early.judged, (j) => j.path === cleanPath)._tag).toBe("Some");

      commands.length = 0;
      yield* judgeWorktrees({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: hostCwdPath,
        settling,
        now: cleanMade + WORKTREE_ABANDON_CLEAN_MS + DAY_MS,
        run: trackingRun,
      });

      expect(yield* fs.exists(cleanPath)).toBe(false);
      expect(yield* fs.exists(repo)).toBe(true);
      expect(yield* fs.readFileString(path.join(repo, "README.md"))).toBe("hello\n");
      expect(yield* fs.exists(livePath)).toBe(true);
      expect(yield* fs.exists(openMrPath)).toBe(true);
      expect(yield* fs.exists(pluginPath)).toBe(true);
      expect(yield* fs.exists(hostCwdPath)).toBe(true);
      expect(yield* fs.exists(nonColliePath)).toBe(true);

      const removeCmds = Arr.filter(
        commands,
        (args) => args[0] === "worktree" && args[1] === "remove",
      );
      expect(removeCmds.length).toBe(1);
      expect(removeCmds[0]).not.toContain("--force");
      expect(removeCmds[0]).toContain("--");
      expect(removeCmds[0]).not.toContain(repo);
    }),
  ));

test("main checkout is never reclaimed even when a Collie worktree record points at it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* initRepoWithRemote;
      const repoGitStat = yield* fs.stat(path.join(repo, ".git"));
      const repoMade = Option.getOrThrow(repoGitStat.mtime).getTime();

      const runs = [
        worktreeRun({
          id: "r-main-only",
          task: "t-main-only",
          repo,
          wtPath: repo,
          branch: "main",
          madeAt: repoMade,
          createdByCollie: true,
        }),
      ];

      const commands: Array<ReadonlyArray<string>> = [];
      const trackingRun: typeof shell = (cmd, args, cwd) => {
        if (cmd === "git") {
          commands.push(args);
        }
        return shell(cmd, args, cwd);
      };

      const herdr = new Herdr(rig.pluginEnv());
      const round = yield* judgeWorktrees({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: rig.root,
        settling: NOTHING_SETTLING,
        now: repoMade + WORKTREE_ABANDON_DIRTY_MS + DAY_MS,
        run: trackingRun,
      });

      expect(yield* fs.exists(repo)).toBe(true);
      expect(yield* fs.readFileString(path.join(repo, "README.md"))).toBe("hello\n");
      expect(Arr.some(round.judged, (j) => j.path === repo)).toBe(false);
      expect(
        Arr.some(
          commands,
          (args) => args[0] === "worktree" && args[1] === "remove" && Arr.contains(args, repo),
        ),
      ).toBe(false);
    }),
  ));

test("abandonment reclamation keeps worktrees held by open Tasks, owed Tasks, and resumable stopped runs past 30d TTL", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* initRepoWithRemote;
      const wtDir = path.join(rig.root, "wts");
      yield* fs.makeDirectory(wtDir, { recursive: true });

      const openTaskPath = path.join(wtDir, "open-task");
      const openTaskMade = yield* addWorktree(repo, openTaskPath, "feat/open-task");
      yield* git(["push", "-u", "origin", "feat/open-task"], openTaskPath);

      const owedTaskPath = path.join(wtDir, "owed-task");
      const owedTaskMade = yield* addWorktree(repo, owedTaskPath, "feat/owed-task");
      yield* git(["push", "-u", "origin", "feat/owed-task"], owedTaskPath);

      const stoppedRunPath = path.join(wtDir, "stopped-run");
      const stoppedRunMade = yield* addWorktree(repo, stoppedRunPath, "feat/stopped-run");
      yield* git(["push", "-u", "origin", "feat/stopped-run"], stoppedRunPath);
      yield* fs.writeFileString(path.join(stoppedRunPath, "wip.txt"), "wip\n");

      const runs = [
        worktreeRun({
          id: "r-open-task",
          task: "t-open-task",
          repo,
          wtPath: openTaskPath,
          branch: "feat/open-task",
          madeAt: openTaskMade,
        }),
        worktreeRun({
          id: "r-owed-task",
          task: "t-owed-task",
          repo,
          wtPath: owedTaskPath,
          branch: "feat/owed-task",
          madeAt: owedTaskMade,
        }),
        worktreeRun({
          id: "r-stopped",
          task: "t-stopped",
          repo,
          wtPath: stoppedRunPath,
          branch: "feat/stopped-run",
          madeAt: stoppedRunMade,
          state: "stopped",
        }),
      ];

      const settling: Settling = {
        ...NOTHING_SETTLING,
        taskHolds: new Map([[openTaskPath, "its Task is still open"]]),
        owedAt: new Set([owedTaskPath]),
      };

      const herdr = new Herdr(rig.pluginEnv());
      const round = yield* judgeWorktrees({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: rig.root,
        settling,
        now: openTaskMade + WORKTREE_ABANDON_DIRTY_MS + DAY_MS,
      });

      expect(yield* fs.exists(openTaskPath)).toBe(true);
      expect(yield* fs.exists(owedTaskPath)).toBe(true);
      expect(yield* fs.exists(stoppedRunPath)).toBe(true);
      expect(Arr.every(round.judged, (j) => !j.removed)).toBe(true);
    }),
  ));

test("stateSweeper recognizes worktree-archives as a known state directory", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const archivesRoot = path.join(rig.stateDir, WORKTREE_ARCHIVES_DIR);
      yield* fs.makeDirectory(archivesRoot, { recursive: true });

      const judged = yield* stateSweeper(rig.stateDir, new Set()).judge;
      expect(Arr.some(judged.remove, (one) => one.target === archivesRoot)).toBe(false);
      expect(Arr.some(judged.keep, (one) => one.target === archivesRoot)).toBe(false);
    }),
  ));

test("dirty and unpushed Collie worktree past 30d TTL is archived, verified, restorable, logged in cleanup.jsonl, and leaves source repo refs/stashes untouched", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* initRepoWithRemote;
      const wtPath = path.join(rig.root, "wts", "dirty-unpushed");
      yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
      const madeAt = yield* addWorktree(repo, wtPath, "feat/dirty-unpushed");

      yield* fs.writeFileString(path.join(wtPath, "committed.txt"), "unpushed commit content\n");
      yield* git(["add", "committed.txt"], wtPath);
      yield* git(["commit", "-m", "unpushed work"], wtPath);
      const unpushedSha = yield* git(["rev-parse", "HEAD"], wtPath);

      yield* fs.writeFileString(path.join(wtPath, "README.md"), "hello\nedited line\n");
      yield* fs.writeFileString(path.join(wtPath, "staged.txt"), "staged content\n");
      yield* git(["add", "staged.txt"], wtPath);

      yield* fs.writeFileString(path.join(wtPath, "scratch-notes.txt"), "untracked notes\n");

      const refsBefore = yield* git(["for-each-ref"], repo);
      const stashBefore = yield* git(["stash", "list"], repo);

      const runs = [
        worktreeRun({
          id: "r-dirty",
          task: "t-dirty",
          repo,
          wtPath,
          branch: "feat/dirty-unpushed",
          madeAt,
        }),
      ];
      const herdr = new Herdr(rig.pluginEnv());

      const sweeperEarly = worktreesSweeper({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: rig.root,
        settling: Effect.succeed(NOTHING_SETTLING),
        now: madeAt + WORKTREE_ABANDON_DIRTY_MS - DAY_MS,
      });
      const earlyReport = yield* sweep([sweeperEarly], rig.stateDir, "host");
      expect(earlyReport.remove).toHaveLength(0);
      expect(yield* fs.exists(wtPath)).toBe(true);

      const sweeperLate = worktreesSweeper({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: rig.root,
        settling: Effect.succeed(NOTHING_SETTLING),
        now: madeAt + WORKTREE_ABANDON_DIRTY_MS + DAY_MS,
      });
      const lateReport = yield* sweep([sweeperLate], rig.stateDir, "host");
      expect(lateReport.remove).toHaveLength(1);
      expect(yield* fs.exists(wtPath)).toBe(false);

      expect(yield* git(["for-each-ref"], repo)).toBe(refsBefore);
      expect(yield* git(["stash", "list"], repo)).toBe(stashBefore);

      const archivesRoot = path.join(rig.stateDir, WORKTREE_ARCHIVES_DIR);
      const archiveNames = yield* fs.readDirectory(archivesRoot);
      expect(archiveNames).toHaveLength(1);
      const archiveDir = path.join(archivesRoot, archiveNames[0]!);
      expect(yield* fs.exists(path.join(archiveDir, "bundle.git"))).toBe(true);
      expect(yield* fs.exists(path.join(archiveDir, "working.patch"))).toBe(true);
      expect(yield* fs.exists(path.join(archiveDir, "untracked.tar.gz"))).toBe(true);
      expect(yield* fs.exists(path.join(archiveDir, "manifest.json"))).toBe(true);

      const manifest = yield* decodeManifest(
        yield* fs.readFileString(path.join(archiveDir, "manifest.json")),
      );
      expect(manifest.repo).toBe(repo);
      expect(manifest.branch).toBe("feat/dirty-unpushed");
      expect(manifest.head_sha).toBe(unpushedSha);
      expect(manifest.run_id).toBe("r-dirty");
      expect(manifest.task_id).toBe("t-dirty");

      const journalText = yield* fs.readFileString(path.join(rig.stateDir, JOURNAL));
      expect(journalText).toContain(archiveDir);

      const restored = path.join(rig.root, "restored");
      yield* git(["clone", repo, restored], rig.root);
      yield* git(
        ["fetch", path.join(archiveDir, "bundle.git"), "HEAD:refs/heads/recovered"],
        restored,
      );
      yield* git(["checkout", "recovered"], restored);
      expect(yield* git(["rev-parse", "HEAD"], restored)).toBe(unpushedSha);
      expect(yield* fs.readFileString(path.join(restored, "committed.txt"))).toBe(
        "unpushed commit content\n",
      );

      yield* git(["apply", path.join(archiveDir, "working.patch")], restored);
      expect(yield* fs.readFileString(path.join(restored, "README.md"))).toBe(
        "hello\nedited line\n",
      );
      expect(yield* fs.readFileString(path.join(restored, "staged.txt"))).toBe("staged content\n");

      const untar = yield* shell(
        "tar",
        ["-xzf", path.join(archiveDir, "untracked.tar.gz"), "-C", restored],
        restored,
      );
      expect(untar.code).toBe(0);
      expect(yield* fs.readFileString(path.join(restored, "scratch-notes.txt"))).toBe(
        "untracked notes\n",
      );
    }),
  ));

test("archive verification failure aborts worktree removal and leaves worktree untouched", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* initRepoWithRemote;
      const wtPath = path.join(rig.root, "wts", "verify-fail");
      yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
      const madeAt = yield* addWorktree(repo, wtPath, "feat/verify-fail");

      yield* fs.writeFileString(path.join(wtPath, "committed.txt"), "precious\n");
      yield* git(["add", "committed.txt"], wtPath);
      yield* git(["commit", "-m", "precious commit"], wtPath);

      const runs = [
        worktreeRun({
          id: "r-fail",
          task: "t-fail",
          repo,
          wtPath,
          branch: "feat/verify-fail",
          madeAt,
        }),
      ];
      const herdr = new Herdr(rig.pluginEnv());
      const failingVerifyRun: typeof shell = (cmd, args, cwd) => {
        if (cmd === "git" && args[0] === "bundle" && args[1] === "verify") {
          return Effect.succeed({ code: 1, stdout: "", stderr: "bundle is corrupt" });
        }
        return shell(cmd, args, cwd);
      };

      const round = yield* judgeWorktrees({
        herdr,
        stateDir: rig.stateDir,
        runs,
        registered: [],
        cwd: rig.root,
        settling: NOTHING_SETTLING,
        now: madeAt + WORKTREE_ABANDON_DIRTY_MS + DAY_MS,
        run: failingVerifyRun,
      });

      expect(yield* fs.exists(wtPath)).toBe(true);
      expect(yield* fs.readFileString(path.join(wtPath, "committed.txt"))).toBe("precious\n");
      const verdict = Arr.findFirst(round.judged, (j) => j.path === wtPath);
      expect(verdict._tag).toBe("Some");
      if (verdict._tag === "Some") {
        expect(verdict.value.removed).toBe(false);
        expect(verdict.value.keep).toContain("archive");
      }
    }),
  ));

test("worktreeArchivesSweeper expires archives past 30 days and keeps newer ones", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const now = yield* Clock.currentTimeMillis;
      const archivesRoot = path.join(rig.stateDir, WORKTREE_ARCHIVES_DIR);
      const oldDir = path.join(archivesRoot, "old-wt-1");
      const freshDir = path.join(archivesRoot, "fresh-wt-2");
      yield* fs.makeDirectory(oldDir, { recursive: true });
      yield* fs.makeDirectory(freshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(oldDir, "manifest.json"),
        stringifyJson({ archived_at: isoOf(now - 31 * DAY_MS) }),
      );
      yield* fs.writeFileString(
        path.join(freshDir, "manifest.json"),
        stringifyJson({ archived_at: isoOf(now - 10 * DAY_MS) }),
      );

      const report = yield* sweep([worktreeArchivesSweeper(rig.stateDir)], rig.stateDir, "host");
      expect(Arr.map(report.remove, (one) => one.target)).toEqual([oldDir]);
      expect(Arr.map(report.keep, (one) => one.target)).toEqual([freshDir]);
      expect(yield* fs.exists(oldDir)).toBe(false);
      expect(yield* fs.exists(freshDir)).toBe(true);
    }),
  ));
