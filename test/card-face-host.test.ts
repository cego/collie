import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, flow, Option, Result, Schema, Stream } from "effect";
import type { BoardMessage, TaskView } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { writeTask } from "../src/task";
import { encodeVerifying, VERIFYING } from "../src/verify";
import { until } from "./support/host";
import { hostRunRecords, recordsAt } from "./support/records";
import { collie, proves } from "./support/world";

const Started = Schema.Struct({ runId: Schema.String });

const cardIn = (told: ReadonlyArray<BoardMessage>, task: string) => {
  let card: TaskView | undefined;
  for (const message of told) {
    if (message._tag === "Snapshot") {
      card = Arr.findFirst(message.tasks, (one) => one.id === task).pipe(Option.getOrUndefined);
    } else if (message._tag === "Upsert" && message.task.id === task) {
      card = message.task;
    }
  }
  return card;
};

test("a card's face leaves its Check tail to the detail read by its revision, and the board still carries it", () =>
  proves(
    "collie-card-face-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: null,
          label: "project | Read the detail",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const started = yield* collie(world, [
          "run",
          "start",
          "plain",
          "--task",
          "task-1",
          "--input",
          "note=hi",
        ]);
        const runId = flow(
          Schema.decodeUnknownResult(Started),
          Result.getOrThrow,
        )(started.envelope.data).runId;
        const fs = yield* FileSystem.FileSystem;
        const log = `${world.state}/lint.log`;
        yield* fs.writeFileString(log, "lint: first\nlint: second\n").pipe(Effect.orDie);
        yield* hostRunRecords(() => world.state).setControl(
          VERIFYING,
          runId,
          encodeVerifying({
            name: "lint",
            executable: "bun",
            argv: ["run", "lint"],
            pass: "ci",
            job: "lint",
            round: null,
            revision: "abc",
            base: null,
            started: "2026-10-01T09:00:00Z",
            log,
          }),
        );

        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const faces: Array<BoardMessage> = [];
        const boards: Array<BoardMessage> = [];
        yield* door.faces().pipe(
          Stream.runForEach((message) => Effect.sync(() => faces.push(message))),
          Effect.forkScoped,
        );
        yield* door.board().pipe(
          Stream.runForEach((message) => Effect.sync(() => boards.push(message))),
          Effect.forkScoped,
        );
        const face = yield* until(
          () => Effect.sync(() => cardIn(faces, "task-1")),
          (card) => card?.check?.name === "lint",
        );
        expect(face!.check!.lastLines).toBeUndefined();
        const full = yield* until(
          () => Effect.sync(() => cardIn(boards, "task-1")),
          (card) => card?.check?.name === "lint",
        );
        expect(full!.check!.lastLines).toEqual(["lint: first", "lint: second"]);

        const detail = yield* door.cardDetail({ task: "task-1" });
        expect(detail !== null && "check" in detail ? detail.check?.lastLines : null).toEqual([
          "lint: first",
          "lint: second",
        ]);
        const revision = detail !== null && "revision" in detail ? detail.revision : "";
        expect(yield* door.cardDetail({ task: "task-1", held: revision })).toEqual({
          _tag: "Unchanged",
          revision,
        });
        yield* fs
          .writeFileString(log, "lint: first\nlint: second\nlint: third\n")
          .pipe(Effect.orDie);
        const moved = yield* door.cardDetail({ task: "task-1", held: revision });
        expect(moved !== null && "check" in moved ? moved.check?.lastLines.at(-1) : null).toBe(
          "lint: third",
        );
        expect(yield* door.cardDetail({ task: "task-none" })).toBeNull();
        expect(yield* door.capabilities()).toEqual({ files: true, artefacts: true, faces: true });
      }),
    ["plain.workflow.ts"],
  ));
