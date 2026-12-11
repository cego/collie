import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Option, Result } from "effect";
import type { PluginEnv } from "./env";
import { linearCredentials, linearOverview } from "./linear";
import { readProject } from "./project";
import { forgeIdentity, projectRepositories, projectsRoot } from "./projects";
import type { LinearLink } from "./project";
import { DESCRIPTION_LIMIT } from "./project-model";
import type { DescriptionSource } from "./project-model";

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

const noRepository: DescriptionSource = {
  kind: "readme",
  name: "its repository",
  source: "readme:",
  reason: "the Project names no repository; name one to offer the README.md of its checkout",
};

const readmeSource = Effect.fn("ProjectSources.readme")(function* (
  env: PluginEnv,
  given: string | undefined,
) {
  if (given === undefined) {
    return noRepository;
  }
  const identity = yield* forgeIdentity(env, given);
  if ("error" in identity) {
    return { ...noRepository, reason: identity.error } satisfies DescriptionSource;
  }
  const { repository } = identity;
  const name = pipe(
    repository,
    Str.split("/"),
    Arr.last,
    Option.getOrElse(() => repository),
  );
  const checkout = Arr.findFirst(
    yield* projectRepositories(env, []),
    (one) => one.repository === repository,
  );
  if (Option.isNone(checkout)) {
    const root = (yield* projectsRoot(env)).path;
    return offered(
      "readme",
      name,
      Result.fail({ message: `there is no checkout of ${repository} under ${root}` }),
    );
  }
  const dir = checkout.value.path;
  const text = yield* (yield* FileSystem.FileSystem).readFileString(`${dir}/README.md`).pipe(
    Effect.mapError(() => ({ message: `there is no README.md in ${dir}` })),
    Effect.result,
  );
  return offered("readme", name, text);
});

export const descriptionSources = Effect.fn("ProjectSources.read")(function* (
  env: PluginEnv,
  asked: { readonly project?: string | undefined; readonly repository?: string | undefined },
) {
  if (asked.project === undefined) {
    return [yield* readmeSource(env, asked.repository)];
  }
  const project = yield* readProject(asked.project);
  if (project === null) {
    return null;
  }
  const linear = project.linear === undefined ? [] : [yield* linearSource(env, project.linear)];
  return [...linear, yield* readmeSource(env, asked.repository ?? project.repository)];
});
