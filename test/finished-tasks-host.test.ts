import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { CardRows } from "../src/card-rows";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import type { TaskView } from "../src/board-model";
import { recordsAt } from "../src/records";
import { migrations } from "../src/store";
import { TaskSchema } from "../src/task";
import { proves } from "./support/world";
import { task as card, taskMr } from "./support/task";
import { hostedOver } from "./agent-questions.test-utils";
import { launchesOf } from "../src/launches";
import { isSettled } from "../src/lifecycle";
import { stopHost, until } from "./support/host";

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

const opened = (world: { readonly state: string }) =>
  Effect.gen(function* () {
    yield* connect(world.state);
    const door = yield* frontDoor(socketOf(world.state));
    return { door, installation: (yield* hostInstallation(world.state)) ?? "" };
  });

test("a Task archived before its Ending was recorded opens on the migrated database with no Ending, merge request or archiver", () =>
  proves(
    "collie-finished-old-",
    (world) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const before = Rec.filter(
            migrations({
              ledgers: Effect.void,
              tasks: Effect.void,
              registers: Effect.void,
              proposals: Effect.void,
              launches: Effect.void,
              reports: Effect.void,
              runRecords: Effect.void,
              mrStates: Effect.void,
            }),
            (_, id) => Number.parseInt(id, 10) < 53,
          );
          yield* SqliteMigrator.run({
            loader: Migrator.fromRecord(before),
            table: "collie_migrations",
          });
          const sql = yield* SqlClient.SqlClient;
          const record = yield* Schema.encodeEffect(Schema.fromJsonString(TaskSchema))({
            id: "task-old",
            workspace: null,
            label: "Tidy the ledger",
            cwd: world.project,
            created_at: "2026-09-14T08:00:00Z",
          });
          yield* sql`INSERT INTO collie_tasks (id, record) VALUES ('task-old', ${record})`;
          yield* sql`INSERT INTO collie_archive (task, archived_at) VALUES ('task-old', 1000)`;
        }).pipe(
          Effect.provide(SqliteClient.layer({ filename: `${world.state}/host.db` })),
          Effect.orDie,
        );

        const { door, installation } = yield* opened(world);
        expect((yield* door.finishedTasks({})).tasks).toEqual([
          {
            installation,
            task: "task-old",
            label: "Tidy the ledger",
            projectId: null,
            archivedAt: 1000,
            run: null,
            runs: 0,
            workflow: null,
          },
        ]);
      }),
    [],
  ));

test("a Task archived merged before the shared branch it merged into was recorded opens on the migrated database with no mergedInto", () =>
  proves(
    "collie-finished-merged-into-old-",
    (world) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const before = Rec.filter(
            migrations({
              ledgers: Effect.void,
              tasks: Effect.void,
              registers: Effect.void,
              proposals: Effect.void,
              launches: Effect.void,
              reports: Effect.void,
              runRecords: Effect.void,
              mrStates: Effect.void,
            }),
            (_, id) => Number.parseInt(id, 10) < 58,
          );
          yield* SqliteMigrator.run({
            loader: Migrator.fromRecord(before),
            table: "collie_migrations",
          });
          const sql = yield* SqlClient.SqlClient;
          const record = yield* Schema.encodeEffect(Schema.fromJsonString(TaskSchema))({
            id: "task-old",
            workspace: null,
            label: "Tidy the ledger",
            cwd: world.project,
            created_at: "2026-09-14T08:00:00Z",
          });
          yield* sql`INSERT INTO collie_tasks (id, record) VALUES ('task-old', ${record})`;
          yield* sql`INSERT INTO collie_archive (task, archived_at, ending, mr, archived_by)
            VALUES ('task-old', 1000, 'merged', 'api!42', 'hand')`;
        }).pipe(
          Effect.provide(SqliteClient.layer({ filename: `${world.state}/host.db` })),
          Effect.orDie,
        );

        const { door, installation } = yield* opened(world);
        expect((yield* door.finishedTasks({})).tasks).toEqual([
          {
            installation,
            task: "task-old",
            label: "Tidy the ledger",
            projectId: null,
            archivedAt: 1000,
            run: null,
            runs: 0,
            workflow: null,
            ending: "merged",
            mr: "api!42",
            archivedBy: "hand",
          },
        ]);
      }),
    [],
  ));

test("a search finds archived Tasks by a word of their label, their merge request and their Ending, in a Project and page by page", () =>
  proves(
    "collie-finished-search-",
    (world) =>
      Effect.gen(function* () {
        const { door, installation } = yield* opened(world);
        const [made] = yield* door.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const queue = (request: string, instruction: string, inProject: boolean) =>
          door
            .act({
              actions: [
                inProject
                  ? { kind: "create_task", instruction, project }
                  : { kind: "create_task", instruction },
              ],
              request,
            })
            .pipe(Effect.map((done) => done[0]?.task ?? ""));
        const refunds = yield* queue("task-1", "Handle duplicate refunds", true);
        const ledger = yield* queue("task-2", "Rename the ledger", false);
        const ci = yield* queue("task-3", "Tune CI", true);
        const released = taskMr("payments/api", 41, { state: "in-prod" });
        const merged = taskMr("payments/api", 7, { state: "merged" });
        const lastCards: ReadonlyArray<readonly [string, Partial<TaskView>]> = [
          [refunds, { mr: released.mr, mrState: "in-prod", mrs: [released] }],
          [ledger, { state: "stopped" }],
          [ci, { mr: merged.mr, mrState: "merged", mrs: [merged] }],
        ];
        yield* CardRows.use((rows) =>
          rows.write(
            Arr.map(lastCards, ([task, facts]) => ({
              task,
              view: card({ id: task, state: "done", ...facts }),
              digest: task,
              due: Infinity,
              at: 0,
            })),
            [],
            [
              { task: refunds, at: 3000 },
              { task: ledger, at: 2000 },
              { task: ci, at: 1000 },
            ],
          ),
        ).pipe(Effect.provide(recordsAt(world.state)));
        const found = (
          q: string,
          more: { readonly limit?: number; readonly before?: string } = {},
        ) =>
          Effect.map(door.finishedTasks({ q, ...more }), (read) => ({
            tasks: Arr.map(read.tasks, (one) => one.task),
            next: read.next,
          }));
        const inPayments = { installation, id: project };

        expect((yield* found("REFUNDS")).tasks).toEqual([refunds]);
        expect((yield* found("Api!41")).tasks).toEqual([refunds]);
        expect((yield* found("api!7")).tasks).toEqual([ci]);
        expect((yield* found("Stopped")).tasks).toEqual([ledger]);
        expect((yield* found("%")).tasks).toEqual([]);
        expect(
          Arr.map(
            (yield* door.finishedTasks({ q: "e", project: inPayments })).tasks,
            (one) => one.task,
          ),
        ).toEqual([refunds, ci]);
        expect((yield* found("e")).tasks).toEqual([refunds, ledger, ci]);

        const first = yield* found("u", { limit: 1 });
        expect(first.tasks).toEqual([refunds]);
        const second = yield* found("u", { limit: 1, before: first.next ?? undefined });
        expect(second).toEqual({ tasks: [ci], next: null });
      }),
    [],
  ));

test("an archived Project carries when it was archived, and a Live one carries none", () =>
  proves(
    "collie-project-archived-at-",
    (world) =>
      Effect.gen(function* () {
        const { door } = yield* opened(world);
        const create = (name: string) =>
          Effect.map(
            door.act({ actions: [{ kind: "project_create" as const, name }], request: name }),
            (done) => done[0]?.project ?? "",
          );
        const payments = yield* create("Payments");
        const platform = yield* create("Platform");
        const before = yield* Clock.currentTimeMillis;
        yield* door.act({
          actions: [{ kind: "project_archive" as const, project: payments }],
          request: "archive-payments",
        });
        const after = yield* Clock.currentTimeMillis;
        const board = yield* door.boardFresh();
        const projects = board._tag === "Snapshot" ? (board.projects ?? []) : [];
        const projectOf = (id: string) =>
          Option.getOrThrow(Arr.findFirst(projects, (one) => one.id === id));

        expect(projectOf(payments).archivedAt).toBeGreaterThanOrEqual(before);
        expect(projectOf(payments).archivedAt).toBeLessThanOrEqual(after);
        expect(projectOf(platform)).not.toHaveProperty("archivedAt");
      }),
    [],
  ));

for (const [by, nextState] of [
  ["age", "working"],
  ["hand", "blocked"],
] as const) {
  test(`a live agent turning ${nextState} unarchives its ${by}-archived Task onto the board; idle or done does not`, () =>
    proves(
      `collie-roster-unarchive-${by}-${nextState}-`,
      (world, core) =>
        Effect.gen(function* () {
          const { client } = yield* hostedOver(world, core, [{ verdict: "built" }]);
          const door = yield* frontDoor(socketOf(world.state));
          const [created] = yield* door.act({
            actions: [{ kind: "create_task", instruction: "Handle duplicate refunds" }],
            request: `create-${by}-${nextState}`,
          });
          const task = created?.task ?? "";
          const { runId } = yield* client
            .start({
              project: world.project,
              id: "told",
              request: `start-${by}-${nextState}`,
              input: { work: "it" },
              task,
            })
            .pipe(Effect.orDie);
          const launched = (yield* until(
            () =>
              launchesOf([runId]).pipe(
                Effect.map((map) => map.get(runId)?.[0]),
                Effect.provide(recordsAt(world.state)),
              ),
            (one) => one !== undefined,
          ))!;
          yield* until(
            () => client.run({ runId }).pipe(Effect.orDie),
            (one) => one !== null && isSettled(one),
          );
          const boardIds = () =>
            door
              .boardFresh()
              .pipe(
                Effect.map((snap) =>
                  snap._tag === "Snapshot" ? Arr.map(snap.tasks, (one) => one.id) : [],
                ),
              );
          yield* until(boardIds, (ids) => ids.includes(task));
          yield* core.report(launched.agent, "idle");
          yield* until(
            () =>
              door
                .boardFresh()
                .pipe(
                  Effect.map(
                    (snap) =>
                      snap._tag === "Snapshot" &&
                      Arr.some(snap.tasks, (one) => one.id === task && one.state === "done"),
                  ),
                ),
            (settled) => settled,
          );

          if (by === "hand") {
            const [done] = yield* door.act({
              actions: [{ kind: "task_archive", task }],
              request: `archive-${by}-${nextState}`,
            });
            expect(done?.state).toBe("applied");
          } else {
            yield* CardRows.use((rows) => rows.write([], [], [{ task, at: 1000 }])).pipe(
              Effect.provide(recordsAt(world.state)),
            );
          }
          yield* until(boardIds, (ids) => !ids.includes(task));
          expect(Arr.map((yield* door.finishedTasks({})).tasks, (one) => one.task)).toContain(task);

          yield* core.report(launched.agent, "done");
          yield* core.report(launched.agent, "idle");
          expect(yield* boardIds()).not.toContain(task);
          expect(Arr.map((yield* door.finishedTasks({})).tasks, (one) => one.task)).toContain(task);

          yield* core.report(launched.agent, nextState);
          yield* until(boardIds, (ids) => ids.includes(task));
          expect(Arr.map((yield* door.finishedTasks({})).tasks, (one) => one.task)).not.toContain(
            task,
          );
        }).pipe(Effect.ensuring(stopHost(world.state))),
      ["told.workflow.ts"],
    ));
}
