import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path, Result, Schema } from "effect";
import {
  DelegateResult,
  MAX_CONCURRENT_DELEGATIONS,
  MAX_DELEGATION_DEPTH,
} from "../src/collaboration-model";
import { connect, snapshotReadOnlyWorktree } from "../src/host";
import { stringifyJson } from "../src/json";
import { CollieTools, ROLE_TOOLS, describeTool } from "../src/toolkit";
import { act, hostEnvOf, sendsTo } from "./manager.test-utils";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import type { FakeHc } from "./support/fake-hc";
import { root, stopHost, until } from "./support/host";
import { registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Started = Schema.Struct({ runId: Schema.String });
const ToolCallData = Schema.Struct({ tool: Schema.String, text: Schema.String });
const decodeStarted = Schema.decodeUnknownEffect(Started);
const decodeDelegate = Schema.decodeUnknownEffect(DelegateResult);
const decodeDelegateJson = Schema.decodeUnknownEffect(Schema.fromJsonString(DelegateResult));
const decodeToolCall = Schema.decodeUnknownEffect(ToolCallData);

const LaunchCall = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);
const decodeLaunchCall = Schema.decodeUnknownOption(LaunchCall);

const launchesOf = (core: FakeHc, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.flatMap(
      Arr.getSomes(Arr.map(Str.split(text, "\n"), (line) => decodeLaunchCall(line))),
      (call) =>
        call.cmd === "terminal.run" && call.params?.name === name
          ? [
              {
                cwd: call.params.cwd ?? "",
                argv: call.params.argv ?? [],
                env: call.params.env ?? {},
              },
            ]
          : [],
    );
  });

const installShippedHelper = (world: World) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(world.install, "workflows"), { recursive: true });
    yield* fs.makeDirectory(path.join(world.install, "personas"), { recursive: true });
    yield* fs.copyFile(
      `${root}workflows/helper.workflow.ts`,
      path.join(world.install, "workflows", "helper.workflow.ts"),
    );
    yield* fs.copyFile(
      `${root}workflows/helper.md`,
      path.join(world.install, "workflows", "helper.md"),
    );
    yield* fs.copyFile(
      `${root}personas/helper.md`,
      path.join(world.install, "personas", "helper.md"),
    );
  });

const seedGitRepo = (world: World) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(world.project, "README.md"), "# Delegation Repo\n");
    yield* exec(["git", "config", "user.email", "test@example.com"], { cwd: world.project });
    yield* exec(["git", "config", "user.name", "Test User"], { cwd: world.project });
    yield* exec(["git", "add", "README.md"], { cwd: world.project });
    yield* exec(["git", "commit", "-q", "-m", "initial"], { cwd: world.project });
  });

const startLiveAgentInTask = Effect.fn("DelegationHostTest.startLiveAgentInTask")(function* (
  world: World,
  core: FakeHc,
  label: string,
  task: string,
) {
  const started = yield* collie(world, [
    "run",
    "start",
    "attended",
    "--task",
    task,
    "--input",
    `work=${label}`,
  ]);
  expect(started.envelope).toMatchObject({ ok: true });
  const { runId } = yield* decodeStarted(started.envelope.data).pipe(Effect.orDie);
  const entry = yield* until(
    () =>
      Effect.map(registeredAt(world.state), (entries) =>
        Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === runId)),
      ),
    (one) => one !== undefined,
  );
  core.reportedOnly([entry!.agent]);
  yield* core.report(entry!.agent, "idle");
  return { runId, agent: entry!.agent };
});

const waitForRunAgent = (world: World, core: FakeHc, runId: string) =>
  Effect.gen(function* () {
    const entry = yield* until(
      () =>
        Effect.map(registeredAt(world.state), (entries) =>
          Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === runId)),
        ),
      (one) => one !== undefined,
    );
    yield* core.report(entry!.agent, "idle");
    return entry!.agent;
  });

test("collie_delegate exposes static MCP schema and role allowlists", () =>
  runEffect(
    Effect.sync(() => {
      expect(CollieTools.tools.collie_delegate).toBeDefined();
      const first = describeTool(CollieTools.tools.collie_delegate).input();
      const second = describeTool(CollieTools.tools.collie_delegate).input();
      expect(first).toEqual(second);
      for (const role of ["implementer", "reviewer", "healer", "helper"]) {
        expect(ROLE_TOOLS.get(role)).toContain("collie_delegate");
      }
    }),
  ));

test("end-to-end read-only delegation: short (5m) cache TTL, mid-flight Q&A on shared Thread, and auto-close on collie_reply", () =>
  proves(
    "collie-delegate-ro-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* installShippedHelper(world);
        yield* seedGitRepo(world);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const project =
          (yield* act(world, { kind: "project_create", name: "Delegation Proj" }, "del-ro-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Read-only helper task", project },
            "del-ro-task",
          ))?.task ?? "";

        const parent = yield* startLiveAgentInTask(world, core, "parent-ro", task);

        const uncommittedReadme = "# Delegation Repo\nuncommitted caller edit\n";
        const untrackedContent = "untracked caller note\n";
        yield* fs.writeFileString(path.join(world.project, "README.md"), uncommittedReadme);
        yield* fs.writeFileString(
          path.join(world.project, "caller-untracked.txt"),
          untrackedContent,
        );
        yield* exec(["git", "config", "diff.noprefix", "true"], { cwd: world.project });
        yield* exec(["git", "config", "color.ui", "always"], { cwd: world.project });

        const delegatedTool = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_delegate",
            "--input",
            stringifyJson({ goal: "Inspect README without editing" }),
          ],
          { COLLIE_RUN: parent.runId, COLLIE_AGENT: parent.agent },
        );
        expect(delegatedTool.envelope.ok).toBe(true);
        const toolData = yield* decodeToolCall(delegatedTool.envelope.data).pipe(Effect.orDie);
        const delegated = yield* decodeDelegateJson(toolData.text).pipe(Effect.orDie);
        expect(delegated.status).toBe("delegated");
        if (delegated.status !== "delegated") {
          return;
        }
        expect(delegated.mode).toBe("read-only");
        expect(delegated.depth).toBe(1);
        expect(delegated.worktree).toBeUndefined();

        const helperAgent = yield* waitForRunAgent(world, core, delegated.runId);
        const launches = yield* until(
          () => launchesOf(core, helperAgent),
          (found) => found.length >= 1,
        );
        expect(launches[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
        const helperCwd = launches[0]?.cwd ?? "";
        expect(helperCwd).not.toBe(world.project);
        expect(helperCwd).not.toBe("");

        expect(yield* fs.readFileString(path.join(helperCwd, "README.md"))).toBe(uncommittedReadme);
        expect(yield* fs.readFileString(path.join(helperCwd, "caller-untracked.txt"))).toBe(
          untrackedContent,
        );

        yield* fs.writeFileString(path.join(helperCwd, "README.md"), "# mutated by helper\n");
        yield* fs.writeFileString(path.join(helperCwd, "stray-ro.txt"), "should not leak\n");
        expect(yield* fs.readFileString(path.join(world.project, "README.md"))).toBe(
          uncommittedReadme,
        );
        expect(yield* fs.exists(path.join(world.project, "stray-ro.txt"))).toBe(false);

        const askRes = yield* collie(
          world,
          [
            "ask",
            `run:${parent.runId}`,
            "Should I check line endings too?",
            "--thread",
            delegated.thread,
            "--wait-seconds",
            "0",
          ],
          { COLLIE_RUN: delegated.runId, COLLIE_AGENT: helperAgent },
        );
        expect(askRes.envelope.ok).toBe(true);

        yield* until(
          () => sendsTo(core, parent.agent),
          (sent) =>
            Arr.some(sent, (text) => Str.includes("Should I check line endings too?")(text)),
        );

        const parentReply = yield* collie(
          world,
          ["reply", delegated.thread, "Yes, verify LF line endings."],
          { COLLIE_RUN: parent.runId, COLLIE_AGENT: parent.agent },
        );
        expect(parentReply.envelope.ok).toBe(true);
        expect(Arr.some(core.held(), (one) => one.name === helperAgent)).toBe(true);

        const helperReport = yield* collie(
          world,
          ["reply", delegated.thread, "Report: README.md uses LF line endings."],
          { COLLIE_RUN: delegated.runId, COLLIE_AGENT: helperAgent },
        );
        expect(helperReport.envelope).toMatchObject({ ok: true });

        yield* until(
          () => sendsTo(core, parent.agent),
          (sent) =>
            Arr.some(sent, (text) => Str.includes("Report: README.md uses LF line endings.")(text)),
        );

        yield* until(
          () =>
            Effect.gen(function* () {
              const paneGone = !Arr.some(core.held(), (one) => one.name === helperAgent);
              const wtGone = !(yield* fs.exists(helperCwd));
              return paneGone && wtGone;
            }),
          (closed) => closed,
        );
      }),
    ["attended.workflow.ts"],
  ));

test("end-to-end isolated-worktree delegation isolates edits and removes worktree on close", () =>
  proves(
    "collie-delegate-wt-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* installShippedHelper(world);
        yield* seedGitRepo(world);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const project =
          (yield* act(world, { kind: "project_create", name: "Worktree Proj" }, "del-wt-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Isolated worktree task", project },
            "del-wt-task",
          ))?.task ?? "";

        const parent = yield* startLiveAgentInTask(world, core, "parent-wt", task);

        const delegatedCli = yield* collie(
          world,
          ["delegate", "Draft patch in isolated worktree", "--mode", "isolated-worktree"],
          { COLLIE_RUN: parent.runId, COLLIE_AGENT: parent.agent },
        );
        expect(delegatedCli.envelope.ok).toBe(true);
        const delegated = yield* decodeDelegate(delegatedCli.envelope.data).pipe(Effect.orDie);
        expect(delegated.status).toBe("delegated");
        if (delegated.status !== "delegated") {
          return;
        }
        expect(delegated.mode).toBe("isolated-worktree");
        expect(delegated.worktree).toBeDefined();
        const worktree = delegated.worktree!;
        expect(worktree).not.toBe(world.project);
        expect(yield* fs.exists(path.join(worktree, "README.md"))).toBe(true);

        const helperAgent = yield* waitForRunAgent(world, core, delegated.runId);
        const launches = yield* until(
          () => launchesOf(core, helperAgent),
          (found) => found.length >= 1,
        );
        expect(launches[0]?.cwd).toBe(worktree);

        yield* fs.writeFileString(path.join(worktree, "helper-only.txt"), "isolated edit\n");
        expect(yield* fs.exists(path.join(world.project, "helper-only.txt"))).toBe(false);

        const reported = yield* collie(
          world,
          ["reply", delegated.thread, "Isolated check complete."],
          { COLLIE_RUN: delegated.runId, COLLIE_AGENT: helperAgent },
        );
        expect(reported.envelope).toMatchObject({ ok: true });

        yield* until(
          () =>
            Effect.gen(function* () {
              const paneGone = !Arr.some(core.held(), (one) => one.name === helperAgent);
              const wtGone = !(yield* fs.exists(worktree));
              return paneGone && wtGone;
            }),
          (done) => done,
        );
      }),
    ["attended.workflow.ts"],
  ));

test("end-to-end parent-settle teardown closes all active child helpers (including nested depth-2) with zero orphaned panes", () =>
  proves(
    "collie-delegate-td-",
    (world, core) =>
      Effect.gen(function* () {
        yield* installShippedHelper(world);
        yield* seedGitRepo(world);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const project =
          (yield* act(world, { kind: "project_create", name: "Teardown Proj" }, "del-td-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Teardown task", project },
            "del-td-task",
          ))?.task ?? "";

        const parent = yield* startLiveAgentInTask(world, core, "parent-td", task);

        const d1Res = yield* collie(world, ["delegate", "Depth 1 active helper"], {
          COLLIE_RUN: parent.runId,
          COLLIE_AGENT: parent.agent,
        });
        expect(d1Res.envelope.ok).toBe(true);
        const d1 = yield* decodeDelegate(d1Res.envelope.data).pipe(Effect.orDie);
        expect(d1.status).toBe("delegated");
        if (d1.status !== "delegated") {
          return;
        }
        const h1Agent = yield* waitForRunAgent(world, core, d1.runId);

        const d2Res = yield* collie(
          world,
          ["delegate", "Depth 2 nested helper", "--thread", d1.thread],
          { COLLIE_RUN: d1.runId, COLLIE_AGENT: h1Agent },
        );
        expect(d2Res.envelope.ok).toBe(true);
        const d2 = yield* decodeDelegate(d2Res.envelope.data).pipe(Effect.orDie);
        expect(d2.status).toBe("delegated");
        if (d2.status !== "delegated") {
          return;
        }
        const h2Agent = yield* waitForRunAgent(world, core, d2.runId);

        expect(Arr.some(core.held(), (one) => one.name === h1Agent)).toBe(true);
        expect(Arr.some(core.held(), (one) => one.name === h2Agent)).toBe(true);

        const stopped = yield* collie(world, ["run", "stop", parent.runId]);
        expect(stopped.envelope.ok).toBe(true);

        yield* until(
          () =>
            Effect.sync(
              () =>
                !Arr.some(
                  core.held(),
                  (one) =>
                    one.name === h1Agent || one.name === h2Agent || one.name === parent.agent,
                ),
            ),
          (allGone) => allGone,
        );
      }),
    ["attended.workflow.ts"],
  ));

test("end-to-end cap enforcement: maxConcurrent = 4 fails cleanly and maxDepth = 2 escalates depth 3 to human", () =>
  proves(
    "collie-delegate-cap-",
    (world, core) =>
      Effect.gen(function* () {
        yield* installShippedHelper(world);
        yield* seedGitRepo(world);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const project =
          (yield* act(world, { kind: "project_create", name: "Cap Proj" }, "del-cap-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Cap task", project },
            "del-cap-task",
          ))?.task ?? "";

        const parent = yield* startLiveAgentInTask(world, core, "parent-cap", task);

        for (let i = 1; i <= MAX_CONCURRENT_DELEGATIONS; i++) {
          const res = yield* collie(world, ["delegate", `Helper ${i}`], {
            COLLIE_RUN: parent.runId,
            COLLIE_AGENT: parent.agent,
          });
          expect(res.envelope.ok).toBe(true);
        }

        const fifth = yield* collie(world, ["delegate", "Helper 5 overflow"], {
          COLLIE_RUN: parent.runId,
          COLLIE_AGENT: parent.agent,
        });
        expect(fifth.envelope.ok).toBe(false);
        expect(fifth.envelope.error?.message ?? "").toContain("maxConcurrent");

        const depthTask =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Depth cap task", project },
            "del-depth-task",
          ))?.task ?? "";
        const depthParent = yield* startLiveAgentInTask(world, core, "parent-depth", depthTask);

        const d1Res = yield* collie(world, ["delegate", "Depth 1"], {
          COLLIE_RUN: depthParent.runId,
          COLLIE_AGENT: depthParent.agent,
        });
        const d1 = yield* decodeDelegate(d1Res.envelope.data).pipe(Effect.orDie);
        expect(d1.status).toBe("delegated");
        if (d1.status !== "delegated") {
          return;
        }
        const h1Agent = yield* waitForRunAgent(world, core, d1.runId);

        const d2Res = yield* collie(world, ["delegate", "Depth 2", "--thread", d1.thread], {
          COLLIE_RUN: d1.runId,
          COLLIE_AGENT: h1Agent,
        });
        const d2 = yield* decodeDelegate(d2Res.envelope.data).pipe(Effect.orDie);
        expect(d2.status).toBe("delegated");
        if (d2.status !== "delegated") {
          return;
        }
        expect(d2.depth).toBe(MAX_DELEGATION_DEPTH);
        const h2Agent = yield* waitForRunAgent(world, core, d2.runId);

        const d3Res = yield* collie(world, ["delegate", "Depth 3 breach", "--thread", d1.thread], {
          COLLIE_RUN: d2.runId,
          COLLIE_AGENT: h2Agent,
        });
        expect(d3Res.envelope.ok).toBe(true);
        const d3 = yield* decodeDelegate(d3Res.envelope.data).pipe(Effect.orDie);
        expect(d3.status).toBe("escalated");
        if (d3.status === "escalated") {
          expect(d3.waitingOn).toBe("human");
          expect(d3.depth).toBe(MAX_DELEGATION_DEPTH + 1);
          expect(d3.limit).toBe(MAX_DELEGATION_DEPTH);
          expect(d3.decision).toBeDefined();
        }
      }),
    ["attended.workflow.ts"],
  ));

test("end-to-end host restart recovers active helpers (preserving caps, collie_reply close, and parent teardown) and request_id retries are idempotent", () =>
  proves(
    "collie-delegate-rec-",
    (world, core) =>
      Effect.gen(function* () {
        yield* installShippedHelper(world);
        yield* seedGitRepo(world);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const project =
          (yield* act(world, { kind: "project_create", name: "Recover Proj" }, "del-rec-proj"))
            ?.project ?? "";
        const task =
          (yield* act(
            world,
            { kind: "create_task", instruction: "Recover helper task", project },
            "del-rec-task",
          ))?.task ?? "";

        const parent = yield* startLiveAgentInTask(world, core, "parent-rec", task);

        const firstRes = yield* collie(
          world,
          ["delegate", "Survive restart 1", "--request-id", "req-rec-retry-1"],
          { COLLIE_RUN: parent.runId, COLLIE_AGENT: parent.agent },
        );
        expect(firstRes.envelope.ok).toBe(true);
        const first = yield* decodeDelegate(firstRes.envelope.data).pipe(Effect.orDie);
        expect(first.status).toBe("delegated");
        if (first.status !== "delegated") {
          return;
        }
        const retryRes = yield* collie(
          world,
          ["delegate", "Survive restart 1", "--request-id", "req-rec-retry-1"],
          { COLLIE_RUN: parent.runId, COLLIE_AGENT: parent.agent },
        );
        expect(retryRes.envelope.ok).toBe(true);
        const retry = yield* decodeDelegate(retryRes.envelope.data).pipe(Effect.orDie);
        expect(retry).toEqual(first);

        const h1Agent = yield* waitForRunAgent(world, core, first.runId);
        const spawnedIds: Array<string> = [first.runId];
        for (let i = 2; i <= MAX_CONCURRENT_DELEGATIONS; i++) {
          const res = yield* collie(world, ["delegate", `Survive restart ${i}`], {
            COLLIE_RUN: parent.runId,
            COLLIE_AGENT: parent.agent,
          });
          expect(res.envelope.ok).toBe(true);
          const decoded = yield* decodeDelegate(res.envelope.data).pipe(Effect.orDie);
          if (decoded.status === "delegated") {
            spawnedIds.push(decoded.runId);
            yield* waitForRunAgent(world, core, decoded.runId);
          }
        }
        expect(spawnedIds).toHaveLength(MAX_CONCURRENT_DELEGATIONS);

        yield* stopHost(world.state);
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });

        const overflow = yield* collie(world, ["delegate", "Overflow after restart"], {
          COLLIE_RUN: parent.runId,
          COLLIE_AGENT: parent.agent,
        });
        expect(overflow.envelope.ok).toBe(false);
        expect(overflow.envelope.error?.message ?? "").toContain("maxConcurrent");

        const replyRes = yield* collie(
          world,
          ["reply", first.thread, "Final report after host restart."],
          { COLLIE_RUN: first.runId, COLLIE_AGENT: h1Agent },
        );
        expect(replyRes.envelope.ok).toBe(true);
        yield* until(
          () => Effect.sync(() => !Arr.some(core.held(), (one) => one.name === h1Agent)),
          (closed) => closed,
        );

        const stopped = yield* collie(world, ["run", "stop", parent.runId]);
        expect(stopped.envelope.ok).toBe(true);

        yield* until(
          () =>
            Effect.sync(() =>
              Arr.every(
                spawnedIds,
                (id) =>
                  !Arr.some(
                    core.held(),
                    (one) => one.name !== null && Str.startsWith(`${id}-`)(one.name),
                  ),
              ),
            ),
          (allGone) => allGone,
        );
      }),
    ["attended.workflow.ts"],
  ));

test("snapshotReadOnlyWorktree fails with ThreadInvalidInput and cleans up patch when git apply fails", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "collie-ro-snap-" });
        const repo = path.join(base, "repo");
        const worktree = path.join(base, "wt");
        const patchPath = path.join(base, ".patch-fail");
        yield* fs.makeDirectory(repo, { recursive: true });
        yield* exec(["git", "init", "-q"], { cwd: repo });
        yield* exec(["git", "config", "user.email", "test@example.com"], { cwd: repo });
        yield* exec(["git", "config", "user.name", "Test User"], { cwd: repo });
        yield* fs.writeFileString(path.join(repo, "README.md"), "line 1\nline 2\n");
        yield* exec(["git", "add", "README.md"], { cwd: repo });
        yield* exec(["git", "commit", "-q", "-m", "initial"], { cwd: repo });
        yield* exec(["git", "worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo });

        yield* fs.writeFileString(path.join(repo, "README.md"), "line 1\ncaller edit\n");
        yield* fs.writeFileString(path.join(worktree, "README.md"), "conflicting content\n");

        const result = yield* snapshotReadOnlyWorktree(repo, worktree, patchPath).pipe(
          Effect.result,
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("ThreadInvalidInput");
          expect(result.failure.reason).toContain("could not apply working-tree snapshot");
        }
        expect(yield* fs.exists(patchPath)).toBe(false);
      }),
    ),
  ));

test("snapshotReadOnlyWorktree preserves untracked symlinks including dangling and directory links", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "collie-ro-symlink-" });
        const repo = path.join(base, "repo");
        const worktree = path.join(base, "wt");
        const targetDir = path.join(base, "shared-target");
        const patchPath = path.join(base, ".patch-symlink");
        yield* fs.makeDirectory(repo, { recursive: true });
        yield* fs.makeDirectory(targetDir, { recursive: true });
        yield* fs.writeFileString(path.join(targetDir, "data.txt"), "from shared\n");
        yield* exec(["git", "init", "-q"], { cwd: repo });
        yield* exec(["git", "config", "user.email", "test@example.com"], { cwd: repo });
        yield* exec(["git", "config", "user.name", "Test User"], { cwd: repo });
        yield* fs.writeFileString(path.join(repo, "README.md"), "hello\n");
        yield* exec(["git", "add", "README.md"], { cwd: repo });
        yield* exec(["git", "commit", "-q", "-m", "initial"], { cwd: repo });
        yield* exec(["git", "worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo });

        yield* fs.symlink(path.join(base, "missing-file"), path.join(repo, ".env"));
        yield* fs.symlink(targetDir, path.join(repo, "shared"));

        yield* snapshotReadOnlyWorktree(repo, worktree, patchPath);

        expect(yield* fs.readLink(path.join(worktree, ".env"))).toBe(
          path.join(base, "missing-file"),
        );
        expect(yield* fs.readLink(path.join(worktree, "shared"))).toBe(targetDir);
        expect(yield* fs.readFileString(path.join(worktree, "shared", "data.txt"))).toBe(
          "from shared\n",
        );
      }),
    ),
  ));
