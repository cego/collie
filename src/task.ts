// WARNING: membership is recorded, never inferred from a label: two Tasks may share a project prefix.
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { Context, DateTime, Effect, Layer, Schema, Semaphore, flow, Result } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { ARCHIVE } from "./archive";
import { HeldRecords, TaskWrites, dataVersion } from "./store-writes";
import type { ProjectRef } from "./project";
import { ProjectRef as ProjectRefSchema } from "./project";
import { nowIso } from "./time";
import { stringifyJson } from "./json";

export const TaskSchema = Schema.Struct({
  id: Schema.String,
  workspace: Schema.NullOr(Schema.String),
  label: Schema.String,
  cwd: Schema.String,
  root_pane: Schema.optionalKey(Schema.NullOr(Schema.String)),
  herd: Schema.optionalKey(Schema.NullOr(Schema.String)),
  created_at: Schema.String,
  // WARNING: read from the Task's card in collie_archive, never written with the record.
  archived_at: Schema.optionalKey(Schema.String),
  // WARNING: what the operator asked for before any Run existed, kept as they wrote it.
  instruction: Schema.optionalKey(Schema.String),
  // WARNING: a queued Task has no Run; this is what tells it from one whose Runs are all gone.
  queued_at: Schema.optionalKey(Schema.String),
  // WARNING: the branch its Runs merge into when they name none; absent is the default branch.
  onto: Schema.optionalKey(Schema.String),
  // WARNING: absent means unassigned, and older records are all unassigned.
  project: Schema.optionalKey(Schema.NullOr(ProjectRefSchema)),
  // WARNING: bumped by every filing or move, so a stale one is refused rather than applied.
  membership_seq: Schema.optionalKey(Schema.Finite),
  followed_at: Schema.optionalKey(Schema.String),
  followed_by: Schema.optionalKey(Schema.String),
  linear_project: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, name: Schema.String, url: Schema.String }),
  ),
  // WARNING: the Linear issue it was taken in for; relinking its Project never touches it.
  linear: Schema.optionalKey(
    Schema.Struct({
      workspace: Schema.String,
      issue: Schema.String,
      identifier: Schema.String,
      url: Schema.String,
    }),
  ),
});
export type TaskRecord = Schema.Schema.Type<typeof TaskSchema>;

const TaskJson = Schema.fromJsonString(TaskSchema);
const encodeTask = flow(Schema.encodeResult(TaskJson), Result.getOrThrow);
export const decodeTaskOption = Schema.decodeOption(TaskJson);

export type TaskChoice =
  | { readonly mode: "new" }
  | { readonly mode: "continue"; readonly task: TaskRecord };

export interface TasksApi {
  readonly get: (id: string) => Effect.Effect<TaskRecord | null>;
  readonly list: Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly listLive: Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly ofWorkspace: (workspace: string) => Effect.Effect<TaskRecord | null>;
  readonly put: (task: TaskRecord) => Effect.Effect<TaskRecord>;
  readonly getMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly remove: (id: string) => Effect.Effect<void>;
  readonly unsorted: Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly unsortedAmong: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<TaskRecord>>;
  readonly checkouts: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly task: string; readonly run: string; readonly path: string }>
  >;
  // WARNING: keyset-paged on (archived_at, task), so a Task revived between pages shifts none after it.
  readonly archived: (opts: {
    readonly project?: ProjectRef | undefined;
    readonly q?: string | undefined;
    readonly after?: { readonly at: number; readonly task: string } | undefined;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<ArchivedRow>>;
  // WARNING: held from reading a Task to writing it back, so two Runs cannot both replace its workspace.
  readonly locked: <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly lockedIfFree: <A, E, R>(
    id: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  // WARNING: every Task is written, or none is: one left elsewhere since its expected membership stops them all.
  readonly fileTogether: (
    filings: ReadonlyArray<{
      readonly id: string;
      readonly project: ProjectRef | null;
      readonly expected: number;
    }>,
  ) => Effect.Effect<{ readonly written: boolean; readonly filed: ReadonlyArray<Filing> }>;
}

export class Tasks extends Context.Service<Tasks, TasksApi>()("collie/Tasks") {}

export const TASKS = "collie/tasks";

export interface ArchivedRow {
  readonly task: string;
  readonly record: string;
  readonly archived_at: number;
  readonly run: string | null;
  readonly workflow: string | null;
  readonly runs: number;
  readonly ending: string | null;
  readonly mr: string | null;
  readonly archived_by: string | null;
  readonly merged_into: string | null;
  readonly merged_into_shared: string | null;
}

const likeOf = (q: string) =>
  `%${pipe_(q, Str.replaceAll("\\", String.raw`\\`), Str.replaceAll("%", String.raw`\%`), Str.replaceAll("_", String.raw`\_`))}%`;

interface TaskRow {
  readonly record: string;
  readonly archived_at: number | null;
}

const decoded = (rows: ReadonlyArray<TaskRow>) =>
  Arr.flatMap(rows, (row) =>
    Option.toArray(
      Option.map(decodeTaskOption(row.record), (task) =>
        row.archived_at === null
          ? task
          : { ...task, archived_at: DateTime.formatIso(DateTime.makeUnsafe(row.archived_at)) },
      ),
    ),
  );

const recordOf = (task: TaskRecord) => {
  const { archived_at: _, ...record } = task;
  return record;
};

export const tasksLayer = Layer.effect(Tasks)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const told = Option.getOrUndefined(yield* Effect.serviceOption(TaskWrites));
    const held = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
    const locks = new Map<string, Semaphore.Semaphore>();
    const lockOf = (id: string) => {
      const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
      locks.set(id, lock);
      return lock;
    };
    let localWrites = 0;
    let archiveMoves = 0;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        reactivity.registerUnsafe(ARCHIVE, () => {
          archiveMoves += 1;
        }),
      ),
      (off) => Effect.sync(off),
    );
    let liveCache:
      | {
          readonly version: number;
          readonly writes: number;
          readonly archives: number;
          readonly tasks: ReadonlyArray<TaskRecord>;
        }
      | undefined;
    const versionNow =
      held?.versionOf !== undefined
        ? held.versionOf(sql)
        : dataVersion(sql, held?.published).pipe(Effect.orDie);
    const readLive = sql<TaskRow>`
      SELECT record, archived_at
      FROM collie_tasks
      WHERE archived_at IS NULL
      ORDER BY created_at DESC
    `.pipe(Effect.map(decoded), Effect.orDie);
    const listLive = Effect.gen(function* () {
      const version = yield* versionNow;
      if (
        liveCache !== undefined &&
        liveCache.version === version &&
        liveCache.writes === localWrites &&
        liveCache.archives === archiveMoves
      ) {
        return liveCache.tasks;
      }
      const writesAt = localWrites;
      const archivesAt = archiveMoves;
      const tasks = yield* readLive;
      if (localWrites === writesAt && archiveMoves === archivesAt) {
        liveCache = { version, writes: writesAt, archives: archivesAt, tasks };
      }
      return tasks;
    });
    const changedAll = (ids: ReadonlyArray<string>) =>
      Effect.andThen(
        Effect.sync(() => {
          localWrites += 1;
          told?.(ids);
        }),
        reactivity.invalidate([TASKS]),
      );
    const changed = (id: string) => changedAll([id]);
    const putTask = (task: TaskRecord) => {
      const status = task.queued_at !== undefined ? "queued" : "active";
      return sql`
        INSERT INTO collie_tasks (id, record, workspace, created_at, project_installation, project_id, status, archived_at)
        VALUES (
          ${task.id}, ${encodeTask(recordOf(task))}, ${task.workspace}, ${task.created_at},
          ${task.project?.installation ?? null}, ${task.project?.id ?? null}, ${status},
          (SELECT archived_at FROM collie_archive WHERE task = ${task.id})
        )
        ON CONFLICT (id) DO UPDATE SET
          record = excluded.record, workspace = excluded.workspace,
          created_at = excluded.created_at,
          project_installation = excluded.project_installation,
          project_id = excluded.project_id, status = excluded.status
      `.pipe(Effect.andThen(changed(task.id)), Effect.as(task), Effect.orDie);
    };
    const getMany = (ids: ReadonlyArray<string>) =>
      sql<TaskRow>`
        SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
        WHERE id IN ${sql.in(ids)}
      `.pipe(Effect.map(decoded), Effect.orDie);
    return {
      get: (id) =>
        sql<TaskRow>`
          SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
          WHERE id = ${id}
        `.pipe(
          Effect.map((rows) => decoded(rows)[0] ?? null),
          Effect.orDie,
        ),
      list: sql<TaskRow>`
        SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
        ORDER BY created_at DESC
      `.pipe(Effect.map(decoded), Effect.orDie),
      listLive,
      ofWorkspace: (workspace) =>
        sql<TaskRow>`
          SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
          WHERE workspace = ${workspace} ORDER BY created_at DESC
        `.pipe(
          Effect.map((rows) => decoded(rows)[0] ?? null),
          Effect.orDie,
        ),
      put: putTask,
      getMany: (ids) => (ids.length === 0 ? Effect.succeed([]) : getMany(ids)),
      remove: (id) =>
        sql
          .withTransaction(
            Effect.andThen(
              sql`DELETE FROM collie_tasks WHERE id = ${id}`,
              sql`INSERT OR IGNORE INTO collie_forgotten_tasks (task) VALUES (${id})`,
            ),
          )
          .pipe(Effect.andThen(changed(id)), Effect.orDie),
      unsorted: sql<TaskRow>`
        SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
        WHERE collie_tasks.archived_at IS NULL AND project_id IS NULL
        ORDER BY created_at DESC
      `.pipe(Effect.map(decoded), Effect.orDie),
      unsortedAmong: (ids) =>
        ids.length === 0
          ? Effect.succeed([])
          : sql<TaskRow>`
              SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN collie_archive ON task = id
              WHERE id IN ${sql.in(ids)} AND collie_tasks.archived_at IS NULL AND project_id IS NULL
              ORDER BY created_at DESC
            `.pipe(Effect.map(decoded), Effect.orDie),
      checkouts: (ids) =>
        ids.length === 0
          ? Effect.succeed([])
          : sql<{
              readonly task: string;
              readonly run: string;
              readonly cwd: string | null;
              readonly worktree: string | null;
            }>`
              SELECT task, run, json_extract(checkout, '$.cwd') AS cwd,
                json_extract(checkout, '$.worktree.path') AS worktree
              FROM collie_runs WHERE task IN ${sql.in(ids)} AND json_valid(checkout)
            `.pipe(
              Effect.map(
                Arr.flatMap(({ task, run, cwd, worktree }) =>
                  Arr.map(
                    Arr.dedupe(Arr.filter([cwd, worktree], (path) => path !== null)),
                    (path) => ({ task, run, path }),
                  ),
                ),
              ),
              Effect.orDie,
            ),
      archived: ({ project, q, after, limit }) =>
        sql<ArchivedRow>`
          SELECT archive.task, tasks.record, archive.archived_at, newest.run, newest.workflow,
            archive.ending, archive.mr, archive.archived_by, archive.merged_into,
            archive.merged_into_shared,
            (SELECT count(*) FROM collie_runs WHERE task = archive.task) AS runs
          FROM collie_archive archive
          JOIN collie_tasks tasks ON tasks.id = archive.task
          LEFT JOIN collie_runs newest ON newest.run = (
            SELECT run FROM collie_runs WHERE task = archive.task
            ORDER BY admitted DESC, run DESC LIMIT 1
          )
          WHERE ${sql.and([
            sql`archive.archived_at IS NOT NULL`,
            after === undefined
              ? sql`1`
              : sql`(archive.archived_at, archive.task) < (${after.at}, ${after.task})`,
            project === undefined
              ? sql`1`
              : sql`tasks.project_installation = ${project.installation}
                  AND tasks.project_id = ${project.id}`,
            q === undefined
              ? sql`1`
              : // oxlint-disable-next-line collie/no-json-extract-in-where -- typed search over a page of archived Tasks; a leading % needs a scan anyway.
                sql`(json_extract(tasks.record, '$.label') LIKE ${likeOf(q)} ESCAPE '\\'
                  OR archive.mr LIKE ${likeOf(q)} ESCAPE '\\'
                  OR archive.ending LIKE ${likeOf(q)} ESCAPE '\\')`,
          ])}
          ORDER BY archive.archived_at DESC, archive.task DESC LIMIT ${limit}
        `.pipe(Effect.orDie),
      locked: (id, effect) => Effect.suspend(() => lockOf(id).withPermits(1)(effect)),
      lockedIfFree: (id, effect) =>
        Effect.suspend(() => lockOf(id).withPermitsIfAvailable(1)(effect)),
      fileTogether: (filings) => {
        const ids = Arr.sort(Arr.dedupe(Arr.map(filings, (one) => one.id)), Order.String);
        const together = sql
          .withTransaction(
            Effect.gen(function* () {
              const found = new Map(
                Arr.map(yield* getMany(ids), (task) => [task.id, task] as const),
              );
              const stale = Arr.flatMap(filings, (one) => {
                const task = found.get(one.id);
                if (task === undefined) {
                  const missing: Filing = {
                    task: one.id,
                    result: "missing",
                    membership: { project: null, seq: 0 },
                  };
                  return [missing];
                }
                const current = membershipOf(task);
                const moved: Filing = { task: one.id, result: "stale", membership: current };
                return current.seq === one.expected ? [] : [moved];
              });
              if (stale.length > 0) {
                return { written: false, filed: stale };
              }
              const filed: Array<Filing> = [];
              for (const one of filings) {
                const task = found.get(one.id);
                if (task === undefined) {
                  continue;
                }
                const current = membershipOf(task);
                const next = { ...task, project: one.project, membership_seq: current.seq + 1 };
                found.set(one.id, next);
                filed.push({
                  task: one.id,
                  result: "filed",
                  membership: membershipOf(next),
                  was: current.project,
                });
              }
              const rows = Arr.map(ids, (id) => {
                const task = found.get(id);
                return {
                  id,
                  record: task === undefined ? null : encodeTask(recordOf(task)),
                  installation: task?.project?.installation ?? null,
                  project: task?.project?.id ?? null,
                };
              });
              yield* sql`
              UPDATE collie_tasks SET record = moved.record,
                project_installation = moved.installation, project_id = moved.project
              FROM (
                SELECT value ->> 'id' AS id, value ->> 'record' AS record,
                  value ->> 'installation' AS installation, value ->> 'project' AS project
                FROM json_each(${stringifyJson(rows)})
              ) AS moved
              WHERE collie_tasks.id = moved.id
            `;
              return { written: true, filed };
            }),
          )
          .pipe(Effect.orDie);
        return Arr.reduce(
          ids,
          Effect.tap(together, (done) => (done.written ? changedAll(ids) : Effect.void)),
          (inner, id) => Effect.suspend(() => lockOf(id).withPermits(1)(inner)),
        );
      },
    } satisfies TasksApi;
  }),
);

export const readTask = (id: string) => Tasks.use((tasks) => tasks.get(id));
export const readTasks = (ids: ReadonlyArray<string>) => Tasks.use((tasks) => tasks.getMany(ids));

export const listTasks = Tasks.use((tasks) => tasks.list);

export const unsortedTasks = (among?: ReadonlyArray<string>) =>
  Tasks.use((tasks) => (among === undefined ? tasks.unsorted : tasks.unsortedAmong(among)));

export const checkoutsOfTasks = (ids: ReadonlyArray<string>) =>
  Tasks.use((tasks) => tasks.checkouts(ids));

export const listLiveTasks = Tasks.use((tasks) => tasks.listLive);

export const isOpen = (task: TaskRecord) =>
  task.workspace === null && task.archived_at === undefined;

export const isQueued = (task: TaskRecord) => task.queued_at !== undefined;
export const isArchivableQueued = (task: TaskRecord) =>
  isQueued(task) && task.archived_at === undefined;
export const isFollowing = (task: TaskRecord) => task.followed_at !== undefined;
export const membershipOf = (task: TaskRecord) => ({
  project: task.project ?? null,
  seq: task.membership_seq ?? 0,
});
export interface Membership {
  readonly project: ProjectRef | null;
  readonly seq: number;
}
export const FilingSchema = Schema.Struct({
  task: Schema.String,
  result: Schema.Literals(["filed", "already", "stale", "archived", "missing", "unavailable"]),
  // WARNING: what the entry left behind, or what it found instead when it was stale.
  membership: Schema.Struct({ project: Schema.NullOr(ProjectRefSchema), seq: Schema.Finite }),
  was: Schema.optionalKey(Schema.NullOr(ProjectRefSchema)),
});
export type Filing = typeof FilingSchema.Type;
export const sameProject = (a: ProjectRef | null, b: ProjectRef | null) =>
  a === null ? b === null : b !== null && a.installation === b.installation && a.id === b.id;
// WARNING: an expected seq is the operator's view of the membership; a move that names another loses to the one that won.
export const fileTask = (opts: {
  readonly id: string;
  readonly project: ProjectRef | null;
  readonly expected?: number | undefined;
}) =>
  Tasks.use((tasks) =>
    tasks.locked(
      opts.id,
      Effect.gen(function* () {
        const task = yield* tasks.get(opts.id);
        if (task === null) {
          return {
            task: opts.id,
            result: "missing",
            membership: { project: null, seq: 0 },
          } satisfies Filing;
        }
        const current = membershipOf(task);
        // WARNING: a send asked again after it landed finds the Task where it meant it, whatever membership it named.
        if (sameProject(current.project, opts.project)) {
          return { task: opts.id, result: "already", membership: current } satisfies Filing;
        }
        if (opts.expected !== undefined && opts.expected !== current.seq) {
          return { task: opts.id, result: "stale", membership: current } satisfies Filing;
        }
        const next = {
          ...task,
          project: opts.project,
          membership_seq: current.seq + 1,
        } satisfies TaskRecord;
        yield* tasks.put(next);
        return {
          task: opts.id,
          result: "filed",
          membership: membershipOf(next),
          was: current.project,
        } satisfies Filing;
      }),
    ),
  );
export const followTask = (id: string, by: string) =>
  Tasks.use((tasks) =>
    tasks.locked(
      id,
      Effect.gen(function* () {
        const task = yield* tasks.get(id);
        return task === null
          ? null
          : yield* tasks.put({ ...task, followed_at: yield* nowIso, followed_by: by });
      }),
    ),
  );
export const unfollowTask = (id: string) =>
  Tasks.use((tasks) =>
    tasks.locked(
      id,
      Effect.gen(function* () {
        const task = yield* tasks.get(id);
        if (task === null) {
          return null;
        }
        // WARNING: the key goes, not to undefined: a Task's JSON refuses undefined where a string is optional.
        const next = { ...task };
        delete next.followed_at;
        delete next.followed_by;
        return yield* tasks.put(next);
      }),
    ),
  );

export const queuedLabel = (instruction: string) =>
  pipe_(Str.split(Str.trim(instruction), "\n")[0] ?? "", Str.slice(0, 72));

export const taskOfWorkspace = (workspaceId: string | null) =>
  workspaceId ? Tasks.use((tasks) => tasks.ofWorkspace(workspaceId)) : Effect.succeed(null);

export const writeTask = (task: TaskRecord) => Tasks.use((tasks) => tasks.put(task));

export const removeTask = (id: string) => Tasks.use((tasks) => tasks.remove(id));

export const withTaskLock = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
  Tasks.use((tasks) => tasks.locked(id, effect));

export const withTaskLockIfFree = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
  Tasks.use((tasks) => tasks.lockedIfFree(id, effect));

export const newTask = Effect.fn("task.newTask")(function* (opts: {
  readonly workspace: string | null;
  readonly label: string;
  readonly cwd: string;
  readonly rootPane?: string | null;
  readonly herd: string | null;
}) {
  return {
    id: `task-${pipe_(yield* (yield* SecureRandom.SecureRandom).uuidV4(), Str.slice(0, 8))}`,
    workspace: opts.workspace,
    label: opts.label,
    cwd: opts.cwd,
    root_pane: opts.rootPane ?? null,
    herd: opts.herd,
    created_at: yield* nowIso,
  } satisfies TaskRecord;
});

export const newQueuedTask = Effect.fn("task.newQueuedTask")(function* (opts: {
  readonly instruction: string;
  readonly label?: string | undefined;
  readonly cwd: string;
  readonly herd?: string | null;
  readonly onto?: string | undefined;
}) {
  const now = yield* nowIso;
  const queued: TaskRecord = {
    id: `task-${pipe_(yield* (yield* SecureRandom.SecureRandom).uuidV4(), Str.slice(0, 8))}`,
    workspace: null,
    label: opts.label ?? queuedLabel(opts.instruction),
    cwd: opts.cwd,
    root_pane: null,
    herd: opts.herd ?? null,
    created_at: now,
    instruction: opts.instruction,
    queued_at: now,
  };
  return opts.onto === undefined || opts.onto === "" ? queued : { ...queued, onto: opts.onto };
});
