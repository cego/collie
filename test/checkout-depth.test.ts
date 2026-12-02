import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import type { PluginEnv } from "../src/env";
import { CHECKOUT_DEPTH, repositoryCheckout } from "../src/projects";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";

const envIn: (root: string, user: string) => PluginEnv = (root, user) => ({
  pluginRoot: user,
  home: root,
  collieDir: user,
  userDir: user,
  claudeManagedDir: user,
  stateDir: user,
  gitlabLogin: null,
  githubLogin: null,
  cwd: user,
  cwdExplicit: true,
  raw: {},
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  exec(["git", ...args], { cwd }).pipe(
    Effect.tap((done) =>
      done.exitCode === 0 ? Effect.void : Effect.die(`git ${Arr.join(args, " ")}: ${done.stderr}`),
    ),
  );

const lookingFor = (levels: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-depth-root-" });
    const user = yield* fs.makeTempDirectoryScoped({ prefix: "collie-depth-user-" });
    const placed = path.join(root, ...Arr.makeBy(levels, (i) => `level${i + 1}`));
    yield* fs.makeDirectory(placed, { recursive: true });
    yield* git(placed, "init", "-q");
    yield* git(placed, "remote", "add", "origin", "https://gitlab.example.com/group/deep.git");
    const found = yield* repositoryCheckout(
      envIn(root, user),
      "https://gitlab.example.com/group/deep",
    );
    return { found, placed, root };
  });

test("a checkout six or seven levels below the Projects root is found", () =>
  runEffect(
    Effect.gen(function* () {
      expect(CHECKOUT_DEPTH).toBe(7);
      for (const levels of [6, 7]) {
        const { found, placed } = yield* lookingFor(levels);
        expect(found).toEqual({ path: placed, remote: "origin" });
      }
    }),
  ));

test("a checkout deeper than the limit is refused, naming the root, the depth and projects.root", () =>
  runEffect(
    Effect.gen(function* () {
      const { found, root } = yield* lookingFor(CHECKOUT_DEPTH + 1);
      const error = found !== null && "error" in found ? found.error : "";
      expect(error).toContain(root);
      expect(error).toContain(`within ${CHECKOUT_DEPTH} directories`);
      expect(error).toContain("projects.root");
    }),
  ));
