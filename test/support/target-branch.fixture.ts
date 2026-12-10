import { expect } from "bun:test";
import * as Str from "effect/String";
import { Effect, FileSystem } from "effect";
import { exec } from "./command";
import { PROJECT } from "./forge";
import type { Rig } from "./recorder";

export const SHARED = "feature/x";
export const PREVIOUS_MR = `https://${PROJECT.gitlab}/-/merge_requests/10`;

export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  exec(["git", ...args], { cwd }).pipe(
    Effect.map((done) => {
      expect(done.exitCode, done.stderr).toBe(0);
      return Str.trim(done.stdout);
    }),
  );
export const commit = (cwd: string, title: string) =>
  git(cwd, "-c", "user.name=Tester", "-c", "user.email=t@example.com", "commit", "-qm", title);

export const repo = (rig: Rig, narrow = false, checks = narrow) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = rig.projectDir;
    const origin = `${rig.root}/origin.git`;
    yield* git(cwd, "init", "-q", "-b", "master");
    yield* git(cwd, "init", "-q", "--bare", "-b", "master", origin);
    yield* git(cwd, "remote", "add", "origin", origin);
    yield* git(cwd, "remote", "add", "upstream", `https://${PROJECT.gitlab}.git`);
    yield* fs.writeFileString(`${cwd}/base.txt`, "base\n");
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Start repository");
    yield* git(cwd, "switch", "-qc", SHARED);
    yield* fs.writeFileString(`${cwd}/shared.txt`, "shared\n");
    if (checks) {
      yield* fs.makeDirectory(`${cwd}/.collie`);
      yield* fs.writeFileString(
        `${cwd}/.collie/verify.json`,
        '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"},{"name":"shared","executable":"true","argv":[],"cwd":"worktree"}]',
      );
    }
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Build shared foundation");
    yield* git(cwd, "switch", "-q", "master");
    yield* fs.writeFileString(`${cwd}/default.txt`, "master moved\n");
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Move default");
    yield* git(cwd, "push", "-q", "origin", "master", SHARED);
    yield* git(cwd, "remote", "set-head", "origin", "master");
    if (narrow) {
      yield* git(
        cwd,
        "config",
        "remote.origin.fetch",
        "+refs/heads/master:refs/remotes/origin/master",
      );
      yield* git(cwd, "update-ref", "-d", `refs/remotes/origin/${SHARED}`);
      yield* git(cwd, "branch", "-f", SHARED, "master");
      yield* git(cwd, "update-ref", "refs/remotes/origin/feature", "master");
    }
    yield* fs.writeFileString(
      `${rig.userDir}/verify.json`,
      '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
    );
  });
