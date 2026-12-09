import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { sectionOf } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const MR = "https://gitlab.example.com/payments/api/-/merge_requests/42";

const doorOf = Effect.fn("BoardPhase.door")(function* (world: World) {
  expect((yield* collie(world, ["board"])).envelope.ok).toBe(true);
  const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
  const start = (id: string, input: Record<string, string>) =>
    Effect.map(
      door.start({ project: world.project, id, request: `start-${id}`, input }),
      (started) => started.runId,
    );
  const firstOf = (runId: string, found: (view: TaskView) => boolean) =>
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
      Effect.map((view) => (view._tag === "Some" ? view.value : undefined)),
    );
  return { door, start, firstOf };
});

const working = (view: TaskView) => sectionOf(view) === "working";

test("a Task is in Planning by its leading Run's Outcome, never by its Workflow's id", () =>
  proves(
    "collie-board-phase-",
    (world) =>
      Effect.gen(function* () {
        const { start, firstOf } = yield* doorOf(world);
        const planner = yield* start("sketches", { note: "sketch" });
        const named = yield* start("plan", { note: "build" });

        const planning = yield* firstOf(planner, working);
        const building = yield* firstOf(named, working);

        expect([planning?.branch, planning?.phase]).toEqual([null, "planning"]);
        expect([building?.branch, building?.phase]).toEqual([null, "building"]);
      }),
    ["sketches.workflow.ts", "plan-builds.workflow.ts"],
  ));

test("a Task asking after publishing its merge request is in Review & test and needs you, then Building once answered", () =>
  proves(
    "collie-board-needs-",
    (world) =>
      Effect.gen(function* () {
        const { door, start, firstOf } = yield* doorOf(world);
        const runId = yield* start("asks-on-mr", { mr: MR });

        const asked = yield* firstOf(runId, (view) => view.decision !== null);
        expect([asked?.mr, asked?.phase, asked?.needs]).toEqual([MR, "review", true]);

        yield* door.act({
          actions: [{ kind: "answer" as const, run: runId, choiceId: "go", answer: "yes" }],
          request: "answer-go",
        });

        const going = yield* firstOf(runId, (view) => view.decision === null && working(view));
        expect([going?.phase, going?.needs]).toEqual(["building", undefined]);
      }),
    ["asks-on-mr.workflow.ts"],
  ));
