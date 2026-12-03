import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { CardRows } from "../src/card-rows";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { recordsAt } from "../src/records";
import { proves } from "./support/world";

test("the door pages a Machine's archived Tasks newest first, in the Flock and in their Project", () =>
  proves(
    "collie-finished-host-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const [made] = yield* door.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const queue = (
          request: string,
          action: Parameters<typeof door.act>[0]["actions"][number],
        ) =>
          door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]?.task ?? ""));
        const refunds = yield* queue("task-1", {
          kind: "create_task",
          instruction: "Handle duplicate refunds",
          project,
        });
        const ledger = yield* queue("task-2", {
          kind: "create_task",
          instruction: "Rename the ledger",
        });
        yield* queue("task-3", { kind: "create_task", instruction: "Tune CI", project });
        yield* CardRows.use((rows) =>
          rows.write(
            [],
            [],
            [
              { task: refunds, at: 2000 },
              { task: ledger, at: 1000 },
            ],
          ),
        ).pipe(Effect.provide(recordsAt(world.state)));

        const flock = yield* door.finishedTasks({});
        expect(Arr.map(flock.tasks, (one) => one.task)).toEqual([refunds, ledger]);
        expect(flock.tasks[0]).toMatchObject({
          installation,
          label: "Handle duplicate refunds",
          projectId: { installation, id: project },
          archivedAt: 2000,
          run: null,
          runs: 0,
        });
        const payments = yield* door.finishedTasks({ project: { installation, id: project } });
        expect(Arr.map(payments.tasks, (one) => one.task)).toEqual([refunds]);

        const first = yield* door.finishedTasks({ limit: 1 });
        expect(Arr.map(first.tasks, (one) => one.task)).toEqual([refunds]);
        const second = yield* door.finishedTasks({ limit: 1, before: first.next ?? undefined });
        expect(Arr.map(second.tasks, (one) => one.task)).toEqual([ledger]);
        expect(second.next).toBeNull();
      }),
    [],
  ));
