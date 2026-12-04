import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, flow, Result, Schema } from "effect";
import { ProjectView, TaskView } from "../src/board-model";
import { evidenceDir } from "../src/engine";
import { frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { collie, proves } from "./support/world";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);
const Board = Schema.Struct({
  tasks: Schema.Array(TaskView),
  projects: Schema.optionalKey(Schema.Array(ProjectView)),
});

test("a Task moved to Ledger keeps its Activity, review revision and evidence on the same Task, Run and Machine, and Payments no longer shows it or its records", () =>
  proves(
    "collie-moved-task-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const act = (request: string, action: Parameters<typeof door.act>[0]["actions"][number]) =>
          door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
        const payments =
          (yield* act("p-1", { kind: "project_create", name: "Payments" }))?.project ?? "";
        const ledger =
          (yield* act("p-2", { kind: "project_create", name: "Ledger" }))?.project ?? "";
        const task =
          (yield* act("t-1", {
            kind: "create_task",
            instruction: "Handle duplicate refunds",
            project: payments,
          }))?.task ?? "";
        expect(
          yield* act("c-1", {
            kind: "commitment_open",
            project: payments,
            task,
            text: "Tell the operator when the retention review lands",
          }),
        ).toMatchObject({ state: "applied" });
        const comment =
          (yield* act("post-1", { kind: "task_post", task, text: "Keep refund receipts 90 days" }))
            ?.note ?? "";
        const review = yield* door.start({
          project: world.project,
          id: "targeted",
          request: "start-review",
          input: { target: "mr:gitlab.example.com/payments/api!42" },
          task,
        });
        const fs = yield* FileSystem.FileSystem;
        const dir = `${world.state}/runs/${review.runId}`;
        yield* fs.writeFileString(`${dir}/review.md`, "# Retention review\n");
        yield* fs.writeFileString(
          `${dir}/findings.json`,
          asJson([{ id: "F1", status: "open", head: "a1a1a1a" }]),
        );
        yield* fs.makeDirectory(evidenceDir(world.state, review.runId), { recursive: true });
        yield* fs.writeFileString(
          `${evidenceDir(world.state, review.runId)}/audit.md`,
          "# Ledger retention audit\n",
        );

        const records = Effect.gen(function* () {
          const context = yield* door.taskContext({ task });
          const runs = yield* door.taskRuns({ task });
          const changes = yield* door.taskChanges({ task });
          return {
            task: context?.task,
            posts: Arr.map(context?.activity.posts ?? [], (one) => [one.id, one.kind, one.text]),
            runs: Arr.map(runs?.runs ?? [], (one) => [
              one.installation,
              one.run,
              Arr.map(one.evidence, (item) => [item.run, item.ref, item.digest]),
            ]),
            reviews: Arr.map(changes?.reviews ?? [], (one) => [one.run, one.change, one.revision]),
            evidence: Arr.flatMap(runs?.runs ?? [], (one) =>
              Arr.map(one.evidence, (item) => [item.run, item.ref]),
            ),
          };
        });
        const before = yield* records;
        expect(Arr.map(before.posts, (one) => one[0])).toContain(comment);
        expect(before.reviews).toEqual([
          [review.runId, "gitlab.example.com/payments/api!42", "a1a1a1a"],
        ]);
        expect(before.evidence).toContainEqual([review.runId, "evidence:audit.md"]);
        const handover = (project: string) =>
          door.read({ tool: "collie_handover", input: { project } });
        expect(yield* handover(payments)).toContain("Keep refund receipts 90 days");

        const moved = yield* act("move-1", {
          kind: "task_file",
          filings: [{ task, project: { installation, id: ledger } }],
        });
        expect(moved?.filed?.[0]?.result).toBe("filed");
        const later =
          (yield* act("post-2", { kind: "task_post", task, text: "Ledger owns the replay now" }))
            ?.note ?? "";

        const after = yield* records;
        expect(after.task).toBe(task);
        expect(after.runs).toEqual(before.runs);
        expect(after.reviews).toEqual(before.reviews);
        expect(Arr.map(after.posts, (one) => one[0])).toEqual([
          ...Arr.map(before.posts, (one) => one[0]),
          later,
        ]);
        const changes = yield* door.read({ tool: "collie_task_changes", input: { task } });
        expect(changes).toContain(`${review.runId}`);
        expect(changes).toContain("at a1a1a1a");

        const board = yield* collie(world, ["board"]).pipe(
          Effect.flatMap(({ envelope }) => Schema.decodeUnknownEffect(Board)(envelope.data)),
          Effect.orDie,
        );
        const card = Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === task));
        expect(card?.projectId).toEqual({ installation, id: ledger });
        expect(card?.runs).toContain(review.runId);
        expect(Arr.filter(board.tasks, (one) => one.projectId?.id === payments).length).toBe(0);

        expect(Arr.map(board.projects ?? [], (one) => [one.id, one.tasks])).toEqual(
          expect.arrayContaining([
            [payments, 0],
            [ledger, 1],
          ]),
        );

        const old = yield* handover(payments);
        expect(old).toContain("Tell the operator when the retention review lands");
        expect(old).toContain(`its Task is filed in Project ${ledger} now`);
        expect(old).not.toContain("Ledger owns the replay now");
        expect(old).not.toContain("Keep refund receipts 90 days");
        expect(yield* door.finishedTasks({ project: { installation, id: payments } })).toEqual({
          tasks: [],
          next: null,
        });
      }),
    ["targeted.workflow.ts"],
  ));
