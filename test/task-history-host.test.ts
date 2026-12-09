import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Stream } from "effect";
import { recordIn } from "../src/board-model";
import { evidenceDir, runDir } from "../src/engine";
import { connect, frontDoor, socketOf } from "../src/host";
import { exec } from "./support/command";
import { until } from "./support/host";
import { collie, proves } from "./support/world";

const plant = (dir: string, name: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${dir}/${name}`, text);
  });

test("a Task with no merge request keeps its Run's diff, plan, review, Flow, log and evidence after its checkout is cleaned up", () =>
  proves(
    "collie-task-history-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const git = (cwd: string, ...more: ReadonlyArray<string>) =>
          exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...more], { cwd });
        yield* git(world.project, "symbolic-ref", "HEAD", "refs/heads/master");
        yield* fs.writeFileString(`${world.project}/README.md`, "app\n");
        yield* git(world.project, "add", ".");
        yield* git(world.project, "commit", "-q", "-m", "init");
        yield* git(world.project, "update-ref", "refs/remotes/origin/master", "HEAD");
        yield* git(
          world.project,
          "remote",
          "add",
          "origin",
          "git@gitlab.example.com:group/app.git",
        );

        yield* collie(world, ["board"], { GITLAB_USER_LOGIN: "mk", GIT_SSH_COMMAND: "false" });
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Trace payment timeouts" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const { runId } = yield* door.start({
          project: world.project,
          id: "drafts",
          request: "start-1",
          input: { work: "Trace payment timeouts" },
          task,
        });
        const client = yield* connect(world.state);
        const waiting = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "suspended" && view.waiting.length > 0,
        );
        const checkout = waiting?.worktree?.path ?? "";
        expect(waiting?.worktree?.created_by_collie).toBe(true);
        yield* fs.writeFileString(`${checkout}/timeouts.md`, "# Where payments time out\n");
        yield* git(checkout, "add", ".");
        yield* git(checkout, "commit", "-q", "-m", "trace");
        const dir = runDir(world.state, runId);
        yield* plant(`${dir}/plan`, "SPEC.md", "# Trace payment timeouts\n");
        yield* plant(dir, "review.md", "# Plan review\nThe plan names every timeout.\n");
        yield* plant(evidenceDir(world.state, runId), "trace.md", "# Timeout trace\n");
        yield* door.artefacts({ runId, refresh: true });
        yield* fs.writeFileString(`${dir}/log.txt`, "traced the gateway\n", { flag: "a" });
        expect((yield* collie(world, ["run", "answer", runId, "yes"])).envelope.ok).toBe(true);
        yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete",
        );
        yield* until(
          () => fs.exists(`${dir}/diff.json`).pipe(Effect.orElseSucceed(() => false)),
          (kept) => kept,
        );

        const branch = Str.trim((yield* git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).stdout);
        yield* git(world.project, "worktree", "remove", "--force", checkout);
        yield* git(world.project, "branch", "-D", branch);
        expect(yield* fs.exists(checkout)).toBe(false);

        const runs = yield* door.taskRuns({ task });
        const one = runs?.runs[0];
        expect(one?.run).toBe(runId);
        expect(one?.unavailable).toBeNull();
        expect(Arr.map(one?.evidence ?? [], (item) => item.ref)).toEqual(
          expect.arrayContaining(["evidence:trace.md", "plan:SPEC.md"]),
        );

        const detail = Option.getOrNull(
          yield* door
            .runDetail({ runId, tail: true, pages: 1, refreshMr: false })
            .pipe(Stream.map(recordIn), Stream.runHead, Effect.timeout("30 seconds")),
        );
        expect(detail?.flow).toBeDefined();
        expect(detail?.mr ?? null).toBeNull();
        expect(Arr.map(detail?.diff?.files ?? [], (file) => file.path)).toEqual(["timeouts.md"]);
        expect(detail?.plan?.spec).toMatchObject({ _tag: "Text" });
        expect(detail?.review).toMatchObject({ _tag: "Text" });
        expect(detail?.tail?._tag === "Text" && detail.tail.text).toContain("traced the gateway");
        expect(Arr.map(detail?.evidence ?? [], (item) => item.name)).toContain("trace.md");
        const patch = yield* door.runFile({ runId, ref: "diff:timeouts.md" });
        expect(patch.content).toContain("+# Where payments time out");
      }).pipe(Effect.orDie),
    ["drafts.workflow.ts"],
  ));
