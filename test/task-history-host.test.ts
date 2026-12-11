import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Stream } from "effect";
import { recordIn } from "../src/board-model";
import { evidenceDir, Registry, runDir } from "../src/engine";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { fixtures, until } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const plant = (dir: string, name: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${dir}/${name}`, text);
  });

test("a Task with no merge request keeps its Run's diff, plan, review, Flow, log and evidence after its checkout is cleaned up", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig, undefined, {}, true);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          yield* (yield* Registry).load(`${fixtures}/drafts.workflow.ts`);
          const fs = yield* FileSystem.FileSystem;
          const git = (cwd: string, ...more: ReadonlyArray<string>) =>
            exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...more], { cwd });
          yield* git(rig.projectDir, "init", "-q", "-b", "master");
          yield* fs.writeFileString(`${rig.projectDir}/README.md`, "app\n");
          yield* git(rig.projectDir, "add", ".");
          yield* git(rig.projectDir, "commit", "-q", "-m", "init");
          yield* git(rig.projectDir, "update-ref", "refs/remotes/origin/master", "HEAD");
          yield* git(rig.projectDir, "remote", "add", "origin", ".");

          const door = yield* host.door;
          const [made] = yield* door.act({
            actions: [{ kind: "create_task" as const, instruction: "Trace payment timeouts" }],
            request: "create-1",
          });
          const task = made?.task ?? "";
          const branch = "trace-payment-timeouts";
          const { runId } = yield* door.start({
            project: rig.projectDir,
            id: "drafts",
            request: "start-1",
            input: { work: "Trace payment timeouts" },
            options: { branch },
            task,
          });
          const waiting = yield* until(
            () => host.status(runId),
            (view) => view?.status.status === "suspended" && view.waiting.length > 0,
          );
          const checkout = waiting?.worktree?.path ?? "";
          expect(waiting?.worktree?.created_by_collie).toBe(true);
          yield* fs.writeFileString(`${checkout}/timeouts.md`, "# Where payments time out\n");
          yield* git(checkout, "add", ".");
          yield* git(checkout, "commit", "-q", "-m", "trace");
          const dir = runDir(host.dir(), runId);
          yield* plant(`${dir}/plan`, "SPEC.md", "# Trace payment timeouts\n");
          yield* plant(dir, "review.md", "# Plan review\nThe plan names every timeout.\n");
          yield* plant(evidenceDir(host.dir(), runId), "trace.md", "# Timeout trace\n");
          yield* door.artefacts({ runId, refresh: true });
          yield* fs.writeFileString(`${dir}/log.txt`, "traced the gateway\n", { flag: "a" });
          yield* door.answer({ runId, decision: "done", value: "yes", request: "answer-1" });
          yield* until(
            () => host.status(runId),
            (view) => view?.status.status === "complete",
          );
          const detailOf = door
            .runDetail({ runId, tail: true, pages: 1, refreshMr: false })
            .pipe(Stream.map(recordIn), Stream.runHead, Effect.map(Option.getOrNull));
          expect((yield* detailOf)?.diff?.live).toBe(false);

          yield* git(rig.projectDir, "worktree", "remove", "--force", checkout);
          yield* git(rig.projectDir, "branch", "-D", branch);
          expect(yield* fs.exists(checkout)).toBe(false);

          const runs = yield* door.taskRuns({ task });
          const one = runs?.runs[0];
          expect(one?.run).toBe(runId);
          expect(one?.unavailable).toBeNull();
          expect(Arr.map(one?.evidence ?? [], (item) => item.ref)).toEqual(
            expect.arrayContaining(["evidence:trace.md", "plan:SPEC.md"]),
          );

          const detail = yield* detailOf;
          expect(detail?.flow).toBeDefined();
          expect(detail?.mr ?? null).toBeNull();
          expect(Arr.map(detail?.diff?.files ?? [], (file) => file.path)).toEqual(["timeouts.md"]);
          expect(detail?.plan?.spec).toMatchObject({ _tag: "Text" });
          expect(detail?.review).toMatchObject({ _tag: "Text" });
          expect(detail?.tail?._tag === "Text" && detail.tail.text).toContain("traced the gateway");
          expect(Arr.map(detail?.evidence ?? [], (item) => item.name)).toContain("trace.md");
          const patch = yield* door.runFile({ runId, ref: "diff:timeouts.md" });
          expect(patch.content).toContain("+# Where payments time out");
        }).pipe(Effect.scoped),
      );
    }),
  ));
