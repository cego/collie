import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { until } from "./support/host";
import { proves } from "./support/world";
import { projectsDrawn } from "./manager.test-utils";

import { actAs, logOf, managed, trailOf } from "./manager-log.test-utils";

test("a request asked again is answered from its entry without acting again, and one reused for another act is refused before it acts", () =>
  proves(
    "collie-manager-log-reuse-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        const first = yield* actAs(manager, { kind: "project_star", project }, "m-s");
        expect(first?.state).toBe("applied");
        yield* actAs(human, { kind: "project_unstar", project }, "h-u1");
        yield* drawn((one) => one?.starred === false, project);
        const again = yield* actAs(manager, { kind: "project_star", project }, "m-s");
        expect(again).toMatchObject({ state: "applied", note: first?.note });
        const reused = yield* actAs(manager, { kind: "project_unstar", project }, "m-s");
        expect(reused?.state).toBe("skipped");
        expect(reused?.note).toContain("m-s:0");
        const books =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        yield* drawn((one) => one !== undefined, books);
        expect((yield* drawn(() => true, project))?.starred).toBe(false);
        expect((yield* logOf(human, project)).count).toBe(1);
      }),
    ["attended.workflow.ts"],
  ));

test("a Manager's why is the reason on the Run's audit for an answer, and for a hold that gives a reason of its own", () =>
  proves(
    "collie-manager-why-audit-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, task } = yield* managed(world, core);
        const why = "The refunds API is unstable.";
        const asked = (yield* human.start({
          project: world.project,
          id: "asks",
          request: "s-asks",
          input: { goal: "refunds" },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: asked }).pipe(Effect.orDie),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        yield* actAs(manager, { kind: "hold", run: asked, reason: "hold for build" }, "m-h", {
          why,
        });
        yield* actAs(
          manager,
          { kind: "answer", run: asked, choiceId: "q1", answer: "yes" },
          "m-a",
          {
            why,
          },
        );
        const trail = yield* trailOf(world.state, asked);
        const reasons = (operation: string) =>
          Arr.map(
            Arr.filter(trail, (line) => line.operation === operation),
            (line) => line.reason,
          );
        expect(reasons("hold")).toEqual([why]);
        expect(reasons("answer")).toEqual([why]);
      }),
    ["asks.workflow.ts"],
  ));

test("two acts asked at once under one request: only the first claimed is carried out", () =>
  proves(
    "collie-manager-log-claim-",
    (world, core) =>
      Effect.gen(function* () {
        const { manager, project, start } = yield* managed(world, core);
        const both = yield* Effect.all(
          [start("dupe"), actAs(manager, { kind: "project_star", project }, "dupe")],
          { concurrency: "unbounded" },
        );
        expect(Arr.filter(both, (one) => one?.state === "applied").length).toBe(1);
      }),
    ["attended.workflow.ts"],
  ));

test("a request asked again answers with everything its act answered the first time", () =>
  proves(
    "collie-manager-log-replay-full-",
    (world, core) =>
      Effect.gen(function* () {
        const { manager, project } = yield* managed(world, core);
        const asked: Action = { kind: "create_task", instruction: "Handle chargebacks", project };
        const made = yield* actAs(manager, asked, "m-t");
        expect(made?.task).toBeDefined();
        expect(yield* actAs(manager, asked, "m-t")).toEqual(made);
      }),
    ["attended.workflow.ts"],
  ));
