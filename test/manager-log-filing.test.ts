import { expect, test } from "bun:test";
import { Effect } from "effect";
import { hostInstallation } from "../src/project";
import { proves } from "./support/world";

import { actAs, managed, newest } from "./manager-log.test-utils";

test("a Task filed twice in one request is filed back once, from its last filing to the Project it was in before", () =>
  proves(
    "collie-manager-undo-twice-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const self = { installation, id: project };
        const filed = yield* actAs(
          manager,
          {
            kind: "task_file",
            filings: [{ task }, { task, project: self }, { task }],
          },
          "m-f1",
        );
        expect(filed?.note).toBe("3 filed");
        const entry = yield* newest(human, project);
        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: entry?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("applied");
        const back = yield* actAs(
          human,
          { kind: "task_file", filings: [{ task, project: self }] },
          "h-f1",
        );
        expect(back?.filed?.[0]?.result).toBe("already");
      }),
    ["attended.workflow.ts"],
  ));

test("a Task is not filed back into a Project archived since", () =>
  proves(
    "collie-manager-undo-archived-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        yield* actAs(manager, { kind: "task_file", filings: [{ task }] }, "m-f1");
        const entry = yield* newest(human, project);
        expect((yield* actAs(human, { kind: "project_archive", project }, "h-a1"))?.state).toBe(
          "applied",
        );
        const undone = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: entry?.id ?? "" },
          "u-1",
        );
        expect(undone?.state).toBe("failed");
        expect(undone?.note).toContain("archived");
        const back = yield* actAs(human, { kind: "task_file", filings: [{ task }] }, "h-f1");
        expect(back?.filed?.[0]?.result).toBe("already");
      }),
    ["attended.workflow.ts"],
  ));
