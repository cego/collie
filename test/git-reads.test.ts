import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { gitReads } from "../src/git-reads";
import { shell } from "../src/mr";
import type { Runner } from "../src/mr";
import { runEffect } from "./support/effect";
import { GIT_QUIET } from "./support/git-quiet";

const git = (cwd: string, ...args: Array<string>) =>
  shell("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], cwd, GIT_QUIET);

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const main = `${root}/main`;
  yield* fs.makeDirectory(`${main}/src`, { recursive: true });
  yield* fs.writeFileString(`${main}/src/kept.ts`, "kept\n");
  yield* git(root, "init", "-q", "-b", "main", main);
  yield* git(main, "add", ".");
  yield* git(main, "commit", "-qm", "base");
  for (const name of ["one", "two"]) {
    yield* git(main, "worktree", "add", "-q", "-b", name, `${root}/${name}`);
  }
  return { main, one: `${root}/one`, two: `${root}/two` };
});

const counting = () => {
  const asked: Array<string> = [];
  const run: Runner<Effect.Services<ReturnType<typeof shell>>> = (cmd, args, cwd, env) => {
    asked.push(`${cwd} ${Arr.join(args, " ")}`);
    return shell(cmd, args, cwd, env);
  };
  return { asked, run };
};

test("a repository's checkouts are listed again once a linked worktree's HEAD moves", () =>
  runEffect(
    Effect.gen(function* () {
      const { main, one } = yield* repository;
      const { asked, run } = counting();
      const list = Effect.flatMap(gitReads(run), (reads) =>
        reads("git", ["worktree", "list", "--porcelain"], main),
      );

      yield* list;
      yield* list;
      expect(asked.length).toBe(1);
      yield* git(one, "switch", "-q", "-c", "other");
      expect((yield* list).stdout).toContain("branch refs/heads/other");
      expect(asked.length).toBe(2);
    }),
  ));

test("within one sweep, a repository's checkouts are listed again once a worktree switches branch or is added", () =>
  runEffect(
    Effect.gen(function* () {
      const { main, one } = yield* repository;
      const { asked, run } = counting();
      const sweepReads = yield* gitReads(run);
      const list = sweepReads("git", ["worktree", "list", "--porcelain"], main);

      yield* list;
      yield* git(one, "switch", "-q", "-c", "other");
      expect((yield* list).stdout).toContain("branch refs/heads/other");
      yield* git(main, "worktree", "add", "-q", "-b", "outside", `${main}-outside`);
      expect((yield* list).stdout).toContain(`worktree ${main}-outside`);
      expect(asked.length).toBe(3);
    }),
  ));

test("a status is asked on every sweep, so a nested file added or removed is seen", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { one } = yield* repository;
      const { asked, run } = counting();
      const status = Effect.flatMap(gitReads(run), (reads) =>
        reads("git", ["status", "--porcelain"], one),
      );

      expect((yield* status).stdout).toBe("");
      yield* fs.makeDirectory(`${one}/src/deep`);
      yield* fs.writeFileString(`${one}/src/deep/new-file`, "new\n");
      expect((yield* status).stdout).toBe("?? src/deep/\n");
      yield* fs.remove(`${one}/src/deep/new-file`);
      expect((yield* status).stdout).toBe("");
      expect(asked.length).toBe(3);
    }),
  ));

test("an unpushed-work read is asked again once a loose remote-tracking ref is deleted", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { main, one } = yield* repository;
      yield* git(main, "init", "-q", "--bare", `${main}-remote.git`);
      yield* git(one, "remote", "add", "origin", `${main}-remote.git`);
      yield* git(one, "push", "-q", "origin", "one");
      yield* fs.writeFileString(`${one}/src/kept.ts`, "moved\n");
      yield* git(one, "commit", "-qam", "moved");
      yield* git(one, "push", "-q", "origin", "one");
      const unpushed = Effect.flatMap(gitReads(shell), (reads) =>
        reads("git", ["rev-list", "HEAD", "--not", "--remotes"], one),
      );

      expect((yield* unpushed).stdout).toBe("");
      yield* git(one, "update-ref", "-d", "refs/remotes/origin/one");
      expect((yield* unpushed).stdout).not.toBe("");
    }),
  ));

test("removing one linked worktree leaves its sibling's answers standing, in the sweep and after it", () =>
  runEffect(
    Effect.gen(function* () {
      const { main, one, two } = yield* repository;
      const { asked, run } = counting();
      const sweepReads = yield* gitReads(run);
      const head = ["rev-parse", "HEAD"];

      yield* sweepReads("git", head, two);
      yield* git(main, "worktree", "remove", one);
      yield* sweepReads("git", head, two);
      yield* Effect.flatMap(gitReads(run), (reads) => reads("git", head, two));
      expect(asked).toEqual([`${two} rev-parse HEAD`]);
    }),
  ));
