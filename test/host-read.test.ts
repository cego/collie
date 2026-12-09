import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, FileSystem, Option } from "effect";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Str from "effect/String";
import { connect } from "../src/host";
import { recordLaunch } from "../src/launches";
import { isSettled, usageFor } from "../src/lifecycle";
import { MergeRequests } from "../src/merge-requests";
import { Host } from "../src/sdk";
import { isoAt } from "../src/time";
import { toolNamed } from "../src/tools";
import { fastForward, runEffect } from "./support/effect";
import { fixtures, until } from "./support/host";
import { hosted, hostedRun } from "./support/hosted";
import { Rig } from "./support/recorder";
import { recordsAt } from "./support/records";
import { watching } from "./support/watching";

test("local answers preserve native answer content, offers and Flow after mutations", () =>
  hosted(
    "collie-local-answer-",
    ({ world, env }) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state);
        const started = yield* client.start({
          project: world.project,
          id: "offered",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { note: "compare answers" },
        });
        const runId = started.runId;
        yield* until(
          () => client.run({ runId }),
          (view) => view !== null && isSettled(view),
        );
        yield* until(
          () => client.progress({ runId }),
          (progress) =>
            progress !== null &&
            !Arr.some(progress.ready.missing, (one) => one.fact === "succeeded"),
        );
        const local = yield* client.read({ tool: "collie_run", input: { run: runId } });
        const native = yield* toolNamed("collie_run")!.call(env, { run: runId });
        expect(local).toBe(native);
        expect(local).toContain("grade-it");
        expect(local).toContain("look-again");
        expect(local).toContain("### Flow");

        const children: Array<string> = [];
        for (const name of ["older", "newer"]) {
          const child = yield* client.start({
            project: world.project,
            id: "hello",
            parent: runId,
            request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
            input: { name },
          });
          children.push(child.runId);
          yield* until(
            () => client.run({ runId: child.runId }),
            (view) => view !== null && isSettled(view),
          );
        }
        const withChildren = yield* toolNamed("collie_run")!.call(env, { run: runId });
        expect(Option.getOrThrow(Str.indexOf(children[1]!)(withChildren))).toBeLessThan(
          Option.getOrThrow(Str.indexOf(children[0]!)(withChildren)),
        );
        expect(yield* client.read({ tool: "collie_run", input: { run: runId } })).toBe(
          withChildren,
        );

        // WARNING: The grandchild sits in a Task of its own, as implement does under self-improve's plan.
        const grandchild = yield* client.start({
          project: world.project,
          id: "hello",
          parent: children[0]!,
          taskLabel: "grandchild",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { name: "grandchild" },
        });
        yield* until(
          () => client.run({ runId: grandchild.runId }),
          (view) => view !== null && isSettled(view),
        );
        const withGrandchild = yield* client.read({ tool: "collie_run", input: { run: runId } });
        expect(withGrandchild).toContain(`child Run ${grandchild.runId}:`);
        expect(withGrandchild).toBe(yield* toolNamed("collie_run")!.call(env, { run: runId }));
        const metrics = yield* usageFor(env, runId);
        expect(metrics.ok && Arr.map(metrics.value.children ?? [], (one) => one.runId)).toEqual(
          expect.arrayContaining([...children, grandchild.runId]),
        );

        const waiting = yield* hostedRun(world, "control freshness");
        for (const set of [true, false]) {
          yield* client.control({
            runId: waiting.id,
            control: "hold",
            set,
            request: `hold-${set}`,
          });
          expect(yield* client.read({ tool: "collie_run", input: { run: waiting.id } })).toContain(
            `"actions":["${set ? "release" : "hold"}","stop"]`,
          );
          // WARNING: a release returns before its wake, which enters the wait step again.
          yield* until(
            () => toolNamed("collie_run")!.call(env, { run: waiting.id }),
            (answer) =>
              Arr.filter(Str.split("\n")(answer), (line) => line === "- wait").length ===
              (set ? 1 : 2),
          );
          yield* until(
            () => client.run({ runId: waiting.id }),
            (view) => view?.status.status === "suspended",
          );
          const read = yield* client.read({ tool: "collie_run", input: { run: waiting.id } });
          expect(read).toBe(yield* toolNamed("collie_run")!.call(env, { run: waiting.id }));
        }
        expect(yield* client.read({ tool: "collie_run", input: { run: "absent" } })).toContain(
          'No Run "absent"',
        );
        expect(yield* client.read({ tool: "collie_run", input: { run: 3 } })).toContain(
          "InvalidInput",
        );
      }).pipe(Effect.provide(recordsAt(world.state))),
    [
      "offered.workflow.ts",
      "graded.workflow.ts",
      "hello.workflow.ts",
      "proof.workflow.ts",
      "helper.ts",
      "notes.md",
    ],
  ));

test("collie_run answers from the latest board while the next build is held open", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig, undefined, {}, true);
      yield* fastForward(
        Effect.gen(function* () {
          yield* rig.startCore();
          const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(`${fixtures}/plain.workflow.ts`, "read", {
                note: "read while the board builds",
              });
              yield* until(
                () => host.status(runId),
                (view) => view !== null && isSettled(view),
              );
              yield* (yield* Host).mergeRequest(
                runId,
                "https://gitlab.example/bench/project/-/merge_requests/7",
              );
              const read = isoAt(yield* Clock.currentTimeMillis);
              const ci = { state: "failed", name: "lint" } as const;
              yield* (yield* MergeRequests).merge(
                new Map([
                  [
                    "gitlab.example/bench/project!7",
                    { state: "open", checks: ci, read, asked: read },
                  ],
                ]),
              );
              const fs = yield* FileSystem.FileSystem;
              const output = `${rig.root}/output.json`;
              yield* fs.writeFileString(output, "{}");
              yield* recordLaunch({
                runId,
                output,
                agent: "builder",
                operation: "build",
                role: "build",
                workflow: "plain",
                harness: "codex",
                reused: false,
              });

              const building = yield* Deferred.make<void>();
              let held = false;
              const installation = `${host.dir()}/installation`;
              yield* fs.writeFileString(installation, "test-install");
              const door = yield* host.door.pipe(
                Effect.provideService(FileSystem.FileSystem, {
                  ...fs,
                  readFileString: (path, encoding) =>
                    path === installation && held
                      ? Effect.andThen(Deferred.succeed(building, undefined), Effect.never)
                      : fs.readFileString(path, encoding),
                }),
              );
              yield* door.boardFresh();
              held = true;
              const writer = yield* host.started(`${fixtures}/proof.workflow.ts`, "writer", {
                note: "write during the build",
              });
              yield* Deferred.await(building).pipe(Effect.timeout("10 seconds"));
              yield* door.control({
                runId: writer.runId,
                control: "hold",
                set: true,
                request: "hold-writer",
              });

              const answer = yield* door
                .read({ tool: "collie_run", input: { run: runId } })
                .pipe(Effect.timeoutOption("10 seconds"));
              expect(Option.getOrNull(answer)).toContain("lint failed in CI");
              const progress = yield* door.progress({ runId }).pipe(Effect.timeout("10 seconds"));
              expect(progress).toMatchObject({
                ready: {
                  ready: false,
                  missing: expect.arrayContaining([
                    expect.objectContaining({ fact: "ci", said: "lint failed in CI" }),
                  ]),
                },
                ci,
                steps: [{ operation: "build", agent: "builder", done: true }],
              });
            }),
          );
        }),
        250,
      );
    }),
  ));
