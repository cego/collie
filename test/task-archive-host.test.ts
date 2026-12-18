import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as SqlClient from "effect/sql/SqlClient";
import { Effect, FileSystem, Result, Schedule, Schema, Stream, flow } from "effect";
import { BoardMessage, sectionOf, stillOwes } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { CardRows } from "../src/card-rows";
import { Registry } from "../src/engine";
import { executorFor } from "../src/executors";
import { readProject } from "../src/project";
import { registerAgent, scopeFor } from "../src/registry";
import { Wired } from "../src/publication";
import { markSeenSince } from "../src/seen";
import { newTask, writeTask } from "../src/task";
import { runEffect as runLive } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { task as taskView, taskMr } from "./support/task";
import { watching } from "./support/watching";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
const MR = "https://gitlab.example.com/payments/api/-/merge_requests/42";
const messageOf = flow(
  Schema.decodeUnknownResult(Wired),
  Result.getOrThrow,
  (wired) => wired.wire,
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

let rig: Rig;
let host: ReturnType<typeof watching>;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig, undefined, {}, true);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
      yield* fs.makeDirectory(host.dir(), { recursive: true });
    }),
  ),
);

afterEach(() => runLive(rig.close()));

type Session = Parameters<typeof host.session>[1];
type Needs = Session extends Effect.Effect<unknown, unknown, infer R> ? R : never;
type Door = Effect.Success<typeof host.door>;
type Asked = Parameters<Door["act"]>[0]["actions"][number];

const inHost = <A, E>(work: Effect.Effect<A, E, Needs>, seenSince?: string) =>
  host.runEffect(
    Effect.gen(function* () {
      if (seenSince !== undefined) {
        yield* markSeenSince(host.dir(), seenSince);
      }
      return yield* host.session(yield* host.gitlab(NO_FORGE), work);
    }),
  );

const drawnWhen = (door: Door, done: (cards: ReadonlyMap<string, TaskView>) => boolean) =>
  door.board().pipe(
    Stream.mapAccum(
      () => new Map<string, TaskView>(),
      (cards, wired) => {
        const message = messageOf(wired);
        if (message._tag === "Snapshot") {
          cards.clear();
          for (const task of message.tasks) {
            cards.set(task.id, task);
          }
        } else if (message._tag === "Upsert") {
          cards.set(message.task.id, message.task);
        } else if (message._tag === "Remove") {
          cards.delete(message.id);
        }
        return [cards, [cards]] as const;
      },
    ),
    Stream.filter(done),
    Stream.runHead,
  );
const shownWhen = (door: Door, task: string, done: (card: TaskView | null) => boolean) =>
  drawnWhen(door, (cards) => done(cards.get(task) ?? null));

const cardOf = (door: Door, id: string) =>
  Effect.map(door.boardFresh(), (wired) => {
    const message = messageOf(wired);
    return message._tag === "Snapshot"
      ? Option.getOrNull(Arr.findFirst(message.tasks, (one) => one.id === id))
      : null;
  });
const finished = (card: TaskView | null) => card !== null && sectionOf(card) === "finished";
const archivedIds = (door: Door) =>
  Effect.map(door.finishedTasks({}), (read) => Arr.map(read.tasks, (one) => one.task));
const acted = (door: Door, action: Asked, request: string) =>
  Effect.map(door.act({ actions: [action], request }), (done) => done[0]);
const refusal = (door: Door, action: Asked, request: string) =>
  door.act({ actions: [action], request }).pipe(Effect.flip);

const outran = (task: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql,
    ) => sql`INSERT INTO collie_archive (task, moved) VALUES (${task}, ${Number.MAX_SAFE_INTEGER})
      ON CONFLICT (task) DO UPDATE SET moved = excluded.moved`,
  ).pipe(Effect.orDie);

const startedIn = (task: string, workflow: string, input: Record<string, Schema.Json>) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const admitted = yield* registry.start({
      generation: yield* registry.load(`${fixtures}/${workflow}.workflow.ts`),
      request: `${workflow}-${task}`,
      project: rig.projectDir,
      input,
      text: {},
      task,
    });
    return admitted.runId;
  });
const taskOf = (label: string) =>
  Effect.gen(function* () {
    const made = yield* newTask({ cwd: rig.projectDir, label, workspace: null, herd: null });
    yield* writeTask(made);
    return made.id;
  });
const finishedTask = (door: Door, label: string) =>
  Effect.gen(function* () {
    const task = yield* taskOf(label);
    yield* startedIn(task, "plain", { note: label });
    yield* shownWhen(door, task, finished);
    // WARNING: the board shows a card before its row is written, and an archive reads the row.
    yield* CardRows.use((rows) => rows.all).pipe(
      Effect.filterOrFail((all) =>
        Arr.some(all, (row) => row.task === task && sectionOf(row.view) === "finished"),
      ),
      Effect.retry(Schedule.spaced("1 second")),
    );
    return task;
  });

test("archive names the merge request a Task still owes, not its merged lead", () => {
  const merged = taskMr("payments/api", 41, { state: "merged", settled: "merged" });
  const open = taskMr("payments/api", 42);
  const owed = stillOwes(
    taskView({ state: "done", landed: false, mr: merged.mr, mrs: [merged, open] }),
  );
  expect(owed).toBe(`it still owes its merge request ${open.url}`);
});

test("task_archive is refused with a HostRefused naming the merge request owed or the Run asking, and the Task stays", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
      const owing = yield* taskOf("Handle duplicate refunds");
      yield* startedIn(owing, "owns-mr", { mr: MR });
      const asking = yield* taskOf("Rename the ledger");
      const asker = yield* startedIn(asking, "echo", { text: "hi", times: 1 });
      yield* drawnWhen(door, (cards) => {
        const owed = cards.get(owing);
        return owed?.state === "done" && !owed.landed && cards.get(asking)?.state === "blocked";
      });

      for (const [task, named] of [
        [owing, MR],
        [asking, asker],
      ] as const) {
        expect(
          yield* refusal(door, { kind: "task_archive", task }, `archive-${task}`),
        ).toMatchObject({ _tag: "HostRefused", reason: expect.stringContaining(named) });
        expect(yield* cardOf(door, task)).not.toBeNull();
      }
      expect(yield* archivedIds(door)).toEqual([]);
    }),
  ));

test("a Finished card the board drew before a new Run joined its Task is not archived", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      const task = yield* finishedTask(door, "Tune CI");
      const rows = yield* CardRows;
      const before = Option.getOrThrow(Arr.findFirst(yield* rows.all, (row) => row.task === task));
      const joined = yield* startedIn(task, "echo", { text: "hi", times: 1 });
      yield* shownWhen(door, task, (card) => card?.state === "blocked");
      yield* rows.write([before], []);

      expect(yield* refusal(door, { kind: "task_archive", task }, "archive-stale")).toMatchObject({
        _tag: "HostRefused",
        reason: expect.stringContaining(joined),
      });
      expect(yield* archivedIds(door)).toEqual([]);
    }),
  ));

test("an archive the Task outran after act checked it is refused with a HostRefused, and the Task stays", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
      const task = yield* finishedTask(door, "Tidy the ledger");
      yield* outran(task);

      expect(yield* refusal(door, { kind: "task_archive", task }, "archive-outrun")).toMatchObject({
        _tag: "HostRefused",
        reason: expect.stringContaining("changed since the board last drew it"),
      });
      expect(yield* archivedIds(door)).not.toContain(task);
    }),
  ));

test("a batch whose archive fails says which earlier action was skipped, not carried out", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
      const task = yield* taskOf("Sort the invoices");
      const run = yield* startedIn(task, "plain", { note: "invoices" });
      yield* shownWhen(door, task, finished);
      yield* outran(task);

      const refused = yield* door
        .act({
          actions: [
            { kind: "hold", run },
            { kind: "task_archive", task },
          ],
          request: "hold-then-archive",
        })
        .pipe(Effect.flip);

      expect(refused).toMatchObject({
        _tag: "HostRefused",
        reason: expect.stringContaining("hold was skipped ("),
      });
      expect(refused).not.toMatchObject({ reason: expect.stringContaining("carried out") });
    }),
  ));

test("an Unseen Finished Task is archived by hand, archiving it again changes nothing, and restoring a Live Task changes nothing", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      yield* door.declare({ frontDoor: "chat", conversation: "flock@mk-pc", said: "tidy up" });
      const unseen = yield* finishedTask(door, "Tune CI");
      expect((yield* cardOf(door, unseen))?.unseen).toBe(true);
      const live = yield* finishedTask(door, "Rename the picker");

      expect((yield* acted(door, { kind: "task_archive", task: unseen }, "archive-1"))?.state).toBe(
        "applied",
      );
      yield* shownWhen(door, unseen, (card) => card === null);
      const archived = (yield* door.finishedTasks({})).tasks;
      expect(Arr.map(archived, (one) => one.task)).toEqual([unseen]);

      expect((yield* acted(door, { kind: "task_archive", task: unseen }, "archive-2"))?.state).toBe(
        "applied",
      );
      expect((yield* door.finishedTasks({})).tasks).toEqual(archived);

      expect(
        (yield* acted(door, { kind: "task_restore", task: live }, "restore-live"))?.state,
      ).toBe("applied");
      expect(finished(yield* cardOf(door, live))).toBe(true);
      expect(yield* archivedIds(door)).toEqual([unseen]);
    }),
    "2000-01-01T00:00:00.000Z",
  ));

test("a Run's agent is refused archiving a Task or a Project, by act or by the executor a proposal runs, and may restore either, while a chat archives both", () =>
  inHost(
    Effect.gen(function* () {
      yield* registerAgent(scopeFor(rig.projectDir), {
        role: "implementer",
        agent: "build-1",
        paneId: "p-1",
        workspaceId: null,
        runId: "run-1",
        workflow: "implement",
        at: "2026-11-04T09:00:00.000Z",
      });
      // WARNING: one host has one board, so both doors share its handlers: a board per door is a second writer of the card rows the archive reads.
      const handlers = yield* host.doorHandlers;
      const chat = yield* host.doorOver(handlers);
      yield* chat.declare({ frontDoor: "chat", conversation: "flock@mk-pc", said: "put it away" });
      const agent = yield* host.doorOver(handlers);
      yield* agent.declare({ frontDoor: "agent", from: { agent: "build-1" } });
      const project =
        (yield* acted(chat, { kind: "project_create", name: "Payments" }, "project-1"))?.project ??
        "";
      const task = yield* finishedTask(chat, "Tune CI");
      const projectArchived = Effect.map(
        readProject(project),
        (read) => read?.archived_at !== undefined,
      );

      for (const action of [
        { kind: "project_archive" as const, project },
        { kind: "task_archive" as const, task },
      ]) {
        const why = action.kind === "project_archive" ? "would end its Manager" : "planted";
        expect(yield* refusal(agent, action, `agent-${action.kind}`)).toMatchObject({
          _tag: "HostRefused",
          reason: expect.stringContaining(why),
        });
        expect(
          yield* executorFor(action.kind)!(
            action,
            { origin: "agent", requestId: `agent-proposed-${action.kind}` },
            host.env(),
          ),
        ).toMatchObject({ state: "failed", note: expect.stringContaining(why) });
      }
      expect(finished(yield* cardOf(chat, task))).toBe(true);
      expect(yield* projectArchived).toBe(false);
      expect(yield* archivedIds(chat)).toEqual([]);

      for (const action of [
        { kind: "task_archive" as const, task },
        { kind: "project_archive" as const, project },
      ]) {
        expect((yield* acted(chat, action, `chat-${action.kind}`))?.state).toBe("applied");
      }
      expect(yield* projectArchived).toBe(true);
      expect(yield* archivedIds(chat)).toEqual([task]);

      for (const action of [
        { kind: "task_restore" as const, task },
        { kind: "project_restore" as const, project },
      ]) {
        expect(yield* acted(agent, action, `agent-${action.kind}`)).toMatchObject({
          state: "skipped",
          note: expect.stringContaining(`a Run agent cannot carry out ${action.kind}`),
        });
        expect((yield* acted(chat, action, `chat-${action.kind}`))?.state).toBe("applied");
      }
      expect(yield* projectArchived).toBe(false);
      yield* shownWhen(chat, task, finished);
      expect(yield* archivedIds(chat)).toEqual([]);
    }),
  ));

test("a zero-Run queued Task can be archived, restored, and cleaned up cleanly", () =>
  inHost(
    Effect.gen(function* () {
      const door = yield* host.door;
      const created = yield* acted(
        door,
        { kind: "create_task", instruction: "Queued item to archive" },
        "q-create",
      );
      const task = created?.task ?? "";
      expect(task).not.toBe("");

      const archived = yield* acted(door, { kind: "task_archive", task }, "q-archive-1");
      expect(archived?.state).toBe("applied");
      expect(yield* archivedIds(door)).toContain(task);

      const restored = yield* acted(door, { kind: "task_restore", task }, "q-restore");
      expect(restored?.state).toBe("applied");
      expect(yield* archivedIds(door)).not.toContain(task);

      const archivedAgain = yield* acted(door, { kind: "task_archive", task }, "q-archive-2");
      expect(archivedAgain?.state).toBe("applied");
      const cleaned = yield* door.propose({
        herd: null,
        interpretation: "Forget archived queued tasks",
        actions: [{ kind: "home_cleanup" }],
        request: "q-clean",
      });
      expect(cleaned.ok).toBe(true);
      expect(cleaned.human).toContain("forgot 1 archived Tasks");
      expect(yield* archivedIds(door)).not.toContain(task);
    }),
  ));
