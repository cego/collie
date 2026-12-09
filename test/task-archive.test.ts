import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { sectionOf } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { markSeenSince } from "../src/seen";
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
const projectOf = (door: Door, id: string) =>
  door
    .boardFresh()
    .pipe(
      Effect.map((board) =>
        board._tag === "Snapshot"
          ? Option.getOrNull(Arr.findFirst(board.projects ?? [], (one) => one.id === id))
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

test("task_archive refuses a Task that owes its merge request or has a Run asking, naming it, and leaves it on the board", () =>
  proves(
    "collie-task-archive-owed-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const owing = yield* taskOf(door, "Handle duplicate refunds");
        yield* startedIn(door, world, owing, "owns-mr", { mr: MR });
        const asking = yield* taskOf(door, "Rename the ledger");
        const asker = yield* startedIn(door, world, asking, "echo", { text: "hi", times: 1 });
        yield* until(
          () => Effect.all([cardOf(door, owing), cardOf(door, asking)]),
          ([owed, asked]) =>
            owed !== null &&
            owed.state === "done" &&
            !owed.landed &&
            asked !== null &&
            asked.state === "blocked",
        );

        const owed = yield* acted(door, { kind: "task_archive", task: owing }, "archive-owed");
        expect(owed?.state).toBe("failed");
        expect(owed?.note).toContain(MR);
        const asked = yield* acted(door, { kind: "task_archive", task: asking }, "archive-asking");
        expect(asked?.state).toBe("failed");
        expect(asked?.note).toContain(asker);

        expect(yield* cardOf(door, owing)).not.toBeNull();
        expect(yield* cardOf(door, asking)).not.toBeNull();
        expect(yield* archivedIds(door)).toEqual([]);
      }),
    MODULES,
  ));

test("an Unseen Finished Task is archived by hand, archiving it again changes nothing, and restoring a Live Task changes nothing", () =>
  proves(
    "collie-task-archive-unseen-",
    (world) =>
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).makeDirectory(world.state, { recursive: true });
        yield* markSeenSince(world.state, "2000-01-01T00:00:00.000Z");
        const door = yield* hostOf(world);
        yield* door.declare({ frontDoor: "chat", conversation: "flock@mk-pc", said: "tidy up" });
        const unseen = yield* finishedTask(door, world, "Tune CI");
        expect((yield* cardOf(door, unseen))?.unseen).toBe(true);
        const live = yield* finishedTask(door, world, "Rename the picker");

        const first = yield* acted(door, { kind: "task_archive", task: unseen }, "archive-1");
        expect(first?.state).toBe("applied");
        yield* until(
          () => cardOf(door, unseen),
          (card) => card === null,
        );
        const archived = yield* door.finishedTasks({});
        expect(Arr.map(archived.tasks, (one) => one.task)).toEqual([unseen]);

        const again = yield* acted(door, { kind: "task_archive", task: unseen }, "archive-2");
        expect(again?.state).toBe("applied");
        expect((yield* door.finishedTasks({})).tasks).toEqual(archived.tasks);

        const restored = yield* acted(door, { kind: "task_restore", task: live }, "restore-live");
        expect(restored?.state).toBe("applied");
        expect(sectionOf((yield* cardOf(door, live))!)).toBe("finished");
        expect(yield* archivedIds(door)).toEqual([unseen]);
      }),
    MODULES,
  ));

test("a Run's agent is refused archiving a Task or a Project and may restore either, while a chat archives both", () =>
  proves(
    "collie-task-archive-agent-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${world.state}/agents`, { recursive: true });
        yield* fs.writeFileString(
          `${world.state}/agents/test.json`,
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([
            {
              role: "implementer",
              agent: "build-1",
              paneId: "p-1",
              workspaceId: null,
              runId: "run-1",
              workflow: "implement",
              at: "2026-11-04T09:00:00.000Z",
            },
          ]),
        );
        const door = yield* hostOf(world);
        const [made] = yield* door.act({
          actions: [{ kind: "project_create", name: "Payments" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const task = yield* finishedTask(door, world, "Tune CI");
        const agent = yield* connect(world.state);
        yield* agent.declare({ frontDoor: "agent", from: { agent: "build-1" } });
        const chat = yield* connect(world.state);
        yield* chat.declare({
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "put it away",
        });

        for (const action of [
          { kind: "project_archive" as const, project },
          { kind: "task_archive" as const, task },
        ]) {
          const refused = yield* agent
            .act({ actions: [action], request: `agent-${action.kind}` })
            .pipe(Effect.flip);
          expect(refused).toMatchObject({
            _tag: "HostRefused",
            reason: expect.stringContaining("planted"),
          });
        }
        expect(yield* cardOf(door, task)).not.toBeNull();
        expect((yield* projectOf(door, project))?.archived).toBe(false);
        expect(yield* archivedIds(door)).toEqual([]);

        for (const action of [
          { kind: "task_archive" as const, task },
          { kind: "project_archive" as const, project },
        ]) {
          const [done] = yield* chat.act({ actions: [action], request: `chat-${action.kind}` });
          expect(done?.state).toBe("applied");
        }
        expect((yield* projectOf(door, project))?.archived).toBe(true);
        expect(yield* archivedIds(door)).toEqual([task]);

        for (const action of [
          { kind: "task_restore" as const, task },
          { kind: "project_restore" as const, project },
        ]) {
          const [done] = yield* agent.act({ actions: [action], request: `agent-${action.kind}` });
          expect(done?.state).toBe("applied");
        }
        expect((yield* projectOf(door, project))?.archived).toBe(false);
        yield* until(
          () => cardOf(door, task),
          (card) => card !== null && sectionOf(card) === "finished",
        );
        expect(yield* archivedIds(door)).toEqual([]);
      }),
    MODULES,
  ));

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
