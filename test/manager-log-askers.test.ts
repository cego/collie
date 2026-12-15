import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { hostInstallation } from "../src/project";
import { proves } from "./support/world";

import { actAs, doorAs, logOf, managed } from "./manager-log.test-utils";

test("a request a Manager of one Project used is refused to the Manager of another, so the second cannot undo the first's hold", () =>
  proves(
    "collie-manager-askers-project-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, task, start } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const run = (yield* start("m-1"))?.run ?? "";
        expect((yield* actAs(manager, { kind: "hold", run }, "held"))?.state).toBe("applied");
        const books =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        yield* actAs(
          human,
          { kind: "task_file", filings: [{ task, project: { installation, id: books } }] },
          "h-f1",
        );
        const other = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: books },
        });
        expect((yield* actAs(other, { kind: "hold", run }, "held"))?.state).not.toBe("applied");
        expect(
          Arr.some((yield* logOf(human, books)).entries, (one) => one.undo !== undefined),
        ).toBe(false);
        expect((yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? []).toContain(
          "hold",
        );
      }),
    ["attended.workflow.ts"],
  ));

test("two Managers can hold different Runs under the same request at the same time", () =>
  proves(
    "collie-manager-askers-overlap-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, start } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        const other = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });
        const task =
          (yield* actAs(human, { kind: "create_task", instruction: "Read", project }, "t-2"))
            ?.task ?? "";
        const run = (yield* start("m-1"))?.run ?? "";
        const book = yield* actAs(
          other,
          {
            kind: "start",
            workflow: "attended",
            inputs: { work: "read" },
            task,
            workspace: world.project,
          },
          "m-2",
        );
        expect(book?.state).toBe("applied");
        const results = yield* Effect.all(
          [
            actAs(manager, { kind: "hold", run }, "same"),
            actAs(other, { kind: "hold", run: book?.run ?? "" }, "same"),
          ],
          { concurrency: "unbounded" },
        );
        expect(results).toMatchObject([{ state: "applied" }, { state: "applied" }]);
      }),
    ["attended.workflow.ts"],
  ));

test("a control asked under the request of a start being carried out is either refused or logged, never applied unlogged", () =>
  proves(
    "collie-manager-askers-step-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        let finished = false;
        let held = false;
        const hold = manager
          .control({ runId: run, control: "hold", set: true, request: "race:0" })
          .pipe(
            Effect.tap(() => Effect.sync(() => (held = true))),
            Effect.ignore,
            Effect.andThen(Effect.sleep("5 millis")),
          );
        const [started] = yield* Effect.all(
          [
            start("race").pipe(Effect.ensuring(Effect.sync(() => (finished = true)))),
            hold.pipe(Effect.repeat({ while: () => !finished })),
          ],
          { concurrency: "unbounded" },
        );
        const applied = (started?.state === "applied" ? 1 : 0) + Number(held);
        expect((yield* logOf(human, project)).count).toBe(1 + applied);
      }),
    ["attended.workflow.ts"],
  ));
