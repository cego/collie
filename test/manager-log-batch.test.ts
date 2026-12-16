import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { hostInstallation } from "../src/project";
import { proves } from "./support/world";

import { actAs, logOf, managed, trailOf } from "./manager-log.test-utils";

test("a filing another asker already made under the request is answered as refused, not ended", () =>
  proves(
    "collie-manager-askers-filing-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const filing: Action = {
          kind: "task_file",
          filings: [{ task, project: { installation, id: project } }],
        };
        yield* actAs(human, filing, "repeat");
        const answered = yield* Effect.exit(actAs(manager, filing, "repeat"));
        expect(answered._tag).toBe("Success");
        expect(answered._tag === "Success" ? answered.value?.state : undefined).toBe("failed");
      }),
    ["attended.workflow.ts"],
  ));

test("acts carried out before one that is refused in a batch are logged and replayed when the batch is asked again", () =>
  proves(
    "collie-manager-askers-batch-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const filing: Action = {
          kind: "task_file",
          filings: [{ task, project: { installation, id: project } }],
        };
        yield* human.act({
          actions: [{ kind: "project_create", name: "Games" }, filing],
          request: "batch",
        });
        const asked = {
          actions: [{ kind: "project_star", project } as const, filing],
          request: "batch",
        };
        const first = yield* Effect.exit(manager.act(asked));
        expect(first._tag).toBe("Success");
        expect(
          Arr.some(
            (yield* logOf(human, project)).entries,
            (one) => one.act?.kind === "project_star",
          ),
        ).toBe(true);
        const again = yield* manager.act(asked);
        expect(again[0]).toEqual(first._tag === "Success" ? first.value[0] : undefined);
      }),
    ["attended.workflow.ts"],
  ));

test("each act in a batch is dated when it was carried out, not when the batch ended", () =>
  proves(
    "collie-manager-askers-dated-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const done = yield* manager.act({
          actions: [
            { kind: "project_star", project },
            {
              kind: "start",
              workflow: "attended",
              inputs: { work: "refunds" },
              task,
              workspace: world.project,
            },
          ],
          request: "dated",
        });
        const run = done[1]?.run ?? "";
        const startedAt = (yield* trailOf(world.state, run))[0]?.at ?? "";
        const starred = Arr.findFirst(
          (yield* logOf(human, project)).entries,
          (one) => one.act?.kind === "project_star",
        );
        expect(starred._tag === "Some" ? starred.value.at < startedAt : false).toBe(true);
      }),
    ["attended.workflow.ts"],
  ));
