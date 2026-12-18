import { cardRowsLayer } from "./card-rows";
import type { CardRows } from "./card-rows";
import { mergeRequestsLayer } from "./merge-requests";
import type { MergeRequests } from "./merge-requests";
import { moduleRevisionsLayer } from "./module-revisions";
import type { ModuleRevisions } from "./module-revisions";
import { branchesLayer } from "./branches";
import type { Branches } from "./branches";
import { connectionRowsLayer } from "./connection-rows";
import type { ConnectionRows } from "./connection-rows";
import { Config, Context, Effect, FileSystem, Layer, Option } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { launchesLayer } from "./launches";
import type { Launches } from "./launches";
import { deliveriesLayer } from "./steering";
import type { Deliveries } from "./steering";
import { storeLayer } from "./store";
import { proposalsLayer } from "./proposals";
import type { Proposals } from "./proposals";
import { registeredLayer } from "./registry";
import type { Registered } from "./registry";
import { tasksLayer } from "./task";
import type { Tasks } from "./task";
import { taskContextLayer } from "./task-context";
import type { TaskContext } from "./task-context";
import { projectsLayer } from "./project";
import type { Projects } from "./project";
import { commitmentsLayer } from "./commitments";
import type { Commitments } from "./commitments";
import { managerLogLayer } from "./manager-log";
import type { ManagerLog } from "./manager-log";
import { artefactsLayer } from "./artefacts";
import type { Artefacts } from "./artefacts";
import { runRecordsLayer } from "./run-records";
import { linearIndexLayer } from "./linear-index";
import type { LinearIndex } from "./linear-index";
import type { RunRecords } from "./run-records";

export type Records =
  | Deliveries
  | Launches
  | Proposals
  | Registered
  | Tasks
  | TaskContext
  | Projects
  | Commitments
  | ManagerLog
  | Artefacts
  | RunRecords
  | CardRows
  | MergeRequests
  | ModuleRevisions
  | Branches
  | ConnectionRows
  | LinearIndex;

// WARNING: fresh, or a nested provide would reuse the outer connection.
export const recordsLayer = Layer.fresh(
  Layer.mergeAll(
    deliveriesLayer,
    launchesLayer,
    proposalsLayer,
    registeredLayer,
    tasksLayer,
    taskContextLayer,
    projectsLayer,
    commitmentsLayer,
    managerLogLayer,
    artefactsLayer,
    runRecordsLayer,
    cardRowsLayer,
    mergeRequestsLayer,
    moduleRevisionsLayer,
    branchesLayer,
    connectionRowsLayer,
    linearIndexLayer,
  ),
);

const fastSqlite = Config.Boolean("COLLIE_TEST_FAST_SQLITE").pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);

export const hostDatabase = (stateDir: string, options?: { readonly readonly?: boolean }) =>
  SqliteClient.layer({ filename: `${stateDir}/host.db`, ...options }).pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const sql = Context.get(context, SqlClient.SqlClient);
        const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
        if (!options?.readonly && Option.isSome(fs)) {
          yield* fs.value.chmod(`${stateDir}/host.db`, 0o600).pipe(Effect.ignore);
        }
        if (!options?.readonly && (yield* fastSqlite)) {
          // WARNING: never a journal_mode change: it needs the file to itself, and a second connection in this process waits out its busy timeout.
          yield* sql.unsafe("PRAGMA synchronous = OFF");
          return;
        }
        yield* sql.unsafe(`PRAGMA mmap_size = ${2 ** 30}`);
      }),
    ),
  );

export const recordsAt = (stateDir: string) =>
  recordsLayer.pipe(
    Layer.provideMerge(storeLayer(stateDir)),
    Layer.provideMerge(Layer.orDie(hostDatabase(stateDir))),
    Layer.provideMerge(Reactivity.layer),
  );

export const recordsReadLayer = (stateDir: string) =>
  recordsLayer.pipe(
    Layer.provide(Layer.orDie(hostDatabase(stateDir, { readonly: true }))),
    Layer.provide(Reactivity.layer),
  );
