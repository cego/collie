import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { projectViews } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { writeProject } from "../src/project";
import { recordsAt } from "../src/records";
import { exec } from "./support/command";
import { stopHost, until } from "./support/host";
import { collie, proves, save } from "./support/world";
import { runEffect } from "./support/effect";
import { listening, listenerPort, twoMachines } from "./support/peers";
import type { World } from "./support/world";

type Door = Effect.Success<ReturnType<typeof frontDoor>>;

const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));

const boardOf = (door: Door) =>
  door
    .boardFresh()
    .pipe(
      Effect.flatMap((first) =>
        first._tag === "Snapshot"
          ? Effect.succeed({ tasks: first.tasks, projects: first.projects ?? [] })
          : Effect.die(new Error("the host sent no board")),
      ),
    );

const made = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.flatMap(([one]) =>
      one?.state === "applied"
        ? Effect.succeed(one)
        : Effect.die(new Error(`${request} was not applied: ${one?.note ?? "no answer"}`)),
    ),
    Effect.orDie,
  );

const projectOf = (door: Door, name: string, repository?: string) =>
  Effect.map(
    made(
      door,
      repository === undefined
        ? { kind: "project_create", name }
        : { kind: "project_create", name, repository },
      `project-${name}`,
    ),
    (one) => one.project ?? "",
  );

const cardOf = (door: Door, id: string) =>
  Effect.map(boardOf(door), (board) =>
    Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === id)),
  );

const taskForRun = (door: Door, runId: string) =>
  Effect.map(boardOf(door), (board) =>
    Option.getOrNull(
      Arr.findFirst(board.tasks, (one) => one.run === runId || one.runs.includes(runId)),
    ),
  );

const installationOf = (door: Door, projectId: string) =>
  Effect.map(boardOf(door), (board) =>
    Option.getOrThrow(
      Option.map(
        Arr.findFirst(board.projects, (one) => one.id === projectId),
        (one) => one.installation,
      ),
    ),
  );

const initCheckout = (dir: string, origin?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* exec(["git", "init", "-q"], { cwd: dir });
    yield* exec(
      [
        "git",
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "init",
      ],
      { cwd: dir },
    );
    if (origin !== undefined) {
      yield* exec(["git", "remote", "add", "origin", origin], { cwd: dir });
    }
  });

test("create_task and start file Tasks on Machine B into Machine A's Project and refuse an archived peer Project", () =>
  runEffect(
    twoMachines(
      "collie-project-peer-place-",
      (machineB, machineA) =>
        Effect.gen(function* () {
          yield* save(`${machineB.world.home}/.collie/workflows`, ["hello.workflow.ts"]);
          yield* machineB.lists([machineA]);
          expect((yield* machineB.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const doorB = yield* frontDoor(socketOf(machineB.world.state));
          const doorA = yield* frontDoor(socketOf(machineA.world.state));

          const projectA = yield* projectOf(doorA, "Payments");
          const instA = yield* installationOf(doorA, projectA);
          const refA = { installation: instA, id: projectA };

          const [created] = yield* doorB.act({
            actions: [
              {
                kind: "create_task" as const,
                instruction: "Reconcile payout ledger",
                project: refA,
              },
            ],
            request: "create-peer-1",
          });
          expect(created?.state).toBe("applied");
          const taskId = created?.task ?? "";
          expect(taskId).not.toBe("");
          expect((yield* cardOf(doorB, taskId))?.projectId).toEqual(refA);

          const boardA = yield* boardOf(doorA);
          const boardB = yield* boardOf(doorB);
          const counted = projectViews({
            installation: instA,
            projects: Arr.map(boardA.projects, (one) => ({
              id: one.id,
              name: one.name,
              starred: one.starred,
              archived: one.archived,
            })),
            views: [...boardA.tasks, ...boardB.tasks],
          });
          expect(
            Option.getOrUndefined(Arr.findFirst(counted, (one) => one.id === projectA))?.tasks,
          ).toBe(1);

          const [started] = yield* doorB.act({
            actions: [
              {
                kind: "start" as const,
                workflow: "hello",
                workspace: "projects-root",
                inputs: { name: "from-b" },
                project: refA,
              },
            ],
            request: "start-peer-1",
          });
          expect(started?.state).toBe("applied");
          const startedRun = started?.run ?? "";
          expect(startedRun).not.toBe("");
          const startedCard = yield* taskForRun(doorB, startedRun);
          expect(startedCard?.projectId).toEqual(refA);

          const [archivedProject] = yield* doorA.act({
            actions: [{ kind: "project_archive" as const, project: projectA }],
            request: "archive-project-a",
          });
          expect(archivedProject?.state).toBe("applied");
          const [archivedCreate] = yield* doorB.act({
            actions: [
              {
                kind: "create_task" as const,
                instruction: "Should not land in archived Project",
                project: refA,
              },
            ],
            request: "create-peer-archived",
          });
          expect(archivedCreate?.state).toBe("failed");
          expect(archivedCreate?.task).toBeUndefined();

          const [archivedStart] = yield* doorB.act({
            actions: [
              {
                kind: "start" as const,
                workflow: "hello",
                workspace: "projects-root",
                inputs: { name: "archived-start" },
                project: refA,
              },
            ],
            request: "start-peer-archived",
          });
          expect(archivedStart?.state).toBe("failed");
          expect(archivedStart?.run).toBeUndefined();
          expect((yield* boardOf(doorB)).tasks.length).toBe(2);
        }),
      [],
    ),
  ));

test("unreachable peer Project refusal leaves create_task and start unsettled so retrying the same request id files the Task", () =>
  runEffect(
    twoMachines(
      "collie-project-peer-retry-",
      (machineB, machineA) =>
        Effect.gen(function* () {
          yield* save(`${machineB.world.home}/.collie/workflows`, ["hello.workflow.ts"]);
          yield* machineB.lists([machineA]);
          expect((yield* machineB.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const doorB = yield* frontDoor(socketOf(machineB.world.state));
          const doorA = yield* frontDoor(socketOf(machineA.world.state));

          const projectA = yield* projectOf(doorA, "Payments");
          const instA = yield* installationOf(doorA, projectA);
          const refA = { installation: instA, id: projectA };

          const port = yield* listenerPort(machineB, machineA);
          yield* stopHost(machineA.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );

          const retryCreate = {
            actions: [
              {
                kind: "create_task" as const,
                instruction: "Retry create while peer is down",
                project: refA,
              },
            ],
            request: "create-peer-retry",
          };
          const [downCreate] = yield* doorB.act(retryCreate);
          expect(downCreate?.state).toBe("failed");
          expect(downCreate?.note).toStartWith("pending:");
          expect(downCreate?.task).toBeUndefined();

          const retryStart = {
            actions: [
              {
                kind: "start" as const,
                workflow: "hello",
                workspace: "projects-root",
                inputs: { name: "retry-start" },
                project: refA,
              },
            ],
            request: "start-peer-retry",
          };
          const [downStart] = yield* doorB.act(retryStart);
          expect(downStart?.state).toBe("failed");
          expect(downStart?.note).toStartWith("pending:");
          expect(downStart?.run).toBeUndefined();
          expect((yield* boardOf(doorB)).tasks.length).toBe(0);

          yield* machineA.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );

          const [retriedCreate] = yield* doorB.act(retryCreate);
          expect(retriedCreate?.state).toBe("applied");
          expect((yield* cardOf(doorB, retriedCreate?.task ?? ""))?.projectId).toEqual(refA);

          const [retriedStart] = yield* doorB.act(retryStart);
          expect(retriedStart?.state).toBe("applied");
          expect((yield* taskForRun(doorB, retriedStart?.run ?? ""))?.projectId).toEqual(refA);
        }),
      [],
    ),
  ));

test("create_task reuses open Task by qualified ref and opens a new one when the same project id lives on another installation", () =>
  runEffect(
    twoMachines(
      "collie-create-task-reuse-",
      (machineB, machineA) =>
        Effect.gen(function* () {
          yield* machineB.lists([machineA]);
          expect((yield* machineB.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const doorA = yield* frontDoor(socketOf(machineA.world.state));
          const projectA = yield* projectOf(doorA, "SharedId");
          const instA = yield* installationOf(doorA, projectA);

          yield* stopHost(machineB.world.state);
          yield* writeProject({
            id: projectA,
            name: "SharedId Local",
            created_at: "2026-01-01T00:00:00.000Z",
          }).pipe(Effect.provide(recordsAt(machineB.world.state)));

          const doorB = yield* hostOf(machineB.world);
          const instB = yield* installationOf(doorB, projectA);
          expect(instB).not.toBe(instA);

          const refA = { installation: instA, id: projectA };
          const refB = { installation: instB, id: projectA };
          const instruction = "Audit settlement batch";

          const [first] = yield* doorB.act({
            actions: [{ kind: "create_task" as const, instruction, project: refA }],
            request: "reuse-1",
          });
          expect(first?.state).toBe("applied");

          const [reused] = yield* doorB.act({
            actions: [{ kind: "create_task" as const, instruction, project: refA }],
            request: "reuse-2",
          });
          expect(reused?.state).toBe("applied");
          expect(reused?.task).toBe(first?.task);

          const [other] = yield* doorB.act({
            actions: [{ kind: "create_task" as const, instruction, project: refB }],
            request: "reuse-3",
          });
          expect(other?.state).toBe("applied");
          expect(other?.task).not.toBe(first?.task);
          expect((yield* cardOf(doorB, other?.task ?? ""))?.projectId).toEqual(refB);
        }),
      [],
    ),
  ));

test("create_task with workspace queues the Task with that workspace checkout, and fit enforces repository matching on create_task and start", () =>
  proves(
    "collie-fit-and-workspace-",
    (world) =>
      Effect.gen(function* () {
        yield* save(`${world.home}/.collie/workflows`, ["hello.workflow.ts"]);
        const alphaDir = `${world.home}/alpha`;
        const betaDir = `${world.home}/beta`;
        yield* initCheckout(alphaDir, "https://github.com/cego/alpha.git");
        yield* initCheckout(betaDir, "https://github.com/cego/beta.git");
        yield* save(`${alphaDir}/.collie/workflows`, ["hello.workflow.ts"]);
        yield* save(`${betaDir}/.collie/workflows`, ["hello.workflow.ts"]);

        const door = yield* hostOf(world);
        const repoFree = yield* projectOf(door, "General Initiative");
        const alphaProject = yield* projectOf(door, "Alpha", "https://github.com/cego/alpha.git");

        const [queuedWs] = yield* door.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Queue in alpha",
              workspace: alphaDir,
            },
          ],
          request: "ws-1",
        });
        expect(queuedWs?.state).toBe("applied");
        const listed = yield* collie(world, ["task", "list"]);
        const tasks = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tasks: Schema.Array(Schema.Struct({ id: Schema.String, cwd: Schema.String })),
          }),
        )(listed.envelope.data).pipe(Effect.orDie)).tasks;
        expect(
          Option.getOrThrow(Arr.findFirst(tasks, (one) => one.id === queuedWs?.task)).cwd,
        ).toBe(alphaDir);

        const [fitNoRepo] = yield* door.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Fits project without repository",
              workspace: betaDir,
              project: repoFree,
              fit: true,
            },
          ],
          request: "fit-no-repo",
        });
        expect(fitNoRepo?.state).toBe("applied");
        expect((yield* cardOf(door, fitNoRepo?.task ?? ""))?.projectId?.id).toBe(repoFree);

        const [fitAtRoot] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "hello",
              workspace: "projects-root",
              inputs: { name: "at-root" },
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-root",
        });
        expect(fitAtRoot?.state).toBe("applied");
        expect((yield* taskForRun(door, fitAtRoot?.run ?? ""))?.projectId?.id).toBe(alphaProject);

        const [fitNoWorkspace] = yield* door.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Fits create_task without workspace",
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-no-ws",
        });
        expect(fitNoWorkspace?.state).toBe("applied");
        expect((yield* cardOf(door, fitNoWorkspace?.task ?? ""))?.projectId?.id).toBe(alphaProject);

        const [fitMatchCreate] = yield* door.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Fits matching repo",
              workspace: alphaDir,
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-match-create",
        });
        expect(fitMatchCreate?.state).toBe("applied");
        expect((yield* cardOf(door, fitMatchCreate?.task ?? ""))?.projectId?.id).toBe(alphaProject);

        const [fitMatchStart] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "hello",
              workspace: alphaDir,
              inputs: { name: "match-start" },
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-match-start",
        });
        expect(fitMatchStart?.state).toBe("applied");
        expect((yield* taskForRun(door, fitMatchStart?.run ?? ""))?.projectId?.id).toBe(
          alphaProject,
        );

        const countBefore = (yield* boardOf(door)).tasks.length;

        const [mismatchCreate] = yield* door.act({
          actions: [
            {
              kind: "create_task" as const,
              instruction: "Wrong repo create",
              workspace: betaDir,
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-mismatch-create",
        });
        expect(mismatchCreate?.state).toBe("failed");
        expect(mismatchCreate?.task).toBeUndefined();
        expect(mismatchCreate?.mismatch).toEqual({
          target: "github.com/cego/beta",
          project: "github.com/cego/alpha",
        });

        const [mismatchStart] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "hello",
              workspace: betaDir,
              inputs: { name: "wrong-repo-start" },
              project: alphaProject,
              fit: true,
            },
          ],
          request: "fit-mismatch-start",
        });
        expect(mismatchStart?.state).toBe("failed");
        expect(mismatchStart?.run).toBeUndefined();
        expect(mismatchStart?.mismatch).toEqual({
          target: "github.com/cego/beta",
          project: "github.com/cego/alpha",
        });

        expect((yield* boardOf(door)).tasks.length).toBe(countBefore);
      }),
    [],
  ));

test("start refuses task+project together, and joining an existing Task keeps its Project and says so", () =>
  proves(
    "collie-start-task-project-",
    (world) =>
      Effect.gen(function* () {
        yield* save(`${world.home}/.collie/workflows`, ["targeted.workflow.ts"]);
        const door = yield* hostOf(world);
        const firstProject = yield* projectOf(door, "First");
        const secondProject = yield* projectOf(door, "Second");

        const [queued] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Existing queued task" }],
          request: "seed-task",
        });
        const existingTask = queued?.task ?? "";

        const [bothRefused] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "targeted",
              workspace: "projects-root",
              task: existingTask,
              project: firstProject,
              inputs: { target: "https://gitlab.example.com/acme/app/-/merge_requests/10" },
            },
          ],
          request: "start-both",
        });
        expect(bothRefused?.state).toBe("failed");
        expect(bothRefused?.run).toBeUndefined();

        const mrUrl = "https://gitlab.example.com/acme/app/-/merge_requests/17";
        const [opened] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "targeted",
              workspace: "projects-root",
              project: firstProject,
              inputs: { target: mrUrl },
            },
          ],
          request: "start-open-mr",
        });
        expect(opened?.state).toBe("applied");
        const originalCard = yield* taskForRun(door, opened?.run ?? "");
        expect(originalCard?.projectId?.id).toBe(firstProject);

        const [joined] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "targeted",
              workspace: "projects-root",
              project: secondProject,
              inputs: { target: mrUrl },
            },
          ],
          request: "start-join-mr",
        });
        expect(joined?.state).toBe("applied");
        expect(joined?.joinedTask).toBe(true);
        expect(joined?.note).toContain("kept its Project");
        const joinedCard = yield* taskForRun(door, joined?.run ?? "");
        expect(joinedCard?.id).toBe(originalCard?.id);
        expect(joinedCard?.projectId?.id).toBe(firstProject);
      }),
    [],
  ));

test("CLI collie task create and collie run start file Tasks into a peer Project with --project and --workspace", () =>
  runEffect(
    twoMachines(
      "collie-cli-peer-project-",
      (machineB, machineA) =>
        Effect.gen(function* () {
          yield* save(`${machineB.world.home}/.collie/workflows`, ["hello.workflow.ts"]);
          const checkout = `${machineB.world.home}/svc`;
          yield* initCheckout(checkout, "https://github.com/cego/svc.git");
          yield* save(`${checkout}/.collie/workflows`, ["hello.workflow.ts"]);

          yield* machineB.lists([machineA]);
          expect((yield* machineB.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const doorB = yield* frontDoor(socketOf(machineB.world.state));
          const doorA = yield* frontDoor(socketOf(machineA.world.state));

          const projectA = yield* projectOf(doorA, "Service", "https://github.com/cego/svc.git");
          const instA = yield* installationOf(doorA, projectA);
          const qualified = `${instA}:${projectA}`;

          const created = yield* collie(machineB.world, [
            "task",
            "create",
            "--instruction",
            "CLI queued task",
            "--project",
            qualified,
            "--workspace",
            checkout,
            "--fit",
          ]);
          expect(created.envelope.ok).toBe(true);
          const createdId = (yield* Schema.decodeUnknownEffect(
            Schema.Struct({ task: Schema.String }),
          )(created.envelope.data).pipe(Effect.orDie)).task;
          expect((yield* cardOf(doorB, createdId))?.projectId).toEqual({
            installation: instA,
            id: projectA,
          });

          const started = yield* collie(machineB.world, [
            "--workspace",
            checkout,
            "run",
            "start",
            "hello",
            "--project",
            qualified,
            "--fit",
            "--input",
            "name=cli-start",
          ]);
          expect(started.envelope.ok).toBe(true);
          const runId = (yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
            started.envelope.data,
          ).pipe(Effect.orDie)).runId;
          expect((yield* taskForRun(doorB, runId))?.projectId).toEqual({
            installation: instA,
            id: projectA,
          });
        }),
      [],
    ),
  ));

test("CLI collie task create --workspace --fit sets the Task checkout and refuses a repository mismatch", () =>
  proves(
    "collie-cli-workspace-fit-",
    (world) =>
      Effect.gen(function* () {
        const svcDir = `${world.home}/svc`;
        const otherDir = `${world.home}/other`;
        yield* initCheckout(svcDir, "https://github.com/cego/svc.git");
        yield* initCheckout(otherDir, "https://github.com/cego/other.git");

        const door = yield* hostOf(world);
        const svcProject = yield* projectOf(door, "Service", "https://github.com/cego/svc.git");

        const created = yield* collie(world, [
          "task",
          "create",
          "--instruction",
          "CLI matching checkout task",
          "--project",
          svcProject,
          "--workspace",
          svcDir,
          "--fit",
        ]);
        expect(created.envelope.ok).toBe(true);
        const createdId = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ task: Schema.String }),
        )(created.envelope.data).pipe(Effect.orDie)).task;
        const listed = yield* collie(world, ["task", "list"]);
        const listedTasks = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tasks: Schema.Array(Schema.Struct({ id: Schema.String, cwd: Schema.String })),
          }),
        )(listed.envelope.data).pipe(Effect.orDie)).tasks;
        expect(
          Option.getOrThrow(Arr.findFirst(listedTasks, (one) => one.id === createdId)).cwd,
        ).toBe(svcDir);

        const countBefore = (yield* boardOf(door)).tasks.length;
        const mismatched = yield* collie(world, [
          "task",
          "create",
          "--instruction",
          "CLI mismatching repo task",
          "--project",
          svcProject,
          "--workspace",
          otherDir,
          "--fit",
        ]);
        expect(mismatched.envelope.ok).toBe(false);
        expect(mismatched.envelope.error?.details?.mismatch).toEqual({
          target: "github.com/cego/other",
          project: "github.com/cego/svc",
        });
        expect((yield* boardOf(door)).tasks.length).toBe(countBefore);
      }),
    [],
  ));

test("CLI collie task create leaves an unreachable-peer refusal unsettled so retrying the same --request-id files the Task", () =>
  runEffect(
    twoMachines(
      "collie-cli-peer-retry-",
      (machineB, machineA) =>
        Effect.gen(function* () {
          yield* machineB.lists([machineA]);
          expect((yield* machineB.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const doorB = yield* frontDoor(socketOf(machineB.world.state));
          const doorA = yield* frontDoor(socketOf(machineA.world.state));

          const projectA = yield* projectOf(doorA, "Payments");
          const instA = yield* installationOf(doorA, projectA);
          const qualified = `${instA}:${projectA}`;

          const port = yield* listenerPort(machineB, machineA);
          yield* stopHost(machineA.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );

          const args = [
            "task",
            "create",
            "--instruction",
            "CLI retry while peer down",
            "--project",
            qualified,
            "--request-id",
            "cli-peer-retry-1",
          ];
          const down = yield* collie(machineB.world, args);
          expect(down.envelope.ok).toBe(false);
          expect(down.envelope.error?.code).toBe("pending");
          expect((yield* boardOf(doorB)).tasks.length).toBe(0);

          yield* machineA.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );

          const retried = yield* collie(machineB.world, args);
          expect(retried.envelope.ok).toBe(true);
          const retriedId = (yield* Schema.decodeUnknownEffect(
            Schema.Struct({ task: Schema.String }),
          )(retried.envelope.data).pipe(Effect.orDie)).task;
          expect((yield* cardOf(doorB, retriedId))?.projectId).toEqual({
            installation: instA,
            id: projectA,
          });
        }),
      [],
    ),
  ));

test("workspaceRepository resolves a checkout to its repository and returns null for projects-root or a non-repo", () =>
  proves(
    "collie-workspace-repository-",
    (world) =>
      Effect.gen(function* () {
        const apiDir = `${world.home}/api`;
        const plainDir = `${world.home}/plain`;
        yield* initCheckout(apiDir, "https://github.com/cego/api.git");
        yield* FileSystem.FileSystem.use((fs) => fs.makeDirectory(plainDir, { recursive: true }));

        const door = yield* hostOf(world);
        expect(yield* door.workspaceRepository({ workspace: apiDir })).toBe("github.com/cego/api");
        expect(yield* door.workspaceRepository({ workspace: "projects-root" })).toBeNull();
        expect(yield* door.workspaceRepository({ workspace: plainDir })).toBeNull();
      }),
    [],
  ));
