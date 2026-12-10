import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { PluginEnv } from "./env";
import { linearCredentials, linearOverview } from "./linear";
import { readProject } from "./project";
import type { LinearLink } from "./project";
import { DESCRIPTION_LIMIT } from "./project-model";
import type { DescriptionSource } from "./project-model";
import { listTasks } from "./task";

const offered = (
  kind: DescriptionSource["kind"],
  name: string,
  read: Result.Result<string, { readonly message: string; readonly fix?: string }>,
) => {
  const source = `${kind}:${name}`;
  if (Result.isFailure(read)) {
    const why =
      read.failure.fix === undefined
        ? read.failure.message
        : `${read.failure.message}. Fix: ${read.failure.fix}`;
    return { kind, name, source, reason: why } satisfies DescriptionSource;
  }
  const length = Arr.fromIterable(read.success).length;
  return length > DESCRIPTION_LIMIT
    ? ({
        kind,
        name,
        source,
        reason: `it is ${length} characters, and a description holds at most ${DESCRIPTION_LIMIT}`,
      } satisfies DescriptionSource)
    : ({ kind, name, source, text: read.success } satisfies DescriptionSource);
};

const linearSource = (env: PluginEnv, link: LinearLink) =>
  linearCredentials(env).pipe(
    Effect.flatMap((creds) => linearOverview(creds, link)),
    Effect.result,
    Effect.map((read) => offered("linear", link.name, read)),
  );

const Placed = Schema.Struct({
  cwd: Schema.String,
  worktree: Schema.NullOr(Schema.Struct({ path: Schema.String })),
});
const decodePlaced = Schema.decodeUnknownOption(Schema.fromJsonString(Placed));

const readmeSource = Effect.fn("ProjectSources.readme")(function* (project: string) {
  const tasks = Arr.filterMap(yield* listTasks, (task) =>
    task.project?.id === project ? Result.succeed(task.id) : Result.failVoid,
  );
  if (tasks.length === 0) {
    return [];
  }
  const sql = yield* SqlClient.SqlClient;
  const [latest] = yield* sql<{ readonly project: string; readonly checkout: string | null }>`
    SELECT project, checkout FROM collie_runs WHERE task IN ${sql.in(tasks)}
    ORDER BY admitted DESC, run DESC LIMIT 1
  `.pipe(Effect.orDie);
  if (latest === undefined) {
    return [];
  }
  const placed = decodePlaced(latest.checkout ?? "");
  const dir = Option.match(placed, {
    onNone: () => latest.project,
    onSome: (one) => one.worktree?.path ?? one.cwd,
  });
  const repo = pipe(
    latest.project,
    Str.split("/"),
    Arr.filter(Str.isNonEmpty),
    Arr.last,
    Option.getOrElse(() => dir),
  );
  const text = yield* (yield* FileSystem.FileSystem).readFileString(`${dir}/README.md`).pipe(
    Effect.mapError(() => ({ message: `there is no README.md in ${dir}` })),
    Effect.result,
  );
  return [offered("readme", repo, text)];
});

export const descriptionSources = Effect.fn("ProjectSources.read")(function* (
  env: PluginEnv,
  id: string,
) {
  const project = yield* readProject(id);
  if (project === null) {
    return null;
  }
  const linear = project.linear === undefined ? [] : [yield* linearSource(env, project.linear)];
  return [...linear, ...(yield* readmeSource(id))];
});
