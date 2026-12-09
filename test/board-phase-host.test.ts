import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { expect, test } from "bun:test";
import { Effect, Schema, Stream } from "effect";
import { sectionOf, TaskView } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const MR = "https://gitlab.example.com/payments/api/-/merge_requests/42";

const boardOf = (world: World) =>
  collie(world, ["board"]).pipe(
    Effect.flatMap((printed) =>
      Schema.decodeUnknownEffect(Schema.Struct({ tasks: Schema.Array(TaskView) }))(
        printed.envelope.data,
      ),
    ),
    Effect.map((read) => read.tasks),
    Effect.orDie,
  );

test("a Task is in Planning by its leading Run's Outcome, never by its Workflow's id", () =>
  proves(
    "collie-board-phase-",
    (world) =>
      Effect.gen(function* () {
        for (const id of ["sketches", "plan"]) {
          expect(
            (yield* collie(world, ["run", "start", id, "--input", `note=${id}`])).envelope.ok,
          ).toBe(true);
        }

        const tasks = yield* until(
          () => boardOf(world),
          (read) => read.length === 2 && Arr.every(read, (view) => sectionOf(view) === "working"),
        );

        const phases = Arr.map(
          Arr.sortWith(tasks, (view) => view.name, Order.String),
          (view) => [view.name, view.branch, view.phase],
        );
        expect(phases).toEqual([
          ["Plan", null, "building"],
          ["Sketches", null, "planning"],
        ]);
      }),
    ["sketches.workflow.ts", "plan-builds.workflow.ts"],
  ));

test("a Task asking after publishing its merge request is in Review & test and needs you, then Building once answered", () =>
  proves(
    "collie-board-needs-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const { runId } = yield* door.start({
          project: world.project,
          id: "asks-on-mr",
          request: "start-asks",
          input: { mr: MR },
        });
        const firstOf = (found: (view: TaskView) => boolean) =>
          door.board().pipe(
            Stream.flatMap((message) =>
              Stream.fromIterable(
                message._tag === "Snapshot"
                  ? message.tasks
                  : message._tag === "Upsert"
                    ? [message.task]
                    : [],
              ),
            ),
            Stream.filter((view) => view.runs.includes(runId) && found(view)),
            Stream.runHead,
            Effect.timeout("20 seconds"),
          );

        const asked = yield* firstOf((view) => view.decision !== null);
        expect(
          asked._tag === "Some" && [asked.value.mr, asked.value.phase, asked.value.needs],
        ).toEqual([MR, "review", true]);

        expect((yield* collie(world, ["run", "answer", runId, "yes"])).envelope.ok).toBe(true);

        const going = yield* firstOf(
          (view) => view.decision === null && sectionOf(view) === "working",
        );
        expect(going._tag === "Some" && [going.value.phase, going.value.needs]).toEqual([
          "building",
          undefined,
        ]);
      }),
    ["asks-on-mr.workflow.ts"],
  ));
