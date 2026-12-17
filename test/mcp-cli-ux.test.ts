import * as Arr from "effect/Array";
import { Effect, FileSystem, Schema, flow, Result } from "effect";
import { expect, test } from "bun:test";
import { readEnv } from "../src/env";
import { callTool, toolNamed } from "../src/tools";
import { cardLine, DO_KINDS, herdLines, RUN_SCOPED_KINDS, TAKES } from "../src/toolkit";
import { workspaceNamed } from "../src/operations";
import { writeSelection, selectionPath } from "../src/selection";
import {
  append as appendNews,
  newsPath,
  pending as pendingNews,
  read as readNews,
} from "../src/news";
import { parseInputPairs } from "../src/commands/run";
import { machineHerd } from "../src/steering";
import { runEffect } from "./support/effect";
import { hosted } from "./support/hosted";
import { writeConfigValue } from "../src/config";
import { collie } from "./support/world";
import { connect } from "../src/host";
import { twoMachines } from "./support/peers";
import { task } from "./support/task";

const encodeJson = flow(
  Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Any)),
  Result.getOrThrow,
);

const decodeSchemaKinds = flow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      properties: Schema.Struct({
        actions: Schema.Struct({
          items: Schema.Struct({
            anyOf: Schema.Array(
              Schema.Struct({
                properties: Schema.Struct({
                  kind: Schema.Struct({ enum: Schema.Array(Schema.String) }),
                }),
              }),
            ),
          }),
        }),
      }),
    }),
  ),
  Result.getOrThrow,
);

const decodeRunId = flow(
  Schema.decodeUnknownResult(Schema.Struct({ runId: Schema.String })),
  Result.getOrThrow,
);

test("collie_do schema exposes only host-acted kinds including manager_rotate, and RUN_SCOPED_KINDS excludes Task/Project actions", () => {
  const schema = decodeSchemaKinds(toolNamed("collie_do")!.input);
  const offered = new Set(
    Arr.flatMap(schema.properties.actions.items.anyOf, (one) => one.properties.kind.enum),
  );
  expect([...offered].sort()).toEqual([...DO_KINDS].sort());
  expect(offered.has("manager_rotate")).toBe(true);
  for (const proposeOnly of [
    "update_intent",
    "set_verification",
    "remember_verification",
    "cleanup",
    "home_cleanup",
    "schedule_add",
    "upgrade",
    "onboard",
    "guidance",
    "project_description",
  ]) {
    expect(offered.has(proposeOnly)).toBe(false);
  }
  for (const nonRun of [
    "task_archive",
    "task_restore",
    "task_post",
    "task_decision",
    "task_edit_spec",
    "task_start",
    "task_file",
    "create_task",
    "project_create",
    "linear_intake",
    "issue_intake",
    "manager_reply",
  ]) {
    expect(RUN_SCOPED_KINDS.has(nonRun)).toBe(false);
  }
  expect(RUN_SCOPED_KINDS.has("stop")).toBe(true);
  expect(TAKES.collie_do).not.toContain("the board has nothing open");
});

test("cardLine and herdLines include the Task id for non-queued Runs", () => {
  const view = task({ id: "t-42", run: "r-42", name: "Fix checkout", state: "active" });
  const line = cardLine(view, 0);
  expect(line).toContain("run r-42");
  expect(line).toContain("task t-42");
  expect(herdLines([view], 0)).toContain("task t-42");
});

test("parseInputPairs validates key=value entries instead of silently dropping malformed ones", () => {
  expect(parseInputPairs(["a=1", "b=two=three"])).toEqual({
    ok: true,
    inputs: { a: "1", b: "two=three" },
  });
  expect(parseInputPairs(["foo"]).ok).toBe(false);
  expect(parseInputPairs(["=bar"]).ok).toBe(false);
});

test("collie_do does not inject board selection into non-Run actions, collie_run prints Task id, and Manager tools default project & isolate news", () =>
  hosted("collie-mcp-ux-tools-", ({ world, env }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const door = yield* connect(world.state).pipe(Effect.orDie);
      yield* door.declare({ frontDoor: "cli-tty" }).pipe(Effect.orDie);
      const [createdTask] = yield* door
        .act({
          actions: [{ kind: "create_task", instruction: "Inspect queue" }],
          request: "task-1",
        })
        .pipe(Effect.orDie);
      expect(createdTask?.state).toBe("applied");
      const taskId = createdTask!.task!;

      const started = yield* collie(world, [
        "run",
        "start",
        "proof",
        "--task",
        taskId,
        "--input",
        "note=check mcp ux",
      ]);
      expect(started.envelope.ok).toBe(true);
      const runId = decodeRunId(started.envelope.data).runId;

      const [createdProject] = yield* door
        .act({
          actions: [{ kind: "project_create", name: "Payments" }],
          request: "proj-1",
        })
        .pipe(Effect.orDie);
      expect(createdProject?.state).toBe("applied");
      const projectId = createdProject!.project!;

      const key = yield* machineHerd(env);
      yield* writeSelection(yield* selectionPath(world.state, key), {
        task: taskId,
        run: runId,
        name: "Selected card",
      });

      const posted = yield* callTool(env, "collie_do", {
        actions: [{ kind: "task_post", task: taskId, text: "hello with selection" }],
      });
      expect(posted).toContain("task_post: applied");
      expect(posted).not.toContain("does not take run");

      const runDetail = yield* callTool(env, "collie_run", { run: runId });
      expect(runDetail).toContain(`Task: ${taskId}`);

      const noteFile = `${world.home}/report.md`;
      yield* fs.writeFileString(noteFile, "# Report\n");
      const registered = yield* callTool(env, "collie_do", {
        actions: [
          {
            kind: "artefact_register",
            run: runId,
            path: noteFile,
            role: "report",
          },
        ],
      });
      expect(registered).toContain("artefact_register: applied");
      expect(registered).toContain("installation ");

      const managerEnv = readEnv({
        ...env.raw,
        COLLIE_MANAGER: projectId,
      });
      expect(yield* callTool(managerEnv, "collie_handover", {})).not.toContain(
        "it needs the Project",
      );
      expect(yield* callTool(managerEnv, "collie_linear", {})).toContain("linked to no Linear");
      expect(yield* callTool(managerEnv, "collie_backlog", {})).not.toContain(
        "it needs the Project",
      );
      expect(yield* callTool(managerEnv, "collie_project", {})).not.toContain(
        "it needs the Project",
      );

      const newsFile = yield* newsPath(world.state, key);
      yield* appendNews(newsFile, {
        key: "n-1",
        run: runId,
        text: "Run finished",
        significance: "consequential",
      });
      const before = pendingNews(yield* readNews(newsFile)).items;
      expect(Arr.some(before, (item) => item.key === "n-1")).toBe(true);
      const managerNews = yield* callTool(managerEnv, "collie_news", {});
      expect(managerNews).toContain("Run finished");
      const after = pendingNews(yield* readNews(newsFile)).items;
      expect(Arr.some(after, (item) => item.key === "n-1")).toBe(true);
      expect(after).toHaveLength(before.length);

      const badHold = yield* callTool(env, "collie_hold", { task: "no-such-task" });
      expect(badHold).toContain('No Task "no-such-task"');

      yield* writeConfigValue(world.config, "projects.root", world.home).pipe(Effect.orDie);
      const resolvedRoot = yield* workspaceNamed(env, "projects-root");
      expect(resolvedRoot).toMatchObject({ found: { label: "projects-root", cwd: world.home } });

      for (const args of [
        ["task", "changes", "--task", "no-such-task"],
        ["run", "change-diff", runId, "--mr", "gitlab.example.com/a/b!999"],
        ["project", "handover", "--project", "no-such-project"],
        ["project", "linear", "--project", "no-such-project"],
        ["project", "linear", "--project", projectId],
      ]) {
        const res = yield* collie(world, args);
        expect(res.exit).not.toBe(0);
        expect(res.envelope.ok).toBe(false);
      }

      const badAct = yield* collie(world, [
        "act",
        encodeJson({ kind: "create_task", instruction: "x", bogus: 1 }),
      ]);
      expect(badAct.exit).toBe(2);
      expect(badAct.envelope.ok).toBe(false);

      const badInput = yield* collie(world, [
        "run",
        "action",
        runId,
        "some-offer",
        "--input",
        "noequals",
      ]);
      expect(badInput.exit).toBe(2);
      expect(badInput.envelope.ok).toBe(false);
    }),
  ));

test("CLI --workspace resolves defaults and --machine preserves target for project/task/hold", () =>
  runEffect(
    twoMachines(
      "collie-mcp-ux-remote-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          const created = yield* second.cli(["project", "create", "--name", "RemoteProj"]);
          expect(created.envelope.ok).toBe(true);

          const projects = yield* first.cli(["--machine", "second", "project", "list"]);
          expect(projects.envelope.ok).toBe(true);
          expect(encodeJson(projects.envelope.data)).toContain("RemoteProj");

          const queued = yield* second.cli(["task", "create", "--instruction", "Remote queued"]);
          expect(queued.envelope.ok).toBe(true);
          const tasks = yield* first.cli(["--machine", "second", "task", "list"]);
          expect(tasks.envelope.ok).toBe(true);
          expect(encodeJson(tasks.envelope.data)).toContain("Remote queued");

          const started = yield* second.cli([
            "run",
            "start",
            "proof",
            "--input",
            "note=remote-hold",
          ]);
          expect(started.envelope.ok).toBe(true);
          const runId = decodeRunId(started.envelope.data).runId;
          const held = yield* first.cli(["--machine", "second", "run", "hold", runId]);
          expect(held.envelope.ok).toBe(true);

          const otherDir = `${first.world.home}/other-ws`;
          yield* (yield* FileSystem.FileSystem).makeDirectory(otherDir, { recursive: true });
          const added = yield* first.cli([
            "--workspace",
            otherDir,
            "run",
            "intent",
            "defaults",
            "add-constraint",
            "stay in other-ws",
          ]);
          expect(added.envelope.ok).toBe(true);
          const shownOther = yield* first.cli([
            "--workspace",
            otherDir,
            "run",
            "intent",
            "defaults",
            "show",
          ]);
          expect(encodeJson(shownOther.envelope.data)).toContain("stay in other-ws");
          const shownCwd = yield* first.cli(["run", "intent", "defaults", "show"]);
          expect(encodeJson(shownCwd.envelope.data)).not.toContain("stay in other-ws");
        }),
      ["proof.workflow.ts", "helper.ts", "notes.md"],
    ),
  ));

test("CLI --workspace projects-root run start, --workspace run list/workflow create, and task archive blocking Run details", () =>
  hosted("collie-mcp-ux-workspace-", ({ world }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectsRootDir = `${world.home}/non-git-projects-root`;
      const otherDir = `${world.home}/other-project`;
      yield* fs.makeDirectory(projectsRootDir, { recursive: true });
      yield* fs.makeDirectory(otherDir, { recursive: true });
      yield* writeConfigValue(world.config, "projects.root", projectsRootDir).pipe(Effect.orDie);

      const startedRoot = yield* collie(world, [
        "--workspace",
        "projects-root",
        "run",
        "start",
        "proof",
        "--input",
        "note=from-projects-root",
      ]);
      expect(startedRoot.exit).toBe(0);
      expect(startedRoot.envelope.ok).toBe(true);
      const rootRunId = decodeRunId(startedRoot.envelope.data).runId;
      const shownRoot = yield* collie(world, ["run", "show", rootRunId]);
      expect(shownRoot.exit).toBe(0);
      expect(encodeJson(shownRoot.envelope.data)).toContain(projectsRootDir);

      const door = yield* connect(world.state).pipe(Effect.orDie);
      yield* door.declare({ frontDoor: "cli-tty" }).pipe(Effect.orDie);
      const [createdTask] = yield* door
        .act({
          actions: [{ kind: "create_task", instruction: "Unlanded archive check" }],
          request: "task-archive-check",
        })
        .pipe(Effect.orDie);
      expect(createdTask?.state).toBe("applied");
      const taskId = createdTask!.task!;

      const startedProject = yield* collie(world, [
        "run",
        "start",
        "proof",
        "--task",
        taskId,
        "--input",
        "note=in-project",
      ]);
      expect(startedProject.exit).toBe(0);
      expect(startedProject.envelope.ok).toBe(true);
      const projectRunId = decodeRunId(startedProject.envelope.data).runId;

      const listedRoot = yield* collie(world, ["--workspace", projectsRootDir, "run", "list"]);
      expect(listedRoot.exit).toBe(0);
      expect(listedRoot.envelope.ok).toBe(true);
      const listedRootText = encodeJson(listedRoot.envelope.data);
      expect(listedRootText).toContain(rootRunId);
      expect(listedRootText).not.toContain(projectRunId);

      const listedRootAlias = yield* collie(world, ["--workspace", "projects-root", "run", "list"]);
      expect(listedRootAlias.exit).toBe(0);
      expect(listedRootAlias.envelope.ok).toBe(true);
      const listedRootAliasText = encodeJson(listedRootAlias.envelope.data);
      expect(listedRootAliasText).toContain(rootRunId);
      expect(listedRootAliasText).not.toContain(projectRunId);

      const listedProject = yield* collie(world, ["--workspace", world.project, "run", "list"]);
      expect(listedProject.exit).toBe(0);
      expect(listedProject.envelope.ok).toBe(true);
      const listedProjectText = encodeJson(listedProject.envelope.data);
      expect(listedProjectText).toContain(projectRunId);
      expect(listedProjectText).not.toContain(rootRunId);

      const missingWorkspace = yield* collie(world, [
        "--workspace",
        `${world.home}/no-such-workspace`,
        "run",
        "list",
      ]);
      expect(missingWorkspace.exit).not.toBe(0);
      expect(missingWorkspace.envelope.ok).toBe(false);
      expect(missingWorkspace.envelope.error?.code).toBe("workspace_not_found");

      const createdWf = yield* collie(world, [
        "--workspace",
        otherDir,
        "workflow",
        "create",
        "scoped-wf",
        "--layer",
        "project",
      ]);
      expect(createdWf.exit).toBe(0);
      expect(createdWf.envelope.ok).toBe(true);
      expect(yield* fs.exists(`${otherDir}/.collie/workflows/scoped-wf.workflow.ts`)).toBe(true);
      expect(yield* fs.exists(`${world.project}/.collie/workflows/scoped-wf.workflow.ts`)).toBe(
        false,
      );

      const archived = yield* collie(world, ["task", "archive", taskId]);
      expect(archived.exit).not.toBe(0);
      expect(archived.envelope.ok).toBe(false);
      expect(archived.envelope.error?.message).toContain(projectRunId);
      expect(archived.envelope.error?.details?.["run"]).toBe(projectRunId);
      expect(archived.envelope.error?.details?.["task"]).toBe(taskId);
    }),
  ));
