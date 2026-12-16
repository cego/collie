import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Data, Effect, FileSystem, Path, Schema } from "effect";
import { WORK_DOMAINS, isWorkDomain } from "./settings";
import type { WorkDomain } from "./settings";

export const PROJECT_CONFIG_FILE = ".collie/project.json";

export class ProjectConfigError extends Data.TaggedError("ProjectConfigError")<{
  readonly file: string;
  readonly why: string;
}> {
  override get message() {
    return `${this.file}: ${this.why}`;
  }
}

export interface PackageManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly workspaces?: Schema.Json;
}

export interface RepoSnapshot {
  readonly entries: ReadonlyArray<string>;
  readonly packageJson?: PackageManifest | null;
  readonly hasGithubWorkflows?: boolean;
}

const ProjectConfigJson = Schema.fromJsonString(
  Schema.Struct({
    domain: Schema.optionalKey(Schema.String),
  }),
);

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    workspaces: Schema.optionalKey(Schema.Json),
  }),
);

const MONOREPO_MARKERS = new Set([
  "pnpm-workspace.yaml",
  "pnpm-workspace.yml",
  "lerna.json",
  "nx.json",
  "turbo.json",
  "rush.json",
]);

const FRONTEND_CONFIG_EXACT = new Set([
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.cjs",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
  "next.config.ts",
  "next.config.js",
  "next.config.mjs",
  "next.config.cjs",
  "astro.config.ts",
  "astro.config.js",
  "astro.config.mjs",
  "astro.config.cjs",
  "svelte.config.js",
  "svelte.config.ts",
  "svelte.config.mjs",
  "tailwind.config.ts",
  "tailwind.config.js",
  "tailwind.config.mjs",
  "tailwind.config.cjs",
  "vue.config.js",
  "vue.config.ts",
  "angular.json",
  "remix.config.js",
  "remix.config.ts",
  "gatsby-config.js",
  "gatsby-config.ts",
]);

const FRONTEND_PACKAGES = new Set([
  "nuxt",
  "vue",
  "react",
  "react-dom",
  "next",
  "astro",
  "svelte",
  "@sveltejs/kit",
  "solid-js",
  "preact",
  "@angular/core",
  "@remix-run/react",
  "gatsby",
  "@builder.io/qwik",
  "tailwindcss",
  "@tailwindcss/vite",
  "@tailwindcss/postcss",
  "vite",
  "@nuxt/ui",
  "@nuxtjs/tailwindcss",
]);

const BACKEND_PACKAGES = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "elysia",
  "@nestjs/core",
  "@hapi/hapi",
  "restify",
  "@adonisjs/core",
  "@apollo/server",
  "apollo-server",
  "graphql-yoga",
  "moleculer",
]);

const BACKEND_FILES_EXACT = new Set([
  "go.mod",
  "Cargo.toml",
  "composer.json",
  "artisan",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "Pipfile",
  "poetry.lock",
  "manage.py",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "Gemfile",
  "mix.exs",
  "openapi.yaml",
  "openapi.yml",
  "openapi.json",
  "swagger.yaml",
  "swagger.yml",
  "swagger.json",
]);

const BACKEND_SUFFIXES = [".csproj", ".fsproj", ".sln"] as const;

const STRONG_DEVOPS_FILES_EXACT = new Set([
  "Chart.yaml",
  "Chart.yml",
  "kustomization.yaml",
  "kustomization.yml",
  "Kustomization",
  "helmfile.yaml",
  "helmfile.yml",
  "skaffold.yaml",
  "skaffold.yml",
  "Tiltfile",
  "ansible.cfg",
  "playbook.yml",
  "playbook.yaml",
  "site.yml",
  "site.yaml",
  "terragrunt.hcl",
  "Pulumi.yaml",
  "Pulumi.yml",
  "Vagrantfile",
]);

const STRONG_DEVOPS_SUFFIXES = [".tf", ".tf.json", ".pkr.hcl", ".nomad"] as const;

const CI_DOCKER_FILES_EXACT = new Set([
  "Dockerfile",
  "Containerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  ".gitlab-ci.yml",
  ".gitlab-ci.yaml",
  "Jenkinsfile",
  ".circleci",
  ".buildkite",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
]);

const hasWorkspaces = (pkg: PackageManifest | null | undefined) =>
  pkg !== null && pkg !== undefined && pkg.workspaces !== undefined && pkg.workspaces !== null;

export const classifyRepoDomain: (snapshot: RepoSnapshot) => WorkDomain = (snapshot) => {
  const entries = snapshot.entries;
  const isMonorepo =
    Arr.some(entries, (entry) => MONOREPO_MARKERS.has(entry)) ||
    hasWorkspaces(snapshot.packageJson);
  if (isMonorepo) {
    return "general";
  }

  const pkgDeps = [
    ...Rec.keys(snapshot.packageJson?.dependencies ?? {}),
    ...Rec.keys(snapshot.packageJson?.devDependencies ?? {}),
  ];

  const hasFrontend =
    Arr.some(entries, (entry) => FRONTEND_CONFIG_EXACT.has(entry)) ||
    Arr.some(pkgDeps, (dep) => FRONTEND_PACKAGES.has(dep));

  const hasBackend =
    Arr.some(
      entries,
      (entry) =>
        BACKEND_FILES_EXACT.has(entry) ||
        Arr.some(BACKEND_SUFFIXES, (suffix) => pipe(entry, Str.endsWith(suffix))),
    ) || Arr.some(pkgDeps, (dep) => BACKEND_PACKAGES.has(dep));

  const hasStrongDevops = Arr.some(
    entries,
    (entry) =>
      STRONG_DEVOPS_FILES_EXACT.has(entry) ||
      Arr.some(STRONG_DEVOPS_SUFFIXES, (suffix) => pipe(entry, Str.endsWith(suffix))),
  );

  const hasCiOrDocker =
    snapshot.hasGithubWorkflows === true ||
    Arr.some(
      entries,
      (entry) => CI_DOCKER_FILES_EXACT.has(entry) || pipe(entry, Str.startsWith("Dockerfile.")),
    );

  const primaryCount = (hasFrontend ? 1 : 0) + (hasBackend ? 1 : 0) + (hasStrongDevops ? 1 : 0);

  if (primaryCount > 1) {
    return "general";
  }
  if (hasFrontend) {
    return "frontend";
  }
  if (hasBackend) {
    return "backend";
  }
  if (hasStrongDevops || hasCiOrDocker) {
    return "devops";
  }
  return "general";
};

export const readProjectDomain: (
  cwd: string,
) => Effect.Effect<WorkDomain | null, ProjectConfigError, FileSystem.FileSystem | Path.Path> =
  Effect.fn("RepoDomain.readProjectDomain")(function* (cwd) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(cwd, PROJECT_CONFIG_FILE);
    const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return null;
    }
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((cause) => new ProjectConfigError({ file, why: String(cause) })));
    const decoded = yield* Schema.decodeEffect(ProjectConfigJson)(Str.trim(text)).pipe(
      Effect.result,
    );
    if (decoded._tag === "Failure") {
      return yield* new ProjectConfigError({
        file,
        why: 'must be a JSON object with an optional string "domain"',
      });
    }
    const configured = decoded.success.domain;
    if (configured === undefined) {
      return null;
    }
    if (!isWorkDomain(configured)) {
      return yield* new ProjectConfigError({
        file,
        why: `invalid domain "${configured}"; expected one of ${Arr.join(WORK_DOMAINS, ", ")}`,
      });
    }
    return configured;
  });

export const detectRepoDomain: (
  cwd: string,
) => Effect.Effect<WorkDomain, ProjectConfigError, FileSystem.FileSystem | Path.Path> = Effect.fn(
  "RepoDomain.detect",
)(function* (cwd) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* readProjectDomain(cwd);
  if (configured !== null) {
    return configured;
  }
  const entries = yield* fs.readDirectory(cwd).pipe(Effect.orElseSucceed(() => []));
  if (entries.length === 0) {
    return "general";
  }
  const packageJson = Arr.contains(entries, "package.json")
    ? yield* fs.readFileString(path.join(cwd, "package.json")).pipe(
        Effect.flatMap((text) => Schema.decodeEffect(PackageJsonSchema)(Str.trim(text))),
        Effect.orElseSucceed(() => null),
      )
    : null;
  const hasGithubWorkflows = Arr.contains(entries, ".github")
    ? yield* fs
        .exists(path.join(cwd, ".github", "workflows"))
        .pipe(Effect.orElseSucceed(() => false))
    : false;
  return classifyRepoDomain({
    entries,
    packageJson,
    hasGithubWorkflows,
  });
});
