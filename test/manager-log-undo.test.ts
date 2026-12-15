import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Action } from "../src/actions";
import { until } from "./support/host";
import { proves } from "./support/world";

import { actAs, managed, newest, proposeAs, trailOf } from "./manager-log.test-utils";

test("an undo reverses only the state the Manager left: a hold, a stop, a Schedule's pause and an unstar the human changed again since stand", () =>
  proves(
    "collie-manager-undo-since-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, project, start } = yield* managed(world, core);
        const undo = (entry: string | undefined, request: string) =>
          actAs(human, { kind: "manager_undo", project, entry: entry ?? "" }, request);
        const run = (yield* start("m-1"))?.run ?? "";

        yield* actAs(manager, { kind: "hold", run }, "m-h1");
        const held = yield* newest(human, project);
        yield* actAs(human, { kind: "release", run }, "h-r1");
        yield* actAs(human, { kind: "hold", run }, "h-h1");
        expect((yield* undo(held?.id, "u-1"))?.state).toBe("failed");
        expect((yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? []).toContain(
          "hold",
        );
        yield* actAs(human, { kind: "release", run }, "h-r2");

        yield* actAs(manager, { kind: "stop", run }, "m-st1");
        const stopped = yield* newest(human, project);
        expect(stopped?.undo?.label).toBe("Resume it");
        yield* actAs(human, { kind: "resume", run }, "h-re1");
        yield* actAs(human, { kind: "stop", run }, "h-st1");
        expect((yield* undo(stopped?.id, "u-2"))?.state).toBe("failed");

        const daily: Action = {
          kind: "schedule_add",
          name: "daily",
          cron: "0 7 * * *",
          start: { workflow: "attended", workspace: world.project, inputs: { work: "refunds" } },
        };
        expect((yield* proposeAs(human, daily, "h-a1")).ok).toBe(true);
        expect(
          (yield* proposeAs(manager, { kind: "schedule_pause", name: "daily" }, "m-p1")).ok,
        ).toBe(true);
        const paused = yield* newest(human, project);
        expect(paused?.undo?.label).toBe("Resume the Schedule");
        yield* proposeAs(human, { kind: "schedule_resume", name: "daily" }, "h-re2");
        yield* proposeAs(human, { kind: "schedule_pause", name: "daily" }, "h-p1");
        expect((yield* undo(paused?.id, "u-3"))?.state).toBe("failed");

        yield* actAs(human, { kind: "project_star", project }, "h-s1");
        yield* actAs(manager, { kind: "project_unstar", project }, "m-u1");
        const unstarred = yield* newest(human, project);
        expect(unstarred?.undo?.label).toBe("Star it again");
        yield* actAs(human, { kind: "project_star", project }, "h-s2");
        yield* actAs(human, { kind: "project_unstar", project }, "h-u2");
        expect((yield* undo(unstarred?.id, "u-4"))?.state).toBe("failed");
      }),
    ["attended.workflow.ts"],
  ));

test("a start the human asked under the same request offers no Stop, a direct start keeps its inputs, a direct resume that took up no work is logged as failed, and a finished Run's Stop is refused before it closes anything", () =>
  proves(
    "collie-manager-log-direct-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client, human, manager, project, task, start } = yield* managed(world, core);
        const same = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "same:0",
          input: { work: "refunds" },
          task,
        })).runId;
        expect((yield* start("same"))?.run).toBe(same);
        const joined = yield* newest(human, project);
        expect(joined?.run).toBe(same);
        expect(joined?.undo).toBeUndefined();

        const dir = `${world.home}/steps`;
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
        yield* fs.writeFileString(`${dir}/open`, "").pipe(Effect.orDie);
        const direct = yield* manager.start({
          project: world.project,
          id: "held-step",
          request: "m-d1",
          input: { dir },
          task,
        });
        const started = yield* newest(human, project);
        expect(started?.act).toMatchObject({
          kind: "start",
          workflow: "held-step",
          inputs: { dir },
        });
        yield* until(
          () => client.run({ runId: direct.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const resumed = yield* manager.resume({ runId: direct.runId, request: "m-r1" });
        expect(resumed.applied).toBe(false);
        expect(yield* newest(human, project)).toMatchObject({
          receipt: { request: "m-r1", state: "failed", note: resumed.detail },
        });

        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: started?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("failed");
        expect(
          Arr.filter(yield* trailOf(world.state, direct.runId), (line) =>
            Str.startsWith("stop")(line.operation),
          ),
        ).toEqual([]);
      }),
    ["attended.workflow.ts", "held-step.workflow.ts"],
  ));

test("a request the human already used is refused when the Manager asks it again, so the human's hold is never the Manager's to lift", () =>
  proves(
    "collie-manager-reused-human-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        expect((yield* actAs(human, { kind: "hold", run }, "h-h"))?.state).toBe("applied");
        expect((yield* actAs(manager, { kind: "hold", run }, "h-h"))?.state).not.toBe("applied");
        const logged = yield* newest(human, project);
        expect(logged?.undo).toBeUndefined();
        expect((yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? []).toContain(
          "hold",
        );
      }),
    ["attended.workflow.ts"],
  ));

test("a hold the human asks again on a Run the Manager held changes nothing, so the Manager's hold can still be lifted", () =>
  proves(
    "collie-manager-undo-redundant-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        yield* actAs(manager, { kind: "hold", run }, "m-h1");
        const held = yield* newest(human, project);
        yield* actAs(human, { kind: "hold", run }, "h-h1");
        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: held?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("applied");
        expect(
          (yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? [],
        ).not.toContain("hold");
      }),
    ["attended.workflow.ts"],
  ));
