import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { installDependencies } from "./dependencies";
import { defaultBase } from "./inputs";
import { whatItSaid } from "./mr";
import type { Runner } from "./mr";

// WARNING: Unavailable also covers a failed install: the next integration installs again before it reports merged.
export const IntegrationSchema = Schema.Struct({
  status: Schema.Literals(["unchanged", "merged", "conflicted", "waiting", "unavailable"]),
  branch: Schema.String,
  ref: Schema.String,
  sha: Schema.String,
  files: Schema.Array(Schema.String),
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Literal("remote-unavailable")),
});
export type Integration = typeof IntegrationSchema.Type;

export const integratedLine = (done: Integration) => {
  const at = `integrated ${done.branch}@${done.sha}`;
  if (done.status === "merged") {
    return at;
  }
  if (done.status === "conflicted") {
    return `${at}, conflicts left to the builder: ${Arr.join(done.files, ", ")}`;
  }
  return null;
};

export const integrateDefault = (
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  cwd: string,
  target?: string | null,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = (...args: Array<string>) => run("git", args, cwd);
    const none = { branch: "", ref: "", sha: "", files: [], reason: "" };
    const branch = target === undefined ? yield* defaultBase(run, cwd) : target;
    if (branch === null) {
      return { ...none, status: "unavailable", reason: "no default branch" } satisfies Integration;
    }
    const remote = (yield* git("remote", "get-url", "origin")).code === 0;
    if (remote) {
      const fetched = yield* git("fetch", "-q", "origin", branch);
      if (fetched.code !== 0) {
        return {
          ...none,
          status: "unavailable",
          branch,
          reason: `could not fetch ${branch} from origin: ${whatItSaid(fetched)}`,
          cause: "remote-unavailable",
        } satisfies Integration;
      }
    }
    const tracked = (yield* git("rev-parse", "--verify", "-q", `origin/${branch}^{commit}`)).code;
    const ref = remote && tracked === 0 ? `origin/${branch}` : branch;
    const resolved = yield* git("rev-parse", "--verify", "-q", `${ref}^{commit}`);
    if (resolved.code !== 0) {
      return {
        ...none,
        status: "unavailable",
        branch,
        reason: `${ref} cannot be read`,
      } satisfies Integration;
    }
    const at = { ...none, branch, ref, sha: Str.trim(resolved.stdout) };
    const unmerged = Effect.map(git("diff", "--name-only", "--diff-filter=U"), (said) =>
      Arr.filter(Str.split(said.stdout, "\n"), (file) => file !== ""),
    );
    const merging = yield* git("rev-parse", "-q", "--verify", "MERGE_HEAD");
    // WARNING: An unfinished merge is still the builder's, however often it is asked about.
    if (merging.code === 0) {
      const files = yield* unmerged;
      if (files.length > 0) {
        return {
          ...at,
          status: "conflicted",
          sha: Str.trim(merging.stdout),
          files,
        } satisfies Integration;
      }
    }
    if (merging.code === 0 || Str.trim((yield* git("status", "--porcelain")).stdout) !== "") {
      return {
        ...at,
        status: "waiting",
        reason: "the checkout has uncommitted changes, so it waits for the builder's commit",
      } satisfies Integration;
    }
    const owing = path.resolve(
      cwd,
      Str.trim((yield* git("rev-parse", "--git-path", "collie-dependencies-owed")).stdout),
    );
    if ((yield* git("merge-base", "--is-ancestor", at.sha, "HEAD")).code !== 0) {
      const owed = yield* fs.writeFileString(owing, "").pipe(Effect.result);
      if (owed._tag === "Failure") {
        return {
          ...at,
          status: "unavailable",
          reason: `could not mark the dependencies owed at ${owing}: ${owed.failure.message}`,
        } satisfies Integration;
      }
      const merged = yield* git("merge", "--no-ff", "--no-edit", ref);
      if (merged.code !== 0) {
        yield* fs.remove(owing).pipe(Effect.ignore);
        const files = yield* unmerged;
        if (files.length > 0) {
          return { ...at, status: "conflicted", files } satisfies Integration;
        }
        return { ...at, status: "unavailable", reason: whatItSaid(merged) } satisfies Integration;
      }
    } else if (!(yield* fs.exists(owing).pipe(Effect.orElseSucceed(() => false)))) {
      return { ...at, status: "unchanged" } satisfies Integration;
    }
    const installed = yield* installDependencies(run, cwd);
    if (installed.refused !== undefined) {
      return { ...at, status: "unavailable", reason: installed.refused } satisfies Integration;
    }
    yield* fs.remove(owing).pipe(Effect.ignore);
    return { ...at, status: "merged" } satisfies Integration;
  });
