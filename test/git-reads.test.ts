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

test("an unchanged clean working tree is asked nothing on the next sweep", () =>
  runEffect(
    Effect.gen(function* () {
      const { one } = yield* repository;
      const { asked, run } = counting();
      const status = Effect.flatMap(gitReads(run), (reads) =>
        reads("git", ["status", "--porcelain"], one),
      );

      expect((yield* status).stdout).toBe("");
      expect((yield* status).stdout).toBe("");
      expect(asked.length).toBe(1);
    }),
  ));

test("a status naming a nested file is asked again once that file is gone", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { one } = yield* repository;
      const { asked, run } = counting();
      const status = Effect.flatMap(gitReads(run), (reads) =>
        reads("git", ["status", "--porcelain"], one),
      );
      yield* fs.makeDirectory(`${one}/src/deep`);
      yield* fs.writeFileString(`${one}/src/deep/new-file`, "new\n");

      expect((yield* status).stdout).toBe("?? src/deep/\n");
      expect((yield* status).stdout).toBe("?? src/deep/\n");
      yield* fs.remove(`${one}/src/deep/new-file`);
      expect((yield* status).stdout).toBe("");
      expect(asked.length).toBe(2);
    }),
  ));

test("removing one linked worktree leaves its sibling's answers standing, in the sweep and after it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { main, one, two } = yield* repository;
      yield* fs.writeFileString(`${two}/src/work`, "work\n");
      const { asked, run } = counting();
      const sweepReads = yield* gitReads(run);
      const status = ["status", "--porcelain"];

      yield* sweepReads("git", status, two);
      yield* git(main, "worktree", "remove", one);
      yield* sweepReads("git", status, two);
      yield* Effect.flatMap(gitReads(run), (reads) => reads("git", status, two));
      expect(asked).toEqual([`${two} status --porcelain`]);
    }),
  ));
