import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Schema } from "effect";
import { sectionOf } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

type Door = Effect.Success<ReturnType<typeof frontDoor>>;
type Asked = Parameters<Door["act"]>[0]["actions"][number];

const MR = "https://gitlab.example.com/payments/api/-/merge_requests/42";
const MODULES = ["plain.workflow.ts", "owns-mr.workflow.ts", "echo.workflow.ts"];

const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));
const cardOf = (door: Door, id: string) =>
  door
    .boardFresh()
    .pipe(
      Effect.map((board) =>
        board._tag === "Snapshot"
          ? Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === id))
          : null,
      ),
    );
const archivedIds = (door: Door) =>
  Effect.map(door.finishedTasks({}), (read) => Arr.map(read.tasks, (one) => one.task));
const acted = (door: Door, action: Asked, request: string) =>
  Effect.map(door.act({ actions: [action], request }), (done) => done[0]);
const taskOf = (door: Door, instruction: string) =>
  Effect.map(
    acted(door, { kind: "create_task", instruction }, `task-${instruction}`),
    (one) => one?.task ?? "",
  );
const startedIn = (
  door: Door,
  world: World,
  task: string,
  id: string,
  input: Record<string, Schema.Json>,
) =>
  Effect.map(
    door.start({ project: world.project, id, request: `start-${task}`, input, task }),
    (started) => started.runId,
  );
const finishedTask = (door: Door, world: World, instruction: string) =>
  Effect.gen(function* () {
    const task = yield* taskOf(door, instruction);
    yield* startedIn(door, world, task, "plain", { note: instruction });
    yield* until(
      () => cardOf(door, task),
      (card) => card !== null && sectionOf(card) === "finished",
    );
    return task;
  });

test("collie task archive and restore put a Finished Task away and back, and a Task owing its merge request is refused with why", () =>
  proves(
    "collie-task-archive-cli-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const task = yield* finishedTask(door, world, "Tune CI");

        const archived = yield* collie(world, ["task", "archive", task]);
        expect(archived.exit).toBe(0);
        expect(archived.envelope.ok).toBe(true);
        yield* until(
          () => cardOf(door, task),
          (card) => card === null,
        );
        expect(yield* archivedIds(door)).toEqual([task]);

        const restored = yield* collie(world, ["task", "restore", task]);
        expect(restored.exit).toBe(0);
        yield* until(
          () => cardOf(door, task),
          (card) => card !== null && sectionOf(card) === "finished",
        );
        expect(yield* archivedIds(door)).toEqual([]);

        const owing = yield* taskOf(door, "Handle duplicate refunds");
        yield* startedIn(door, world, owing, "owns-mr", { mr: MR });
        yield* until(
          () => cardOf(door, owing),
          (card) => card !== null && card.state === "done" && !card.landed,
        );
        const refused = yield* collie(world, ["task", "archive", owing]);
        expect(refused.exit).toBe(1);
        expect(refused.envelope.error).toMatchObject({
          code: "operation_failed",
          message: expect.stringContaining(MR),
        });
        expect(yield* cardOf(door, owing)).not.toBeNull();
      }),
    MODULES,
  ));
