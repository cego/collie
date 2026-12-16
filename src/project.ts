import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  Semaphore,
  Result,
  flow,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { HeldRecords, dataVersion } from "./store-writes";
import { nowIso } from "./time";
import { ProjectDescription, SharedBranch } from "./project-model";
import type { ShipGrant } from "./shipping";
export const PROJECTS = "collie/projects";
// WARNING: a Task's membership is qualified, because two installations' Project ids may collide.
export const ProjectRef = Schema.Struct({
  installation: Schema.String,
  id: Schema.String,
});
export type ProjectRef = typeof ProjectRef.Type;
// WARNING: a link is planning context only; changing it touches no Task, Run or issue link.
export const LinearLink = Schema.Struct({
  workspace: Schema.String,
  workspace_key: Schema.String,
  workspace_name: Schema.String,
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
});
export type LinearLink = typeof LinearLink.Type;
export const ProjectOrigin = Schema.Struct({
  suggestion: Schema.String,
  by: Schema.String,
  auto: Schema.Boolean,
  moved: Schema.Array(Schema.String),
});
export type ProjectOrigin = typeof ProjectOrigin.Type;
export const ManagerOverride = Schema.Struct({
  agent: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  fallbacks: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ManagerOverride = typeof ManagerOverride.Type;
export const GRANT_KINDS = [
  "start",
  "follow_up",
  "heal",
  "answer",
  "past_usage",
  "merge_shared",
] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];
export const LOCKED_GRANTS = [
  "merge_default",
  "release",
  "stage",
] as const satisfies ReadonlyArray<ShipGrant>;
export const isLocked = (kind: string) => Arr.some(LOCKED_GRANTS, (locked) => locked === kind);
export const GRANT_LABELS: Record<GrantKind, string> = {
  start: "Start work",
  follow_up: "Follow up",
  heal: "Heal stuck Runs",
  answer: "Answer Run questions",
  past_usage: "Keep going past usage limits",
  merge_shared: "Merge into a shared branch",
};
export const Grant = Schema.Literals(["own", "ask"]);
export type Grant = typeof Grant.Type;
export const ManagerGrants = Schema.Struct({
  start: Grant,
  follow_up: Grant,
  heal: Grant,
  answer: Grant,
  past_usage: Grant,
  merge_shared: Schema.optionalKey(Grant),
  locked: Schema.Array(Schema.Literals(LOCKED_GRANTS)),
}).annotate({ identifier: "ManagerGrants" });
export type ManagerGrants = typeof ManagerGrants.Type;
// WARNING: kept as strings, so a kind or value a later host writes survives this one's read and write.
const StoredGrants = Schema.Record(Schema.String, Schema.String);
export const grantOf = (project: Pick<ProjectRecord, "grants">, kind: GrantKind | ShipGrant) => {
  const grant: Grant = isLocked(kind) || project.grants?.[kind] === "ask" ? "ask" : "own";
  return grant;
};
export const grantsOf = (project: Pick<ProjectRecord, "grants">) => {
  const returned: ManagerGrants = {
    start: grantOf(project, "start"),
    follow_up: grantOf(project, "follow_up"),
    heal: grantOf(project, "heal"),
    answer: grantOf(project, "answer"),
    past_usage: grantOf(project, "past_usage"),
    merge_shared: grantOf(project, "merge_shared"),
    locked: LOCKED_GRANTS,
  };
  return returned;
};
export const ProjectGrants = Schema.Struct({
  name: Schema.String,
  grants: StoredGrants,
  locked: Schema.Array(Schema.String),
});
export type ProjectGrants = typeof ProjectGrants.Type;
export const projectGrants = (record: ProjectRecord | null) => {
  const returned: ProjectGrants | null =
    record === null || isArchived(record)
      ? null
      : {
          name: record.name,
          grants: record.grants ?? {},
          locked: LOCKED_GRANTS,
        };
  return returned;
};
export const grantsLine = (project: Pick<ProjectRecord, "grants">) => {
  const grants = grantsOf(project);
  return `${Arr.join(
    Arr.map(GRANT_KINDS, (kind) => `${kind}: ${grants[kind]}`),
    ", ",
  )}; ${Arr.join(grants.locked, ", ")} stay the human's`;
};
export const QuietHours = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
});
export const CHECK_INS = ["off", "30m", "2h"] as const;
export const WakePolicy = Schema.Struct({
  routine: Schema.optionalKey(Schema.Literals(["warm", "next"])),
  quiet: Schema.optionalKey(QuietHours),
  checkIn: Schema.optionalKey(Schema.Literals(CHECK_INS)),
  paused: Schema.optionalKey(Schema.Boolean),
});
export type WakePolicy = typeof WakePolicy.Type;
export const ReleasePolicy = Schema.Literals(["manual", "automatic"]).annotate({
  identifier: "ReleasePolicy",
});
export type ReleasePolicy = typeof ReleasePolicy.Type;
export const releasePolicyOf = (project?: Pick<ProjectRecord, "release"> | null) => {
  const returned: ReleasePolicy = project?.release ?? "manual";
  return returned;
};
export const ProjectSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  created_at: Schema.String,
  starred_at: Schema.optionalKey(Schema.String),
  unstarred_at: Schema.optionalKey(Schema.String),
  archived_at: Schema.optionalKey(Schema.String),
  linear: Schema.optionalKey(LinearLink),
  repository: Schema.optionalKey(Schema.String),
  forge: Schema.optionalKey(Schema.Literals(["github", "gitlab"])),
  origin: Schema.optionalKey(ProjectOrigin),
  description: Schema.optionalKey(ProjectDescription),
  manager: Schema.optionalKey(ManagerOverride),
  wake: Schema.optionalKey(WakePolicy),
  grants: Schema.optionalKey(StoredGrants),
  release: Schema.optionalKey(ReleasePolicy),
  shared_branches: Schema.optionalKey(Schema.Array(SharedBranch)),
});
export type ProjectRecord = Schema.Schema.Type<typeof ProjectSchema>;
const ProjectJson = Schema.fromJsonString(ProjectSchema);
const encodeProject = flow(Schema.encodeResult(ProjectJson), Result.getOrThrow);
export const decodeProjectOption = Schema.decodeOption(ProjectJson);
export interface ProjectsApi {
  readonly get: (id: string) => Effect.Effect<ProjectRecord | null>;
  readonly list: Effect.Effect<ReadonlyArray<ProjectRecord>>;
  readonly put: (project: ProjectRecord) => Effect.Effect<ProjectRecord>;
  // WARNING: held from reading a Project to writing it back, so a star and an archive cannot lose each other.
  readonly locked: <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly dismissed: (keys: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
  readonly dismiss: (key: string, by: string, at: string) => Effect.Effect<void>;
}
export class Projects extends Context.Service<Projects, ProjectsApi>()("collie/Projects") {}
// WARNING: a confirm holds its Project from the base check to the write, through an executor that locks it too.
const HeldProjects = Context.Reference<ReadonlySet<string>>("collie/HeldProjects", {
  defaultValue: () => new Set(),
});
const decoded = (rows: ReadonlyArray<{ readonly record: string }>) =>
  Arr.flatMap(rows, (row) => Option.toArray(decodeProjectOption(row.record)));
export const projectsLayer = Layer.effect(Projects)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const held = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
    const locks = new Map<string, Semaphore.Semaphore>();
    const lockOf = (id: string) => {
      const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
      locks.set(id, lock);
      return lock;
    };
    // WARNING: a record carries its description, up to 32 KB, so every board pass decoding the list is kept to passes where a Project changed; data_version misses this connection's own writes, which localWrites counts.
    let localWrites = 0;
    let listCache:
      | {
          readonly version: number;
          readonly writes: number;
          readonly projects: ReadonlyArray<ProjectRecord>;
        }
      | undefined;
    const versionNow =
      held?.versionOf !== undefined
        ? held.versionOf(sql)
        : dataVersion(sql, held?.published).pipe(Effect.orDie);
    const readList = sql<{ readonly record: string }>`
      SELECT record FROM collie_projects ORDER BY created_at DESC
    `.pipe(Effect.map(decoded), Effect.orDie);
    const list = Effect.gen(function* () {
      const version = yield* versionNow;
      if (
        listCache !== undefined &&
        listCache.version === version &&
        listCache.writes === localWrites
      ) {
        return listCache.projects;
      }
      const writesAt = localWrites;
      const projects = yield* readList;
      if (localWrites === writesAt) {
        listCache = { version, writes: writesAt, projects };
      }
      return projects;
    });
    return {
      get: (id) =>
        sql<{
          readonly record: string;
        }>`SELECT record FROM collie_projects WHERE id = ${id}`.pipe(
          Effect.map((rows) => decoded(rows)[0] ?? null),
          Effect.orDie,
        ),
      list,
      put: (project) =>
        sql`
          INSERT INTO collie_projects (id, record) VALUES (${project.id}, ${encodeProject(project)})
          ON CONFLICT (id) DO UPDATE SET record = excluded.record
        `.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              localWrites += 1;
            }),
          ),
          Effect.andThen(reactivity.invalidate([PROJECTS])),
          Effect.as(project),
          Effect.orDie,
        ),
      locked: (id, effect) =>
        Effect.flatMap(HeldProjects, (held) =>
          held.has(id)
            ? effect
            : lockOf(id).withPermits(1)(
                Effect.provideService(effect, HeldProjects, new Set([...held, id])),
              ),
        ),
      dismissed: (keys) =>
        keys.length === 0
          ? Effect.succeed([])
          : sql<{ readonly key: string }>`
              SELECT key FROM collie_suggestion_dismissals WHERE key IN ${sql.in(keys)}
            `.pipe(Effect.map(Arr.map((row) => row.key)), Effect.orDie),
      dismiss: (key, by, at) =>
        sql`
          INSERT OR IGNORE INTO collie_suggestion_dismissals (key, by, at) VALUES (${key}, ${by}, ${at})
        `.pipe(Effect.andThen(reactivity.invalidate([PROJECTS])), Effect.orDie),
    } satisfies ProjectsApi;
  }),
);
export const readProject = (id: string) => Projects.use((projects) => projects.get(id));
export const listProjects = Projects.use((projects) => projects.list);
export const writeProject = (project: ProjectRecord) =>
  Projects.use((projects) => projects.put(project));
export const withProjectLock = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
  Projects.use((projects) => projects.locked(id, effect));
export const dismissedSuggestions = (keys: ReadonlyArray<string>) =>
  Projects.use((projects) => projects.dismissed(keys));
export const dismissSuggestion = (key: string, by: string, at: string) =>
  Projects.use((projects) => projects.dismiss(key, by, at));
export const isStarred = (project: ProjectRecord) => project.starred_at !== undefined;
export const isArchived = (project: ProjectRecord) => project.archived_at !== undefined;
export const newProject = Effect.fn("project.newProject")(function* (opts: {
  readonly name: string;
}) {
  return {
    id: `project-${pipe_(yield* (yield* SecureRandom.SecureRandom).uuidV4(), Str.slice(0, 8))}`,
    name: opts.name,
    created_at: yield* nowIso,
  } satisfies ProjectRecord;
});
export const hostInstallation = Effect.fn("project.hostInstallation")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const known = Str.trim(
    yield* fs.readFileString(`${stateDir}/installation`).pipe(Effect.orElseSucceed(() => "")),
  );
  return known === "" ? null : known;
});
