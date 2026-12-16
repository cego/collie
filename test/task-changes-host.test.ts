import * as Arr from "effect/Array";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Effect, FileSystem, flow, pipe, Result, Schema, String as Str } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { suiteEnv } from "./support/effect";
import { until } from "./support/host";
import { collie, proves } from "./support/world";

setDefaultTimeout(30_000);

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const API = "https://gitlab.example.com/payments/api/-/merge_requests/42";
const TARGET = "mr:gitlab.example.com/payments/api!42";

test("a Task's changes and reviews are read from its host, each change with the Runs that opened or targeted it", () =>
  proves(
    "collie-task-changes-",
    (world) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state, {
          hostEnv: {
            ...(yield* suiteEnv),
            HC_SOCKET: Bun.env.HC_SOCKET!,
            HOME: world.home,
            COLLIE_CWD: world.project,
          },
        });
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Handle duplicate refunds" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const [opened, targeted] = yield* Effect.all(
          [
            door.start({
              project: world.project,
              id: "owns-mr",
              request: "start-implement",
              input: { mr: API },
              task,
            }),
            door.start({
              project: world.project,
              id: "targeted",
              request: "start-review",
              input: { target: TARGET },
              task,
            }),
          ],
          { concurrency: "unbounded" },
        );
        yield* until(
          () => client.run({ runId: opened.runId }),
          (view) => view?.mr === API,
        );
        const fs = yield* FileSystem.FileSystem;
        const dir = `${world.state}/runs/${targeted.runId}`;
        yield* fs.writeFileString(`${dir}/review.md`, "# Review\n");
        yield* fs.writeFileString(
          `${dir}/findings.json`,
          asJson([{ id: "F1", status: "open", head: "a1a1a1a" }]),
        );

        const read = yield* door.taskChanges({ task });
        expect(Arr.map(read?.changes ?? [], (one) => one.id)).toEqual([
          "gitlab.example.com/payments/api!42",
        ]);
        expect(
          Arr.map(read?.changes[0]?.runs ?? [], (one) => [
            one.relation,
            one.installation,
            one.run,
          ]).sort((one, other) => pipe(one[0] ?? "", Str.localeCompare(other[0] ?? ""))),
        ).toEqual([
          ["opened", installation, opened.runId],
          ["targeted", installation, targeted.runId],
        ]);
        expect(
          Arr.map(read?.reviews ?? [], (one) => [one.run, one.change, one.revision, one.open]),
        ).toEqual([[targeted.runId, "gitlab.example.com/payments/api!42", "a1a1a1a", 1]]);
        expect(yield* door.taskChanges({ task: "no-such-task" })).toBeNull();

        const told = yield* door.read({ tool: "collie_task_changes", input: { task } });
        expect(told).toContain("gitlab.example.com/payments/api!42");
        expect(told).toContain(`owns-mr ${opened.runId} opened it`);
        expect(told).toContain(`targeted ${targeted.runId} (${TARGET}); no change`);
        expect(told).toContain("at a1a1a1a");
        const asked = yield* collie(world, ["task", "changes", "--task", task]);
        expect(asked.exit).toBe(0);
        expect(asJson(asked.envelope.data)).toContain(`${targeted.runId} (${TARGET}); no change`);
        expect(
          yield* door.read({ tool: "collie_task_changes", input: { task: "no-such-task" } }),
        ).toBe('No Task "no-such-task" here.');
      }),
    ["owns-mr.workflow.ts", "targeted.workflow.ts", "echo.workflow.ts"],
  ));
