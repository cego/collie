import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Effect } from "effect";
import { Registry } from "../src/engine";
import { Host } from "../src/sdk";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { PREVIOUS_MR, SHARED, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

test.each(["retargeted", "unreadable"] as const)(
  "replaying a child invocation keeps its admitted target when its parent's MR is %s",
  (change) =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const host = watching(rig, undefined, {}, false, "20 millis");
          yield* rig.startCore();
          yield* repo(rig);
          const mr = {
            project: PROJECT.gitlab,
            iid: "10",
            state: "open",
            head: "abc123",
            targetBranch: SHARED,
          } as const;
          const forge = yield* host.gitlab({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab],
            login: "tester",
            mrs: [mr],
          });
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* registry.load(`${ROOT}test/fixtures/workflows/targets.workflow.ts`);
              const door = yield* host.door;
              const { runId } = yield* door.start({
                id: "targets",
                project: rig.projectDir,
                request: "start",
                input: { note: "replay" },
              });
              const answer = (decision: string) =>
                until(
                  () => registry.view(runId),
                  (view) => Arr.some(view?.waiting ?? [], (one) => one.name === decision),
                  120,
                ).pipe(
                  Effect.andThen(door.answer({ runId, decision, value: "yes", request: decision })),
                );
              yield* registry.mergeRequest(runId, PREVIOUS_MR);
              yield* answer("start-child");
              yield* until(
                () => registry.view(runId),
                (view) => Arr.some(view?.waiting ?? [], (one) => one.name === "replay-child"),
                120,
              );
              const childId = `${runId}.child`;
              expect((yield* registry.view(childId))?.input.onto).toBe(SHARED);
              const model = yield* forge.model();
              yield* forge.set({
                ...model,
                mrs: change === "retargeted" ? [{ ...mr, targetBranch: "master" }] : [],
              });
              yield* answer("replay-child");
              const finished = yield* until(
                () => registry.status(runId),
                (one) => one.status === "complete" || one.status === "failed",
                120,
              );
              expect(finished).toEqual({ status: "complete", value: "targets:child" });
              expect((yield* registry.view(childId))?.input.onto).toBe(SHARED);
            }),
          );
        }),
        100,
      ),
    ),
);

test("a child that names another target is held to that branch's checks, not its parent's", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        yield* rig.startCore();
        yield* repo(rig, false, true);
        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [],
        });
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}test/fixtures/workflows/targets.workflow.ts`);
            const { runId } = yield* (yield* host.door).start({
              id: "targets",
              project: rig.projectDir,
              request: "start",
              input: { note: "override" },
            });
            const finished = yield* until(
              () => registry.status(runId),
              (one) => one.status === "complete" || one.status === "failed",
              120,
            );
            expect(finished).toEqual({ status: "complete", value: "targets:child" });
            const host_ = yield* Host;
            expect(Arr.map(yield* host_.approved(runId), (one) => one.name)).toEqual(["unit"]);
            expect(Arr.map(yield* host_.approved(`${runId}.child`), (one) => one.name)).toEqual([
              "unit",
              "shared",
            ]);
          }),
        );
      }),
      100,
    ),
  ));
